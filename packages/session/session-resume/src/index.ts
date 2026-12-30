/**
 * Per-session resume after a Host restart. The user chooses `off` (default), `ask`, or `on` per session with
 * `/resume`; the choice is a durable `resume/mode` event. A storage-domain marker tracks every ordinary session
 * whose latest Turn opened, and the startup scan restores each marked session whose latest Turn a restart
 * interrupted: mode `on` sends the continuation request, mode `ask` records a `resume/asked` question the browser
 * answers through `/resume continue` or `/resume dismiss`. Subagent sessions are never marked or resumed.
 * @module @deepseek-ai/dsh-session-resume
 */

import type { Context } from '@deepseek-ai/cordis'
import { z as zod } from 'zod'
import { installModelSelection, type Agent, type ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { resolveSessionProfile } from '@deepseek-ai/dsh-agent-presets'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId, TurnEndReason } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-projection/types'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { CONTINUATION_TEXT, RESUME_CONCURRENCY, sessionResumeDomain, type SessionResumeDomain } from './domain.ts'
import type { ResumeDecision, ResumeMode, ResumeView } from './types.ts'

export type { ResumeDecision, ResumeMode, ResumeView } from './types.ts'
export { CONTINUATION_TEXT, RESUME_CONCURRENCY, sessionResumeDomain } from './domain.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    /** The continuation request the Host sends to a session it resumes after a restart. */
    'session-resume': { readonly kind: 'session-resume' }
  }
}

export const name = 'session-resume'
export const inject = ['agents', 'agentLoop', 'sessions', 'sessionProjections', 'storageDomain']

/** Supported per-session resume modes; `off` is the default. */
export const RESUME_MODES: readonly ResumeMode[] = ['off', 'ask', 'on']

/** Supported answers to a pending restart question. */
export const RESUME_DECISIONS: readonly ResumeDecision[] = ['continue', 'dismiss']

/** Wire schema of the `resume` Session projection. */
const resumeViewSchema = zod.object({
  mode: zod.enum(['off', 'ask', 'on']),
  pending: zod.boolean(),
}).strict() as unknown as zod.ZodType<ResumeView>

const NO_RESUME: ResumeView = { mode: 'off', pending: false }

/** Marker value: the session's latest Turn opened and has not ended since. */
const MARKED = { marked: true } as const

const COMMAND_HINT = '<off|ask|on>'

/**
 * Fold the `resume` projection: the latest mode wins, and a `resume/asked` question stays pending until a
 * `resume/decided` answer or the next `turn/start`.
 * @param state - the projection value covering all prior events.
 * @param event - the next committed session event.
 * @returns the next value, or `state` itself when the event does not move it.
 */
export function foldResume(state: ResumeView, event: SessionEvent): ResumeView {
  switch (event.type) {
    case 'resume/mode': return event.data.mode === state.mode ? state : { ...state, mode: event.data.mode }
    case 'resume/asked': return state.pending ? state : { ...state, pending: true }
    case 'resume/decided': return state.pending ? { ...state, pending: false } : state
    case 'turn/start': return state.pending ? { ...state, pending: false } : state
    default: return state
  }
}

/**
 * Test whether a value names a resume mode.
 * @param value - candidate mode text.
 * @returns whether {@link RESUME_MODES} contains the value.
 */
export function isResumeMode(value: string): value is ResumeMode {
  return (RESUME_MODES as readonly string[]).includes(value)
}

/**
 * Read a session's resume mode from its durable events.
 * @param session - session whose effective mode should be resolved.
 * @returns the latest `resume/mode`, or `off` when the user chose none.
 */
export function resumeModeOf(session: Session): ResumeMode {
  const event = session.latestEvent(['resume/mode'])
  return event?.type === 'resume/mode' ? event.data.mode : 'off'
}

/**
 * Test whether a Turn end reason leaves the session resumable: a persistence repair closed a crash-orphaned Turn,
 * or Agent disposal cancelled the Turn while the Host kept running.
 * @param reason - the `turn/end` reason.
 * @returns whether the Turn counts as interrupted.
 */
export function isInterruptedEnd(reason: TurnEndReason): boolean {
  return reason.kind === 'interrupted'
    || (reason.kind === 'aborted' && reason.reason.kind === 'disposed')
}

/**
 * Test whether a session's latest Turn was interrupted: it never ended, or it ended through {@link isInterruptedEnd}.
 * A session with no Turn, or one whose latest Turn completed, failed, was blocked, or was stopped by the user, is not.
 * @param session - session whose latest Turn boundary should be read.
 * @returns whether the latest Turn counts as interrupted.
 */
export function wasInterrupted(session: Session): boolean {
  const boundary = session.latestEvent(['turn/start', 'turn/end'])
  if (boundary === undefined) return false
  if (boundary.type === 'turn/start') return true
  return boundary.type === 'turn/end' && isInterruptedEnd(boundary.data.reason)
}

/**
 * Test whether a `resume/asked` question still waits for the user.
 * @param session - session whose question should be read.
 * @returns whether the latest of `resume/asked`, `resume/decided`, and `turn/start` is the question.
 */
export function hasPendingQuestion(session: Session): boolean {
  return session.latestEvent(['resume/asked', 'resume/decided', 'turn/start'])?.type === 'resume/asked'
}

/** Resolve one persisted ordinary session to a live Agent with its recorded preset and model. */
async function resolveAgent(ctx: Context, sessionId: SessionId): Promise<Agent> {
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) throw new Error('session persistence is not configured (load a dsh-session-persistence backend)')
  const listed = (await persistence.list()).find(header => header.id === sessionId)
  if (listed === undefined) throw new Error(`session "${sessionId}" was not found`)
  const presets = ctx.get('agentPresets')
  const presetId = resolveSessionProfile({ header: listed })
  if (presetId !== undefined && presets === undefined) throw new Error(`session "${sessionId}" preset is unavailable`)
  const defaultModel = ctx.get('agentDefaultModel')
  const recorded = (await persistence.readRequestHeader(sessionId))?.config
  const selection = recorded ?? defaultModel?.currentSelection()
  if (selection === undefined) throw new Error(`session "${sessionId}" has no recorded model and no deployment default is configured`)
  const handle = await ctx.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: selection,
    setup: async (agentCtx) => {
      const agent = agentCtx.agent
      if (agent === undefined) throw new Error('session-resume resume setup has no scoped agent')
      const selected: ModelSelectionRef = {
        get current() {
          const logged = agent.session.requestHeader()?.config
          if (logged === undefined) return defaultModel?.currentSelection() ?? selection
          return {
            provider: logged.provider,
            model: logged.model,
            ...logged.reasoningEffort === undefined ? {} : { reasoningEffort: logged.reasoningEffort },
          }
        },
        assembled: undefined,
      }
      installModelSelection(agentCtx, selected)
      if (presets !== undefined && presetId !== undefined) await presets.mount(agentCtx, presetId)
    },
  })
  return handle.agent
}

/**
 * Mount the per-session resume: the `resume` projection, the `/resume` command, the running markers, and the
 * startup scan over the markers the previous Host process left.
 * @param ctx - root context carrying the Agent, Session, projection, loop, and storage-domain services.
 */
export async function apply(ctx: Context): Promise<void> {
  const logger = ctx.logger('session-resume')
  let stopping = false
  let writes: Promise<void> = Promise.resolve()
  const workers = new Set<Promise<void>>()

  ctx.sessionProjections.register<'resume', ResumeView>({
    key: 'resume',
    schema: resumeViewSchema,
    init: () => NO_RESUME,
    apply: foldResume,
    view: state => state,
    stateVersion: 1,
  })

  const domain: SessionResumeDomain = await ctx.storageDomain.open(sessionResumeDomain)
  const running = domain.table('running')

  /** Queue one marker write; writes stop with the plugin because Host teardown can close storage first. */
  const write = (operation: () => Promise<unknown>): void => {
    if (stopping) return
    writes = writes.then(async () => {
      try {
        await operation()
      } catch (error) {
        // A lost marker write costs at most one resumption or one repeated question.
        logger.warn('session-resume: marker write failed', error)
      }
    })
  }
  const mark = (sessionId: SessionId): void => { write(() => running.put(sessionId, MARKED)) }
  const unmark = (sessionId: SessionId): void => { write(() => running.delete(sessionId)) }

  /**
   * Keep the marker table aligned with the session's Turns: written when a non-`off` session's Turn opens,
   * removed at any Turn end but an interrupted one.
   */
  const observe = (session: Session, event: SessionEvent): void => {
    if (session.header.origin !== undefined) return
    if (event.type === 'turn/start') {
      if (resumeModeOf(session) !== 'off') mark(session.id)
    } else if (event.type === 'turn/end') {
      if (!isInterruptedEnd(event.data.reason)) unmark(session.id)
    } else if (event.type === 'resume/mode') {
      if (event.data.mode === 'off') unmark(session.id)
      else if (wasInterrupted(session)) mark(session.id)
    }
  }
  ctx.on('session/event', observe)

  /** Await the durability of a session the continuation request just woke; a failed flush does not fail the resume. */
  const settle = async (agent: Agent): Promise<void> => {
    try {
      await ctx.sessions.flush(agent.session)
    } catch (error) {
      logger.warn(`session-resume: flushing session "${agent.session.id}" failed`, error)
    }
  }

  /** Queue the continuation request; the Turn it opens owns the marker from here. */
  const send = (agent: Agent): void => {
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: CONTINUATION_TEXT }],
      source: { kind: 'session-resume' },
    }))
  }

  /**
   * Send the continuation request when the session is still interrupted and idle.
   * @param agent - the session's live Agent.
   * @returns whether the request was queued.
   */
  const deliver = (agent: Agent): boolean => {
    if (agent.status === 'running' || !wasInterrupted(agent.session)) return false
    send(agent)
    return true
  }

  /**
   * Apply one marked session's mode after the restart.
   * @param sessionId - the marked session.
   */
  const restore = async (sessionId: SessionId): Promise<void> => {
    const live = ctx.agents.get(sessionId)
    // A Turn still running in this process, as after a plugin reload, keeps its marker.
    if (live?.status === 'running') return
    const agent = live ?? await ctx.agents.withoutInitiator(() => resolveAgent(ctx, sessionId))
    // A disposed plugin, or a Turn someone else started while the session restored, leaves the marker to the
    // Turn's own events.
    if (stopping || agent.status === 'running') return
    const { session } = agent
    const mode = resumeModeOf(session)
    if (session.header.origin !== undefined || !wasInterrupted(session) || mode === 'off') {
      unmark(sessionId)
      return
    }
    if (mode === 'ask') {
      // The question is durable in the log; the marker has nothing left to tell the next start.
      if (!hasPendingQuestion(session)) {
        session.append('resume/asked', { pending: true })
        await ctx.sessions.flush(session)
      }
      unmark(sessionId)
      return
    }
    send(agent)
    await settle(agent)
  }

  /**
   * Record and apply the user's answer to a pending restart question.
   * @param agent - the session's live Agent.
   * @param decision - `continue` sends the continuation request; `dismiss` only records the answer.
   * @returns the local reply.
   */
  const decide = (agent: Agent, decision: ResumeDecision): CommandResult => {
    if (hasPendingQuestion(agent.session)) agent.session.append('resume/decided', { decision })
    if (decision === 'dismiss') return { kind: 'success', text: 'resume dismiss: the interrupted work stays stopped' }
    if (!deliver(agent)) {
      return { kind: 'error', text: 'nothing to continue: the latest turn already ended or the session is running' }
    }
    const flushing = settle(agent)
    workers.add(flushing)
    const retire = (): void => { workers.delete(flushing) }
    void flushing.then(retire, retire)
    return { kind: 'success', text: 'resume continue: continuing the interrupted work' }
  }

  ctx.effect(() => async () => {
    stopping = true
    await Promise.allSettled([...workers])
    await writes
    await domain.close()
  }, 'session-resume lifecycle')

  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(() => commandCtx.commands.register({
      name: 'resume',
      description: 'Choose whether this session continues after a Host restart',
      input: { hint: COMMAND_HINT },
      handler: ({ agent, rawInput }): CommandResult => {
        const input = rawInput.trim()
        if (input === '') return { kind: 'success', text: `resume ${resumeModeOf(agent.session)}` }
        if (input === 'continue' || input === 'dismiss') return decide(agent, input)
        if (!isResumeMode(input)) {
          return { kind: 'error', text: `unknown resume mode "${input}" (available: ${RESUME_MODES.join(', ')})` }
        }
        agent.session.append('resume/mode', { mode: input })
        return { kind: 'success', text: `resume ${input}` }
      },
    }), 'session-resume: /resume command')
  })

  // The startup scan runs in the background: the Host serves clients while marked sessions restore.
  const pending = [...running.entries()].map(([sessionId]) => sessionId)
  const work = async (): Promise<void> => {
    for (let sessionId = pending.shift(); sessionId !== undefined && !stopping; sessionId = pending.shift()) {
      try {
        await restore(sessionId)
      } catch (error) {
        // Another process owns the session's writer; its marker stays for the process that holds it.
        if (error instanceof SessionAlreadyOwnedError) {
          logger.warn(`session-resume: session "${sessionId}" is owned by another Host; its marker stays`, error)
          continue
        }
        logger.warn(`session-resume: resuming session "${sessionId}" failed`, error)
        unmark(sessionId)
      }
    }
  }
  for (let index = 0; index < Math.min(RESUME_CONCURRENCY, pending.length); index += 1) {
    const worker = work()
    workers.add(worker)
    const retire = (): void => { workers.delete(worker) }
    void worker.then(retire, retire)
  }
}
