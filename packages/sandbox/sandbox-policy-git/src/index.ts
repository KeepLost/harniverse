/**
 * Grants each Session whose directory is a linked Git worktree write access to the Git directory the worktree
 * shares with its repository, through `ctx.sandboxPolicy.registerWritableRoot`. The layout is read when the
 * Session's Agent is created, for the directory the sandbox policy bounds the Session by; the grant is never
 * stored and ends with the Agent.
 * @module @deepseek-ai/dsh-sandbox-policy-git
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { Session } from '@deepseek-ai/dsh-session'
import { directoryAt, linkedWorktree, within } from './linked-worktree.ts'
import type { LinkedWorktree } from './linked-worktree.ts'

/** Cordis plugin name. */
export const name = 'sandbox-policy-git'
/** Services that read the Git layout and hold the grant. */
export const inject = ['fs', 'sandboxPolicy']

/** One Session's registered Git directory. */
interface Grant {
  readonly directory: string
  readonly dispose: () => void
}

/**
 * Keep one grant per live Session. A Session's directory never changes, so the layout is read once, at the
 * creation of each Agent that drives the Session. Windows process confinement ignores additional writable
 * directories, so the plugin registers nothing there.
 * @param ctx - plugin context that owns every registration.
 */
export function apply(ctx: Context): void {
  if (process.platform === 'win32') return
  const grants = new WeakMap<Session, Grant>()
  const disposed = new WeakSet<Agent>()
  const reads = new Set<Promise<void>>()
  const lifetime = new AbortController()
  ctx.effect(() => async () => {
    lifetime.abort(new Error('sandbox-policy-git disposed'))
    await Promise.allSettled(reads)
  })

  const release = (session: Session): void => {
    grants.get(session)?.dispose()
    grants.delete(session)
  }

  /**
   * Whether the Session can already write the pointer files that name `found.common`, through a directory
   * another party granted it. Such files prove nothing about a directory the Session does not hold yet.
   */
  const forgeable = async (session: Session, found: LinkedWorktree, signal: AbortSignal): Promise<boolean> => {
    if (grants.get(session)?.directory === found.common) return false
    for (const granted of ctx.sandboxPolicy.resolve({ session }).additionalWritableRoots ?? []) {
      const directory = await directoryAt(ctx.fs, granted, granted, signal)
      if (directory !== undefined && within(directory, found.administration)) return true
    }
    return false
  }

  /** Read the layout of `root` for the Agent and register what it names; never rejects. */
  const read = async (agent: Agent, root: string): Promise<void> => {
    const session = agent.session
    const signal = lifetime.signal
    let directory: string | undefined
    try {
      const found = await linkedWorktree(ctx.fs, root, signal)
      directory = found !== undefined && !await forgeable(session, found, signal) ? found.common : undefined
    } catch (error) {
      // A cancelled read decides nothing.
      if (signal.aborted) return
      ctx.logger.warn(`sandbox-policy-git: could not read the Git layout of ${JSON.stringify(root)}; its Git directory is not writable: ${String(error)}`)
    }
    // A read that outlived its Agent registers nothing.
    if (signal.aborted || disposed.has(agent)) return
    if (grants.get(session)?.directory === directory) return
    release(session)
    if (directory === undefined) return
    grants.set(session, { directory, dispose: ctx.sandboxPolicy.registerWritableRoot(session, directory) })
  }

  ctx.on('agent/created', ({ agent }) => {
    const root = agent.session.header.cwd
    if (root === undefined) return
    const pending = read(agent, root).finally(() => reads.delete(pending))
    reads.add(pending)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    disposed.add(agent)
    release(agent.session)
  })
}
