/**
 * Single replay-aware token-meter service for request and surface pressure.
 *
 * @module @deepseek-ai/dsh-token-meter
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { BlockAssembler, deepFreeze } from '@deepseek-ai/dsh-llm'
import type { Message, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { EpochHeader, Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals, isSurfaceEvent } from '@deepseek-ai/dsh-session'
// Type-only: resolves the optional projection registry Context declaration.
import type {} from '@deepseek-ai/dsh-session-projection'
import type {
  TokenMeasurement,
  TokenMeasurementBaseline,
  TokenMeterConfig,
  TokenSurfaceNode,
} from './types.ts'
import { contextBreakdownProjectionDefinition } from './breakdown-projection.ts'
import { contextPressureProjectionDefinition, tokenUsageProjectionDefinition } from './usage-projection.ts'
import { estimateContent, estimateHeader, estimateMessage, ROLE_OVERHEAD } from './estimate.ts'
import { foldSurfaceTokens } from './surface-fold.ts'

export type * from './types.ts'
export { estimateContent, estimateHeader, estimateMessage, estimateSystemTokens, estimateToolsTokens } from './estimate.ts'

interface MeasurementAnchor {
  readonly header: EpochHeader | undefined
  readonly surfaceTokens: number
  readonly baseline: Exclude<TokenMeasurementBaseline, { kind: 'none' }>
}

/**
 * One session's replay state: what {@link TokenMeter.measure} serves and what
 * the fold continues from. A live meter stores the state, as
 * {@link StoredReplayState}, while a session's `turn/end` is published, and a
 * windowed restore resumes from a stored state whose `consumedEvents` is the
 * first sequence the window holds.
 */
interface ReplayState {
  consumedEvents: number
  header: EpochHeader | undefined
  surface: TokenSurfaceNode[]
  surfaceTokens: number
  stepStart: { turn: number; step: number; surfaceTokens: number } | undefined
  anchor: MeasurementAnchor | undefined
}

/** Key of the replay state a live meter stores at a session's turn boundaries. */
const CHECKPOINT_KEY = 'token-meter'

/** A measurement anchor as a stored replay state carries it. */
interface StoredAnchor {
  readonly header?: EpochHeader
  readonly surfaceTokens: number
  readonly baseline: Exclude<TokenMeasurementBaseline, { kind: 'none' }>
}

/**
 * A replay state as a live meter stores it: every field of {@link ReplayState}
 * except the optional sections that are absent, which lossless JSON cannot
 * carry as `undefined`.
 */
interface StoredReplayState {
  readonly consumedEvents: number
  readonly header?: EpochHeader
  readonly surface: TokenSurfaceNode[]
  readonly surfaceTokens: number
  readonly stepStart?: NonNullable<ReplayState['stepStart']>
  readonly anchor?: StoredAnchor
}

/** The stored form of a live replay state. */
function storedState(state: ReplayState): StoredReplayState {
  const anchor = state.anchor
  return {
    consumedEvents: state.consumedEvents,
    ...state.header === undefined ? {} : { header: state.header },
    surface: state.surface,
    surfaceTokens: state.surfaceTokens,
    ...state.stepStart === undefined ? {} : { stepStart: state.stepStart },
    ...anchor === undefined ? {} : {
      anchor: {
        ...anchor.header === undefined ? {} : { header: anchor.header },
        surfaceTokens: anchor.surfaceTokens,
        baseline: anchor.baseline,
      },
    },
  }
}

/** Whether `value` is a plain JSON record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether `value` is a token count. */
function isTokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** Whether `value` is a request envelope a stored replay state may carry. */
function isStoredHeader(value: unknown): value is EpochHeader {
  if (value === undefined) return true
  if (!isRecord(value) || !isRecord(value['config'])) return false
  const { provider, model } = value['config']
  return typeof provider === 'string' && provider !== ''
    && typeof model === 'string' && model !== ''
    && (value['system'] === undefined || typeof value['system'] === 'string')
    && (value['tools'] === undefined || Array.isArray(value['tools']))
}

/** Whether `value` is the priced surface of a stored replay state. */
function isStoredSurface(value: unknown): value is TokenSurfaceNode[] {
  return Array.isArray(value) && value.every(node => isRecord(node)
    && Number.isSafeInteger(node['seq']) && isTokens(node['tokens']))
}

/** Whether `value` is the open step of a stored replay state. */
function isStoredStepStart(value: unknown): value is NonNullable<ReplayState['stepStart']> {
  if (value === undefined) return true
  return isRecord(value) && Number.isSafeInteger(value['turn']) && Number.isSafeInteger(value['step'])
    && isTokens(value['surfaceTokens'])
}

/** Whether `value` is a measurement baseline of a stored replay state. */
function isStoredBaseline(value: unknown): value is TokenMeasurementBaseline {
  if (!isRecord(value) || !isTokens(value['tokens'])) return false
  switch (value['kind']) {
    case 'none':
    case 'estimated':
      return true
    case 'usage':
      return isRecord(value['usage'])
    default:
      return false
  }
}

/** Whether `value` is the usage anchor of a stored replay state, or its absence. */
function isStoredAnchor(value: unknown): value is MeasurementAnchor | undefined {
  if (value === undefined) return true
  return isRecord(value) && isStoredHeader(value['header']) && isTokens(value['surfaceTokens'])
    && isStoredBaseline(value['baseline']) && value['baseline'].kind !== 'none'
}

/**
 * Rebuild the replay state a windowed session resumes from.
 * @param value - the state the session restored for this meter, if any.
 * @param consumedEvents - the first sequence the window holds, which a stored state must have consumed through.
 * @returns the state to resume from, or undefined when none was stored or it is not shaped like one.
 */
function restoreReplayState(value: unknown, consumedEvents: number): ReplayState | undefined {
  if (!isRecord(value) || value['consumedEvents'] !== consumedEvents) return undefined
  const { header, surface, surfaceTokens, stepStart, anchor } = value
  if (!isStoredHeader(header) || !isStoredSurface(surface) || !isTokens(surfaceTokens)
    || !isStoredStepStart(stepStart) || !isStoredAnchor(anchor)) return undefined
  // The restored snapshot is frozen; the fold extends the live surface in place.
  return { consumedEvents, header, surface: [...surface], surfaceTokens, stepStart, anchor }
}

/** Sum disjoint provider usage buckets without double-counting reasoning output. */
function usageTokens(usage: TokenUsage): number {
  return usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
    + usage.outputTokens
}

/** Compare optional envelopes so a headerless estimate can track later surface deltas. */
function optionalHeaderEquals(
  left: EpochHeader | undefined,
  right: EpochHeader | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  return headerEquals(left, right)
}

/** Reject stale or misspelled keys before defaults can hide them. */
function validateConfigKeys(config: TokenMeterConfig): void {
  for (const key of Object.keys(config)) {
    throw new Error(`TokenMeterConfig: unknown key "${key}" (no settings are supported)`)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tokenMeter: TokenMeter
  }
}

/** Replay owner for one service-wide estimator and isolated per-session folds. */
export class TokenMeter extends Service {
  // Schemastery preserves untrusted loader keys on an empty object schema;
  // the public type excludes settings while validateConfigKeys rejects them.
  static Config: z<TokenMeterConfig> = z.object({}) as unknown as z<TokenMeterConfig>

  private readonly states = new WeakMap<Session, ReplayState>()

  constructor(ctx: Context, config: TokenMeterConfig = {}) {
    super(ctx, 'tokenMeter')
    validateConfigKeys(config)

    // Projection registration is an optional child: compositions without the
    // generic registry keep the meter's standalone read shape.
    ctx.inject(['sessionProjections'], (projectionCtx) => {
      projectionCtx.sessionProjections.register(tokenUsageProjectionDefinition)
      projectionCtx.sessionProjections.register(contextPressureProjectionDefinition)
      projectionCtx.sessionProjections.register(contextBreakdownProjectionDefinition)
    })

    // Readers catch up independently, while eager observation bounds ordinary
    // read latency without creating state for sessions no consumer has read.
    ctx.on('session/event', (session, event) => {
      if (!this.states.has(session)) return
      const state = this._sync(session)
      if (event.type === 'turn/end') session.setCheckpointState(CHECKPOINT_KEY, storedState(state))
    })
  }

  /**
   * Measure current request pressure and surface through the durable tail.
   *
   * Provider usage is reused only when the latest successful call's canonical
   * request envelope matches `requestHeader` and its total is no lower than
   * that call's full heuristic anchor; otherwise the complete envelope and
   * surface are heuristically repriced.
   *
   * `requestHeader` affects request pressure only; surface fields always
   * describe the current session surface. Every call clones those positional
   * nodes, so measurement is O(surface).
   *
   * @param session - session to replay through its current durable tail.
   * @param requestHeader - optional effective request envelope replacing the latest logged header.
   * @returns a detached deeply immutable pressure and surface measurement.
   */
  measure(session: Session, requestHeader?: EpochHeader): TokenMeasurement {
    const state = this._sync(session)
    const header = requestHeader === undefined
      ? state.header
      : canonicalHeader(requestHeader)
    const anchor = state.anchor

    let baseline: TokenMeasurementBaseline
    let surfaceDeltaTokens: number
    if (anchor !== undefined && optionalHeaderEquals(anchor.header, header)) {
      baseline = anchor.baseline
      surfaceDeltaTokens = state.surfaceTokens - anchor.surfaceTokens
    } else if (header === undefined && state.surfaceTokens === 0) {
      baseline = { kind: 'none', tokens: 0 }
      surfaceDeltaTokens = 0
    } else {
      baseline = {
        kind: 'estimated',
        tokens: estimateHeader(header) + state.surfaceTokens,
      }
      surfaceDeltaTokens = 0
    }

    return deepFreeze(structuredClone({
      logRevision: state.consumedEvents,
      baseline,
      surfaceDeltaTokens,
      totalTokens: Math.max(0, baseline.tokens + surfaceDeltaTokens),
      surfaceTokens: state.surfaceTokens,
      nodes: state.surface,
    }))
  }

  /**
   * Heuristically price one model-visible message (instance face of the pure
   * `estimateMessage` export from `estimate.ts`).
   * @param message - message to price without mutation.
   * @returns content and role-framing tokens under the fixed service heuristic.
   */
  estimateMessage(message: Message): number {
    return estimateMessage(message)
  }

  /** Catch one session's fold up to the current durable tail. */
  private _sync(session: Session): ReplayState {
    let state = this.states.get(session)
    if (state === undefined) {
      state = this._initialState(session)
      this.states.set(session, state)
    }

    // One absolute sequence at a time: the full snapshot copies the whole log
    // once per append, which every streamed chunk pays. The cursor never
    // precedes the window, so every event visited here is resident.
    session.readEvents(state.consumedEvents, session.seq, (event) => {
      this._foldEvent(session, state, event)
      state.consumedEvents = event.seq + 1
    })
    return state
  }

  /**
   * The replay state one session starts from. A windowed session resumes from
   * the state its live meter stored at the window's boundary; without one it
   * folds the stored prefix once, streaming it.
   */
  private _initialState(session: Session): ReplayState {
    const stored = session.firstResidentSeq
    const restored = stored === 0 ? undefined : restoreReplayState(session.checkpointState(CHECKPOINT_KEY), stored)
    if (restored !== undefined) return restored
    const state: ReplayState = {
      consumedEvents: 0,
      header: undefined,
      surface: [],
      surfaceTokens: 0,
      stepStart: undefined,
      anchor: undefined,
    }
    session.readEvents(0, stored, (event) => {
      this._foldEvent(session, state, event)
    })
    state.consumedEvents = stored
    return state
  }

  /**
   * Validate and prepare every fallible part before mutating replay state.
   * A malformed event remains unread on every retry instead of partially
   * applying the same mutation more than once.
   */
  private _foldEvent(session: Session, state: ReplayState, event: SessionEvent): void {
    let nextHeader = state.header
    let nextStepStart = state.stepStart
    let nextAnchor = state.anchor

    switch (event.type) {
      case 'request/header':
        nextHeader = canonicalHeader(event.data.header)
        break
      case 'step/start':
        if (state.stepStart !== undefined) {
          throw new Error(
            `token meter: step/start at seq ${event.seq} arrived before turn ${state.stepStart.turn}/step ${state.stepStart.step} ended`,
          )
        }
        nextStepStart = { ...event.data, surfaceTokens: state.surfaceTokens }
        break
      case 'step/end':
        if (state.stepStart === undefined
          || state.stepStart.turn !== event.data.turn
          || state.stepStart.step !== event.data.step) {
          throw new Error(`token meter: step/end at seq ${event.seq} has no matching step/start event`)
        }
        nextStepStart = undefined
        break
      default:
        break
    }

    const surface = isSurfaceEvent(event)
      ? foldSurfaceTokens(state.surface, event)
      : undefined

    if (event.type === 'assistant/message') {
      const stepStart = state.stepStart
      if (stepStart === undefined
        || stepStart.turn !== event.data.turn
        || stepStart.step !== event.data.step) {
        throw new Error(`token meter: assistant/message at seq ${event.seq} has no matching step/start event`)
      }

      // assistant/message is surface-mandatory at every append/seed boundary.
      // oxlint-disable-next-line typescript/no-non-null-assertion
      const eventTokens = surface!.tokens
      if (event.data.usage !== undefined && nextHeader !== undefined) {
        const providerAssistantTokens = this._estimateProviderAssistant(
          session,
          event,
          eventTokens,
        )
        const anchorSurfaceTokens = stepStart.surfaceTokens + providerAssistantTokens
        const providerTokens = usageTokens(event.data.usage)
        const estimatedAnchorTokens = estimateHeader(nextHeader) + anchorSurfaceTokens
        nextAnchor = {
          header: nextHeader,
          surfaceTokens: anchorSurfaceTokens,
          // Signed heuristic deltas remain conservative only from an anchor
          // that is at least as large as the matching full heuristic price.
          baseline: providerTokens >= estimatedAnchorTokens
            ? { kind: 'usage', tokens: providerTokens, usage: event.data.usage }
            : { kind: 'estimated', tokens: estimatedAnchorTokens },
        }
      } else {
        const anchorSurfaceTokens = stepStart.surfaceTokens + eventTokens
        nextAnchor = {
          header: nextHeader,
          surfaceTokens: anchorSurfaceTokens,
          baseline: {
            kind: 'estimated',
            tokens: estimateHeader(nextHeader) + anchorSurfaceTokens,
          },
        }
      }
    }

    state.header = nextHeader
    state.stepStart = nextStepStart
    if (surface !== undefined) {
      state.surface = surface.nodes
      state.surfaceTokens += surface.deltaTokens
    }
    state.anchor = nextAnchor
  }

  /**
   * Reassemble provider output from the exact cited chunk seqs for a usage anchor.
   * Missing legacy source seqs conservatively treat the durable output as the
   * provider output; an explicit empty list prices a known empty stream.
   */
  private _estimateProviderAssistant(
    session: Session,
    event: SessionEvent<'assistant/message'>,
    durableEventTokens: number,
  ): number {
    const sourceSeqs = event.sourceEventSeqs
    if (sourceSeqs === undefined) return durableEventTokens

    const assembler = new BlockAssembler()
    const seen = new Set<number>()
    for (const seq of sourceSeqs) {
      if (seq >= event.seq) {
        throw new Error(`token meter: assistant/message at seq ${event.seq} source seq ${seq} is not earlier`)
      }
      if (seen.has(seq)) {
        throw new Error(`token meter: assistant/message at seq ${event.seq} repeats source seq ${seq}`)
      }
      seen.add(seq)
      // Session construction validates contiguous seqs, and the explicit
      // earlier-than-assistant check above therefore guarantees existence:
      // this pass already resolved every sequence below the current one.
      // oxlint-disable-next-line typescript/no-non-null-assertion
      const sourceEvent = session.eventAt(seq)!
      if (sourceEvent.type !== 'assistant/chunk') {
        throw new Error(`token meter: assistant/message at seq ${event.seq} source seq ${seq} is not assistant/chunk`)
      }
      if (sourceEvent.data.turn !== event.data.turn || sourceEvent.data.step !== event.data.step) {
        throw new Error(`token meter: assistant/message at seq ${event.seq} source seq ${seq} belongs to another step`)
      }
      assembler.push(sourceEvent.data.chunk)
    }
    const providerContent = assembler.blocks()
    return providerContent.length === 0 ? 0 : estimateContent(providerContent) + ROLE_OVERHEAD
  }
}

export default TokenMeter
