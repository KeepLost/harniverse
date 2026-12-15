/**
 * Basic replay-aware compaction backend.
 *
 * @module @deepseek-ai/dsh-compaction-basic
 */

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { CompactionEngine, ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import type { CompactionProgressPhase, CompactionResult, CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import type { CompactionId } from '@deepseek-ai/dsh-compaction'
import type { Session } from '@deepseek-ai/dsh-session'
import type { HostProjection } from '@deepseek-ai/dsh-session-projection'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import { CONTEXT_WINDOW_EXCEEDED_CODE, assertNever } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { effectiveModelTarget } from '@deepseek-ai/dsh-model-policy'
// Type-only: makes the optional sibling service available to `ctx.get()`.
import type {} from '@deepseek-ai/dsh-model-policy'
import type { CommandId } from '@deepseek-ai/dsh-commands/brand'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
// Type-only: makes the optional sibling service available to `ctx.get()`.
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { answeredRouteProjectionDefinition } from './answered-route.ts'
import type { AnsweredRoute } from './answered-route.ts'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from './config.ts'
import {
  assertNoActiveCompaction,
  compactSurfaceRegion,
  selectCompactableRange,
  UnhelpfulSummaryError,
} from './region.ts'
import type { RegionDependencies } from './region.ts'
import { summarizeWithLlm } from './summarizer.ts'
import type { SummarizationInput, SummaryResult, SummaryRoute } from './summarizer.ts'
import type {
  BasicCompactionConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedTargetPolicy,
} from './types.ts'

const COMPACTION_SETTINGS_NAMESPACE = 'compaction' as SettingsNamespace

/** Output headroom the route-fit pre-flight keeps below the routed window. */
const FIT_RESERVE_TOKENS = 1_024

interface CompactionSettings {
  readonly thresholdRatio?: number
}

interface CompactionDecision {
  readonly target: Pick<LlmCallConfig, 'provider' | 'model'>
  readonly policy: ResolvedTargetPolicy
}

/** One exact route's view of a session: its occupancy, the route's window, and the policy that applies. */
interface RoutePressure {
  readonly measurement: TokenMeasurement
  readonly info: Awaited<ReturnType<Context['llm']['resolveModelInfo']>>
  readonly contextWindow: number
  readonly spec: ResolvedCompactSpec
  readonly policy: ResolvedTargetPolicy
}

export type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
} from './types.ts'

/** Detach a route that names both provider and model; any other value is no route. */
function completeRoute(route: { provider?: string; model?: string } | undefined): SummaryRoute | undefined {
  if (route === undefined || route.provider === undefined || route.provider.length === 0
    || route.model === undefined || route.model.length === 0) return undefined
  return { provider: route.provider, model: route.model }
}

/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(session: Session): SummaryRoute | undefined {
  return completeRoute(session.requestHeader()?.config)
}

/**
 * Resolve the route that summarizes the conversation and selects its policy
 * override: the route that last answered, then the composed model-policy
 * concrete target for the durable `model/target`, then the latest request
 * header, then the agent options. The route that last answered already
 * accepted this history; the latest header may name a route whose only
 * request overflowed.
 * @param ctx - context whose optional `modelPolicy` service resolves the durable target.
 * @param agent - supplies the session history, fallback model, and session id.
 * @param answered - route recorded on the latest assistant message; `null` before the first one.
 * @returns the first complete route in that order.
 */
function conversationTarget(ctx: Context, agent: Agent, answered: AnsweredRoute): SummaryRoute | undefined {
  const policy = ctx.get('modelPolicy')
  const logicalTarget = effectiveModelTarget(agent.session.events)
  const policyTarget = policy === undefined || logicalTarget === undefined
    ? undefined
    : policy.concreteTarget(agent.session, logicalTarget)
  return completeRoute(answered ?? undefined) ?? completeRoute(policyTarget)
    ?? routedTarget(agent.session) ?? completeRoute(agent.options)
}

/** Wait for an active turn to settle while preserving command cancellation. */
function waitForAgentIdle(agent: Agent, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (agent.status !== 'running') return Promise.resolve()
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => {
    aborted.reject(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return Promise.race([agent.whenIdle(), aborted.promise]).finally(() => {
    signal.removeEventListener('abort', onAbort)
  })
}

const thresholdRatioSchema = z.number()
const retainRatioSchema = z.number()
const retainTokensSchema = z.number().step(1).min(0)
const summarizationProviderSchema = z.string()
const summarizationModelSchema = z.string()
const maxTokensSchema = z.number().step(1).min(1)
const compactionRetriesSchema = z.number().step(1).min(0)
const maxOverflowRetriesSchema = z.number().step(1).min(0)

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: thresholdRatioSchema,
  retainRatio: retainRatioSchema,
  retainTokens: retainTokensSchema,
  summarizationProvider: summarizationProviderSchema,
  summarizationModel: summarizationModelSchema,
  maxTokens: maxTokensSchema,
  compactionRetries: compactionRetriesSchema,
  maxOverflowRetries: maxOverflowRetriesSchema,
})

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * retention, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  static Config: z<BasicCompactionConfig> = z.object({
    thresholdRatio: thresholdRatioSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    maxTokens: maxTokensSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  /** The route that last answered, read per summarization from the host-only unit registered at construction. */
  private readonly answeredRoute: HostProjection<AnsweredRoute>

  private readonly warnedPressureConfigTargets = new Set<string>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()
  private readonly overflowMaxTokens = new WeakMap<Agent, number>()

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    this.answeredRoute = ctx.sessionProjections.registerHost(answeredRouteProjectionDefinition)
    if (this.config.auto) this._registerAutomaticCompaction()
  }

  /** Resolve one target policy with the current optional global threshold override. */
  private targetPolicy(target: Pick<LlmCallConfig, 'provider' | 'model'>): ResolvedTargetPolicy {
    const settings = this.ctx.get('settings')?.get(COMPACTION_SETTINGS_NAMESPACE) as CompactionSettings | undefined
    return resolveTargetPolicy(this.config, target, settings?.thresholdRatio)
  }

  /**
   * Current pressure of one exact route: the measured session occupancy
   * beside the window that route advertises and the policy's threshold.
   * @param agent - the agent whose session is measured.
   * @param target - exact provider/model whose window and policy apply.
   * @param signal - cancellation of the caller's turn.
   * @returns the pressure, or `undefined` when the route's model metadata or
   *   usable window is unavailable.
   */
  private async routePressure(
    agent: Agent,
    target: Pick<LlmCallConfig, 'provider' | 'model'>,
    signal: AbortSignal,
  ): Promise<RoutePressure | undefined> {
    const policy = this.targetPolicy(target)
    let info
    try {
      info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    } catch (_error: unknown) {
      signal.throwIfAborted()
      return undefined
    }
    const contextWindow = info.context?.contextWindow
    if (contextWindow === undefined) return undefined
    let spec
    try {
      spec = resolveCompactSpec(policy, contextWindow)
    } catch (_error: unknown) {
      signal.throwIfAborted()
      return undefined
    }
    return { measurement: this.ctx.tokenMeter.measure(agent.session), info, contextWindow, spec, policy }
  }

  /**
   * Register automatic between-step pressure and model-request overflow
   * recovery. `compactIfNeeded` stays dynamically dispatched so subclass
   * overrides are honored at event time.
   */
  private _registerAutomaticCompaction(): void {
    const { ctx } = this
    const logResult = (result: CompactionResult, trigger: string): void => {
      ctx.logger.info(
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    ctx.on('agent/pre-step', async (
      { agent, messages, signal },
      next,
    ): Promise<PreStepDecision> => {
      // Current user input is appended after this waterfall. Defer pressure
      // until the request boundary so it is visible while compaction yields.
      if (!signal.aborted && !messages.some(message => message.source.kind === 'user')) {
        try {
          const result = await this.compactIfNeeded(agent, 'pressure', signal)
          if (result !== null) logResult(result, 'step pressure')
        } catch (error: unknown) {
          if (error instanceof TargetPressureConfigError) {
            if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
            this.warnedPressureConfigTargets.add(error.targetKey)
          }
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`)
        }
      }
      return next()
    })

    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') {
        this.overflowRetries.delete(agent)
        this.overflowMaxTokens.delete(agent)
      }
    })

    // A successful response starts a fresh overflow-recovery sequence even
    // when tool calls continue the same turn into another request.
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) {
        this.overflowRetries.delete(agent)
        this.overflowMaxTokens.delete(agent)
      }
    })

    // Account for the current input before dispatch. When the pre-step hook
    // deferred for user input, this boundary is what keeps it visible while
    // pressure compaction yields and prevents an avoidable context overflow.
    ctx.on('agent/request', async ({ agent, signal }, next) => {
      const proposed = await next()
      signal.throwIfAborted()
      const target = { provider: proposed.provider, model: proposed.model }
      const pressure = await this.routePressure(agent, target, signal)
      if (pressure === undefined) return proposed
      const { info, policy, contextWindow, spec } = pressure
      let measurement = pressure.measurement
      if (measurement.totalTokens >= spec.thresholdTokens) {
        try {
          const result = await this.compactIfNeeded(agent, 'pressure', signal, { target, policy })
          if (result !== null) {
            this.overflowMaxTokens.delete(agent)
            measurement = ctx.tokenMeter.measure(agent.session)
          }
        } catch (error: unknown) {
          signal.throwIfAborted()
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`request pressure compaction failed: ${message}; continuing with a reduced output budget`)
        }
      }

      // Route-fit pre-flight: a history written under a larger window (model
      // switch, reroute) must shrink before the doomed request is sent. Local
      // providers that silently truncate never surface a provider overflow,
      // so recovery cannot wait for the request-error path. Windows at or
      // below the reserve cannot host a fit margin; only an already-overflowing
      // envelope triggers recovery there.
      const fitTarget = contextWindow > FIT_RESERVE_TOKENS ? contextWindow - FIT_RESERVE_TOKENS : contextWindow
      if (measurement.totalTokens > fitTarget) {
        try {
          await this.compactToFit(agent, fitTarget, target, policy, signal)
          measurement = ctx.tokenMeter.measure(agent.session)
        } catch (error: unknown) {
          signal.throwIfAborted()
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`route-fit compaction failed: ${message}; leaving recovery to the provider error path`)
        }
      }

      const configuredMaxTokens = proposed.maxTokens ?? info.defaultMaxTokens
      const previousOverflowCap = this.overflowMaxTokens.get(agent)
      if (configuredMaxTokens === undefined && previousOverflowCap === undefined) return proposed
      const availableTokens = Math.max(1, contextWindow - measurement.totalTokens)
      const maxTokens = Math.min(
        configuredMaxTokens ?? Number.MAX_SAFE_INTEGER,
        previousOverflowCap ?? Number.MAX_SAFE_INTEGER,
        availableTokens,
      )
      if (maxTokens >= (configuredMaxTokens ?? Number.MAX_SAFE_INTEGER)
        && previousOverflowCap === undefined) return proposed
      return { ...proposed, maxTokens }
    })

    // A reply the output cap cut off continues behind a notice only while the
    // history has room. At the pressure threshold the next step compacts
    // first and no notice is added; a history already past the window fails
    // the turn instead of injecting into it.
    ctx.on('agent/max-tokens', async ({ agent, provider, model, signal }, next) => {
      const pressure = await this.routePressure(agent, { provider, model }, signal)
      if (pressure === undefined) return next()
      const { totalTokens } = pressure.measurement
      if (totalTokens > pressure.contextWindow) {
        return {
          kind: 'fail' as const,
          failure: {
            code: CONTEXT_WINDOW_EXCEEDED_CODE,
            message: `the conversation holds ~${totalTokens} tokens, above the ${pressure.contextWindow}-token `
              + `context window of ${provider}/${model}; the reply stopped at the output cap and cannot continue`,
          },
        }
      }
      if (totalTokens >= pressure.spec.thresholdTokens) return { kind: 'continue' as const }
      return next()
    })

    ctx.on('agent/request-error', async (
      { agent, failure, signal },
      next,
    ) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const target = routedTarget(agent.session)
      if (target === undefined) return next()
      const policy = this.targetPolicy(target)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= policy.maxOverflowRetries) return next()

      const currentMaxTokens = agent.session.requestHeader()?.config.maxTokens
      if (currentMaxTokens !== undefined && currentMaxTokens > 1) {
        const reducedMaxTokens = Math.max(1, Math.floor(currentMaxTokens / 2))
        this.overflowMaxTokens.set(agent, reducedMaxTokens)
        ctx.logger.warn(
          `context-overflow request exceeded ${target.provider}/${target.model} capacity; `
          + `retrying with maxTokens=${reducedMaxTokens}`,
        )
        return { kind: 'retry' }
      }

      const generation = agent.session.surface.replaceGeneration
      let result: CompactionResult | null
      try {
        result = await this.compactIfNeeded(agent, 'context-overflow', signal, { target, policy })
      } catch (recoveryError: unknown) {
        const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        // A model-free prune can land before later summary work fails. That
        // durable reduction is sufficient retry proof; do not discard it just
        // because the optional second phase threw. Cancellation still wins.
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          ctx.logger.warn(
            `context-overflow compaction failed after durable surface progress: ${message}; `
            + 'retrying from the replacement surface',
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        ctx.logger.warn(
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
          `context-overflow compaction failed: ${message}; ${signal.aborted
            ? 'cancellation prevents retry'
            : 'preserving the original request error'}`,
        )
        return next()
      }
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while compaction is awaited.
      if (signal.aborted
        || agent.session.surface.replaceGeneration <= generation) return next()
      if (result !== null) logResult(result, 'context overflow recovery')
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }

  /**
   * Retention budget for one explicit model request: the routed policy's
   * budget, capped at the current open turn. The model asking to release
   * older context is the same judgment a manual `/compact` makes, so a
   * window-scaled budget must not turn the request into a guaranteed no-op
   * below it — but the turn the request runs in stays verbatim, and pairing
   * still holds beyond that.
   * @param session - session whose open turn delimits the verbatim floor.
   * @param measurement - the surface measurement this decision prices.
   * @param policyRetainTokens - the routed target's scaled retention budget.
   * @returns the retention budget for this agent request.
   */
  private agentRequestRetainTokens(
    session: Session,
    measurement: TokenMeasurement,
    policyRetainTokens: number,
  ): number {
    const closedEnd = session.events.findLast(event => event.type === 'turn/end')?.seq ?? -1
    const openTurnStart = session.events.findLast(event => event.type === 'turn/start' && event.seq > closedEnd)?.seq
    if (openTurnStart === undefined) return policyRetainTokens
    const openTurnTokens = measurement.nodes
      .filter(node => node.seq >= openTurnStart)
      .reduce((sum, node) => sum + node.tokens, 0)
    return Math.min(policyRetainTokens, openTurnTokens)
  }

  /**
   * Summarize the replayed conversation region through a direct one-shot
   * `ctx.llm.stream()` call whose prefix reuses the conversation's own system
   * prompt, tools, and messages so the provider's KV cache is not invalidated.
   * Without a configured summary target the call goes to the route that
   * produced the latest assistant message, then the session's durable target,
   * then the latest request header, then the agent options. A model selected
   * for a later request is not used.
   * Override this sole hook for a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies the session history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
    onProgress?: (phase: CompactionProgressPhase, text: string) => void,
  ): Promise<SummaryResult> {
    const target = conversationTarget(this.ctx, agent, this.answeredRoute.stateOf(agent.session))
    const config = target === undefined
      ? this.config
      : this.targetPolicy(target)
    return summarizeWithLlm(this.ctx, config, input, agent, target, signal, onProgress)
  }

  /**
   * Compact for replayed step-boundary pressure, one provider-confirmed context
   * overflow, or an active agent request. Every trigger prices the latest durable
   * routed request envelope. Overflow bypasses threshold and retention; an agent
   * request bypasses only the threshold and performs at most one reduction.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - step pressure, context-overflow recovery, or an agent request.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @param decision - optional policy snapshot captured before asynchronous model resolution.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
    decision?: CompactionDecision,
  ): Promise<CompactionResult | null> {
    const target = decision?.target ?? routedTarget(agent.session)
    if (target === undefined) return null
    const policy = decision?.policy ?? this.targetPolicy(target)
    const meter = this.ctx.tokenMeter
    let measurement = meter.measure(agent.session)
    switch (trigger) {
      case 'context-overflow':
        break
      case 'pressure':
        break
      case 'agent-request':
        break
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }

    // Pruning is optional so compaction-basic remains independently composable.
    // Overflow always qualifies; pressure first resolves the routed model's
    // capacity and checks its target-specific threshold.
    const prune = this.ctx.get('toolResultPruner')

    if (trigger === 'context-overflow') {
      if (prune !== undefined) {
        prune.pruneSession(agent.session)
        measurement = meter.measure(agent.session)
      }
      const range = selectCompactableRange(agent.session, measurement, 0)
      if (range === null) return null
      return this.compactRegion(range.start, range.end, agent, signal)
    }

    const context = (await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)).context
    assertNoActiveCompaction(
      agent.session,
      trigger === 'pressure' ? 'automatic pressure compaction' : 'agent-request compaction',
    )
    const targetKey = `${target.provider}/${target.model}`
    if (context === undefined) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model',
      )
    }
    const spec = resolveCompactSpec(policy, context.contextWindow)
    if (trigger === 'agent-request') {
      const range = selectCompactableRange(
        agent.session,
        measurement,
        this.agentRequestRetainTokens(agent.session, measurement, spec.retainTokens),
      )
      if (range === null) return null
      try {
        return await this.compactRegion(range.start, range.end, agent, signal)
      } catch (error) {
        // A span too small for its summary frame is the model asking too
        // early; the rolled-back attempt stays durable and the tool reports
        // its ordinary no-op instead of an error.
        if (error instanceof UnhelpfulSummaryError) return null
        throw error
      }
    }
    if (measurement.totalTokens < spec.thresholdTokens) return null

    // Once pressure qualifies, land the model-free pass before choosing a
    // summary range, then remeasure through the singleton replay fold.
    if (prune !== undefined) {
      prune.pruneSession(agent.session)
      measurement = meter.measure(agent.session)
    }
    if (measurement.totalTokens < spec.thresholdTokens) return null

    let result: CompactionResult | null = null
    for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
      const range = selectCompactableRange(agent.session, measurement, spec.retainTokens)
      if (range === null) {
        /* v8 ignore else -- concrete replacement preserves a compactable checkpoint; subclass hooks cannot mutate it. */
        if (result === null) return null
        /* v8 ignore next -- paired with the defensive post-success branch above. */
        break
      }
      result = await this.compactRegion(range.start, range.end, agent, signal)
      measurement = meter.measure(agent.session)
      if (measurement.totalTokens < spec.thresholdTokens) return result
    }

    throw new Error(
      `compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts `
      + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
    )
  }

  /**
   * Compact one inclusive positional range from the agent-owned surface using
   * the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - optional summarization cancellation signal.
   * @returns the successful durable compaction result.
   */
  override async compactRegion(
    start: number,
    end: number,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    return compactSurfaceRegion(
      this.regionDependencies(),
      agent.session,
      start,
      end,
      agent,
      { owner: 'current-turn', stability: 'whole-surface' },
      signal,
    )
  }

  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  protected override performCompactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    if (agent.status === 'running') {
      return waitForAgentIdle(agent, signal).then(() => this.performCompactNow(agent, signal, sourceCommandId))
    }
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const range = selectCompactableRange(
            agent.session,
            this.ctx.tokenMeter.measure(agent.session),
            0,
          )
          if (range === null) return null
          return await compactSurfaceRegion(
            this.regionDependencies(),
            agent.session,
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              flush: async () => {
                await this.ctx.sessions.flush(agent.session)
              },
            },
            operationSignal,
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /** Bind the effective token meter and dynamically dispatched summarizer hook. */
  private regionDependencies(): RegionDependencies {
    return {
      meter: this.ctx.tokenMeter,
      summarize: (input, owner, abort, onProgress) => this.summarize(input, owner, abort, onProgress),
      progress: (session, compactionId: CompactionId, phase, text) => {
        this.ctx.emit('compaction/progress', { session, compactionId, phase, text })
      },
    }
  }

  /**
   * Iteratively reduce the session until it fits a routed window, before the
   * request is sent. Each layer halves the retained budget, so recovery
   * converges from the balanced policy toward the minimal prefix while later
   * layers summarize earlier checkpoints (summary-of-summary). Stops without
   * repairing when no distinct compactable range remains; the caller then
   * leaves failure to the provider error path.
   * @param agent - running agent whose open turn owns every layer.
   * @param fitTarget - inclusive ceiling the session must reach.
   * @param target - routed provider/model pair, for diagnostics.
   * @param policy - resolved compaction policy for the routed target.
   * @param signal - live turn cancellation signal forwarded to summarization.
   */
  private async compactToFit(
    agent: Agent,
    fitTarget: number,

    target: Pick<LlmCallConfig, 'provider' | 'model'>,
    policy: ResolvedTargetPolicy,
    signal: AbortSignal,
  ): Promise<void> {
    const { session } = agent
    const spec = resolveCompactSpec(policy, fitTarget + FIT_RESERVE_TOKENS)
    let retain = spec.retainTokens
    let measurement = this.ctx.tokenMeter.measure(session)
    let lastRange: { start: number; end: number } | null = null
    while (measurement.totalTokens > fitTarget) {
      const range = selectCompactableRange(session, measurement, retain)
      // A range that repeats the last one, or none at all, means the retained
      // budget admits no fresh layer; halve before giving up so one oversized
      // starting budget cannot mask smaller valid layers.
      if (range === null
        || (lastRange !== null && range.start === lastRange.start && range.end === lastRange.end)) {
        if (retain === 0) break
        retain = Math.floor(retain / 2)
        continue
      }
      const before = measurement.totalTokens
      lastRange = range
      let result: CompactionResult
      try {
        result = await compactSurfaceRegion(
          this.regionDependencies(),
          session,
          range.start,
          range.end,
          agent,
          { owner: 'current-turn', stability: 'whole-surface' },
          signal,
        )
      } catch (error: unknown) {
        signal.throwIfAborted()
        // A span the summary cannot shrink (a lone checkpoint, or a tail the
        // budget cannot see past) is layer feedback, not a failure: halve the
        // retained budget and try a wider layer.
        /* v8 ignore else -- a zero-budget unhelpful layer needs a fresh lone-checkpoint
           range after every earlier range was consumed; the same-range guard ends the
           loop first, so this arm only guards a degenerate two-node surface */
        if (error instanceof UnhelpfulSummaryError && retain > 0) {
          retain = Math.floor(retain / 2)
          continue
        }
        throw error
      }
      this.ctx.logger.info(
        `compaction (route-fit): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
      measurement = this.ctx.tokenMeter.measure(session)
      retain = Math.floor(retain / 2)
      // A committed layer prices strictly lower through the same meter; this
      // progress guard only fires if that meter desynchronized, and then it
      // halves again instead of churning summaries forever.
      /* v8 ignore start -- same-meter pricing makes a non-shrinking layer unreachable */
      if (measurement.totalTokens >= before && retain > 0) continue
      if (measurement.totalTokens >= before) break
      /* v8 ignore stop */
    }
    if (measurement.totalTokens > fitTarget) {
      this.ctx.logger.warn(
        `compaction: history cannot fit ${target.provider}/${target.model}; continuing to the provider`,
      )
    }
  }
}

export default BasicCompactionEngine
