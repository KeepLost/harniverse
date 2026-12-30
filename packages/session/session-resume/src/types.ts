/**
 * Client-safe types of the per-session resume after a Host restart: the mode
 * vocabulary, the log-only `resume/*` events, and the `resume` Session
 * projection the browser reads.
 * @module @deepseek-ai/dsh-session-resume/types
 */

/** What the Host does with a session whose latest work a restart interrupted. Sessions without an explicit choice are `off`. */
export type ResumeMode = 'off' | 'ask' | 'on'

/** The user's answer to a pending restart question. */
export type ResumeDecision = 'continue' | 'dismiss'

/** Wire value of the `resume` Session projection: the session's mode and whether a restart question waits for the user. */
export interface ResumeView {
  /** The latest `resume/mode` the user selected, or `off` when none exists. */
  readonly mode: ResumeMode
  /** Whether a `resume/asked` question waits for a `resume/decided` answer or the next `turn/start`. */
  readonly pending: boolean
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** The resume mode the user selected for this session; the latest event wins and no event means `off`. Log-only. */
    'resume/mode': { mode: ResumeMode }
    /**
     * The Host found this session interrupted under mode `ask` and waits for the user before continuing it.
     * Superseded by `resume/decided` or the next `turn/start`. Log-only.
     */
    'resume/asked': { pending: true }
    /** The user's answer to the latest `resume/asked`. Log-only. */
    'resume/decided': { decision: ResumeDecision }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** The session's resume mode and whether a restart question is pending. */
    resume: ResumeView
  }
}
