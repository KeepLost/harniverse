/**
 * Usage-ledger vocabulary shared by every provider of `ctx.sessionQuery`: the
 * wire shape of one metered request, the pure per-session fold that settles
 * session events into ledger rows, and request normalization for the ledger's
 * two reads. The ledger states what was consumed, when, by which session, and
 * through which service, how each model request ended, and what its provider
 * wire cost in time; what a request costs in money never rides here.
 *
 * @module @deepseek-ai/dsh-session-query/usage
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import { isTokenDelta } from '@deepseek-ai/dsh-llm/message'
import type { LlmWireAttemptOutcome, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionId, SessionOrigin } from '@deepseek-ai/dsh-session'
// Type-only: declare the `tool/code-dispatch`, `llm/retry`, and `model/fallback` events the ledger reads.
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm-retry'
import type {} from '@deepseek-ai/dsh-model-policy'
import { SessionQueryError } from './config.ts'

/**
 * Which metered service a ledger row is about: a model request, one
 * provider-wire attempt of a model request, the external requests one tool
 * call made, one turn boundary, or one tool call.
 */
export type UsageFamily = 'llm' | 'attempt' | 'vendor' | 'turn' | 'tool'

/** The session lineage every ledger row carries, from the session header. */
export interface UsageLineage {
  /** Parent session of a delegated session; `null` for an ordinary one. */
  readonly parentSessionId: SessionId | null
  /** Durable origin classification of the session; `null` for an ordinary one. */
  readonly origin: SessionOrigin | null
  /** Delegation depth of the session; `null` when it is not delegated. */
  readonly delegationDepth: number | null
  /** Agent profile the session ran under; `null` when none was named. */
  readonly agentProfile: string | null
}

/** The request parameters one `request/header` named, as an `llm` row carries them. */
export interface UsageRequestParams {
  /** Max output tokens the request named; `null` when the log records none. */
  readonly maxTokens: number | null
  /** Sampling temperature the request named; `null` when the log records none. */
  readonly temperature: number | null
  /** Stop sequences the request named; `null` when the log records none. */
  readonly stopSequences: readonly string[] | null
  /** Reasoning effort the request named; `null` when the log records none. */
  readonly reasoningEffort: string | null
}

/** Which kind of model request an `llm` row is. */
export type UsageLlmKind = 'step' | 'compaction' | 'title'

/** Normalized outcome of one provider-wire attempt, before any retry. */
export type UsageAttemptOutcome = LlmWireAttemptOutcome

/** The five disjoint token buckets of one model request, in `TokenUsage` names; absent optional buckets are 0. */
export interface UsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

/**
 * One model request a session log records, whether or not it succeeded. `seq`
 * is the event that settled it, so `(sessionId, seq)` identifies the row. The
 * row's attempt is the one that streamed the settled reply, or the last one a
 * request that settled without a reply took.
 */
export interface UsageLlmRow extends UsageTokens, UsageLineage {
  readonly family: 'llm'
  readonly sessionId: SessionId
  readonly seq: number
  /** Wall-clock time (epoch ms) of the settling event. */
  readonly time: number
  /** Turn the request ran in; `null` for a compaction summary or a title request. */
  readonly turn: number | null
  /** Step the request ran in; `null` for a compaction summary or a title request. */
  readonly step: number | null
  readonly kind: UsageLlmKind
  /** Provider route that served the request; empty when the log recorded none. */
  readonly provider: string
  /** Model that served the request; empty when the log recorded none. */
  readonly model: string
  /**
   * Why the request ended: the `kind` of its finish chunk (`stop`,
   * `tool-calls`, `max-tokens`, `aborted`, or `error`), the outcome its last
   * wire attempt proves when no finish chunk landed, or `''` when the log
   * records neither. `aborted` is a cancellation on the Harness side.
   */
  readonly finish: string
  /** Provider-wire attempts the step took up to the settling event; 0 when the adapter reported none. */
  readonly attempts: number
  /** Retries and fallbacks the step recorded up to the settling event. */
  readonly retries: number
  /** Dispatch of the row's attempt → its first non-empty delta; `null` when the log cannot place both. */
  readonly ttftMs: number | null
  /** First non-empty delta → last non-empty delta of the row's attempt; `null` when it streamed none or did not succeed on the wire. */
  readonly decodeMs: number | null
  /** Dispatch → end of the row's attempt on the wire; `null` when it did not succeed or the adapter reported none. */
  readonly durationMs: number | null
  /** Failure code of the row's attempt when it failed; `''` when it did not. */
  readonly code: string
  /** HTTP status of that failure; `null` when it carried none. */
  readonly status: number | null
  /** Origin of the endpoint the row's attempt hit; `''` when the adapter reported no wire attempt. */
  readonly endpoint: string
  /** Request parameters the step's `request/header` named; `null` fields when the log records none. */
  readonly params: UsageRequestParams | null
}

/** One provider-wire attempt of a step's model request, as its adapter reported it. */
export interface UsageAttemptRow extends UsageLineage {
  readonly family: 'attempt'
  readonly sessionId: SessionId
  /** Seq of the `llm/wire-attempt` event that reported it. */
  readonly seq: number
  /** Wall-clock time (epoch ms) of the report. */
  readonly time: number
  /** Turn and step containing the logical model request. */
  readonly turn: number
  readonly step: number
  /** Provider route the request named. */
  readonly provider: string
  /** Model the request named. */
  readonly model: string
  /** Adapter protocol the attempt spoke, such as `openai-completions`. */
  readonly api: string
  /** Origin of the endpoint the attempt hit; `''` when its URL names no origin. */
  readonly endpoint: string
  /** One-based attempt number inside the adapter dispatch. */
  readonly attempt: number
  /** Normalized outcome of the attempt. */
  readonly outcome: UsageAttemptOutcome
  /** HTTP status of the response; `null` when none arrived. */
  readonly status: number | null
  /** Failure code; `''` when the attempt succeeded. */
  readonly code: string
  /** Dispatch → the attempt's terminal observation on the wire. */
  readonly durationMs: number
  /** Serialized size of the request body in bytes. */
  readonly requestBytes: number
  /** Delay the provider asked for before a retry; `null` when it named none. */
  readonly retryAfterMs: number | null
}

/** One tool call's report of the external service requests it consumed. */
export interface UsageVendorRow extends UsageLineage {
  readonly family: 'vendor'
  readonly sessionId: SessionId
  /** Seq of the `tool/result` or `tool/code-dispatch` event that reported the requests. */
  readonly seq: number
  readonly time: number
  /** Turn and step the call ran in; `null` for a `run_code` sub-call, whose event records neither. */
  readonly turn: number | null
  readonly step: number | null
  /** Tool name; empty when its call event was not part of the indexed log. */
  readonly tool: string
  /** Id of the external service that served the requests. */
  readonly vendor: string
  /** How many requests that service served. */
  readonly requests: number
  /** Whether the call succeeded; a report normally exists only for a successful call. */
  readonly ok: boolean
  /** Dispatch of the call → its result; `null` for a `run_code` sub-call or a call the log did not record. */
  readonly durationMs: number | null
  /** Id the model's call and its result share; `null` for a `run_code` sub-call. */
  readonly callId: string | null
}

/** One turn boundary a session log records. */
export interface UsageTurnRow extends UsageLineage {
  readonly family: 'turn'
  readonly sessionId: SessionId
  /** Seq of the `turn/start` or `turn/end` event that settled the row. */
  readonly seq: number
  /** Wall-clock time (epoch ms) of that event. */
  readonly time: number
  readonly turn: number
  /** A turn boundary names no step. */
  readonly step: null
  /** Whether the row opens or closes the turn. */
  readonly kind: 'start' | 'end'
  /** Kind of the `TurnEndReason` that closed the turn; `''` for a start row. */
  readonly finish: string
  /** Turn start → turn end; `null` for a start row, and for an end row whose start the indexed log does not hold. */
  readonly durationMs: number | null
}

/** One tool call a session log records, whatever tool it named and whether or not it reported usage. */
export interface UsageToolRow extends UsageLineage {
  readonly family: 'tool'
  readonly sessionId: SessionId
  /** Seq of the `tool/result` event that settled the call. */
  readonly seq: number
  /** Wall-clock time (epoch ms) of the result. */
  readonly time: number
  /** Turn and step the result settled in. */
  readonly turn: number
  readonly step: number
  /** Tool name; `''` when its call event was not part of the indexed log. */
  readonly tool: string
  /** Id the model's call and its result share. */
  readonly callId: string
  /** Whether the call succeeded. */
  readonly ok: boolean
  /** Call → result; `null` when the log does not hold the call event. */
  readonly durationMs: number | null
}

/** One metered request, attempt, turn boundary, or tool call, as the ledger reads it. */
export type UsageRow = UsageLlmRow | UsageAttemptRow | UsageVendorRow | UsageTurnRow | UsageToolRow

/** A session whose ledger rows were removed with it. */
export interface UsageDeletion {
  readonly sessionId: SessionId
  /** When the session's rows were removed (epoch ms). */
  readonly deletedAt: number
}

/** Opaque continuation token of one ledger read. */
export type SessionUsageCursor = Branded<'SessionUsageCursor'>

/**
 * Brand an encoded provider cursor for the public usage contract.
 * @param value - opaque encoded cursor value.
 * @returns the same runtime string with usage-cursor identity.
 */
export function SessionUsageCursor(value: string): SessionUsageCursor {
  return value as SessionUsageCursor
}

/** Page size of a `readUsage` request that omits `limit`. */
export const SESSION_QUERY_USAGE_DEFAULT_LIMIT = 1000

/** Largest accepted `readUsage` page size. */
export const SESSION_QUERY_USAGE_MAX_LIMIT = 5000

/** Largest accepted session scope of one read or summary. */
export const SESSION_QUERY_USAGE_MAX_SESSIONS = 500

/** Largest number of groups one summary returns; a request that would exceed it fails instead of truncating. */
export const SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS = 10_000

/** Largest number of rows one summary computes stats over; a window with more rows is refused instead of sampled. */
export const SESSION_QUERY_USAGE_STATS_MAX_ROWS = 200_000

/** What an adapter's wire-attempt report states about one attempt of a step. */
export interface UsageWireState {
  /** Normalized outcome of the attempt. */
  outcome: UsageAttemptOutcome
  /** Failure code; `''` when the attempt succeeded. */
  code: string
  /** HTTP status of the response; `null` when none arrived. */
  status: number | null
  /** Dispatch → the attempt's terminal observation on the wire. */
  durationMs: number
  /** Origin of the endpoint the attempt hit. */
  endpoint: string
  /** When the attempt was dispatched: its report's time less its duration. */
  dispatchedAt: number
}

/**
 * What the log holds for one provider-wire attempt of a step. An attempt
 * closes at its wire-attempt report or its retry record; the next chunk of
 * the step that is not a finish chunk opens the next attempt.
 */
export interface UsageAttemptState {
  /** Time of the attempt's first and last non-empty delta; `null` before one lands. */
  firstDelta: number | null
  lastDelta: number | null
  /** Kind the attempt's finish chunk named; `''` before one lands. */
  finish: string
  /** Whether the attempt's wire-attempt report landed. */
  closed: boolean
  /** The attempt's wire-attempt report; `null` until one lands. */
  wire: UsageWireState | null
}

/** One usage chunk of a step that has not settled yet. */
export interface UsagePendingChunk {
  readonly seq: number
  readonly time: number
  readonly turn: number
  readonly step: number
  readonly tokens: UsageTokens
  /** The attempt that reported the chunk. */
  readonly attempt: UsageAttemptState
  /** Whether that attempt is still the open step's latest, so the facts the next pass records reach the row. */
  readonly latest: boolean
}

/** A fold's mutable copy of the chunk it is holding. */
type OpenChunk = { -readonly [K in keyof UsagePendingChunk]: UsagePendingChunk[K] }

/** The request facts one open step accumulates. */
export interface UsageStepState {
  readonly turn: number
  readonly step: number
  /** Whether the log shows the step reached its model request. */
  requested: boolean
  /** Whether a message of the step already settled its row. */
  settled: boolean
  /** Provider-wire attempts the step reported so far. */
  attempts: number
  /** Retries and fallbacks the step recorded so far. */
  retries: number
  /** Seq and time of the event that last proved the request. */
  lastSeq: number
  lastTime: number
  /** The step's latest attempt. */
  latest: UsageAttemptState
}

/** One tool call whose result has not landed: its id, tool name, and dispatch time. */
export type UsageOpenCall = readonly [callId: string, tool: string, time: number]

/**
 * The fold state one session carries between two indexing passes: its
 * unsettled usage chunk, the tool calls whose result it has not read, the
 * route and request parameters its newest request header named, the turn it
 * is inside, and the open step's request facts.
 */
export interface UsageFoldState {
  readonly pendingChunk: UsagePendingChunk | null
  readonly openCalls: readonly UsageOpenCall[]
  /** Provider route of the latest `request/header`; a usage chunk names no route of its own. */
  readonly route: UsageRoute | null
  /** Request parameters of the latest `request/header`; `null` before one lands. */
  readonly params: UsageRequestParams | null
  /** The turn the log has opened but not closed, and when it started; `null` outside a turn. */
  readonly turnStart: { readonly turn: number; readonly time: number } | null
  /** The open step's request facts; `null` outside a step. */
  readonly step: UsageStepState | null
}

/** A provider route, as a request header names it. */
export interface UsageRoute {
  readonly provider: string
  readonly model: string
}

/** State of a session whose log was never folded. */
export const EMPTY_USAGE_FOLD_STATE: UsageFoldState = {
  pendingChunk: null, openCalls: [], route: null, params: null, turnStart: null, step: null,
}

/** A per-session ledger fold over one contiguous run of events. */
export interface UsageFold {
  /**
   * Fold one event of the session log.
   * @param event - the next event in seq order.
   * @returns the rows the event settles.
   */
  push(event: SessionEvent): UsageRow[]
  /**
   * End one pass.
   * @param final - whether the log end is settled: a cold or idle session's open step never continues.
   * @returns the rows the pass end settles.
   */
  finish(final: boolean): UsageRow[]
  /** The state the next pass of this session starts from. */
  state(): UsageFoldState
}

function tokensOf(usage: TokenUsage): UsageTokens {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    reasoningTokens: usage.reasoningTokens ?? 0,
  }
}

/** The fields of a step row that its attempt decides. */
interface UsageOutcome {
  readonly finish: string
  readonly ttftMs: number | null
  readonly decodeMs: number | null
  readonly durationMs: number | null
  readonly code: string
  readonly status: number | null
  readonly endpoint: string
}

/** No tokens: a request that settled without a usage report. */
const NO_TOKENS: UsageTokens = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }

/** The outcome fields of a compaction or title row, whose dispatch path logs no attempt. */
const UNRECORDED_OUTCOME: UsageOutcome = {
  finish: '', ttftMs: null, decodeMs: null, durationMs: null, code: '', status: null, endpoint: '',
}

/** An attempt the log has not detailed yet. */
function openAttempt(): UsageAttemptState {
  return { firstDelta: null, lastDelta: null, finish: '', closed: false, wire: null }
}

/** The origin of a wire URL; `''` when the URL names none. */
function endpointOf(url: string): string {
  try {
    const { origin } = new URL(url)
    return origin === 'null' ? '' : origin
  } catch {
    // A URL that does not parse names no endpoint.
    return ''
  }
}

/**
 * State the outcome and timing facts of one attempt as a step row carries
 * them. Only a successful attempt on the wire times a row: its dispatch is
 * the report's time less its duration.
 * @param attempt - the attempt's log facts; `null` when the log holds none.
 * @returns the row's outcome fields.
 */
function outcomeOf(attempt: UsageAttemptState | null): UsageOutcome {
  const wire = attempt === null ? null : attempt.wire
  const firstDelta = attempt === null ? null : attempt.firstDelta
  const lastDelta = attempt === null ? null : attempt.lastDelta
  let finish = ''
  if (attempt !== null && attempt.finish !== '') {
    finish = attempt.finish
  } else if (wire !== null) {
    finish = wire.outcome === 'success' ? 'stop' : wire.outcome === 'aborted' ? 'aborted' : 'error'
  }
  if (wire === null || wire.outcome !== 'success') {
    return {
      finish,
      ttftMs: null,
      decodeMs: null,
      durationMs: null,
      code: wire === null ? '' : wire.code,
      status: wire === null ? null : wire.status,
      endpoint: wire === null ? '' : wire.endpoint,
    }
  }
  return {
    finish,
    ttftMs: firstDelta !== null && firstDelta >= wire.dispatchedAt ? firstDelta - wire.dispatchedAt : null,
    decodeMs: firstDelta !== null && lastDelta !== null ? Math.max(0, lastDelta - firstDelta) : null,
    durationMs: wire.durationMs,
    code: '',
    status: null,
    endpoint: wire.endpoint,
  }
}

/** The identity and route a step row settles under. */
interface StepRowAnchor {
  readonly seq: number
  readonly time: number
  readonly turn: number
  readonly step: number
  readonly provider: string
  readonly model: string
}

function stepRow(
  sessionId: SessionId,
  anchor: StepRowAnchor,
  tokens: UsageTokens,
  slot: UsageStepState | null,
  attempt: UsageAttemptState | null,
  params: UsageRequestParams | null,
  lineage: UsageLineage,
  interrupted = false,
): UsageLlmRow {
  const outcome = outcomeOf(attempt)
  return {
    family: 'llm',
    sessionId,
    seq: anchor.seq,
    time: anchor.time,
    turn: anchor.turn,
    step: anchor.step,
    kind: 'step',
    provider: anchor.provider,
    model: anchor.model,
    ...tokens,
    ...outcome,
    finish: interrupted ? 'aborted' : outcome.finish,
    attempts: slot === null ? 0 : slot.attempts,
    retries: slot === null ? 0 : slot.retries,
    params,
    ...lineage,
  }
}

/** Whether an open step is the one `(turn, step)` names. */
function isOpen(step: UsageStepState | null, turn: number, stepNumber: number): step is UsageStepState {
  return step !== null && step.turn === turn && step.step === stepNumber
}

/**
 * Create the ledger fold of one session.
 *
 * Events a fork copied from its parent (`seq` below `header.seedLength`) made
 * no request in this session and settle nothing. Every attempt a step's
 * adapter reports on the wire is an `attempt` row at once. The step's model
 * request is one `llm` row: its message settles it, or its `step/end` or a
 * settled log's end settles it as a request that got no message. A step's
 * usage chunk stands in for the message while the attempt that reported it
 * may still close: it becomes the request's row when the message reports no
 * usage, or its own row when a later boundary or a newer chunk of the same
 * step proves that attempt closed.
 * @param header - session whose rows are minted.
 * @param state - state a previous pass of this session ended with.
 * @returns the fold to drive over the session's next events.
 */
export function createUsageFold(header: SessionHeader, state: UsageFoldState = EMPTY_USAGE_FOLD_STATE): UsageFold {
  const sessionId = header.id
  const seedLength = header.seedLength ?? 0
  const lineage: UsageLineage = {
    parentSessionId: header.parentSession ?? null,
    origin: header.origin ?? null,
    delegationDepth: header.delegationDepth ?? null,
    agentProfile: header.agentProfile ?? null,
  }
  let pending: OpenChunk | null = state.pendingChunk === null ? null : { ...state.pendingChunk }
  const openCalls = new Map(state.openCalls.map(([callId, tool, time]) => [callId, { name: tool, time }]))
  let route = state.route
  let params: UsageRequestParams | null = state.params ?? null
  let turnStart: { turn: number; time: number } | null = state.turnStart ?? null
  let step = state.step === null ? null : { ...state.step, latest: { ...state.step.latest } }
  // A chunk of the open step's latest attempt shares that attempt again.
  if (pending !== null && pending.latest && step !== null) pending.attempt = step.latest
  /** Open the step's next attempt; a chunk the closed attempt reported no longer rides the latest one. */
  const rotate = (slot: UsageStepState): void => {
    if (pending !== null && pending.latest) pending.latest = false
    slot.latest = openAttempt()
  }
  /** Count the attempt an event proves; a chunk that is not a finish chunk opens the next attempt of a closed one. */
  const prove = (event: SessionEvent, turn: number, stepNumber: number, opensAttempt: boolean): UsageAttemptState | null => {
    if (!isOpen(step, turn, stepNumber)) return null
    step.requested = true
    step.lastSeq = event.seq
    step.lastTime = event.time
    if (opensAttempt && step.latest.closed) rotate(step)
    return step.latest
  }
  /** The row of a step whose request settled without a message of its own. */
  const unfinishedRow = (slot: UsageStepState, seq: number, time: number): UsageLlmRow =>
    stepRow(sessionId, { seq, time, turn: slot.turn, step: slot.step, provider: route?.provider ?? '', model: route?.model ?? '' }, NO_TOKENS, slot, slot.latest, params, lineage, false)
  /** Whether the unsettled usage chunk belongs to the step `(turn, step)` names. */
  const pendingIs = (turn: number, stepNumber: number): boolean =>
    pending !== null && pending.turn === turn && pending.step === stepNumber
  const settleChunk = (rows: UsageRow[]): void => {
    if (pending === null) return
    rows.push(stepRow(
      sessionId,
      { seq: pending.seq, time: pending.time, turn: pending.turn, step: pending.step, provider: route?.provider ?? '', model: route?.model ?? '' },
      pending.tokens,
      isOpen(step, pending.turn, pending.step) ? step : null,
      pending.attempt,
      params,
      lineage,
    ))
    pending = null
  }
  return {
    push(event) {
      const rows: UsageRow[] = []
      if (event.seq < seedLength) return rows
      switch (event.type) {
        case 'step/start':
          if (pending !== null && (pending.turn !== event.data.turn || pending.step !== event.data.step)) settleChunk(rows)
          if (pending !== null) pending.latest = false
          step = {
            turn: event.data.turn, step: event.data.step, requested: false, settled: false, attempts: 0, retries: 0,
            lastSeq: event.seq, lastTime: event.time, latest: openAttempt(),
          }
          break
        case 'request/header': {
          const { config } = event.data.header
          route = { provider: config.provider, model: config.model }
          params = config.maxTokens === undefined && config.temperature === undefined && config.stop === undefined
            && config.reasoningEffort === undefined
            ? null
            : {
              maxTokens: config.maxTokens ?? null,
              temperature: config.temperature ?? null,
              stopSequences: config.stop === undefined ? null : [...config.stop],
              reasoningEffort: config.reasoningEffort ?? null,
            }
          break
        }
        case 'assistant/chunk': {
          const { data } = event
          if (data.chunk.type === 'usage') {
            // Adapters report at most one usage chunk per request, so a second
            // chunk for one step is a retried attempt: the earlier one is its own row.
            settleChunk(rows)
            pending = {
              seq: event.seq,
              time: event.time,
              turn: data.turn,
              step: data.step,
              tokens: tokensOf(data.chunk.usage),
              attempt: prove(event, data.turn, data.step, true) ?? openAttempt(),
              latest: isOpen(step, data.turn, data.step),
            }
            break
          }
          if (data.chunk.type === 'finish') {
            const attempt = prove(event, data.turn, data.step, false)
            if (attempt !== null) attempt.finish = data.chunk.reason.kind
            break
          }
          const attempt = prove(event, data.turn, data.step, true)
          if (attempt !== null && isTokenDelta(data.chunk)) {
            if (attempt.firstDelta === null) attempt.firstDelta = event.time
            attempt.lastDelta = event.time
          }
          break
        }
        case 'llm/wire-attempt': {
          const { data } = event
          const endpoint = endpointOf(data.url)
          const code = data.failure?.code ?? ''
          const status = data.response?.status ?? null
          rows.push({
            family: 'attempt', sessionId, seq: event.seq, time: event.time, turn: data.turn, step: data.step,
            provider: data.provider, model: data.model, api: data.api, endpoint,
            attempt: data.attempt, outcome: data.outcome, status, code, durationMs: data.durationMs,
            requestBytes: data.request.bytes, retryAfterMs: data.failure?.providerRetryAfterMs ?? null,
            ...lineage,
          })
          if (isOpen(step, data.turn, data.step)) {
            step.attempts += 1
            step.requested = true
            step.lastSeq = event.seq
            step.lastTime = event.time
            step.latest.wire = {
              outcome: data.outcome, code, status, durationMs: data.durationMs, endpoint, dispatchedAt: event.time - data.durationMs,
            }
            step.latest.closed = true
          }
          break
        }
        case 'llm/retry':
        case 'model/fallback': {
          const { data } = event
          if (!isOpen(step, data.turn, data.step)) break
          step.retries += 1
          step.requested = true
          step.lastSeq = event.seq
          step.lastTime = event.time
          rotate(step)
          break
        }
        case 'assistant/message': {
          const { data } = event
          const sameStep = pendingIs(data.turn, data.step)
          const slot = isOpen(step, data.turn, data.step) ? step : null
          if (data.usage === undefined && sameStep) {
            settleChunk(rows)
          } else {
            rows.push(stepRow(
              sessionId,
              {
                seq: event.seq, time: event.time, turn: data.turn, step: data.step,
                provider: data.message.source.provider, model: data.message.source.model,
              },
              data.usage === undefined ? NO_TOKENS : tokensOf(data.usage),
              slot,
              slot === null ? null : slot.latest,
              params,
              lineage,
              data.interrupted === true,
            ))
          }
          if (slot !== null) slot.settled = true
          if (sameStep) pending = null
          break
        }
        case 'step/end': {
          if (pendingIs(event.data.turn, event.data.step)) settleChunk(rows)
          else if (isOpen(step, event.data.turn, event.data.step) && step.requested && !step.settled) {
            rows.push(unfinishedRow(step, event.seq, event.time))
          }
          if (isOpen(step, event.data.turn, event.data.step)) step = null
          break
        }
        case 'turn/start':
          if (pending !== null && pending.turn < event.data.turn) settleChunk(rows)
          turnStart = { turn: event.data.turn, time: event.time }
          rows.push({
            family: 'turn', sessionId, seq: event.seq, time: event.time, turn: event.data.turn, step: null,
            kind: 'start', finish: '', durationMs: null,
            ...lineage,
          })
          break
        case 'turn/end': {
          if (pending !== null && pending.turn <= event.data.turn) settleChunk(rows)
          const started = turnStart !== null && turnStart.turn === event.data.turn ? turnStart : null
          turnStart = null
          rows.push({
            family: 'turn', sessionId, seq: event.seq, time: event.time, turn: event.data.turn, step: null,
            kind: 'end', finish: event.data.reason.kind,
            durationMs: started === null ? null : Math.max(0, event.time - started.time),
            ...lineage,
          })
          break
        }
        case 'compaction/summary':
          if (event.data.usage !== undefined) {
            rows.push(auxiliaryRow(sessionId, event, 'compaction', { provider: event.data.provider, model: event.data.model }, event.data.usage, lineage))
          }
          break
        case 'session/title': {
          const { source, usage } = event.data
          if (usage !== undefined && source.kind === 'provider') {
            rows.push(auxiliaryRow(sessionId, event, 'title', { provider: source.model?.provider ?? '', model: source.model?.model ?? '' }, usage, lineage))
          }
          break
        }
        case 'tool/call':
          openCalls.set(event.data.callId, { name: event.data.name, time: event.time })
          break
        case 'tool/result': {
          const { data } = event
          const callId = data.message.source.callId
          const call = openCalls.get(callId)
          openCalls.delete(callId)
          const ok = data.message.content[0].isError !== true
          rows.push({
            family: 'tool', sessionId, seq: event.seq, time: event.time, turn: data.turn, step: data.step,
            tool: call?.name ?? '', callId, ok,
            durationMs: call === undefined ? null : Math.max(0, event.time - call.time),
            ...lineage,
          })
          if (data.usage !== undefined) {
            rows.push({
              family: 'vendor', sessionId, seq: event.seq, time: event.time, turn: data.turn, step: data.step,
              tool: call?.name ?? '', vendor: data.usage.vendor, requests: data.usage.requests,
              ok, callId,
              durationMs: call === undefined ? null : Math.max(0, event.time - call.time),
              ...lineage,
            })
          }
          break
        }
        case 'tool/code-dispatch':
          if (event.data.usage !== undefined) {
            rows.push({
              family: 'vendor', sessionId, seq: event.seq, time: event.time, turn: null, step: null,
              tool: event.data.name, vendor: event.data.usage.vendor, requests: event.data.usage.requests,
              ok: !event.data.isError, callId: null,
              durationMs: null,
              ...lineage,
            })
          }
          break
        default:
          break
      }
      return rows
    },
    finish(final) {
      const rows: UsageRow[] = []
      if (!final) return rows
      const chunkIsStep = pending !== null && isOpen(step, pending.turn, pending.step)
      settleChunk(rows)
      if (!chunkIsStep && step !== null && step.requested && !step.settled) rows.push(unfinishedRow(step, step.lastSeq, step.lastTime))
      step = null
      return rows
    },
    state: () => ({
      pendingChunk: pending === null ? null : { ...pending, attempt: { ...pending.attempt } },
      openCalls: [...openCalls].map(([callId, call]) => [callId, call.name, call.time]),
      route,
      params,
      turnStart: turnStart === null ? null : { ...turnStart },
      step: step === null ? null : { ...step, latest: { ...step.latest } },
    }),
  }
}

/** An `llm` row outside any step: a compaction summary or a title request, whose dispatch path logs no attempt. */
function auxiliaryRow(
  sessionId: SessionId,
  event: SessionEvent,
  kind: 'compaction' | 'title',
  route: UsageRoute,
  usage: TokenUsage,
  lineage: UsageLineage,
): UsageLlmRow {
  return {
    family: 'llm',
    sessionId,
    seq: event.seq,
    time: event.time,
    turn: null,
    step: null,
    kind,
    provider: route.provider,
    model: route.model,
    ...tokensOf(usage),
    ...UNRECORDED_OUTCOME,
    attempts: 0,
    retries: 0,
    params: null,
    ...lineage,
  }
}

/** A ledger read: rows after a cursor, optionally narrowed. */
export interface SessionUsageReadRequest {
  /** Continuation of an earlier read; absent starts at the first row. */
  after?: SessionUsageCursor
  /** Rows per page; at most {@link SESSION_QUERY_USAGE_MAX_LIMIT}, default {@link SESSION_QUERY_USAGE_DEFAULT_LIMIT}. */
  limit?: number
  /** Read one family only; absent reads all five. */
  family?: UsageFamily
  /** Read these sessions only; at most {@link SESSION_QUERY_USAGE_MAX_SESSIONS}. */
  sessionIds?: readonly SessionId[]
}

/** One page of the ledger. */
export interface SessionUsageReadPage {
  readonly rows: readonly UsageRow[]
  readonly deletions: readonly UsageDeletion[]
  /** Sessions with an unsettled model request; their rows land on a later read. */
  readonly pendingSessions: number
  /** Continuation; absent when the ledger holds no further row. */
  readonly nextCursor?: SessionUsageCursor
  /** The cursor named a ledger that no longer exists, so this page started at the first row. */
  readonly restarted?: true
}

/** Time bucket of a summary group; buckets are UTC. */
export type UsageBucket = 'minute' | 'hour' | 'day'

/** A summary group key. `bucket` requires a `bucket` width. */
export type UsageDimension =
  | 'bucket'
  | 'session'
  | 'provider'
  | 'model'
  | 'endpoint'
  | 'kind'
  | 'finish'
  | 'api'
  | 'outcome'
  | 'status'
  | 'code'
  | 'tool'
  | 'vendor'
  | 'ok'

/** The group keys each family's rows carry. */
export const USAGE_DIMENSIONS: Readonly<Record<UsageFamily, readonly UsageDimension[]>> = {
  llm: ['bucket', 'session', 'provider', 'model', 'endpoint', 'kind', 'finish'],
  attempt: ['bucket', 'session', 'provider', 'model', 'endpoint', 'api', 'outcome', 'status', 'code'],
  vendor: ['bucket', 'session', 'tool', 'vendor', 'ok'],
  turn: ['bucket', 'session', 'kind', 'finish'],
  tool: ['bucket', 'session', 'tool', 'ok'],
}

/**
 * A distribution a summary computes per group. `tokensPerSecond` is a row's
 * reported output tokens over its decode span.
 */
export type UsageStat = 'ttftMs' | 'decodeMs' | 'durationMs' | 'tokensPerSecond' | 'inputTokens' | 'outputTokens'

/** The stats each family's rows carry. */
export const USAGE_STATS: Readonly<Record<UsageFamily, readonly UsageStat[]>> = {
  llm: ['ttftMs', 'decodeMs', 'durationMs', 'tokensPerSecond', 'inputTokens', 'outputTokens'],
  attempt: ['durationMs'],
  vendor: ['durationMs'],
  turn: ['durationMs'],
  tool: ['durationMs'],
}

/** Nearest-rank distribution of one measure over the rows of a group; a row without the measure is no sample. */
export interface UsageStatSummary {
  /** Samples the measure counted. */
  readonly count: number
  readonly min: number | null
  readonly p50: number | null
  readonly p95: number | null
  readonly p99: number | null
  readonly max: number | null
  readonly mean: number | null
}

/** The stats a summary request named, each under its own name. */
export type UsageStats = Readonly<Partial<Record<UsageStat, UsageStatSummary>>>

/** Fixed bucket boundaries (ms) of the cumulative duration histograms: the OTel GenAI duration buckets, extended for long inferences. */
export const SESSION_QUERY_USAGE_DURATION_BUCKETS_MS: readonly number[] =
  [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000, 300000, 600000]

/** Fixed bucket boundaries of the cumulative per-request token histograms: the OTel GenAI token buckets. */
export const SESSION_QUERY_USAGE_TOKEN_BUCKETS: readonly number[] =
  [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864]

/** One fixed-bucket histogram of a cumulative snapshot. */
export interface UsageHistogram {
  /** Upper bounds of the buckets, ascending; values above the last boundary fall only into `count`. */
  readonly boundaries: readonly number[]
  /** Observations at or below each boundary, in boundary order. */
  readonly counts: readonly number[]
  /** All observations: the `+Inf` bucket. */
  readonly count: number
  /** Sum of all observations; divides by `count` for the mean. */
  readonly sum: number
}

/** The counters of a cumulative snapshot. */
export interface UsageCumulativeCounters {
  /** Model requests, whether or not they succeeded. */
  readonly requests: number
  /** Provider-wire attempts. */
  readonly attempts: number
  /** Tool calls, whatever tool they named and whether or not they reported usage. */
  readonly toolCalls: number
  /** Turns a `turn/end` settled. */
  readonly turns: number
  /** External service requests the metered tools reported. */
  readonly vendorRequests: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly reasoningTokens: number
}

/** The fixed-bucket histograms of a cumulative snapshot, over the `llm` rows that carry the measure. */
export interface UsageCumulativeHistograms {
  readonly ttftMs: UsageHistogram
  readonly decodeMs: UsageHistogram
  readonly durationMs: UsageHistogram
  readonly inputTokens: UsageHistogram
  readonly outputTokens: UsageHistogram
}

/**
 * The cumulative snapshot of the whole ledger since the serving process
 * started: counters and fixed-bucket histograms that a consumer samples on
 * its own interval and differences, the way a Prometheus scraper works. Rows
 * settled before `startTime` count nowhere, so deleting a session that no
 * live run settled cannot lower a counter; deleting a session this run
 * settled can, and remains the snapshot's one non-monotonic edge.
 */
export interface SessionUsageCumulativeSnapshot {
  /** When the serving process started (epoch ms); the snapshot's zero. A changed `startTime` means the counters restarted. */
  readonly startTime: number
  /** Sessions whose in-flight model request has not settled. */
  readonly pendingSessions: number
  readonly counters: UsageCumulativeCounters
  readonly histograms: UsageCumulativeHistograms
}

/** The request of a cumulative snapshot. */
export interface SessionUsageCumulativeRequest {
  readonly cumulative: true
}

/** A time-windowed summary of one family. */
export interface SessionUsageGroupedSummaryRequest {
  readonly family: UsageFamily
  /** Inclusive lower bound of the settling event's time (epoch ms). */
  readonly from?: number
  /** Exclusive upper bound of the settling event's time (epoch ms). */
  readonly to?: number
  readonly bucket?: UsageBucket
  /** Group keys, in row order; empty returns totals only. */
  readonly by?: readonly UsageDimension[]
  /** Distributions to compute per group and over the window; absent computes none. */
  readonly stats?: readonly UsageStat[]
  /** Summarize these sessions only; at most {@link SESSION_QUERY_USAGE_MAX_SESSIONS}. */
  readonly sessionIds?: readonly SessionId[]
}

/** A usage summary request: one family's windowed groups, or the whole-ledger cumulative snapshot. */
export type SessionUsageSummaryRequest = SessionUsageGroupedSummaryRequest | SessionUsageCumulativeRequest

/** Request and time totals of one `llm` group. */
export interface UsageLlmTotals extends UsageTokens {
  readonly requests: number
  readonly firstTime: number | null
  readonly lastTime: number | null
}

/** Request and time totals of one `attempt` or `vendor` group. */
export interface UsageRequestTotals {
  readonly requests: number
  readonly firstTime: number | null
  readonly lastTime: number | null
}

/** One `llm` group: the requested keys, then its totals and stats. */
export type UsageLlmSummaryRow = UsageLlmTotals & {
  readonly bucket?: string
  readonly sessionId?: SessionId
  readonly provider?: string
  readonly model?: string
  readonly endpoint?: string
  readonly kind?: UsageLlmKind
  readonly finish?: string
  readonly stats?: UsageStats
}

/** One `attempt` group: the requested keys, then its totals and stats. */
export type UsageAttemptSummaryRow = UsageRequestTotals & {
  readonly bucket?: string
  readonly sessionId?: SessionId
  readonly provider?: string
  readonly model?: string
  readonly endpoint?: string
  readonly api?: string
  readonly outcome?: UsageAttemptOutcome
  readonly status?: number | null
  readonly code?: string
  readonly stats?: UsageStats
}

/** One `vendor` group: the requested keys, then its totals and stats. */
export type UsageVendorSummaryRow = UsageRequestTotals & {
  readonly bucket?: string
  readonly sessionId?: SessionId
  readonly tool?: string
  readonly vendor?: string
  readonly ok?: boolean
  readonly stats?: UsageStats
}

/** One `turn` group: the requested keys, then its totals and stats. */
export type UsageTurnSummaryRow = UsageRequestTotals & {
  readonly bucket?: string
  readonly sessionId?: SessionId
  readonly kind?: 'start' | 'end'
  readonly finish?: string
  readonly stats?: UsageStats
}

/** One `tool` group: the requested keys, then its totals and stats. */
export type UsageToolSummaryRow = UsageRequestTotals & {
  readonly bucket?: string
  readonly sessionId?: SessionId
  readonly tool?: string
  readonly ok?: boolean
  readonly stats?: UsageStats
}

/** The summary of one family: its groups, and the window totals with the stats the request named. */
export type SessionUsageSummary =
  | {
    readonly family: 'llm'
    readonly rows: readonly UsageLlmSummaryRow[]
    readonly totals: UsageLlmTotals & { readonly stats?: UsageStats }
  }
  | {
    readonly family: 'attempt'
    readonly rows: readonly UsageAttemptSummaryRow[]
    readonly totals: UsageRequestTotals & { readonly stats?: UsageStats }
  }
  | {
    readonly family: 'vendor'
    readonly rows: readonly UsageVendorSummaryRow[]
    readonly totals: UsageRequestTotals & { readonly stats?: UsageStats }
  }
  | {
    readonly family: 'turn'
    readonly rows: readonly UsageTurnSummaryRow[]
    readonly totals: UsageRequestTotals & { readonly stats?: UsageStats }
  }
  | {
    readonly family: 'tool'
    readonly rows: readonly UsageToolSummaryRow[]
    readonly totals: UsageRequestTotals & { readonly stats?: UsageStats }
  }

/** The summary page of one request: one family's groups and totals, or the whole-ledger cumulative snapshot. */
export type SessionUsageSummaryPage = (SessionUsageSummary & {
  readonly pendingSessions: number
}) | SessionUsageCumulativeSnapshot

/** A decoded ledger position: the ledger a reader was in, and the last row id it saw there. */
export interface UsageCursorPosition {
  readonly epoch: string
  readonly id: number
}

/** A validated ledger read. `after` is absent for a read that starts at the first row. */
export interface NormalizedUsageRead {
  readonly after: UsageCursorPosition | undefined
  readonly limit: number
  readonly family: UsageFamily | undefined
  readonly sessionIds: readonly SessionId[] | undefined
}

/** A validated grouped summary. */
export interface NormalizedGroupedUsageSummary {
  readonly family: UsageFamily
  readonly from: number | undefined
  readonly to: number | undefined
  readonly bucket: UsageBucket | undefined
  readonly by: readonly UsageDimension[]
  readonly stats: readonly UsageStat[]
  readonly sessionIds: readonly SessionId[] | undefined
}

/** A validated summary request: the grouped form, or the cumulative snapshot's marker. */
export type NormalizedUsageSummary = NormalizedGroupedUsageSummary | { readonly cumulative: true }

/**
 * Validate and default one ledger read.
 * @param request - the caller's read.
 * @returns the read a provider executes.
 * @throws SessionQueryError `SESSION_QUERY_INVALID_CURSOR`, `SESSION_QUERY_INVALID_LIMIT`, or `SESSION_QUERY_INVALID_FILTER`.
 */
export function normalizeUsageReadRequest(request: SessionUsageReadRequest): NormalizedUsageRead {
  const limit = request.limit ?? SESSION_QUERY_USAGE_DEFAULT_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_QUERY_USAGE_MAX_LIMIT) {
    throw new SessionQueryError(
      `usage limit must be an integer between 1 and ${SESSION_QUERY_USAGE_MAX_LIMIT}`,
      'SESSION_QUERY_INVALID_LIMIT',
    )
  }
  return {
    after: request.after === undefined ? undefined : decodeUsageCursor(request.after),
    limit,
    family: request.family,
    sessionIds: normalizeUsageSessionIds(request.sessionIds),
  }
}

/**
 * Validate one summary request.
 * @param request - the caller's summary.
 * @returns the summary a provider executes: the cumulative marker, or the grouped form
 *   with its group keys and stats deduplicated in first-occurrence order.
 * @throws SessionQueryError `SESSION_QUERY_INVALID_FILTER`.
 */
export function normalizeUsageSummaryRequest(request: SessionUsageSummaryRequest): NormalizedUsageSummary {
  if ('cumulative' in request) {
    // The request type is a hint for callers, not a guarantee: a wire payload reaches here untyped.
    if ((request as { cumulative?: unknown }).cumulative !== true) {
      throw new SessionQueryError('usage summary "cumulative" must be true', 'SESSION_QUERY_INVALID_FILTER')
    }
    if (Object.keys(request).length > 1) {
      throw new SessionQueryError('a cumulative usage summary accepts no other field', 'SESSION_QUERY_INVALID_FILTER')
    }
    return { cumulative: true }
  }
  // The request type is a hint for callers, not a guarantee: a wire payload reaches here untyped.
  const families: readonly string[] = ['llm', 'attempt', 'vendor', 'turn', 'tool']
  if (!families.includes(request.family)) {
    throw new SessionQueryError(
      'usage summary family must be "llm", "attempt", "vendor", "turn", or "tool"',
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
  const family = request.family
  const from = request.from ?? undefined
  const to = request.to ?? undefined
  if ((from !== undefined && !isTime(from)) || (to !== undefined && !isTime(to)) || (from !== undefined && to !== undefined && to < from)) {
    throw new SessionQueryError('usage summary bounds must be epoch milliseconds with "to" not before "from"', 'SESSION_QUERY_INVALID_FILTER')
  }
  const buckets: readonly string[] = ['minute', 'hour', 'day']
  const requested = request.bucket
  if (requested !== undefined && !buckets.includes(requested)) {
    throw new SessionQueryError('usage summary bucket must be "minute", "hour", or "day"', 'SESSION_QUERY_INVALID_FILTER')
  }
  const bucket = requested
  const allowed = USAGE_DIMENSIONS[family]
  const by: UsageDimension[] = []
  for (const dimension of request.by ?? []) {
    if (!allowed.includes(dimension) || (dimension === 'bucket' && bucket === undefined)) {
      throw new SessionQueryError(
        `usage summary cannot group an "${family}" ledger by "${dimension}"${dimension === 'bucket' && bucket === undefined ? ' without a bucket width' : ''}`,
        'SESSION_QUERY_INVALID_FILTER',
      )
    }
    if (!by.includes(dimension)) by.push(dimension)
  }
  const stats: UsageStat[] = []
  for (const stat of request.stats ?? []) {
    if (!USAGE_STATS[family].includes(stat)) {
      throw new SessionQueryError(`usage summary cannot compute "${stat}" for an "${family}" ledger`, 'SESSION_QUERY_INVALID_FILTER')
    }
    if (!stats.includes(stat)) stats.push(stat)
  }
  return { family, from, to, bucket, by, stats, sessionIds: normalizeUsageSessionIds(request.sessionIds) }
}

function isTime(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function normalizeUsageSessionIds(sessionIds: readonly SessionId[] | undefined): readonly SessionId[] | undefined {
  if (sessionIds === undefined) return undefined
  if (sessionIds.length > SESSION_QUERY_USAGE_MAX_SESSIONS || sessionIds.some(id => id.length === 0)) {
    throw new SessionQueryError(
      `usage sessionIds must list at most ${SESSION_QUERY_USAGE_MAX_SESSIONS} non-empty session ids`,
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
  return [...new Set(sessionIds)]
}

/**
 * Decode one ledger position.
 * @param cursor - an opaque cursor an earlier read returned.
 * @returns the ledger identity and the last row id the reader has seen.
 * @throws SessionQueryError `SESSION_QUERY_INVALID_CURSOR` when the cursor is not a ledger position.
 */
export function decodeUsageCursor(cursor: SessionUsageCursor): UsageCursorPosition {
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch (error: unknown) {
    throw invalidUsageCursor(error)
  }
  const { version, epoch, id } = (typeof decoded === 'object' && decoded !== null ? decoded : {}) as Record<string, unknown>
  if (version !== 1 || typeof epoch !== 'string' || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
    throw invalidUsageCursor(new Error('cursor is not a usage ledger position'))
  }
  return { epoch, id }
}

/**
 * Encode one ledger position.
 * @param position - the ledger identity and the last row id the reader has seen.
 * @returns the opaque cursor a later read continues from.
 */
export function encodeUsageCursor(position: UsageCursorPosition): SessionUsageCursor {
  return SessionUsageCursor(Buffer.from(JSON.stringify({ version: 1, ...position }), 'utf8').toString('base64url'))
}

function invalidUsageCursor(cause: unknown): SessionQueryError {
  return new SessionQueryError('usage cursor is invalid', 'SESSION_QUERY_INVALID_CURSOR', { cause })
}
