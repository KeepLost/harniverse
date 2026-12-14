import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentFactory } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { DirectoryPickerError } from '@deepseek-ai/dsh-host-directory-picker'
import type { DirectoryPickerCapability } from '@deepseek-ai/dsh-host-directory-picker'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { HostFrame, WorkspaceId } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { RpcRequest, RpcResponse } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

const execFileAsync = promisify(execFile)

/** A remote-world provider: only its locality fact is ever observed here. */
class RemoteWorldRuntime extends SubprocessRuntime {
  override get locality(): 'local' | 'remote' { return 'remote' }

  override resolveExecutable(command: string): Promise<string> {
    return Promise.resolve(`/machine/${command}`)
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    throw new Error(`unexpected spawn: ${spec.argv.join(' ')}`)
  }

  override spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return Promise.reject(new Error(`unexpected terminal: ${spec.argv.join(' ')}`))
  }
}

let nextRpc = 1

function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`workspace-${String(nextRpc++)}`), payload }
}

function expectOk<T>(response: RpcResponse<T>): T {
  expect(response.result.ok).toBe(true)
  if (!response.result.ok) throw new Error('unreachable')
  return response.result.value
}

async function nextHostFrame(
  stream: AsyncIterator<RpcRequest<HostFrame>>,
): Promise<RpcRequest<HostFrame>> {
  const next = await stream.next()
  if (next.done === true) throw new Error('Host stream ended before the expected increment')
  return next.value
}

function stubAgent(session: Session): Agent {
  return {
    id: session.id,
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    ctx: new Context(),
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: job => job(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

/** Compose the API over real Session, Agent, Storage, Domain, and Workspace services. */
async function harness(
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-workspace-'))),
  picker: DirectoryPickerCapability = { kind: 'native', pick: async () => null, pickFile: async () => null },
  extras: {
    openPath?: (path: string, signal: AbortSignal) => Promise<void>
    canOpenPath?: () => boolean
    /** Omit the local subprocess service (a test registers its own). */
    localSubprocess?: boolean
  } = {},
) {
  const ctx = new Context()
  if (extras.localSubprocess !== false) await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  ctx.provide('sessionPersistence', { list: () => Promise.resolve([]) } as never)
  await ctx.plugin(WorkspaceRegistry)

  const factory: AgentFactory = {
    async createAgent(_ownerCtx, options) {
      const session = ctx.sessions.prepare(
        options.sessionId,
        options.meta === undefined ? {} : { meta: options.meta },
      )
      const detachSession = ctx.sessions.enter(session)
      ctx.sessions.announce(session)
      const agent = stubAgent(session)
      const dispose = async (): Promise<void> => {
        detachAgent()
        detachSession()
      }
      const detachAgent = ctx.agents.enter(agent, undefined, dispose, async () => {
        await dispose()
        return true
      })
      ctx.agents.announce(agent)
      return {
        agent,
        dispose,
      }
    },
    async resume() {
      throw new Error('test harness has no persisted sessions')
    },
  }
  ctx.agents.setFactory(factory)
  // Structural picker fake: the gateway only reads capability(); a stable
  // object per harness mirrors the seam's stability contract.
  ctx.provide('directoryPicker', { capability: () => picker } as never)
  const api = createApiProxy(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
    cwd: root,
    ...extras.openPath === undefined ? {} : { openPath: extras.openPath },
    ...extras.canOpenPath === undefined ? {} : { canOpenPath: extras.canOpenPath },
  })
  return { api, ctx, storageDomain, root }
}

/** Stage one directory under the harness root for path adoption. */
function stageDir(root: string, name: string): string {
  const path = join(root, name)
  mkdirSync(path)
  return path
}

describe('host.pickDirectory', () => {
  it('returns a selected path or explicit cancellation from the native capability', async () => {
    const selected = await harness(undefined, { kind: 'native', pick: async () => '/tmp/project', pickFile: async () => null })
    expect((await selected.api.host.pickDirectory(request({}), new AbortController().signal)).result)
      .toEqual({ ok: true, value: { path: '/tmp/project' } })

    const cancelled = await harness(undefined, { kind: 'native', pick: async () => null, pickFile: async () => null })
    expect((await cancelled.api.host.pickDirectory(request({}), new AbortController().signal)).result)
      .toEqual({ ok: true, value: { path: null } })
  })

  it('propagates abort into the native capability as a cancelled RPC error', async () => {
    const { api } = await harness(undefined, {
      kind: 'native',
      pick: signal => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      }),
      pickFile: async () => null,
    })
    const abort = new AbortController()
    const pending = api.host.pickDirectory(request({}), abort.signal)
    abort.abort()
    expect((await pending).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })

  it('folds a non-abort native-chooser failure into an internal error', async () => {
    const { api } = await harness(undefined, { kind: 'native', pick: async () => { throw new Error('no chooser installed') }, pickFile: async () => null })
    const response = await api.host.pickDirectory(request({}), new AbortController().signal)
    expect(response.result).toMatchObject({ ok: false, error: { code: 'internal' } })
  })

  it('refuses the native RPC under a browse composition', async () => {
    const { api } = await harness(undefined, BROWSE_STUB)
    const response = await api.host.pickDirectory(request({}), new AbortController().signal)
    expect(response.result).toMatchObject({
      ok: false,
      error: { code: 'directory-picker-unavailable', details: { capability: 'browse' } },
    })
  })
})

/** Canned browse capability: one listing, one created path, typed failures on demand. */
const BROWSE_STUB: DirectoryPickerCapability = {
  kind: 'browse',
  list: async (path) => {
    if (path === '/denied') throw new DirectoryPickerError('directory-unreadable', '/denied', 'cannot list /denied')
    const target = path ?? '/home/user'
    return {
      path: target,
      home: '/home/user',
      crumbs: [{ name: '/', path: '/', hidden: false }],
      entries: [{ name: 'projects', path: `${target}/projects`, hidden: false }],
      truncated: false,
    }
  },
  createDirectory: async (path, name) => {
    if (name === 'taken') throw new DirectoryPickerError('directory-exists', `${path}/${name}`, 'already exists')
    if (name === 'unwritable') throw new Error('disk detached')
    return `${path}/${name}`
  },
}

describe('host.listDirectory / host.createDirectory', () => {
  it('serves listings and creation through the browse capability, defaulting to home', async () => {
    const { api } = await harness(undefined, BROWSE_STUB)
    const home = await api.host.listDirectory(request({}), new AbortController().signal)
    expect(home.result).toMatchObject({ ok: true, value: { path: '/home/user', home: '/home/user' } })
    const listed = await api.host.listDirectory(request({ path: '/home/user/projects' }), new AbortController().signal)
    expect(listed.result).toMatchObject({ ok: true, value: { path: '/home/user/projects' } })
    const created = await api.host.createDirectory(request({ path: '/home/user', name: 'fresh' }))
    expect(created.result).toEqual({ ok: true, value: { path: '/home/user/fresh' } })
  })

  it('maps typed picker failures onto the wire error codes and folds unknown throws to internal', async () => {
    const { api } = await harness(undefined, BROWSE_STUB)
    expect((await api.host.listDirectory(request({ path: '/denied' }), new AbortController().signal)).result).toMatchObject({
      ok: false, error: { code: 'directory-unreadable', details: { path: '/denied' } },
    })
    expect((await api.host.createDirectory(request({ path: '/home/user', name: 'taken' }))).result).toMatchObject({
      ok: false, error: { code: 'directory-exists' },
    })
    expect((await api.host.createDirectory(request({ path: '/home/user', name: 'unwritable' }))).result).toMatchObject({
      ok: false, error: { code: 'internal' },
    })
  })

  it('reports an aborted listing as cancelled, like the other signal-following RPCs', async () => {
    const { api } = await harness(undefined, {
      kind: 'browse',
      list: (_path, signal) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => { reject(new Error('scan aborted')) }, { once: true })
      }),
      createDirectory: async () => '/never',
    })
    const abort = new AbortController()
    const pending = api.host.listDirectory(request({}), abort.signal)
    abort.abort()
    expect((await pending).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })

  it('refuses the browse RPCs under a native composition', async () => {
    const { api } = await harness()
    expect((await api.host.listDirectory(request({}), new AbortController().signal)).result).toMatchObject({
      ok: false, error: { code: 'directory-picker-unavailable', details: { capability: 'native' } },
    })
    expect((await api.host.createDirectory(request({ path: '/x', name: 'y' }))).result).toMatchObject({
      ok: false, error: { code: 'directory-picker-unavailable', details: { capability: 'native' } },
    })
  })
})

describe('host.openPath', () => {
  it('describes whether this deployment can reach a user-visible native desktop', async () => {
    const visible = await harness(undefined, undefined, { canOpenPath: () => true })
    const headless = await harness(undefined, undefined, { canOpenPath: () => false })
    expect(expectOk(await visible.api.host.describe(request({}))).canOpenPath).toBe(true)
    expect(expectOk(await headless.api.host.describe(request({}))).canOpenPath).toBe(false)
  })

  it('opens an existing absolute path through the injected native boundary', async () => {
    const opened: string[] = []
    const { api, root } = await harness(undefined, undefined, {
      openPath: async (path) => { opened.push(path) },
    })
    const target = join(root, 'a.txt')
    writeFileSync(target, 'opened')
    expect((await api.host.openPath(request({ path: target }), new AbortController().signal)).result)
      .toEqual({ ok: true, value: { opened: true } })
    expect(opened).toEqual([target])
  })

  it('rejects a non-absolute path before any native hand-off', async () => {
    const opened: string[] = []
    const { api } = await harness(undefined, undefined, {
      openPath: async (path) => { opened.push(path) },
    })
    expect((await api.host.openPath(request({ path: 'relative/a.txt' }), new AbortController().signal)).result)
      .toMatchObject({ ok: false, error: { code: 'bad-request', details: { issues: [] } } })
    expect(opened).toEqual([])
  })

  it('rejects a missing target with the shared not-found error, not an internal failure', async () => {
    const opened: string[] = []
    const { api, root } = await harness(undefined, undefined, {
      openPath: async (path) => { opened.push(path) },
    })
    const missing = join(root, 'missing.txt')
    expect((await api.host.openPath(request({ path: missing }), new AbortController().signal)).result)
      .toMatchObject({ ok: false, error: { code: 'host-path-not-found', details: { path: missing } } })
    expect(opened).toEqual([])
  })

  it('propagates abort into the native boundary as a cancelled RPC error', async () => {
    const { api, root } = await harness(undefined, undefined, {
      openPath: (_path, signal) => new Promise((_resolve, reject) => {
        // A real command runner refuses an already-aborted signal too.
        if (signal.aborted) {
          reject(new Error('aborted'))
          return
        }
        signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      }),
    })
    const target = join(root, 'aborted.txt')
    writeFileSync(target, 'pending')
    const abort = new AbortController()
    const pending = api.host.openPath(request({ path: target }), abort.signal)
    abort.abort()
    expect((await pending).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })
})

describe('workspace.create', () => {
  it('serializes concurrent creates of one path into a single registration', async () => {
    const { api, root } = await harness()
    const target = stageDir(root, 'alpha')
    const responses = await Promise.all([
      api.workspace.create(request({ path: target })),
      api.workspace.create(request({ path: target })),
    ])
    const values = responses.map(response => expectOk(response))
    const created = values.find(value => value.created)
    const resolved = values.find(value => !value.created)

    expect(created).toMatchObject({ workspace: { path: target, title: 'alpha' } })
    expect(resolved?.workspace.workspaceId).toBe(created?.workspace.workspaceId)
    expect(expectOk(await api.workspace.list(request({}))).items).toHaveLength(1)
  })

  it('adopts only existing directories', async () => {
    const { api, root } = await harness()
    const existing = stageDir(root, 'existing')
    const first = expectOk(await api.workspace.create(request({ path: existing })))
    const repeated = expectOk(await api.workspace.create(request({ path: existing })))
    expect(first).toMatchObject({ created: true, workspace: { path: existing, title: 'existing' } })
    expect(repeated).toMatchObject({ created: false, workspace: { workspaceId: first.workspace.workspaceId } })

    expectOk(await api.workspace.rename(request({
      workspaceId: first.workspace.workspaceId,
      title: 'renamed-existing',
    })))
    const reopened = expectOk(await api.workspace.create(request({ path: existing })))
    expect(reopened.workspace.title).toBe('renamed-existing')

    const missing = join(root, 'missing')
    const missingResult = await api.workspace.create(request({ path: missing }))
    expect(missingResult.result).toMatchObject({ ok: false, error: { code: 'workspace-invalid-path' } })
    expect(existsSync(missing)).toBe(false)
  })

  it('adopts different paths that derive the same Workspace title', async () => {
    const { api, root } = await harness()
    const first = join(root, 'one', 'project')
    const second = join(root, 'two', 'project')
    mkdirSync(first, { recursive: true })
    mkdirSync(second, { recursive: true })
    const firstResult = expectOk(await api.workspace.create(request({ path: first })))
    const secondResult = expectOk(await api.workspace.create(request({ path: second })))
    expect(firstResult).toMatchObject({
      created: true,
      workspace: { path: first, title: 'project' },
    })
    expect(secondResult).toMatchObject({
      created: true,
      workspace: { path: second, title: 'project' },
    })
    expect(secondResult.workspace.workspaceId).not.toBe(firstResult.workspace.workspaceId)
    expect(expectOk(await api.workspace.list(request({}))).items.map(workspace => workspace.path))
      .toEqual([second, first])
  })
})

describe('workspace file inspection', () => {
  it('refuses host-path inspection while the execution world is remote', async () => {
    const { api, ctx, root } = await harness(realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-workspace-'))), { kind: 'native', pick: async () => null, pickFile: async () => null }, { localSubprocess: false })
    await ctx.plugin(RemoteWorldRuntime)
    const project = stageDir(root, 'gated')
    writeFileSync(join(project, 'README.md'), 'gated')
    const workspace = expectOk(await api.workspace.create(request({ path: project }))).workspace
    if (api.workspaceFiles === undefined || api.workspaceGit === undefined) {
      throw new Error('workspace inspection surfaces are unavailable')
    }
    // The workbench would otherwise render host paths as if they were the
    // remote session's files; every inspection surface refuses instead.
    const gated = await Promise.all([
      api.workspaceFiles.list(request({ workspaceId: workspace.workspaceId }), new AbortController().signal),
      api.workspaceFiles.search(request({ workspaceId: workspace.workspaceId, query: 'x' }), new AbortController().signal),
      api.workspaceFiles.read(request({ workspaceId: workspace.workspaceId, path: 'README.md' }), new AbortController().signal),
      api.workspaceFiles.readBinary(request({ workspaceId: workspace.workspaceId, path: 'README.md' }), new AbortController().signal),
      api.workspaceGit.status(request({ workspaceId: workspace.workspaceId }), new AbortController().signal),
      api.workspaceGit.commits(request({ workspaceId: workspace.workspaceId }), new AbortController().signal),
      api.workspaceGit.diff(request({ workspaceId: workspace.workspaceId, path: 'README.md' }), new AbortController().signal),
      api.workspaceGit.commitFiles(request({ workspaceId: workspace.workspaceId, hash: 'abc123' }), new AbortController().signal),
      api.workspaceGit.commitDiff(request({ workspaceId: workspace.workspaceId, hash: 'abc123', path: 'README.md' }), new AbortController().signal),
    ])
    for (const response of gated) {
      expect(response.result).toMatchObject({ ok: false, error: { code: 'workspace-world-remote' } })
    }
    const watchStream = api.workspaceFiles.watchFiles(
      request({ workspaceId: workspace.workspaceId }), new AbortController().signal,
    )[Symbol.asyncIterator]()
    const watched = await watchStream.next()
    if (watched.done === true) throw new Error('watch stream ended before the world refusal')
    expect(watched.value.payload).toMatchObject({ type: 'stream/error', error: { code: 'workspace-world-remote' } })
    await ctx.fiber.dispose()
  })

  it('resolves workspace ids, preserves hidden entries, and returns structured containment errors', async () => {
    const { api, root } = await harness()
    const project = stageDir(root, 'inspected')
    mkdirSync(join(project, '.hidden'))
    mkdirSync(join(project, 'src'))
    writeFileSync(join(project, 'README.md'), 'workspace text')
    writeFileSync(join(project, 'src', 'Workbench.tsx'), 'export {}')
    writeFileSync(join(project, 'pixel.png'), Buffer.from([0, 1, 2]))
    const outside = stageDir(root, 'outside')
    writeFileSync(join(outside, 'secret.txt'), 'outside')
    symlinkSync(outside, join(project, 'escape'), 'dir')
    const workspace = expectOk(await api.workspace.create(request({ path: project }))).workspace
    if (api.workspaceFiles === undefined || api.workspaceGit === undefined) {
      throw new Error('workspace inspection surfaces are unavailable')
    }

    const listed = expectOk(await api.workspaceFiles.list(
      request({ workspaceId: workspace.workspaceId }),
      new AbortController().signal,
    ))
    expect(listed.path).toBe('')
    expect(listed.entries.map(entry => entry.name)).toContain('.hidden')
    const read = expectOk(await api.workspaceFiles.read(
      request({ workspaceId: workspace.workspaceId, path: 'README.md' }),
      new AbortController().signal,
    ))
    expect(read.content).toBe('workspace text')
    const searched = expectOk(await api.workspaceFiles.search(
      request({ workspaceId: workspace.workspaceId, query: 'workbench', include: ['src/**/*.tsx'], exclude: ['dist/'] }),
      new AbortController().signal,
    ))
    expect(searched.entries).toEqual([
      { name: 'Workbench.tsx', path: 'src/Workbench.tsx', kind: 'file' },
    ])
    const binary = expectOk(await api.workspaceFiles.readBinary(
      request({ workspaceId: workspace.workspaceId, path: 'pixel.png' }),
      new AbortController().signal,
    ))
    expect(binary).toMatchObject({ dataBase64: 'AAEC', mediaType: 'image/png', bytes: 3 })

    // A path the Workspace does not contain is read where it lies: through
    // a symbolic link inside the Workspace, or by its absolute path.
    const throughLink = expectOk(await api.workspaceFiles.read(
      request({ workspaceId: workspace.workspaceId, path: 'escape/secret.txt' }),
      new AbortController().signal,
    ))
    expect(throughLink).toMatchObject({ path: 'escape/secret.txt', content: 'outside' })
    const absolute = expectOk(await api.workspaceFiles.read(
      request({ workspaceId: workspace.workspaceId, path: join(outside, 'secret.txt') }),
      new AbortController().signal,
    ))
    expect(absolute).toMatchObject({ path: join(outside, 'secret.txt'), content: 'outside' })

    const invalid = await api.workspaceFiles.read(
      request({ workspaceId: workspace.workspaceId, path: '/etc/\0passwd' }),
      new AbortController().signal,
    )
    expect(invalid.result).toMatchObject({
      ok: false,
      error: {
        code: 'workspace-path-invalid',
        details: { workspaceId: workspace.workspaceId, path: '/etc/\0passwd' },
      },
    })

    const missing = await api.workspaceGit.status(
      request({ workspaceId: 'missing' as WorkspaceId }),
      new AbortController().signal,
    )
    expect(missing.result).toMatchObject({ ok: false, error: { code: 'workspace-not-found' } })
  })

  it('serves commit file listings and patches with structured hash failures', async () => {
    const { api, root } = await harness()
    const project = stageDir(root, 'git-inspected')
    await execFileAsync('git', ['init', project])
    await execFileAsync('git', ['-C', project, 'config', 'user.name', 'ApiProxy Test'])
    await execFileAsync('git', ['-C', project, 'config', 'user.email', 'apiproxy@example.invalid'])
    writeFileSync(join(project, 'tracked.txt'), 'first\n')
    await execFileAsync('git', ['-C', project, 'add', '--', 'tracked.txt'])
    await execFileAsync('git', ['-C', project, 'commit', '-m', 'initial'])
    const { stdout: hash } = await execFileAsync('git', ['-C', project, 'rev-parse', 'HEAD'])
    writeFileSync(join(project, 'tracked.txt'), 'second\n')
    await execFileAsync('git', ['-C', project, 'add', '--', 'tracked.txt'])
    await execFileAsync('git', ['-C', project, 'commit', '-m', 'second'])
    const { stdout: secondHash } = await execFileAsync('git', ['-C', project, 'rev-parse', 'HEAD'])
    const workspace = expectOk(await api.workspace.create(request({ path: project }))).workspace

    const signal = new AbortController().signal
    if (api.workspaceGit === undefined) throw new Error('workspace Git surface is unavailable')
    expect(expectOk(await api.workspaceGit.commitFiles(
      request({ workspaceId: workspace.workspaceId, hash: hash.trim() }),
      signal,
    ))).toMatchObject({ files: [{ path: 'tracked.txt', status: 'A' }] })
    const patch = expectOk(await api.workspaceGit.commitDiff(
      request({ workspaceId: workspace.workspaceId, hash: secondHash.trim(), path: 'tracked.txt' }),
      signal,
    ))
    expect(patch.diff).toContain('+second')
    expect(patch.diff).toContain('+++ b/tracked.txt')

    const malformed = await api.workspaceGit.commitFiles(
      request({ workspaceId: workspace.workspaceId, hash: 'not-a-hash' }),
      signal,
    )
    expect(malformed.result).toMatchObject({
      ok: false,
      error: { code: 'workspace-git-failed', details: { workspaceId: workspace.workspaceId, operation: 'commit hash validation' } },
    })
    const unknown = await api.workspaceGit.commitDiff(
      request({ workspaceId: workspace.workspaceId, hash: '0'.repeat(40), path: 'tracked.txt' }),
      signal,
    )
    expect(unknown.result).toMatchObject({ ok: false, error: { code: 'workspace-git-failed' } })
    const missingWorkspace = await api.workspaceGit.commitFiles(
      request({ workspaceId: 'missing' as WorkspaceId, hash: hash.trim() }),
      signal,
    )
    expect(missingWorkspace.result).toMatchObject({ ok: false, error: { code: 'workspace-not-found' } })
  })
})

describe('workspace.insertBefore', () => {
  it('commits the complete order, streams one order frame, and maps unknown ids', async () => {
    const { api, ctx, root } = await harness()
    const first = expectOk(await api.workspace.create(request({ path: stageDir(root, 'first') }))).workspace
    const second = expectOk(await api.workspace.create(request({ path: stageDir(root, 'second') }))).workspace
    const third = expectOk(await api.workspace.create(request({ path: stageDir(root, 'third') }))).workspace

    const abort = new AbortController()
    const listWorkspaces = vi.spyOn(ctx.workspaceRegistry, 'list')
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    expect(listWorkspaces).toHaveBeenCalledTimes(1)
    const changed = nextHostFrame(stream)
    const reordered = expectOk(await api.workspace.insertBefore(request({
      workspaceId: first.workspaceId,
      beforeWorkspaceId: second.workspaceId,
    })))
    expect(reordered.workspaceIds).toEqual([third.workspaceId, first.workspaceId, second.workspaceId])
    expect(await changed).toMatchObject({
      payload: {
        type: 'host/workspace-order-changed',
        workspaceIds: [third.workspaceId, first.workspaceId, second.workspaceId],
      },
    })
    expect(expectOk(await api.workspace.list(request({}))).items.map(item => item.workspaceId))
      .toEqual(reordered.workspaceIds)

    const missingSource = await api.workspace.insertBefore(request({
      workspaceId: 'missing' as WorkspaceId,
    }))
    expect(missingSource.result).toMatchObject({
      ok: false, error: { code: 'workspace-not-found', details: { workspaceId: 'missing' } },
    })
    const missingAnchor = await api.workspace.insertBefore(request({
      workspaceId: first.workspaceId,
      beforeWorkspaceId: 'missing-anchor' as WorkspaceId,
    }))
    expect(missingAnchor.result).toMatchObject({
      ok: false, error: { code: 'workspace-not-found', details: { workspaceId: 'missing-anchor' } },
    })
    abort.abort()
  })
})

describe('session creation and Workspace membership', () => {
  it('attaches a preallocated idempotent session while cwd-only sessions stay ungrouped', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'project') }))).workspace
    const sessionId = SessionId('session-workspace-preallocated')

    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    expect(expectOk(await api.workspace.list(request({}))).items[0]?.sessionIds).toEqual([sessionId])
    expect(ctx.agents.list().filter(agent => agent.id === sessionId)).toHaveLength(1)

    const ungrouped = SessionId('session-cwd-only')
    expectOk(await api.sessions.create(request({ cwd: workspace.path, sessionId: ungrouped })))
    expect(expectOk(await api.workspace.list(request({}))).items[0]?.sessionIds).toEqual([sessionId])
    expect(expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId)).toContain(ungrouped)

    const conflict = await api.sessions.create(request({ cwd: join(workspace.path, 'other'), sessionId }))
    expect(conflict.result).toMatchObject({
      ok: false,
      error: { code: 'session-conflict', details: { sessionId, existingCwd: workspace.path } },
    })
    const missing = await api.sessions.create(request({
      workspaceId: 'missing-workspace' as WorkspaceId,
      sessionId: SessionId('session-missing-workspace'),
    }))
    expect(missing.result).toMatchObject({ ok: false, error: { code: 'workspace-not-found' } })
  })

  it('retains a published session when attachment fails and repairs it on retry', async () => {
    const { api, ctx, root } = await harness()
    const created = expectOk(await api.workspace.create(request({ path: stageDir(root, 'project') }))).workspace
    const workspace = ctx.workspaceRegistry.list()[0]
    if (workspace === undefined) throw new Error('workspace missing from registry')
    vi.spyOn(workspace, 'attachSession').mockRejectedValueOnce(new Error('simulated write failure'))
    const sessionId = SessionId('session-attach-retry')

    const failed = await api.sessions.create(request({ workspaceId: created.workspaceId, sessionId }))
    expect(failed.result).toMatchObject({
      ok: false,
      error: { code: 'workspace-attach-failed', details: { sessionId, workspaceId: created.workspaceId } },
    })
    expect(ctx.agents.get(sessionId)).toBeDefined()

    expectOk(await api.sessions.create(request({ workspaceId: created.workspaceId, sessionId })))
    expect(expectOk(await api.workspace.list(request({}))).items[0]?.sessionIds).toEqual([sessionId])
  })
})

describe('Host Workspace increments', () => {
  it('keeps subagent sessions out of the ordinary summaries and creation stream', async () => {
    const { api, ctx } = await harness()
    const childId = SessionId('session-subagent-child')

    ctx.sessions.create(childId, {
      meta: {
        cwd: '/tmp',
        parentSession: SessionId('session-parent'),
        origin: 'subagent',
      },
    })

    expect(expectOk(await api.sessions.list(request({}))).items).not.toContainEqual(
      expect.objectContaining({ sessionId: childId }),
    )
  })

  it('streams committed Workspace and Session increments after empty baselines', async () => {
    const { api, root } = await harness()
    expect(expectOk(await api.workspace.list(request({}))).items).toEqual([])
    expect(expectOk(await api.sessions.list(request({}))).items).toEqual([])

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const workspaceIncrement = nextHostFrame(stream)
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'project') }))).workspace
    expect(await workspaceIncrement).toMatchObject({
      payload: { type: 'host/workspace-changed', workspace: { workspaceId: workspace.workspaceId } },
    })

    const sessionId = SessionId('session-streamed-workspace')
    const pending = nextHostFrame(stream)
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    const increments: HostFrame[] = []
    increments.push((await pending).payload)
    while (increments.length < 2) {
      const next = await stream.next()
      if (next.done === true) throw new Error('Host stream ended before both increments')
      increments.push(next.value.payload)
    }
    expect(increments.find(increment => increment.type === 'host/session-added')).toMatchObject({
      // A just-created session has no events: the frame constantly carries blank:true.
      type: 'host/session-added', sessionId, blank: true, cwd: workspace.path,
    })
    const workspaceChanged = increments.find(
      (increment): increment is Extract<HostFrame, { type: 'host/workspace-changed' }> =>
        increment.type === 'host/workspace-changed',
    )
    expect(workspaceChanged?.workspace.sessionIds).toEqual([sessionId])
    abort.abort()
  })

  it('does not publish a Workspace whose registry-order commit fails', async () => {
    const { api, storageDomain, root } = await harness()
    const domain = storageDomain.get('workspace')
    if (domain === undefined) throw new Error('workspace domain is not open')
    vi.spyOn(domain.global, 'set').mockRejectedValueOnce(new Error('simulated registry order failure'))
    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const next = stream.next()

    const failed = await api.workspace.create(request({ path: stageDir(root, 'ghost') }))
    expect(failed.result.ok).toBe(false)
    expect(expectOk(await api.workspace.list(request({}))).items).toEqual([])
    abort.abort()
    expect(await next).toMatchObject({ done: true })
  })

  it('deletes the registration, keeps its session and folder, and streams one removal', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'delete-me') }))).workspace
    const sessionId = SessionId('session-kept-after-workspace-delete')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const removed = nextHostFrame(stream)
    expectOk(await api.workspace.delete(request({ workspaceId: workspace.workspaceId })))
    expect(await removed).toMatchObject({
      payload: { type: 'host/workspace-removed', workspaceId: workspace.workspaceId },
    })
    expect(expectOk(await api.workspace.list(request({}))).items).toEqual([])
    expect(expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId)).toContain(sessionId)
    expect(ctx.agents.get(sessionId)).toBeDefined()
    expect(existsSync(workspace.path)).toBe(true)

    const missing = await api.workspace.delete(request({ workspaceId: workspace.workspaceId }))
    expect(missing.result).toMatchObject({
      ok: false,
      error: { code: 'workspace-not-found', details: { workspaceId: workspace.workspaceId } },
    })

    const reregistered = expectOk(await api.workspace.create(request({ path: workspace.path }))).workspace
    expect(reregistered.workspaceId).not.toBe(workspace.workspaceId)
    expect(reregistered.path).toBe(workspace.path)
    expect(reregistered.sessionIds).toEqual([])
    expect(expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId)).toContain(sessionId)
    abort.abort()
  })

  it('archives a session into the global set, keeps its accounting, and streams the set once', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'archive-home') }))).workspace
    const sessionId = SessionId('session-to-archive')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    expect(expectOk(await api.workspace.list(request({}))).archivedSessionIds).toEqual([])

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const changed = nextHostFrame(stream)
    expect(expectOk(await api.workspace.archiveSession(request({ sessionId }))).archivedSessionIds)
      .toEqual([sessionId])
    expect(await changed).toMatchObject({
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [sessionId] },
    })

    // Accounting stays intact; the idle Agent is closed so the archive is cold.
    const listed = expectOk(await api.workspace.list(request({})))
    expect(listed.archivedSessionIds).toEqual([sessionId])
    expect(listed.items[0]?.sessionIds).toEqual([sessionId])
    expect(ctx.agents.get(sessionId)).toBeUndefined()

    const blocked = await api.sessions.prompt(request({
      sessionId, mode: 'queue', content: [{ type: 'text', text: 'should stay read-only' }],
    }))
    expect(blocked.result).toMatchObject({ ok: false, error: { code: 'agent-busy', details: { reason: 'SESSION_ARCHIVED' } } })

    // The idempotent repeat emits no second frame: the next observed frame is
    // the workspace-changed of a later attach, not another archive snapshot.
    const after = nextHostFrame(stream)
    expect(expectOk(await api.workspace.archiveSession(request({ sessionId }))).archivedSessionIds)
      .toEqual([sessionId])
    const otherSession = SessionId('session-after-archive')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId: otherSession })))
    expect((await after).payload.type).not.toBe('host/archived-sessions-changed')

    const missing = await api.workspace.archiveSession(request({ sessionId: SessionId('session-ghost') }))
    expect(missing.result).toMatchObject({
      ok: false,
      error: { code: 'session-not-found', details: { sessionId: 'session-ghost' } },
    })
    expect(expectOk(await api.workspace.unarchiveSession(request({ sessionId }))).archivedSessionIds).toEqual([])
    abort.abort()
  })

  it('refuses to archive a session with a running Agent', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'active-archive-home') }))).workspace
    const sessionId = SessionId('active-session')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) throw new Error('test session did not publish an Agent')
    ;(agent as unknown as { status: 'idle' | 'running' }).status = 'running'

    const response = await api.workspace.archiveSession(request({ sessionId }))

    expect(response.result).toMatchObject({
      ok: false,
      // The turn-family provider reports the running turn as the activity
      // that keeps the session out of the cold-archive admission.
      error: { code: 'agent-busy', details: { reason: 'SESSION_ACTIVE', activities: [{ kind: 'turn' }] } },
    })
    expect(ctx.agents.get(sessionId)).toBe(agent)
    expect(expectOk(await api.workspace.list(request({}))).archivedSessionIds).toEqual([])
  })

  it('stops the running turn and commits the archive when stopActivity is set', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'stop-archive-home') }))).workspace
    const sessionId = SessionId('session-stopped-on-archive')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) throw new Error('test session did not publish an Agent')
    ;(agent as unknown as { status: 'idle' | 'running' }).status = 'running'
    const cancel = vi.spyOn(agent, 'cancel')

    const response = await api.workspace.archiveSession(request({ sessionId, stopActivity: true }))

    expect(expectOk(response).archivedSessionIds).toEqual([sessionId])
    // The stop rides the same path as the user's own stop action: a
    // user-origin cancellation that preserves the inbox for a later unarchive.
    expect(cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
    // The still-settling Agent is left attached: with stopActivity the
    // archived-agent idle close owns the detach, not a closeIfIdle rollback.
    expect(ctx.agents.get(sessionId)).toBe(agent)
    expect(expectOk(await api.workspace.list(request({}))).archivedSessionIds).toEqual([sessionId])
  })

  it('streams the full pin set once per committed pin change', async () => {
    const { api, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'pin-stream-home') }))).workspace
    const first = SessionId('session-pin-stream-first')
    const second = SessionId('session-pin-stream-second')
    const third = SessionId('session-pin-stream-third')
    for (const sessionId of [first, second, third]) {
      expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    }
    expectOk(await api.workspace.pinSession(request({ sessionId: first })))
    expectOk(await api.workspace.pinSession(request({ sessionId: second })))

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const changed = nextHostFrame(stream)
    expect(expectOk(await api.workspace.pinSession(request({ sessionId: third }))).pinnedSessionIds)
      .toEqual([third, second, first])
    expect(await changed).toMatchObject({
      payload: { type: 'host/pinned-sessions-changed', pinnedSessionIds: [third, second, first] },
    })

    // The idempotent repeat writes nothing: the next observed frame is the
    // unpin's own snapshot, not a repeat echo of the earlier set.
    const after = nextHostFrame(stream)
    expectOk(await api.workspace.pinSession(request({ sessionId: third })))
    expect(expectOk(await api.workspace.unpinSession(request({ sessionId: third }))).pinnedSessionIds)
      .toEqual([second, first])
    expect(await after).toMatchObject({
      payload: { type: 'host/pinned-sessions-changed', pinnedSessionIds: [second, first] },
    })
    abort.abort()
  })
})

describe('agent/pre-step archive gate', () => {
  /** Propose one step for a session's Agent exactly as the loop's driver does. */
  function propose(ctx: Context, session: Session) {
    return ctx.waterfall(
      'agent/pre-step',
      { agent: stubAgent(session), messages: [], turn: 1, step: 1, signal: new AbortController().signal },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )
  }

  it('rejects archived sessions and their subagent lineage, admits forks, and unarchive lifts the gate', async () => {
    const { api, ctx, root } = await harness()
    const archived = ctx.sessions.create(SessionId('session-gate-archived'), { meta: { cwd: root } })
    const middle = ctx.sessions.create(SessionId('session-gate-middle'), {
      meta: { cwd: root, parentSession: archived.id, origin: 'subagent' },
    })
    const child = ctx.sessions.create(SessionId('session-gate-child'), {
      meta: { cwd: root, parentSession: middle.id, origin: 'subagent' },
    })
    const fork = ctx.sessions.create(SessionId('session-gate-fork'), {
      meta: { cwd: root, parentSession: archived.id },
    })
    expectOk(await api.workspace.archiveSession(request({ sessionId: archived.id })))

    expect(await propose(ctx, archived)).toEqual({ kind: 'reject' })
    expect(await propose(ctx, middle)).toEqual({ kind: 'reject' })
    // The gate walks the whole subagent lineage: the grandchild is rejected
    // through its unarchived parent's header chain.
    expect(await propose(ctx, child)).toEqual({ kind: 'reject' })
    // A fork is an independent conversation, not a descendant.
    expect(await propose(ctx, fork)).toEqual({ kind: 'enter', messages: [] })

    expectOk(await api.workspace.unarchiveSession(request({ sessionId: archived.id })))
    expect(await propose(ctx, archived)).toEqual({ kind: 'enter', messages: [] })
    expect(await propose(ctx, child)).toEqual({ kind: 'enter', messages: [] })
  })
})

describe('workspace.pinSession / workspace.unpinSession', () => {
  it('prepends pins, keeps repeats stable, and mirrors the set through workspace.list', async () => {
    const { api, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'pin-home') }))).workspace
    const first = SessionId('session-pin-first')
    const second = SessionId('session-pin-second')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId: first })))
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId: second })))
    expect(expectOk(await api.workspace.list(request({}))).pinnedSessionIds).toEqual([])

    expect(expectOk(await api.workspace.pinSession(request({ sessionId: first }))).pinnedSessionIds)
      .toEqual([first])
    expect(expectOk(await api.workspace.pinSession(request({ sessionId: second }))).pinnedSessionIds)
      .toEqual([second, first])
    // An already pinned id resolves without reordering the set.
    expect(expectOk(await api.workspace.pinSession(request({ sessionId: first }))).pinnedSessionIds)
      .toEqual([second, first])
    expect(expectOk(await api.workspace.list(request({}))).pinnedSessionIds).toEqual([second, first])

    expect(expectOk(await api.workspace.unpinSession(request({ sessionId: second }))).pinnedSessionIds)
      .toEqual([first])
    expect(expectOk(await api.workspace.unpinSession(request({ sessionId: first }))).pinnedSessionIds)
      .toEqual([])
  })

  it('refuses to pin an archived session and reports unknown ids', async () => {
    const { api, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'pin-refusal-home') }))).workspace
    const sessionId = SessionId('session-archived-pin-refused')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    expectOk(await api.workspace.pinSession(request({ sessionId })))
    // Archiving and pinning are mutually exclusive: the archive drops the pin.
    expectOk(await api.workspace.archiveSession(request({ sessionId })))
    expect(expectOk(await api.workspace.list(request({}))).pinnedSessionIds).toEqual([])

    const pinned = await api.workspace.pinSession(request({ sessionId }))
    expect(pinned.result).toMatchObject({
      ok: false,
      error: { code: 'agent-busy', details: { reason: 'SESSION_ARCHIVED' } },
    })

    const unknown = await api.workspace.pinSession(request({ sessionId: SessionId('session-ghost-pin') }))
    expect(unknown.result).toMatchObject({
      ok: false,
      error: { code: 'session-not-found', details: { sessionId: 'session-ghost-pin' } },
    })
  })
})

describe('workspace.archiveAllSessions', () => {
  it('archives every unarchived member in one write, drops their pins, closes the idle Agents, and streams the set once', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'archive-all-home') }))).workspace
    const first = SessionId('session-archive-all-first')
    const second = SessionId('session-archive-all-second')
    const earlier = SessionId('session-archive-all-earlier')
    for (const sessionId of [first, second, earlier]) {
      expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    }
    expectOk(await api.workspace.pinSession(request({ sessionId: first })))
    expectOk(await api.workspace.archiveSession(request({ sessionId: earlier })))

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const changed = nextHostFrame(stream)

    // Workspace order is newest member first; the already archived member is
    // not archived again and the pinned member loses its pin.
    expect(expectOk(await api.workspace.archiveAllSessions(request({ workspaceId: workspace.workspaceId }))))
      .toEqual({ archivedSessionIds: [earlier, second, first], newlyArchivedSessionIds: [second, first] })
    expect(await changed).toMatchObject({
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [earlier, second, first] },
    })

    const listed = expectOk(await api.workspace.list(request({})))
    expect(listed.archivedSessionIds).toEqual([earlier, second, first])
    expect(listed.pinnedSessionIds).toEqual([])
    // Accounting stays intact; the idle Agents are closed so the archive is cold.
    expect(listed.items[0]?.sessionIds).toEqual([earlier, second, first])
    expect(ctx.agents.get(first)).toBeUndefined()
    expect(ctx.agents.get(second)).toBeUndefined()

    // Every member is archived: the repeat archives nothing.
    expect(expectOk(await api.workspace.archiveAllSessions(request({ workspaceId: workspace.workspaceId }))))
      .toEqual({ archivedSessionIds: [earlier, second, first], newlyArchivedSessionIds: [] })

    const missing = await api.workspace.archiveAllSessions(request({ workspaceId: 'workspace-ghost' as WorkspaceId }))
    expect(missing.result).toMatchObject({
      ok: false,
      error: { code: 'workspace-not-found', details: { workspaceId: 'workspace-ghost' } },
    })
    abort.abort()
  })

  it('refuses without writing while any member runs, naming every active member', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'archive-all-active') }))).workspace
    const quiet = SessionId('session-archive-all-quiet')
    const busy = SessionId('session-archive-all-busy')
    for (const sessionId of [quiet, busy]) {
      expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    }
    const agent = ctx.agents.get(busy)
    if (agent === undefined) throw new Error('test session did not publish an Agent')
    ;(agent as unknown as { status: 'idle' | 'running' }).status = 'running'

    const response = await api.workspace.archiveAllSessions(request({ workspaceId: workspace.workspaceId }))

    // The turn-family provider reports the running turn as the activity that
    // keeps the whole Workspace out of the archive; the quiet member is not named.
    expect(response.result).toMatchObject({
      ok: false,
      error: {
        code: 'workspace/sessions-active',
        details: { workspaceId: workspace.workspaceId, sessions: [{ sessionId: busy, activity: [{ kind: 'turn' }] }] },
      },
    })
    const listed = expectOk(await api.workspace.list(request({})))
    expect(listed.archivedSessionIds).toEqual([])
    expect(listed.items[0]?.sessionIds).toEqual([busy, quiet])
    expect(ctx.agents.get(quiet)).toBeDefined()
  })

  it('reports a storage failure without archiving anything', async () => {
    const { api, ctx, storageDomain, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'archive-all-storage') }))).workspace
    const sessionId = SessionId('session-archive-all-storage')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    const domain = storageDomain.get('workspace')
    if (domain === undefined) throw new Error('workspace domain is not open')
    vi.spyOn(domain.global, 'set').mockRejectedValueOnce(new Error('simulated archive set failure'))

    const failed = await api.workspace.archiveAllSessions(request({ workspaceId: workspace.workspaceId }))

    expect(failed.result).toMatchObject({
      ok: false,
      error: {
        code: 'internal',
        message: `failed to archive the sessions of workspace "${workspace.workspaceId}": Error: simulated archive set failure`,
      },
    })

    expect(ctx.workspaceRegistry.archivedSessionIds).toEqual([])
  })
})
