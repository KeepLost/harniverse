/**
 * Durable state of the per-session resume: the storage domain holding one
 * running marker per ordinary session whose latest Turn a restart may have
 * interrupted, and the model-visible continuation request.
 */

import { z } from 'zod'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import type { Session, SessionEvent, SessionId, TurnEndReason } from '@deepseek-ai/dsh-session'
import type { ResumeDecision, ResumeMode, ResumeView } from './types.ts'

/**
 * Model-visible continuation request delivered to every session the Host resumes. It tells the model about the
 * restart, asks it to check the outcome of interrupted tool calls before repeating them, and names the interrupted
 * subagents.
 */
export const CONTINUATION_TEXT = 'The Harness was restarted while you were working in this session. The user wants you to continue the previous work. Review the conversation, check the outcome of any interrupted tool calls before repeating them, and continue from where you stopped. Subagents that were running were interrupted too and will not reply on their own; continue them or delegate again if you still need their results.'

/** Most sessions the Host restores at the same time after a restart. */
export const RESUME_CONCURRENCY = 2

const running = domainTable<SessionId, { readonly marked: true }>(
  z.object({ marked: z.literal(true) }).strict(),
)

/**
 * The `running` table holds one marker per ordinary session whose latest Turn opened; a `turn/end` for any reason
 * other than Agent disposal deletes it. The startup scan reads these markers, never the session logs.
 */
export const sessionResumeDomain = defineDomain({
  name: 'session_resume',
  version: 1,
  tables: { running },
})

/** The opened resume domain handle. */
export type SessionResumeDomain = Domain<typeof sessionResumeDomain>

/** Supported per-session resume modes; `off` is the default. */
export const RESUME_MODES: readonly ResumeMode[] = ['off', 'ask', 'on']

/** Supported answers to a pending restart question. */
export const RESUME_DECISIONS: readonly ResumeDecision[] = ['continue', 'dismiss']

/** Wire schema of the `resume` Session projection. */
export const resumeViewSchema = z.object({
  mode: z.enum(['off', 'ask', 'on']),
  pending: z.boolean(),
}).strict() as unknown as z.ZodType<ResumeView>

/** The projection value of a session that never chose a mode and holds no pending question. */
export const NO_RESUME: ResumeView = { mode: 'off', pending: false }

/** Marker value: the session's latest Turn opened and has not ended since. */
export const MARKED = { marked: true } as const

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
