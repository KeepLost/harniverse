/**
 * Threshold-gated context-pressure notices delivered through the non-waking
 * `agent.inject()` inbox. A compaction re-bases the notice spacing on the
 * occupancy it leaves and withdraws every queued notice that measured the
 * history it removed.
 *
 * @module @deepseek-ai/dsh-context-nudge
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-compaction'

export const name = 'context-nudge'
export const inject = ['agents', 'systemPrompt', 'tokenMeter']

const SOURCE = '@deepseek-ai/dsh-context-nudge'
const COMPACT_TOOL = 'context_compact'
// Mirrored from dsh-compaction-settings so the plugin stays dependency-free;
// the namespace string is the stable contract between the two packages.
const COMPACTION_SETTINGS_NAMESPACE = 'compaction'

/** Default first-notice threshold in estimated framed tokens. */
export const DEFAULT_THRESHOLD_TOKENS = 120_000
/** Default growth between notices in estimated framed tokens. */
export const DEFAULT_REFIRE_DELTA_TOKENS = 20_000

/** Composition-level defaults; live user overrides arrive through settings. */
export interface ContextNudgeConfig {
  /** First-notice threshold in estimated framed tokens. */
  thresholdTokens?: number
  /** Growth between notices in estimated framed tokens. */
  refireDeltaTokens?: number
  /** Whether notices are delivered at all. */
  enabled?: boolean
}

/** One runtime override record read from the compaction settings namespace. */
interface NudgeSettings {
  nudgeEnabled?: boolean
  nudgeThresholdTokens?: number
  nudgeRefireDeltaTokens?: number
}

/** Per-agent firing state; re-derivable and disposable with the agent. */
interface AgentState {
  /**
   * Occupancy the last notice or the last compaction left; `undefined` while
   * the first notice is armed.
   */
  lastFireTokens: number | undefined
  /** Whether the agent's tool catalog exposes the compaction tool. */
  toolPresent: boolean | undefined
}

/** The source a notice carries: the occupancy it measured beside the threshold it applied. */
interface NoticeSource {
  readonly kind: 'plugin'
  readonly plugin: string
  readonly form: 'system-injection'
  readonly measuredTokens: number
  readonly thresholdTokens: number
}

function isOwned(message: UserMessage): message is UserMessage & { readonly source: NoticeSource } {
  return message.source.kind === 'plugin' && message.source.plugin === SOURCE
}

/**
 * Whether a notice is due at one occupancy. The first notice waits for the
 * threshold; a later one also waits for the growth delta past the occupancy the
 * last notice or compaction left, and never precedes the threshold.
 * @param current - occupancy measured now, in estimated framed tokens.
 * @param anchor - occupancy the last notice or compaction left; `undefined` while armed.
 * @param thresholdTokens - first-notice threshold.
 * @param refireDeltaTokens - growth between notices.
 * @returns whether a notice should be delivered.
 */
function noticeDue(
  current: number, anchor: number | undefined, thresholdTokens: number, refireDeltaTokens: number,
): boolean {
  return anchor === undefined ? current >= thresholdTokens : current >= Math.max(thresholdTokens, anchor + refireDeltaTokens)
}

/**
 * Whether a queued notice no longer describes the conversation: something
 * shrank it below the occupancy the notice reports.
 * @param message - a notice this plugin queued.
 * @param current - occupancy measured now, in estimated framed tokens.
 * @returns whether the notice is stale.
 */
function staleNotice(message: UserMessage, current: number): boolean {
  return isOwned(message) && message.source.measuredTokens > current
}

function notice(text: string, measuredTokens: number, thresholdTokens: number): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'plugin',
      plugin: SOURCE,
      form: 'system-injection',
      measuredTokens,
      thresholdTokens,
    },
  })
}

/**
 * Render the notice: the measured occupancy beside the capacity the current route
 * advertised, so the model can judge the remaining room itself. An adapter that
 * advertised no capacity yields an explicit unknown rather than a silent omission.
 * @param measuredTokens - estimated tokens of the current conversation.
 * @param contextWindow - advertised maximum combined request and response tokens.
 * @returns the one-paragraph, non-waking notice.
 */
function noticeText(measuredTokens: number, contextWindow: number | undefined): string {
  const size = contextWindow === undefined
    ? '; the context window limit of this model is not known here'
    : ` and this model's context window holds at most ${contextWindow} tokens`
  return 'Context notice from the system, not a user message: the conversation is '
    + `~${measuredTokens} tokens${size}. When older spans are no longer needed verbatim, `
    + 'you can call context_compact to reclaim context: outline: true lists the positions '
    + 'and from/to compacts one span; there is no need to compact right away.'
}

/**
 * Read and validate the effective notice policy. An invalid live override is
 * reported once and ignored in favor of the composition defaults.
 * @returns the effective threshold, refire delta, and enabled flag.
 */
function effectivePolicy(
  ctx: Context,
  config: ContextNudgeConfig,
  warned: Set<string>,
): { thresholdTokens: number; refireDeltaTokens: number; enabled: boolean } {
  const provider = ctx.get('settings') as { get(namespace: string): unknown } | undefined
  const settings = provider?.get(COMPACTION_SETTINGS_NAMESPACE) as NudgeSettings | undefined
  const read = (value: number | undefined): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
  const thresholdTokens = read(settings?.nudgeThresholdTokens) ?? config.thresholdTokens ?? DEFAULT_THRESHOLD_TOKENS
  const refireDeltaTokens = read(settings?.nudgeRefireDeltaTokens) ?? config.refireDeltaTokens ?? DEFAULT_REFIRE_DELTA_TOKENS
  const enabled = settings?.nudgeEnabled ?? config.enabled ?? true
  if (refireDeltaTokens >= thresholdTokens) {
    if (!warned.has('policy')) {
      warned.add('policy')
      ctx.logger.warn(
        `context-nudge: refire delta (${refireDeltaTokens}) must be smaller than the threshold `
        + `(${thresholdTokens}); using the composition defaults`,
      )
    }
    return {
      thresholdTokens: config.thresholdTokens ?? DEFAULT_THRESHOLD_TOKENS,
      refireDeltaTokens: config.refireDeltaTokens ?? DEFAULT_REFIRE_DELTA_TOKENS,
      enabled,
    }
  }
  return { thresholdTokens, refireDeltaTokens, enabled }
}

/**
 * Whether the agent's assembled tool catalog exposes the compaction tool.
 * Cached per agent: tool discovery is stable while the composition is
 * unchanged, and a notice to a toolless agent is misleading noise.
 */
async function toolPresent(ctx: Context, agent: Agent, state: AgentState): Promise<boolean> {
  if (state.toolPresent !== undefined) return state.toolPresent
  try {
    const assembly = await ctx.systemPrompt.assemble(assembleContextFor(agent))
    state.toolPresent = assembly.tools.some(tool => tool.name === COMPACT_TOOL)
  } catch (error: unknown) {
    ctx.logger.warn(`context-nudge: tool catalog unavailable: ${String(error)}`)
    state.toolPresent = false
  }
  return state.toolPresent
}

/**
 * Deliver the notice through the non-waking inbox: a running driver claims it
 * at its next step boundary, an idle one leaves it pending until the next
 * user prompt or steering arrives.
 */
function deliver(agent: Agent, ctx: Context, measuredTokens: number, thresholdTokens: number): void {
  try {
    agent.inject(notice(
      noticeText(measuredTokens, agent.session.requestContext()?.contextWindow),
      measuredTokens,
      thresholdTokens,
    ))
  } catch (error: unknown) {
    ctx.logger.warn(`context-nudge: could not queue a notice: ${String(error)}`)
  }
}

/**
 * Register the context-pressure notice consumer.
 * @param ctx - root context carrying the agent, prompt, and meter services.
 * @param config - composition-level defaults for the notice policy.
 */
export function apply(ctx: Context, config: ContextNudgeConfig = {}): void {
  const warned = new Set<string>()
  const states = new WeakMap<Agent, AgentState>()
  const stateFor = (agent: Agent): AgentState => {
    const existing = states.get(agent)
    if (existing !== undefined) return existing
    const created: AgentState = { lastFireTokens: undefined, toolPresent: undefined }
    states.set(agent, created)
    return created
  }

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    // Occupancy only moves at durable surface boundaries: a human or tool
    // message grows it, an assistant reply records the step's growth, and a
    // committed compaction shrinks it. The nudge's own pending messages are
    // excluded so a delivered notice cannot re-trigger itself before the
    // model acts, and so is a replacement checkpoint: `compaction/end` closes
    // that boundary one event later, on the occupancy the compaction left.
    if (event.type !== 'user/message' && event.type !== 'assistant/message'
      && event.type !== 'tool/result' && event.type !== 'compaction/end') return
    if (event.type === 'user/message' && (isOwned(event.data) || event.surfaceOp !== 'append')) return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
    const state = stateFor(agent)
    if (event.type === 'compaction/end') {
      // A failed compaction leaves the conversation as it was.
      if (event.data.error !== undefined) return
      // The compaction is the latest notice point: the next notice waits for
      // the growth delta past this occupancy, so the shrunken conversation is
      // not reported the moment it was compacted. A notice still queued
      // measured the removed history and is withdrawn.
      state.lastFireTokens = ctx.tokenMeter.measure(session).totalTokens
      // An inbox mutation appends a durable splice, which a session observer
      // cannot write while the event is being published; the withdrawal runs
      // once this publish has returned.
      queueMicrotask(() => {
        const current = ctx.tokenMeter.measure(agent.session).totalTokens
        for (const message of agent.inbox.nextStep) {
          if (staleNotice(message, current)) agent.inbox.remove(message.id)
        }
      })
      return
    }
    const { thresholdTokens, refireDeltaTokens, enabled } = effectivePolicy(ctx, config, warned)
    if (!enabled) return
    const measuredTokens = ctx.tokenMeter.measure(session).totalTokens
    if (state.lastFireTokens !== undefined) {
      // Hysteresis: a shrink past the anchor's floor re-arms the first
      // notice so a shrunken conversation does not linger disarmed.
      if (measuredTokens <= state.lastFireTokens - refireDeltaTokens) {
        state.lastFireTokens = undefined
        return
      }
      if (!noticeDue(measuredTokens, state.lastFireTokens, thresholdTokens, refireDeltaTokens)) return
    } else if (!noticeDue(measuredTokens, undefined, thresholdTokens, refireDeltaTokens)) {
      return
    }
    void toolPresent(ctx, agent, state).then((present) => {
      if (!present) return
      // Re-measure at delivery: compaction may have shrunk the session while
      // the catalog resolved, and a notice that is no longer due is noise.
      const current = ctx.tokenMeter.measure(agent.session).totalTokens
      if (!noticeDue(current, state.lastFireTokens, thresholdTokens, refireDeltaTokens)) return
      state.lastFireTokens = current
      deliver(agent, ctx, current, thresholdTokens)
    })
  })

  // A notice queued before a compaction is usually claimed already when the
  // compaction lands inside this waterfall (the between-step pressure
  // compaction). `prepend` makes this the outermost pre-step listener, so it
  // sees the shrunken conversation and withdraws the notice it no longer
  // describes before the step records it.
  ctx.on('agent/pre-step', async ({ agent, messages }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || !messages.some(isOwned)) return decision
    const current = ctx.tokenMeter.measure(agent.session).totalTokens
    if (!decision.messages.some(message => staleNotice(message, current))) return decision
    return { kind: 'enter', messages: decision.messages.filter(message => !staleNotice(message, current)) }
  }, { prepend: true })
}
