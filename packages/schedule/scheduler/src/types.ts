/**
 * Scheduler vocabulary: the durable record shape, the rule grammar, and the
 * log-only `schedule/dispatch` session event that marks one delivery.
 * @module @deepseek-ai/dsh-scheduler/types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** When one schedule fires. */
export type SchedulerRule =
  | { readonly kind: 'cron'; readonly expression: string; readonly timeZone: string }
  | { readonly kind: 'rrule'; readonly expression: string; readonly timeZone: string; readonly start: string }
  | { readonly kind: 'after'; readonly delayMs: number }
  | { readonly kind: 'at'; readonly at: string; readonly timeZone?: string }
  | { readonly kind: 'every'; readonly intervalMs: number; readonly anchor: string }
  | { readonly kind: 'weekly'; readonly weekdays: readonly number[]; readonly time: string; readonly timeZone: string }

/** Which session a schedule delivers into: the creator's, a dedicated job
 * session, or any named session. */
export type ScheduleTargetKind = 'current' | 'job' | 'session'

/** Delivery destination of one schedule. */
export type ScheduleTarget =
  | { readonly kind: 'current' }
  | {
    readonly kind: 'job'
    readonly cwd?: string
    readonly preset?: string
    readonly model?: 'default' | { readonly provider: string; readonly model: string }
  }
  | { readonly kind: 'session'; readonly sessionId: SessionId }

/** Whether the target surface is reset before the prompt is delivered. */
export type ScheduleContextMode = 'fresh' | 'continue'

/** Lifecycle of one schedule record. */
export type ScheduleStatus = 'active' | 'paused' | 'done'

/** Who created one schedule. */
export interface ScheduleCreator {
  readonly kind: 'user' | 'model'
  readonly sessionId: SessionId
}

/** Server-derived provenance for the current prompt revision. */
export interface SchedulePromptEdit {
  readonly version: number
  readonly prompt: string
  readonly editedBy: ScheduleCreator
  readonly editedAt: number
}

/** Durable result of one scheduled delivery attempt. */
export interface ScheduleRun {
  readonly trigger?: 'manual' | 'scheduled'
  readonly turn?: number
  readonly id: string
  readonly scheduleId: string
  readonly ownerSessionId: SessionId
  readonly targetSessionId: SessionId
  readonly dueAt: number
  readonly attemptedAt: number
  readonly promptRevision?: number
  readonly status: 'succeeded' | 'skipped' | 'failed'
  readonly error?: string
}

/** Newest first; pass cursor as the exclusive boundary for the next page. */
export interface ScheduleRunPage {
  readonly runs: readonly ScheduleRun[]
  readonly hasMore: boolean
  readonly cursor?: string
}

/**
 * Durable provenance of one scheduler delivery — log-only, no surfaceOp.
 * Appended to the target session immediately before the scheduled prompt
 * enters the inbox, so a transcript can explain why the following
 * `user/message` (plugin source `schedule`) exists. `turn` is always
 * `null`: delivery claims the idle maintenance phase between turns.
 */
export interface ScheduleDispatchEventData {
  readonly scheduleId: string
  readonly dueAt: number
  readonly targetSessionId: SessionId
  readonly turn: null
}

/** One durable scheduled prompt. */
export interface ScheduleRecord {
  readonly name?: string
  readonly id: string
  readonly prompt: string
  readonly rule: SchedulerRule
  readonly target: ScheduleTarget
  readonly contextMode: ScheduleContextMode
  readonly createdBy: ScheduleCreator
  readonly status: ScheduleStatus
  /** Historical binding only. A new job never resumes it. */
  readonly jobSessionId?: SessionId
  readonly createdAt: number
  /** Monotonic prompt revision, including the creation revision. */
  readonly promptRevision?: number
  /** The latest prompt mutation, if this record predates provenance support. */
  readonly lastPromptEdit?: SchedulePromptEdit
  readonly nextDue?: number
  readonly lastRunAt?: number
  readonly lastDue?: number
  readonly lastError?: string
}

/** Editable fields accepted by {@link SchedulerService.update}. */
export interface ScheduleUpdate {
  readonly name?: string
  readonly prompt?: string
  readonly status?: ScheduleStatus
  /** Replacement rule; recomputes the next due moment from now. */
  readonly rule?: SchedulerRule
}

/** Result of one dispatch attempt against a due schedule. */
export interface ScheduleDispatchOutcome {
  readonly scheduleId: string
  readonly dispatched: boolean
  readonly dueAt: number
  readonly sessionId: SessionId
  readonly error?: string
}

/** Input of one schedule creation. */
export interface ScheduleCreateInput {
  readonly name?: string
  readonly prompt: string
  readonly rule: SchedulerRule
  readonly target: ScheduleTarget
  readonly contextMode: 'fresh' | 'continue'
  readonly createdBy: { readonly kind: 'user' | 'model'; readonly sessionId: SessionId }
}

/** Remote-facing creation input: {@link ScheduleCreateInput} without the
 * server-derived `createdBy` provenance. */
export interface ScheduleCreateRemoteInput {
  readonly name?: string
  readonly prompt: string
  readonly rule: SchedulerRule
  readonly target: ScheduleTarget
  readonly contextMode: 'fresh' | 'continue'
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Emitted after one schedule or run record was durably written: creation,
     * an edit, a removal, a dispatch advancing its record, and a recorded
     * run. Carries no payload; a reader
     * re-reads the store for the committed state.
     * @mode emit
     */
    'scheduler/change'(): void
  }
}
