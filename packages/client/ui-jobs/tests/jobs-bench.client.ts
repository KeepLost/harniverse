/**
 * Shared bench of the background-task component specs: wire-shaped job
 * records, a scriptable `jobs` wire face, and stubs for the framework hooks
 * the slot renderer binds in production.
 */
import type { IApiClient, JobView, RpcId } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionId, SessionListState } from '@deepseek-ai/dsh-client-runtime/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh } from '../src/client/locales.ts'

/** The one session every spec addresses. */
export const SESSION = 'session' as SessionId

/** Clock origin of every spec: job start times are offsets from it. */
export const START = 1_700_000_000_000

/** The shipped Chinese copy, as the locale seat resolves it. */
export const t = makeTranslate(zh)

/** A background bash job at `START`, overridable field by field. */
export function job(over: Partial<JobView> = {}): JobView {
  return {
    id: 'bash-1' as JobView['id'],
    kind: 'bash',
    label: 'pnpm run build',
    status: 'running',
    startedAt: START,
    ...over,
  }
}

/** The session list state carrying `jobs` for `SESSION`. */
export function listState(jobs: readonly JobView[] | undefined): SessionListState {
  return {
    ids: [SESSION],
    byId: {},
    current: SESSION,
    phase: 'ready',
    subagentsByParent: {},
    jobsBySession: jobs === undefined ? {} : { [SESSION]: jobs },
    currentAddress: undefined,
    selectionSeq: 0,
  }
}

/**
 * A selector-hook stub over a plain reader, as the renderer binds a bare
 * observable source at the binding site.
 * @param read - current snapshot reader.
 * @returns a hook evaluating the selector over the snapshot each call.
 */
export function sourceHook<T>(read: () => T): SnapshotSelectorHook<T> {
  return <Selected>(selector: (snapshot: T) => Selected): Selected => selector(read())
}

/** One window the follow face serves. */
export interface FollowWindow {
  readonly text: string
  readonly truncated?: boolean
  readonly totalBytes?: number
  readonly nextOffsetBytes?: number
  readonly status?: JobView['status']
}

/** What the kill face answers next. */
export type KillOutcome =
  | { readonly ok: true; readonly result: 'requested' | 'already-finished' }
  | { readonly ok: false; readonly message: string }
  | { readonly reject: unknown }

/** One complete-output read as the face received it. */
export interface ReadCall {
  readonly jobId: string
  readonly stream: 'stdout' | 'stderr'
  readonly offsetBytes: number | undefined
  readonly maxBytes: number | undefined
}

/** One follow read as the face received it. */
export interface FollowCall {
  readonly jobId: string
  readonly offsetBytes: number | undefined
}

/** A successful unary response. */
export function ok<T>(value: T): { rpcId: RpcId; result: { ok: true; value: T } } {
  return { rpcId: 'r' as RpcId, result: { ok: true, value } }
}

/** A refused unary response. */
export function refused(
  code: string,
  message: string,
): { rpcId: RpcId; result: { ok: false; error: { code: string; message: string; details: {} } } } {
  return { rpcId: 'r' as RpcId, result: { ok: false, error: { code, message, details: {} } } }
}

/** A scriptable `jobs` wire face; every call is recorded. */
export interface FakeJobs {
  readonly api: Pick<IApiClient, 'jobs'>
  /** Follow calls in order. */
  readonly follows: FollowCall[]
  /** Kill calls in order. */
  readonly kills: { readonly jobId: string }[]
  /** Complete-output reads in order. */
  readonly reads: ReadCall[]
  /** Windows the next follow calls serve in order; an exhausted queue answers an empty running window. */
  followQueue: FollowWindow[]
  /** What the next kill answers. */
  killOutcome: KillOutcome
  /** What a complete-output read resolves to. */
  readOutput: (call: ReadCall) => Promise<unknown>
  /** When set, every follow delegates to it instead of serving the window queue. */
  followOverride: ((call: { jobId: string; offsetBytes: number | undefined }) => Promise<unknown>) | undefined
}

/**
 * Build a scriptable `jobs` face.
 * @param windows - windows the first follow calls serve.
 * @returns the face and its call ledgers.
 */
export function fakeJobs(windows: readonly FollowWindow[] = []): FakeJobs {
  // The fake's own ring cursor: an exhausted queue answers "nothing new".
  let cursor = 0
  const fake: FakeJobs = {
    follows: [],
    kills: [],
    reads: [],
    followQueue: [...windows],
    killOutcome: { ok: true, result: 'requested' },
    readOutput: () => Promise.resolve(ok({ text: '', nextOffsetBytes: 0, totalBytes: 0 })),
    followOverride: undefined,
    api: {
      jobs: {
        follow: (payload: { jobId: string; offsetBytes?: number }) => {
          fake.follows.push({ jobId: payload.jobId, offsetBytes: payload.offsetBytes })
          if (fake.followOverride !== undefined) return fake.followOverride({ jobId: payload.jobId, offsetBytes: payload.offsetBytes })
          const window = fake.followQueue.shift()
          const text = window?.text ?? ''
          const nextOffsetBytes = window?.nextOffsetBytes ?? cursor + text.length
          cursor = nextOffsetBytes
          return Promise.resolve(ok({
            text,
            nextOffsetBytes,
            truncated: window?.truncated ?? false,
            totalBytes: window?.totalBytes ?? nextOffsetBytes,
            status: window?.status ?? 'running',
          }))
        },
        kill: (payload: { jobId: string }) => {
          fake.kills.push({ jobId: payload.jobId })
          const outcome = fake.killOutcome
          // oxlint-disable-next-line prefer-promise-reject-errors -- the fake rejects with whatever the spec scripted
          if ('reject' in outcome) return Promise.reject(outcome.reject)
          if ('ok' in outcome && outcome.ok) return Promise.resolve(ok({ result: outcome.result }))
          return Promise.resolve(refused('job-unavailable', outcome.message))
        },
        readOutput: (payload: { jobId: string; stream: 'stdout' | 'stderr'; offsetBytes?: number; maxBytes?: number }) => {
          const { jobId, stream, offsetBytes, maxBytes } = payload
          const call: ReadCall = { jobId, stream, offsetBytes, maxBytes }
          fake.reads.push(call)
          return fake.readOutput(call)
        },
      } as unknown as IApiClient['jobs'],
    },
  }
  return fake
}
