/** When a Session's policy gains and loses the Git directory of the worktree it was opened in. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import * as sandboxPolicyGit from '../src/index.ts'
import { agentIn, announced, cleanup, compose, extraRoots, git, scratch, settled, worktree } from './harness.ts'

afterEach(cleanup)
afterEach(() => { vi.restoreAllMocks() })

/** A promise with its resolver, for holding one filesystem read open. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void
  const promise = new Promise<void>((resolve) => { open = resolve })
  return { promise, open }
}

/** Hold the next `lstat` of the filesystem until `released`, then let it `settle`; `signal` is the one it was called with. */
function holdNextLstat(ctx: Context, settle: 'read' | 'fail'): { entered: Promise<void>; release: () => void; signal: () => AbortSignal | undefined } {
  const entered = gate()
  const released = gate()
  let seen: AbortSignal | undefined
  const original = ctx.fs.lstat.bind(ctx.fs)
  vi.spyOn(ctx.fs, 'lstat').mockImplementationOnce(async (...args) => {
    seen = args[2]
    entered.open()
    await released.promise
    if (settle === 'fail') throw new Error('read interrupted')
    return original(...args)
  })
  return { entered: entered.promise, release: released.open, signal: () => seen }
}

/** One event-loop turn, for asserting that something has not settled meanwhile. */
const turned = (): Promise<void> => new Promise<void>((resolve) => { setImmediate(resolve) })

async function mounted(
  additionalWritableRoots: (base: string, repo: string) => readonly string[] = () => [],
): Promise<{ ctx: Context; base: string; repo: string; linked: string }> {
  const { base, repo } = await scratch()
  const linked = await worktree(repo, base, 'linked')
  const ctx = await compose(base, additionalWritableRoots(base, repo))
  await ctx.plugin(sandboxPolicyGit)
  return { ctx, base, repo, linked }
}

describe('a Session opened in a linked worktree', () => {
  it('may write the repository Git directory, which other Sessions and agentless calls may not', async () => {
    const { ctx, repo, linked } = await mounted()
    const register = vi.spyOn(ctx.sandboxPolicy, 'registerWritableRoot')
    const { agent } = await announced(ctx, linked, 'in-worktree')
    const main = await announced(ctx, repo, 'in-main')

    expect(ctx.sandboxPolicy.resolve({ session: agent.session })).toEqual({
      mode: 'workspace-write', workspaceRoot: linked, additionalWritableRoots: [join(repo, '.git')], sessionId: agent.session.id,
    })
    expect(register).toHaveBeenCalledExactlyOnceWith(agent.session, join(repo, '.git'))
    expect(extraRoots(ctx, main.agent)).toBeUndefined()
    expect(ctx.sandboxPolicy.resolve().additionalWritableRoots).toBeUndefined()
  })

  it('loses the grant when its Agent is disposed, and a later Agent in the worktree is granted again', async () => {
    const { ctx, repo, linked } = await mounted()
    const register = vi.spyOn(ctx.sandboxPolicy, 'registerWritableRoot')
    const first = await announced(ctx, linked, 'first')
    expect(extraRoots(ctx, first.agent)).toEqual([join(repo, '.git')])

    first.dispose()
    expect(extraRoots(ctx, first.agent)).toBeUndefined()

    const second = await announced(ctx, linked, 'second')
    expect(extraRoots(ctx, second.agent)).toEqual([join(repo, '.git')])
    expect(register).toHaveBeenCalledTimes(2)
  })

  it('gets no grant from a read that finishes after its Agent was disposed', async () => {
    const { ctx, linked } = await mounted()
    const register = vi.spyOn(ctx.sandboxPolicy, 'registerWritableRoot')
    const { agent, register: announce } = agentIn(ctx, linked, 'disposed-during-read')
    const held = holdNextLstat(ctx, 'read')
    const registration = announce()
    await held.entered

    registration()
    held.release()
    await settled()

    expect(register).not.toHaveBeenCalled()
    expect(extraRoots(ctx, agent)).toBeUndefined()
  })
})

describe('directories that grant nothing', () => {
  it('grant nothing to the main checkout, a subdirectory of a worktree, and a Session without a directory', async () => {
    const { ctx, repo, linked } = await mounted()
    await mkdir(join(linked, 'src'))
    const register = vi.spyOn(ctx.sandboxPolicy, 'registerWritableRoot')

    const main = await announced(ctx, repo, 'in-main')
    const sub = await announced(ctx, join(linked, 'src'), 'in-subdirectory')
    const nowhere = await announced(ctx, undefined, 'without-directory')

    expect(register).not.toHaveBeenCalled()
    for (const { agent } of [main, sub, nowhere]) expect(extraRoots(ctx, agent)).toBeUndefined()
  })
})

describe('a Git directory whose layout cannot be read', () => {
  it('is not granted while the layout cannot be read, with one warning naming the directory', async () => {
    const { ctx, linked } = await mounted()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    vi.spyOn(ctx.fs, 'readBytes').mockRejectedValue(new Error('unreadable'))

    const { agent } = await announced(ctx, linked, 'unreadable')

    expect(extraRoots(ctx, agent)).toBeUndefined()
    expect(warn.mock.calls).toEqual([[
      `sandbox-policy-git: could not read the Git layout of ${JSON.stringify(linked)}; its Git directory is not writable: Error: unreadable`,
    ]])
  })

  it('is not granted through a pointer file above the byte cap, which is reported once', async () => {
    const { ctx, linked } = await mounted()
    await writeFile(join(linked, '.git'), 'x'.repeat(8193))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})

    const { agent } = await announced(ctx, linked, 'oversized')

    expect(extraRoots(ctx, agent)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toMatch(/could not read the Git layout of .* exceeds the 8192-byte limit/)
  })
})

describe('pointer files the Session can already write', () => {
  it('leaves a configured grant of the worktree\'s administration directory as narrow as configured', async () => {
    const { ctx, repo, linked } = await mounted((_base, granted) => [join(granted, '.git', 'worktrees', 'linked')])
    const register = vi.spyOn(ctx.sandboxPolicy, 'registerWritableRoot')

    const { agent } = await announced(ctx, linked, 'narrow')

    expect(extraRoots(ctx, agent)).toEqual([join(repo, '.git', 'worktrees', 'linked')])
    expect(register).not.toHaveBeenCalled()
  })

  it('registers nothing beside a configured grant that already covers the Git directory', async () => {
    const { ctx, repo, linked } = await mounted((_base, granted) => [join(granted, '.git')])
    const register = vi.spyOn(ctx.sandboxPolicy, 'registerWritableRoot')

    const { agent } = await announced(ctx, linked, 'covered')

    expect(extraRoots(ctx, agent)).toEqual([join(repo, '.git')])
    expect(register).not.toHaveBeenCalled()
  })

  it('grants beside configured directories that are missing or lie elsewhere', async () => {
    const { ctx, base, repo, linked } = await mounted(scratchBase => [join(scratchBase, 'missing'), join(scratchBase, 'elsewhere')])
    await mkdir(join(base, 'elsewhere'))

    const { agent } = await announced(ctx, linked, 'unrelated')

    expect(extraRoots(ctx, agent)).toEqual([join(base, 'missing'), join(base, 'elsewhere'), join(repo, '.git')])
  })

  it('does not widen a directory the Session already writes: pointer files inside it cannot vouch for its parent', async () => {
    const { base, repo } = await scratch()
    const bare = join(base, 'srv', 'worktrees', 'repo.git')
    await mkdir(join(base, 'srv', 'worktrees'), { recursive: true })
    await git(base, 'clone', '-q', '--bare', repo, bare)
    const linked = join(base, 'from-bare')
    await git(bare, 'worktree', 'add', '-q', '-b', 'from-bare', linked)
    // The pointer files below lie inside the granted directory. <base>/srv also gets a Git directory's
    // entries, so only the origin of the pointer files can refuse it.
    await writeFile(join(linked, '.git'), `gitdir: ${bare}\n`)
    await writeFile(join(bare, 'commondir'), '../..\n')
    await writeFile(join(bare, 'gitdir'), `${join(linked, '.git')}\n`)
    await writeFile(join(base, 'srv', 'HEAD'), await readFile(join(bare, 'HEAD')))
    await mkdir(join(base, 'srv', 'objects'))
    await mkdir(join(base, 'srv', 'refs'))
    const ctx = await compose(base, [bare])
    await ctx.plugin(sandboxPolicyGit)
    const register = vi.spyOn(ctx.sandboxPolicy, 'registerWritableRoot')

    const { agent } = await announced(ctx, linked, 'bare')

    expect(extraRoots(ctx, agent)).toEqual([bare])
    expect(register).not.toHaveBeenCalled()
  })

  it('keeps the grant it gave a Session at a later read of the same directory, and ends it once a later read names none', async () => {
    const { ctx, repo, linked } = await mounted()
    const register = vi.spyOn(ctx.sandboxPolicy, 'registerWritableRoot')
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const { agent } = await announced(ctx, linked, 'read-twice')
    expect(extraRoots(ctx, agent)).toEqual([join(repo, '.git')])

    // The registry pairs each creation with a disposal, so later reads of one live Session are driven directly.
    ctx.emit('agent/created', { agent })
    await settled()
    expect(register).toHaveBeenCalledTimes(1)
    expect(extraRoots(ctx, agent)).toEqual([join(repo, '.git')])

    await writeFile(join(linked, '.git'), 'gitdir: nowhere\n')
    ctx.emit('agent/created', { agent })
    await settled()

    expect(extraRoots(ctx, agent)).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('plugin lifetime', () => {
  it('removes every grant when the plugin is unloaded', async () => {
    const { base, repo } = await scratch()
    const linked = await worktree(repo, base, 'linked')
    const ctx = await compose(base)
    const fiber = ctx.plugin(sandboxPolicyGit)
    await fiber
    const { agent } = await announced(ctx, linked, 'unloaded')
    expect(extraRoots(ctx, agent)).toEqual([join(repo, '.git')])

    await fiber.dispose()

    expect(extraRoots(ctx, agent)).toBeUndefined()
  })

  it.each(['read', 'fail'] as const)('waits for a %s in flight when it unloads, then registers nothing and warns of nothing', async (settle) => {
    const { base, repo } = await scratch()
    const linked = await worktree(repo, base, 'linked')
    const ctx = await compose(base)
    const fiber = ctx.plugin(sandboxPolicyGit)
    await fiber
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const { agent, register } = agentIn(ctx, linked, `late-${settle}`)
    const held = holdNextLstat(ctx, settle)
    register()
    await held.entered

    let unloaded = false
    const unloading = fiber.dispose().then(() => { unloaded = true })
    await turned()

    expect(held.signal()?.aborted).toBe(true)
    expect(unloaded).toBe(false)
    held.release()
    await unloading

    expect(extraRoots(ctx, agent)).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  it('registers nothing on Windows, whose process confinement ignores additional writable directories', async () => {
    const original = process.platform
    const { base, repo } = await scratch()
    const linked = await worktree(repo, base, 'linked')
    const ctx = await compose(base)
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    try {
      await ctx.plugin(sandboxPolicyGit)
    } finally {
      platform.mockRestore()
    }
    expect(process.platform).toBe(original)
    const register = vi.spyOn(ctx.sandboxPolicy, 'registerWritableRoot')

    const { agent } = await announced(ctx, linked, 'windows')

    expect(register).not.toHaveBeenCalled()
    expect(extraRoots(ctx, agent)).toBeUndefined()
  })
})
