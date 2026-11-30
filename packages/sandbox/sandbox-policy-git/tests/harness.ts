/** Shared fixtures: a committed repository, a composition with the policy service, and announced Agents. */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'

const execute = promisify(execFile)

/** Git without host configuration or hooks, with a fixed identity for commits. */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execute('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: {
      ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_DIR: undefined, GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_AUTHOR_NAME: 'Grant fixture', GIT_AUTHOR_EMAIL: 'grant@example.invalid',
      GIT_COMMITTER_NAME: 'Grant fixture', GIT_COMMITTER_EMAIL: 'grant@example.invalid',
    },
  })
  return result.stdout.trim()
}

const cleanups: Array<() => Promise<unknown>> = []

/** Run every registered teardown, newest first. */
export async function cleanup(): Promise<void> {
  for (const task of cleanups.splice(0).reverse()) await task()
}

/**
 * A private directory holding a repository with one commit and room for checkouts beside it.
 * @param parent - directory to create it in; the real sandbox suites pass one outside the temporary areas.
 */
export async function scratch(parent = tmpdir()): Promise<{ base: string; repo: string }> {
  const base = await realpath(await mkdtemp(join(parent, 'dsh-sandbox-policy-git-')))
  cleanups.push(() => rm(base, { recursive: true, force: true }))
  return { base, repo: await repository(base, 'repo') }
}

/** Create a repository with one commit at `<base>/<name>`. */
export async function repository(base: string, name: string): Promise<string> {
  const repo = join(base, name)
  await mkdir(repo)
  await git(repo, 'init', '-q', '-b', 'main')
  await git(repo, 'config', 'commit.gpgSign', 'false')
  await writeFile(join(repo, 'tracked.txt'), 'initial\n')
  await git(repo, 'add', 'tracked.txt')
  await git(repo, 'commit', '-q', '-m', 'initial')
  return repo
}

/** Add a linked worktree of `repo` on a new branch named after its directory. */
export async function worktree(repo: string, base: string, name: string): Promise<string> {
  const path = join(base, name)
  await git(repo, 'worktree', 'add', '-q', '-b', name, path)
  return path
}

/** Filesystem reads the composition started that have not settled yet. */
const pending = new Set<Promise<unknown>>()

/** Record every read the filesystem service is asked for, so a test can wait for the reads a plugin started. */
export function trackReads(fs: FileSystem): void {
  const record = <T>(operation: Promise<T>): Promise<T> => {
    pending.add(operation)
    void operation.then(() => pending.delete(operation), () => pending.delete(operation))
    return operation
  }
  const resolve = fs.resolve.bind(fs)
  vi.spyOn(fs, 'resolve').mockImplementation((path, opts) => record(resolve(path, opts)))
  const stat = fs.stat.bind(fs)
  vi.spyOn(fs, 'stat').mockImplementation((target, signal) => record(stat(target, signal)))
  const lstat = fs.lstat.bind(fs)
  vi.spyOn(fs, 'lstat').mockImplementation((path, opts, signal) => record(lstat(path, opts, signal)))
  const readBytes = fs.readBytes.bind(fs)
  vi.spyOn(fs, 'readBytes').mockImplementation((target, signal, maxBytes) => record(readBytes(target, signal, maxBytes)))
}

/** Let every recorded filesystem read settle, including the reads they start, and the work that follows them. */
export async function settled(): Promise<void> {
  do {
    await Promise.allSettled([...pending])
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  } while (pending.size > 0)
}

/** A local filesystem provider for paths below `base`. */
export async function filesystem(base: string): Promise<FileSystem> {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(LocalFileSystem, { cwd: base })
  return ctx.fs
}

/**
 * The services the plugin injects, under a `workspace-write` default, without the plugin.
 * @param base - fallback workspace root and filesystem base.
 * @param additionalWritableRoots - directories the deployment grants to every Session.
 */
export async function compose(base: string, additionalWritableRoots: readonly string[] = []): Promise<Context> {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: base })
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: base, additionalWritableRoots: [...additionalWritableRoots] })
  trackReads(ctx.fs)
  return ctx
}

/**
 * An Agent whose Session was opened in `cwd`; `register` announces it, which starts the plugin's read.
 * The Session lives in the Session store, as every product Session does.
 */
export function agentIn(ctx: Context, cwd: string | undefined, name: string): { agent: Agent; register: () => () => void } {
  const scope = ctx.plugin(() => {})
  const id = SessionId(name)
  const session = cwd === undefined ? ctx.sessions.create(id) : ctx.sessions.create(id, { meta: { cwd } })
  const status: AgentStatus = 'idle'
  const agent: Agent = {
    id, session, options: {}, status, ctx: scope.ctx,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    send() {}, followup() {}, steer() {}, inject() {}, cancel() {},
    whenIdle: async () => {}, runMaintenance: task => task(new AbortController().signal),
  }
  return { agent, register: () => ctx.agents.register(agent) }
}

/** Announce an Agent opened in `cwd` and wait for the plugin's read of that directory. */
export async function announced(
  ctx: Context, cwd: string | undefined, name: string,
): Promise<{ agent: Agent; dispose: () => void }> {
  const { agent, register } = agentIn(ctx, cwd, name)
  const dispose = register()
  await settled()
  return { agent, dispose }
}

/** The directories a Session's policy grants beyond its workspace root. */
export function extraRoots(ctx: Context, agent: Agent): readonly string[] | undefined {
  return ctx.sandboxPolicy.resolve({ session: agent.session }).additionalWritableRoots
}
