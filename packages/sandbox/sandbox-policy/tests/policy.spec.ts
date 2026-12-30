/**
 * Tests for the sandbox-policy home: the deployment default (mode +
 * workspaceRoot) the service exposes, and the per-session `sandbox/mode`
 * override kit (fold + write path) every enforcing capability reads.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import SandboxPolicyService, { SANDBOX_MODES, effectiveSandboxMode, setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt, { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'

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

async function mounted(config: {
  mode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  workspaceRoot?: string
  additionalWritableRoots?: string[]
} = {}) {
  const ctx = new Context()
  await ctx.plugin(SandboxPolicyService, config)
  return ctx
}

function session(id: string, cwd?: string): Session {
  const sessionId = SessionId(id)
  return Session.create(sessionId, undefined, {
    version: 0,
    id: sessionId,
    createdAt: 0,
    ...cwd === undefined ? {} : { cwd },
  })
}

function agentFor(activeSession: Session): Agent {
  return { session: activeSession } as unknown as Agent
}

async function policyContext(ctx: Context, activeSession: Session): Promise<string | undefined> {
  return (await ctx.systemPrompt.assemble({ agent: agentFor(activeSession) }))
    .contexts.find(context => context.name === 'sandbox:policy')?.text
}

describe('SandboxPolicyService', () => {
  it('caps every local resolution, including explicit overrides, for the lifetime of a restriction', async () => {
    const ctx = await mounted({ mode: 'danger-full-access' })
    const target = session('restricted')
    const first = ctx.sandboxPolicy.limitWrites()
    const second = ctx.sandboxPolicy.limitWrites()
    expect(ctx.sandboxPolicy.resolve().mode).toBe('workspace-write')
    setSandboxMode(target, 'read-only')
    expect(ctx.sandboxPolicy.resolve({ session: target }).mode).toBe('read-only')
    first()
    expect(ctx.sandboxPolicy.resolve({ mode: 'danger-full-access' }).mode).toBe('workspace-write')
    second()
    expect(ctx.sandboxPolicy.resolve().mode).toBe('danger-full-access')
    await ctx.fiber.dispose()
  })

  it('narrows every resolution to the strictest active limit, including explicit overrides', async () => {
    const ctx = await mounted({ mode: 'danger-full-access' })
    const target = session('restricted')
    const readOnly = ctx.sandboxPolicy.limitMode('read-only')
    const writes = ctx.sandboxPolicy.limitMode('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ mode: 'danger-full-access' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: target }).mode).toBe('read-only')
    readOnly()
    expect(ctx.sandboxPolicy.resolve({ mode: 'danger-full-access' }).mode).toBe('workspace-write')
    setSandboxMode(target, 'read-only')
    expect(ctx.sandboxPolicy.resolve({ session: target }).mode).toBe('read-only')
    writes()
    expect(ctx.sandboxPolicy.resolve({ session: target }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ mode: 'danger-full-access' }).mode).toBe('danger-full-access')
    await ctx.fiber.dispose()
  })

  it('resolves nested calls under an enclosing execution\'s registered mode until that execution releases it', async () => {
    const ctx = await mounted({ mode: 'read-only' })
    const target = session('escalated', '/projects/escalated')
    const other = session('other', '/projects/other')
    const token = Symbol('run_code')
    expect(ctx.sandboxPolicy.resolve({ session: target, parent: token }).mode).toBe('read-only')
    const release = ctx.sandboxPolicy.registerExecutionMode(token, 'danger-full-access')
    expect(ctx.sandboxPolicy.resolve({ session: target, parent: token })).toEqual({
      mode: 'danger-full-access',
      workspaceRoot: resolve('/projects/escalated'),
      sessionId: 'escalated',
    })
    // The grant follows the token only: another session's call under the same
    // token keeps its own root, a call without the token keeps the session mode,
    // and an explicit approved mode still outranks the enclosing execution.
    expect(ctx.sandboxPolicy.resolve({ session: other, parent: token }).workspaceRoot).toBe(resolve('/projects/other'))
    expect(ctx.sandboxPolicy.resolve({ session: target }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: target, parent: token, mode: 'workspace-write' }).mode).toBe('workspace-write')
    release()
    expect(ctx.sandboxPolicy.resolve({ session: target, parent: token }).mode).toBe('read-only')
    await ctx.fiber.dispose()
  })

  it('caps an enclosing execution mode at the active instance limit', async () => {
    const ctx = await mounted({ mode: 'read-only' })
    const target = session('escalated', '/projects/escalated')
    setSandboxMode(target, 'workspace-write')
    const token = Symbol('run_code')
    ctx.sandboxPolicy.registerExecutionMode(token, 'danger-full-access')
    const writes = ctx.sandboxPolicy.limitWrites()
    expect(ctx.sandboxPolicy.resolve({ session: target, parent: token }).mode).toBe('workspace-write')
    writes()
    expect(ctx.sandboxPolicy.resolve({ session: target, parent: token }).mode).toBe('danger-full-access')
    await ctx.fiber.dispose()
  })

  it('defaults to read-only under the process cwd', async () => {
    const ctx = await mounted()
    expect(ctx.sandboxPolicy.defaultMode).toBe('read-only')
    expect(ctx.sandboxPolicy.workspaceRoot).toBe(resolve(process.cwd()))
  })

  it('carries a configured mode and resolves the workspace root absolute', async () => {
    const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/ws/../ws/./sub' })
    expect(ctx.sandboxPolicy.defaultMode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.workspaceRoot).toBe(resolve('/ws/../ws/./sub'))
  })

  it('freezes configured additional writable roots as a deduplicated copy and rejects relative spellings', async () => {
    const ctx = await mounted({ additionalWritableRoots: ['/extra/a', '/extra/b', '/extra/a'] })
    const policy = ctx.sandboxPolicy.resolve({})
    expect(policy.additionalWritableRoots).toEqual(['/extra/a', '/extra/b'])
    expect(Object.isFrozen(policy.additionalWritableRoots)).toBe(true)

    const rejecting = new Context()
    await expect(rejecting.plugin(SandboxPolicyService, { additionalWritableRoots: ['relative/root'] })).rejects.toThrow(
      'additionalWritableRoots entries must be absolute execution-world paths',
    )
    await rejecting.fiber.dispose()
  })

  it('resolves the deployment policy for an agentless call', async () => {
    const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/fallback' })
    expect(ctx.sandboxPolicy.resolve()).toEqual({
      mode: 'workspace-write',
      workspaceRoot: resolve('/fallback'),
    })
  })

  it('resolves each session mode and cwd together without changing the fallback', async () => {
    const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/fallback' })
    const first = session('sess-first', '/projects/first')
    const second = session('sess-second', '/projects/second')
    setSandboxMode(second, 'read-only')

    expect(ctx.sandboxPolicy.resolve({ session: first })).toEqual({
      mode: 'workspace-write',
      workspaceRoot: resolve('/projects/first'),
      sessionId: 'sess-first',
    })
    expect(ctx.sandboxPolicy.resolve({ session: second })).toEqual({
      mode: 'read-only',
      workspaceRoot: resolve('/projects/second'),
      sessionId: 'sess-second',
    })
    expect(ctx.sandboxPolicy.overrideOf(first)).toBeUndefined()
    expect(ctx.sandboxPolicy.overrideOf(second)).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve()).toEqual({
      mode: 'workspace-write',
      workspaceRoot: resolve('/fallback'),
    })
  })

  it('resolves a windowed session from its one stored switch, then from the resident log', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: '/fallback' })
    const original = session('sess-resume-source', '/projects/current')
    setSandboxMode(original, 'workspace-write')
    original.append('turn/start', { turn: 1 })
    original.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    // A resume keeps only the end of the last completed turn in memory.
    const boundary = original.turnBoundaryState() as SessionTurnBoundary
    const id = SessionId('sess-resume-window')
    const stored = new Set<number>()
    const resumed = Session.fromRestore(id, [], { ...structuredClone(original.header), id }, {
      firstSeq: boundary.baseSeq,
      eventAt: (seq) => {
        stored.add(seq)
        return original.eventAt(seq)
      },
    }, boundary.surface, undefined, boundary)

    expect(ctx.sandboxPolicy.overrideOf(resumed)).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: resumed })).toEqual({
      mode: 'workspace-write',
      workspaceRoot: resolve('/projects/current'),
      sessionId: 'sess-resume-window',
    })
    expect(await policyContext(ctx, resumed)).toContain('workspace-write')
    expect([...stored]).toEqual([0])

    setSandboxMode(resumed, 'danger-full-access')
    expect(ctx.sandboxPolicy.overrideOf(resumed)).toBe('danger-full-access')
    expect([...stored]).toEqual([0])
  })

  it.skipIf(process.platform === 'win32')('resolves a symlink-sensitive session cwd with POSIX component semantics', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-policy-cwd-'))
    try {
      const lexical = join(root, 'lexical')
      const physical = join(root, 'physical')
      const child = join(physical, 'child')
      mkdirSync(lexical)
      mkdirSync(child, { recursive: true })
      const link = join(lexical, 'link')
      symlinkSync(child, link, 'dir')
      const cwd = `${link}${sep}..`
      const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/fallback' })

      expect(ctx.sandboxPolicy.resolve({ session: session('sess-symlink-parent', cwd) })).toEqual({
        mode: 'workspace-write',
        workspaceRoot: realpathSync.native(physical),
        sessionId: 'sess-symlink-parent',
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('lets an approved mode outrank the session mode while retaining its root', async () => {
    const ctx = await mounted({ workspaceRoot: '/fallback' })
    const active = session('sess-approved', '/projects/approved')
    setSandboxMode(active, 'read-only')
    expect(ctx.sandboxPolicy.resolve({ session: active, mode: 'danger-full-access' })).toEqual({
      mode: 'danger-full-access',
      workspaceRoot: resolve('/projects/approved'),
      sessionId: 'sess-approved',
    })
  })

  it('uses the configured root when a session has no cwd', async () => {
    const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/fallback' })
    expect(ctx.sandboxPolicy.resolve({ session: session('sess-no-cwd') }).workspaceRoot).toBe(resolve('/fallback'))
  })

  it('moves the workspace-write root with the session\'s logged effective directory', async () => {
    const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/fallback' })
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(LocalFileSystem)
    await ctx.plugin(WorkingDirectoryService)
    const home = mkdtempSync(join(tmpdir(), 'policy-effective-'))
    const moved = mkdtempSync(join(tmpdir(), 'policy-effective-'))
    try {
      const active = session('sess-mobile', home)
      const rootOf = (): string => ctx.sandboxPolicy.resolve({ session: active }).workspaceRoot
      expect(rootOf()).toBe(resolve(realpathSync.native(home)))
      // A logged change moves the root; the header keeps the original project.
      ctx.emit('session/event', active, active.append('working-directory/change', { cwd: moved }))
      expect(rootOf()).toBe(resolve(realpathSync.native(moved)))
      expect(active.header.cwd).toBe(home)
      // A cwd-less session still falls to the configured root, never to the
      // working-directory service's own deployment default.
      expect(ctx.sandboxPolicy.resolve({ session: session('sess-no-cwd') }).workspaceRoot).toBe(resolve('/fallback'))
    } finally {
      rmSync(home, { recursive: true, force: true })
      rmSync(moved, { recursive: true, force: true })
      await ctx.fiber.dispose()
    }
  })

  it('refuses the host root fallback in a remote execution world', async () => {
    const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/fallback' })
    await ctx.plugin(RemoteWorldRuntime)
    // No host directory names a workspace in the remote world, so a call
    // without a session cwd must fail instead of confining the wrong root.
    expect(() => ctx.sandboxPolicy.resolve()).toThrow('remote execution world')
    expect(() => ctx.sandboxPolicy.resolve({ session: session('sess-no-cwd') })).toThrow('remote execution world')
    expect(ctx.sandboxPolicy.resolve({ session: session('sess-machine', '/machine/work') })).toMatchObject({
      mode: 'workspace-write',
      workspaceRoot: resolve('/machine/work'),
    })
    await ctx.fiber.dispose()
  })


  it('rejects a mode outside the closed vocabulary at load', async () => {
    const ctx = new Context()
    // schemastery rejects the union violation when the plugin loads.
    await expect(ctx.plugin(SandboxPolicyService, { mode: 'yolo' as never })).rejects.toThrow()
  })

  it('disposes the service and context contribution from a child fiber (HMR safety)', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    const fiber = await ctx.plugin(SandboxPolicyService, {})
    expect(ctx.sandboxPolicy).toBeDefined()
    expect(await policyContext(ctx, session('sess-hmr'))).toContain('read-only')
    await fiber.dispose()
    expect(ctx.get('sandboxPolicy')).toBeUndefined()
    expect((await ctx.systemPrompt.assemble()).contexts.find(context => context.name === 'sandbox:policy')).toBeUndefined()
  })
})

describe('sandbox:policy request context', () => {
  async function promptMounted(config: { mode?: 'read-only' | 'workspace-write' | 'danger-full-access'; workspaceRoot?: string } = {}): Promise<Context> {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SandboxPolicyService, config)
    return ctx
  }

  it.each(['read-only', 'workspace-write', 'danger-full-access'] as const)('renders the exact %s policy without a capability inventory', async (mode) => {
    const ctx = await promptMounted({ mode, workspaceRoot: '/fallback' })
    const workspaceRoot = resolve('/projects/current')
    const expected = {
      'read-only': 'Current DSH file policy: read-only. Any available operation enforced by the DSH file sandbox cannot modify files in the standing mode. Do not refuse a required modification from this policy alone: try an available tool normally and follow any denial and escalation guidance it returns.',
      'workspace-write': `Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: ${JSON.stringify(workspaceRoot)}. Some platform temporary areas may also be writable.`,
      'danger-full-access': 'Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.',
    } as const

    expect(await policyContext(ctx, session(`sess-${mode}`, '/projects/../projects/current'))).toBe(expected[mode])
  })

  it('keeps the complete rendered prompt byte-stable across TMPDIR changes', async () => {
    const ctx = await promptMounted({ mode: 'workspace-write' })
    const active = session('sess-tmpdir-stability', '/projects/current')
    const previous = process.env.TMPDIR
    try {
      process.env.TMPDIR = '/tmp/first-host-temp'
      const firstAssembly = await ctx.systemPrompt.assemble({ agent: agentFor(active) })
      const firstPrompt = renderPrompt(firstAssembly)
      const firstContext = renderContextSnapshot(firstAssembly)
      process.env.TMPDIR = '/tmp/second-host-temp'
      const secondAssembly = await ctx.systemPrompt.assemble({ agent: agentFor(active) })
      expect(renderPrompt(secondAssembly)).toBe(firstPrompt)
      expect(renderContextSnapshot(secondAssembly)).toBe(firstContext)
      expect(firstContext).not.toContain('host-temp')
    } finally {
      if (previous === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous
    }
  })

  it('reflects the latest durable switch on the next assembly and stays byte-stable otherwise', async () => {
    const ctx = await promptMounted()
    const active = session('sess-switch', '/projects/current')
    const first = await policyContext(ctx, active)
    expect(await policyContext(ctx, active)).toBe(first)

    setSandboxMode(active, 'danger-full-access')
    const danger = await policyContext(ctx, active)
    expect(danger).toBe('Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.')
    expect(await policyContext(ctx, active)).toBe(danger)

    setSandboxMode(active, 'workspace-write')
    expect(await policyContext(ctx, active)).toBe(`Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: ${JSON.stringify(resolve('/projects/current'))}. Some platform temporary areas may also be writable.`)
  })

  it('reconstructs resumed policy from the session log and omits diagnostics without an agent', async () => {
    const active = session('sess-resume', '/projects/current')
    setSandboxMode(active, 'workspace-write')
    const resumed = Session.create(active.id, active.events, active.header)
    const ctx = await promptMounted({ mode: 'read-only' })

    expect(await policyContext(ctx, resumed)).toContain('workspace-write')
    expect((await ctx.systemPrompt.assemble()).contexts.find(context => context.name === 'sandbox:policy')?.text).toBe('')
  })
})

describe('the sandbox/mode session kit', () => {
  it('SANDBOX_MODES lists every mode for advertisement and validation', () => {
    expect(SANDBOX_MODES).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
  })

  it('effectiveSandboxMode folds to the last switch, or undefined without one', () => {
    const session = Session.create(SessionId('sess-fold'))
    expect(effectiveSandboxMode(session.events)).toBeUndefined()
    setSandboxMode(session, 'workspace-write')
    setSandboxMode(session, 'read-only')
    expect(effectiveSandboxMode(session.events)).toBe('read-only')
  })

  it('setSandboxMode appends exactly one sandbox/mode event per switch', () => {
    const session = Session.create(SessionId('sess-write'))
    setSandboxMode(session, 'danger-full-access')
    const modeEvents = session.events.filter(e => e.type === 'sandbox/mode')
    expect(modeEvents).toHaveLength(1)
    expect(modeEvents[0]?.data).toEqual({ mode: 'danger-full-access' })
  })
})

describe('session writable-root registrations', () => {
  it('isolates live Sessions, preserves configured roots, and detaches resolved policies', async ({ onTestFinished }) => {
    const ctx = await mounted({ mode: 'workspace-write', additionalWritableRoots: ['/shared'] })
    onTestFinished(() => ctx.fiber.dispose())
    const first = session('first', '/workspace')
    const second = session('second', '/workspace')
    const before = ctx.sandboxPolicy.resolve({ session: first })
    const remove = ctx.sandboxPolicy.registerWritableRoot(first, '/memory')
    const granted = ctx.sandboxPolicy.resolve({ session: first })

    expect(granted.additionalWritableRoots).toEqual(['/shared', '/memory'])
    expect(Object.isFrozen(granted.additionalWritableRoots)).toBe(true)
    expect(before.additionalWritableRoots).toEqual(['/shared'])
    expect(ctx.sandboxPolicy.resolve({ session: second }).additionalWritableRoots).toEqual(['/shared'])
    expect(ctx.sandboxPolicy.resolve().additionalWritableRoots).toEqual(['/shared'])
    const resumed = Session.create(first.id, first.events, first.header)
    expect(ctx.sandboxPolicy.resolve({ session: resumed }).additionalWritableRoots).toEqual(['/shared'])

    remove()
    expect(ctx.sandboxPolicy.resolve({ session: first }).additionalWritableRoots).toEqual(['/shared'])
    expect(granted.additionalWritableRoots).toEqual(['/shared', '/memory'])
  })

  it('keeps duplicate grants independently owned across plugin unload and explicit disposal', async ({ onTestFinished }) => {
    const ctx = await mounted({ mode: 'workspace-write', additionalWritableRoots: ['/shared'] })
    onTestFinished(() => ctx.fiber.dispose())
    const active = session('duplicates')
    const fiber = await ctx.plugin({
      inject: ['sandboxPolicy'],
      apply(scope: Context) {
        scope.sandboxPolicy.registerWritableRoot(active, '/memory')
        scope.sandboxPolicy.registerWritableRoot(active, '/plugin-only')
        scope.sandboxPolicy.registerWritableRoot(active, '/shared')
      },
    })
    const remove = ctx.sandboxPolicy.registerWritableRoot(active, '/memory')
    expect(ctx.sandboxPolicy.resolve({ session: active }).additionalWritableRoots).toEqual(['/shared', '/memory', '/plugin-only'])
    await fiber.dispose()
    expect(ctx.sandboxPolicy.resolve({ session: active }).additionalWritableRoots).toEqual(['/shared', '/memory'])
    remove()
    const replacement = ctx.sandboxPolicy.registerWritableRoot(active, '/replacement')
    remove()
    expect(ctx.sandboxPolicy.resolve({ session: active }).additionalWritableRoots).toEqual(['/shared', '/replacement'])
    replacement()
    expect(ctx.sandboxPolicy.resolve({ session: active }).additionalWritableRoots).toEqual(['/shared'])
  })

  it.each(['relative/memory', '/memory\0invalid'])('rejects an invalid directory without installing a grant: %j', async (directory) => {
    const ctx = await mounted()
    try {
      const active = session('invalid')
      expect(() => ctx.sandboxPolicy.registerWritableRoot(active, directory)).toThrow('absolute execution-world paths')
      expect(ctx.sandboxPolicy.resolve({ session: active }).additionalWritableRoots).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('updates request context without changing read-only policy or the stable prompt', async ({ onTestFinished }) => {
    const ctx = await mounted({ mode: 'workspace-write' })
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    const active = session('context', '/workspace')
    const before = await ctx.systemPrompt.assemble({ agent: agentFor(active) })
    const remove = ctx.sandboxPolicy.registerWritableRoot(active, '/memory')
    const after = await ctx.systemPrompt.assemble({ agent: agentFor(active) })
    expect(renderPrompt(after)).toBe(renderPrompt(before))
    expect(renderContextSnapshot(after)).toContain('Additional writable directories: ["/memory"]')
    setSandboxMode(active, 'read-only')
    expect(ctx.sandboxPolicy.resolve({ session: active }).mode).toBe('read-only')
    expect(await policyContext(ctx, active)).not.toContain('/memory')
    setSandboxMode(active, 'workspace-write')
    remove()
    expect(ctx.sandboxPolicy.resolve({ session: active }).additionalWritableRoots).toBeUndefined()
    expect(await policyContext(ctx, active)).not.toContain('/memory')
  })
})
