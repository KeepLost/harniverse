/**
 * Session resume specs over real Session, Session projection, command, and storage-domain services with scripted
 * Agents and persistence: markers seeded before the plugin starts, logs the previous Host process left, and the
 * Agents the registry serves.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import type { ReasoningEffortId, UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type Session, type SessionHeader, type TurnEndReason } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as SessionResume from '../../src/index.ts'
import { sessionResumeDomain } from '../../src/domain.ts'
import type { ResumeMode } from '../../src/types.ts'

export type { TurnEndReason }

/** The latest Turn of a session the previous Host process left: still open, or ended with one reason. */
export type LatestTurn = 'open' | 'none' | TurnEndReason

export const DISPOSED: TurnEndReason = { kind: 'aborted', reason: { kind: 'disposed' } }
export const USER_STOPPED: TurnEndReason = { kind: 'aborted', reason: { kind: 'user' } }
export const COMPLETED: TurnEndReason = { kind: 'completed' }
export const INTERRUPTED: TurnEndReason = { kind: 'interrupted' }

/** A live Agent stand-in whose `followup` the specs inspect. */
export interface Script {
  readonly session: Session
  status: Agent['status']
  readonly followups: UserMessage[]
  /** Runs after a followup appended its Turn; a throwing hook models a loop that rejects the input. */
  onFollowup?: () => void
}

/** Persistence the cold resume reads. */
export interface PersistenceScript {
  headers: SessionHeader[]
  requestConfig?: { provider: string; model: string; reasoningEffort?: ReasoningEffortId }
  /** Runs inside the persistence read; a rejection models a failing or gated resume. */
  resumeError?: (sessionId: SessionId) => Promise<void>
  /** Build the resume setup without a scoped Agent. */
  setupWithoutAgent?: true
}

/** Scripted collaborators a spec seeds before the plugin starts. */
export interface Seed {
  readonly live: Map<SessionId, Agent>
  readonly cold: Map<SessionId, Agent>
  readonly persistence: PersistenceScript
}

/** One cold resume the Agent registry received. */
export interface ResumeCall {
  readonly resumeSessionId: SessionId
  readonly agentOptions: unknown
  readonly setup?: (agentCtx: unknown) => Promise<void>
}

/** Options of {@link harness}. */
export interface HarnessOptions {
  /** Mount the persistence provider; true by default. */
  readonly persistence?: boolean
  /** Mount the deployment default model; true by default. */
  readonly defaultModel?: boolean
}

/** The started plugin and the collaborators a spec inspects. */
export interface HarnessRun {
  readonly ctx: Context
  readonly fiber: ReturnType<Context['plugin']>
  readonly live: Map<SessionId, Agent>
  readonly cold: Map<SessionId, Agent>
  readonly scripts: Map<SessionId, Script>
  readonly resumed: SessionId[]
  readonly resumeCalls: ResumeCall[]
  readonly flushes: Session[]
  readonly persistence: PersistenceScript
  /** Waterfall listeners the resume setup registered on a cold Agent's context, by event. */
  listeners: Map<string, (...args: unknown[]) => unknown>
  /** The storage root of this harness. */
  readonly root: string
  /** Read the stored running markers. */
  markers(): string[]
  /** Append one log the previous Host process left to a fresh session. */
  log(id: string, mode: ResumeMode | undefined, latest: LatestTurn, origin?: 'subagent'): Session
}

/** Count the Turns a session opened so far, for the next `turn/start`. */
function nextTurn(session: Session): number {
  return session.events.filter(event => event.type === 'turn/start').length + 1
}

/** Build one live Agent stand-in over a real session; a followup opens a Turn like the loop does. */
export function fakeAgent(ctx: Context, script: Script): Agent {
  return {
    id: script.session.id,
    session: script.session,
    options: {},
    ctx,
    get status() { return script.status },
    followup: (message: UserMessage) => {
      script.followups.push(message)
      script.session.append('turn/start', { turn: nextTurn(script.session) })
      script.session.append('user/message', message, { surfaceOp: 'append' })
      script.onFollowup?.()
    },
  } as unknown as Agent
}

/** Store one running marker per id before the plugin starts, as the previous Host process left them. */
export async function seedMarkers(ctx: Context, ids: readonly string[]): Promise<void> {
  const domain = await ctx.storageDomain.open(sessionResumeDomain)
  for (const id of ids) await domain.table('running').put(SessionId(id), { marked: true })
  await domain.close()
}

/** Append one previous-Host log: a mode, then one Turn that is open or ended with `latest`. */
export function appendLog(session: Session, mode: ResumeMode | undefined, latest: LatestTurn): void {
  if (mode !== undefined) session.append('resume/mode', { mode })
  if (latest === 'none') return
  session.append('turn/start', { turn: 1 })
  if (latest !== 'open') session.append('turn/end', { turn: 1, reason: latest })
}

/** Temp storage roots of every started harness, removed after each spec. */
const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/**
 * Start the plugin over real services.
 * @param prepare - seeds markers, logs, and live Agents before the plugin starts.
 * @returns the started plugin and its scripted collaborators.
 */
export async function harness(
  options: HarnessOptions & { prepare?: (ctx: Context, root: string, seed: Seed) => Promise<void> } = {},
): Promise<HarnessRun> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-resume-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(CommandRuntime)

  const live = new Map<SessionId, Agent>()
  const cold = new Map<SessionId, Agent>()
  const scripts = new Map<SessionId, Script>()
  const resumed: SessionId[] = []
  const resumeCalls: ResumeCall[] = []
  const flushes: Session[] = []
  const persistence: PersistenceScript = { headers: [] }
  /** Waterfall listeners the resume setup registered on the cold Agent's context, by event. */
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  ctx.provide('agents', {
    get: (id: SessionId) => live.get(id),
    list: () => [...live.values()],
    roots: () => [...live.values()],
    withoutInitiator: <T>(operation: () => T): T => operation(),
    resume: async (options: ResumeCall) => {
      resumed.push(options.resumeSessionId)
      resumeCalls.push(options)
      const agent = cold.get(options.resumeSessionId)
      if (agent === undefined) throw new Error(`test stub: no cold agent for ${options.resumeSessionId}`)
      const agentCtx = {
        agent: persistence.setupWithoutAgent === true ? undefined : agent,
        on: (event: string, listener: (...args: unknown[]) => unknown) => {
          listeners.set(event, listener)
          return () => undefined
        },
      }
      await options.setup?.(agentCtx)
      return { agent, dispose: async () => undefined }
    },
  } as never)
  ctx.provide('agentLoop', {})
  if (options.persistence !== false) {
    ctx.provide('sessionPersistence', {
      list: async () => persistence.headers,
      readRequestHeader: async (id: SessionId) => {
        await persistence.resumeError?.(id)
        return persistence.requestConfig === undefined ? undefined : { config: persistence.requestConfig }
      },
    } as never)
  }
  if (options.defaultModel !== false) {
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'default', model: 'default' }),
    } as never)
  }
  ctx.on('session/flush', (session: Session) => { flushes.push(session) })

  await options.prepare?.(ctx, root, { live, cold, persistence })

  const fiber = ctx.plugin({ ...SessionResume, inject: [...SessionResume.inject] })
  await fiber.await()
  const domain = ctx.storageDomain.get(sessionResumeDomain.name)
  if (domain === undefined) throw new Error('the resume domain did not open')

  return {
    ctx,
    fiber,
    live,
    cold,
    scripts,
    resumed,
    resumeCalls,
    flushes,
    persistence,
    listeners,
    root,
    markers: (): string[] => [...domain.table('running').entries()].map(([id]) => id),
    log: (id, mode, latest, origin) => {
      const session = ctx.sessions.create(SessionId(id), origin === undefined ? {} : { meta: { origin } })
      appendLog(session, mode, latest)
      return session
    },
  }
}
