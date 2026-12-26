/**
 * Durable runtime-context snapshots for the system-prompt contexts plane.
 *
 * @module @deepseek-ai/dsh-context-snapshot
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextSnapshotSection, Message } from '@deepseek-ai/dsh-llm'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import { renderContextSections } from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-compaction'

export const name = 'context-snapshot'
export const inject = ['agents', 'systemPrompt']

/** Key of the published-record state a completed turn's boundary carries. */
const BOUNDARY_STATE_KEY = 'context-snapshot'

const SOURCE = '@deepseek-ai/dsh-context-snapshot'
const COMPLETE_FRAME = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.'
const PARTIAL_FRAME = 'Current runtime context has some updates.'
const CLEARED = 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.'

/** One owned durable message reduced to the terms the retained-state fold uses. */
type OwnedRecord =
  | { kind: 'cleared' }
  | { kind: 'complete'; sections: readonly ContextSnapshotSection[] }
  | { kind: 'partial'; sections: readonly ContextSnapshotSection[] }

function isOwned(message: Message | undefined): message is UserMessage {
  return message?.role === 'user' && message.source.kind === 'plugin' && message.source.plugin === SOURCE
}

function singleText(message: UserMessage): string | undefined {
  const [block] = message.content
  return message.content.length === 1 && block?.type === 'text' ? block.text : undefined
}

/**
 * Sections of one owned durable record, or undefined when the record is not a
 * usable snapshot.
 *
 * The session log may be a resumed, forked, or externally written seed, and
 * seed validation only guarantees a source object with a non-empty `kind`; no
 * per-plugin field is checked there. An unreadable record is therefore treated
 * as "not this plugin's snapshot" — it contributes neither retained state nor
 * the published flag — rather than throwing inside a step or request listener,
 * which would fail every subsequent turn of that session.
 */
function readSnapshotSections(source: unknown): ContextSnapshotSection[] | undefined {
  const sections = (source as { sections?: unknown }).sections
  if (!Array.isArray(sections)) return undefined
  const readable: ContextSnapshotSection[] = []
  for (const section of sections as readonly unknown[]) {
    if (typeof section !== 'object' || section === null) return undefined
    const { name, text } = section as { name?: unknown; text?: unknown }
    if (typeof name !== 'string' || name === '' || typeof text !== 'string') return undefined
    readable.push({ name, text })
  }
  return readable
}

/**
 * Classify one owned message into the fold's terms.
 * @returns the record it contributes, or undefined when it is unusable.
 */
function ownedRecord(message: UserMessage): OwnedRecord | undefined {
  const { form } = message.source as { form?: unknown }
  if (form === undefined) {
    return singleText(message) === CLEARED ? { kind: 'cleared' } : undefined
  }
  if (form !== 'snapshot') return undefined
  const sections = readSnapshotSections(message.source)
  if (sections === undefined) return undefined
  return (message.source as { partial?: unknown }).partial === true
    ? { kind: 'partial', sections }
    : { kind: 'complete', sections }
}

/** Retained state re-derived from the session log on every emission decision. */
interface Retained {
  /** Effective section text by name, in the order the names were last introduced. */
  readonly sections: Map<string, string>
  /** The last visible usable record; undefined when none is visible. */
  readonly last: OwnedRecord['kind'] | undefined
  /** Whether any usable owned record is currently visible. */
  readonly visible: boolean
  /** Whether a usable owned record or cleared marker exists anywhere in the log. */
  readonly published: boolean
}

/**
 * Whether a usable owned record exists anywhere in the log. A windowed session
 * takes the events before its window from the state its boundary carries, and
 * folds that stored prefix only when the boundary captured none.
 * @param session - the session whose log decides the fact.
 * @returns whether an owned record was ever published.
 */
function ownedRecordPublished(session: Session): boolean {
  const stored = session.checkpointState(BOUNDARY_STATE_KEY)
  let published = stored === true
  session.readEvents(typeof stored === 'boolean' ? session.firstResidentSeq : 0, session.seq, (event) => {
    if (event.type === 'user/message' && isOwned(event.data) && ownedRecord(event.data) !== undefined) published = true
  })
  return published
}

/**
 * Fold every visible owned message in log order into the retained state. The
 * surface supplies the visible records, so a windowed session reaches nothing
 * before its window but its own surface nodes.
 * @param agent - the agent whose session surface and window decide the fold.
 * @returns the retained state, with no in-memory caching between calls.
 */
function retainedState(agent: Agent): Retained {
  const session = agent.session
  const sections = new Map<string, string>()
  let last: OwnedRecord['kind'] | undefined
  let visible = false
  for (const seq of [...session.surface.nodes].sort((left, right) => left - right)) {
    const message = session.projectedMessageAt(seq)
    if (!isOwned(message)) continue
    const record = ownedRecord(message)
    if (record === undefined) continue
    visible = true
    last = record.kind
    if (record.kind === 'cleared') {
      sections.clear()
    } else if (record.kind === 'complete') {
      sections.clear()
      for (const section of record.sections) sections.set(section.name, section.text)
    } else {
      for (const section of record.sections) sections.set(section.name, section.text)
    }
  }
  return { sections, last, visible, published: ownedRecordPublished(session) }
}

function completeMessage(sections: readonly ContextSnapshotSection[]): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: `${COMPLETE_FRAME}\n\n${sections.map(s => s.text).join('\n\n')}` }],
    source: { kind: 'plugin', plugin: SOURCE, form: 'snapshot', sections },
  })
}

function partialMessage(changed: readonly ContextSnapshotSection[]): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: `${PARTIAL_FRAME}\n\n${changed.map(s => s.text).join('\n\n')}` }],
    source: { kind: 'plugin', plugin: SOURCE, form: 'snapshot', partial: true, sections: changed },
  })
}

function clearedMessage(): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: CLEARED }],
    // The cleared marker has no contributions left to attribute.
    source: { kind: 'plugin', plugin: SOURCE },
  })
}

/**
 * The durable message the current sections owe, or undefined when the retained
 * state already publishes exactly them.
 * @param retained - the log-derived retained state.
 * @param sections - the currently assembled context sections.
 * @returns the COMPLETE, PARTIAL, or CLEARED message due, if any.
 */
function snapshotMessage(retained: Retained, sections: readonly ContextSnapshotSection[]): UserMessage | undefined {
  if (sections.length === 0) {
    if (!retained.published || retained.last === 'cleared') return undefined
    return clearedMessage()
  }
  if (!retained.visible) return completeMessage(sections)
  const sameNames = retained.sections.size === sections.length
    && sections.every(section => retained.sections.has(section.name))
  if (!sameNames) return completeMessage(sections)
  const changed = sections.filter(section => retained.sections.get(section.name) !== section.text)
  return changed.length === 0 ? undefined : partialMessage(changed)
}

/**
 * Render the calling agent's current runtime-context sections.
 * @param ctx - context carrying the system-prompt service.
 * @param agent - the agent the assembly is scoped to.
 * @param signal - the controlling turn's signal, when one is live.
 * @returns the non-empty context sections of this assembly.
 */
async function currentSections(
  ctx: Context,
  agent: Agent,
  signal?: AbortSignal,
): Promise<ContextSnapshotSection[]> {
  return renderContextSections(await ctx.systemPrompt.assemble(assembleContextFor(agent, signal)))
}

/**
 * Durably append the message the current sections owe. The retained state is
 * re-derived after assembly completes — immediately before the append — so a
 * usable owned record that became visible in the meantime skips the append.
 */
function appendOwed(agent: Agent, sections: readonly ContextSnapshotSection[]): void {
  const message = snapshotMessage(retainedState(agent), sections)
  if (message !== undefined) agent.session.append('user/message', message, { surfaceOp: 'append' })
}

/**
 * Publish the system-prompt contexts plane as durable user-role runtime-context
 * snapshots: complete at session start and after the section name set changes
 * or compaction removes the retained snapshot, partial when only section texts
 * change, cleared when the last published state empties.
 */
export function apply(ctx: Context): void {
  ctx.on('agent/pre-step', async (
    { agent, signal },
    next,
  ): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    signal.throwIfAborted()
    const sections = await currentSections(ctx, agent, signal)
    signal.throwIfAborted()
    const message = snapshotMessage(retainedState(agent), sections)
    if (message === undefined) return decision
    return { kind: 'enter', messages: [message, ...decision.messages] }
  })

  // `prepend` makes this the outermost request listener: it resumes after
  // whichever inner listener compacted, whatever the composition's load order.
  ctx.on('agent/request', async ({ agent, signal }, next) => {
    const config = await next()
    try {
      // Compaction may complete inside this waterfall and shadow the retained
      // snapshot; the step boundary does not re-run before this request, so
      // the recovery is appended durably here and the request history is
      // rebuilt from the surface afterwards.
      const retained = retainedState(agent)
      if (!retained.published || retained.visible) return config
      appendOwed(agent, await currentSections(ctx, agent, signal))
    } catch (error: unknown) {
      // Context bookkeeping must never break the request it observes.
      ctx.logger.warn(`context-snapshot: request-boundary recovery failed: ${String(error)}`)
    }
    return config
  }, { prepend: true })

  ctx.on('session/event', (subject: Session, event) => {
    if (event.type === 'turn/end') {
      subject.setCheckpointState(BOUNDARY_STATE_KEY, ownedRecordPublished(subject))
      return
    }
    if (event.type !== 'compaction/end' || event.data.error !== undefined) return
    const agent = ctx.agents.get(subject.id)
    if (agent === undefined) return
    // In-flight turns and requests own their recovery through the listeners
    // above — but a compaction landing in the turn's final response has no
    // later boundary inside that turn. Defer to the idle settle; the append
    // is idempotent (snapshotMessage owes nothing once recovered), so a turn
    // that already restored it in a later request writes nothing here.
    const recover = (): void => {
      void (async () => {
        appendOwed(agent, await currentSections(ctx, agent))
      })().catch((error: unknown) => {
        ctx.logger.warn(`context-snapshot: manual-compaction recovery failed: ${String(error)}`)
      })
    }
    if (agent.status === 'idle') recover()
    else agent.whenIdle().then(recover, /* v8 ignore next -- fires only when the agent's driver promise
      hard-fails, a containment path the loop owns; the owed snapshot then recovers at the next
      ordinary boundary */ () => undefined)
  })
}
