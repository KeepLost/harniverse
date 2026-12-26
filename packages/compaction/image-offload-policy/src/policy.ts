/**
 * Pure decision rules for age-based image offload: parse the global setting,
 * age every image occurrence by later user-message turns, and choose the
 * occurrences to unload at one request-assembly point.
 *
 * @module @deepseek-ai/dsh-image-offload-policy
 */

import type { ContentBlock, MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ImageOffloadDecision, ImageOffloadSetting, ImageOffloadTarget } from './types.ts'

/**
 * The canonical model-visible stub rendered in place of an offloaded image.
 * Truthful by contract: it states the image is absent from the current
 * request and must not be treated as visible.
 */
export const OFFLOADED_IMAGE_STUB_TEXT =
  '[image offloaded: the original attachment is retained outside this request; do not treat the image as visible]'

/**
 * Parse the stored `imageOffloadAfterUserTurns` value. `'unlimited'` and
 * positive safe integers pass through; `0`, negatives, non-integers, and any
 * other shape are refused so the settings schema never carries an ambiguous
 * age limit (`0` must not be overloaded to mean unlimited).
 * @param input - the raw stored value.
 * @returns the validated setting.
 * @throws `TypeError` when the value is not `'unlimited'` or a positive safe integer.
 */
export function parseImageOffloadSetting(input: unknown): ImageOffloadSetting {
  if (input === 'unlimited') return input
  if (typeof input === 'number' && Number.isSafeInteger(input) && input > 0) return input
  throw new TypeError(`imageOffloadAfterUserTurns must be 'unlimited' or a positive integer, got ${JSON.stringify(input)}`)
}

/** Image occurrences in carrier order, independently of attachment reuse. */
function imagesOf(event: Extract<SessionEvent, { type: 'user/message' | 'tool/result' }>): Extract<ContentBlock, { type: 'image' }>[] {
  const blocks = event.type === 'user/message' ? event.data.content : event.data.message.content[0].content
  return blocks.filter((block): block is Extract<ContentBlock, { type: 'image' }> => block.type === 'image')
}

/** One tracked image occurrence during the log walk. */
interface Occurrence {
  readonly target: ImageOffloadTarget
  readonly messageId: MessageId
  readonly attachmentId: string
  /** Later user-message turns appended after the carrying event. */
  age: number
}

/**
 * One image occurrence an offload fold still tracks: an image that no earlier
 * `image/offload` settled and whose carrying event no compaction replacement
 * shadowed. The durable shape of the fold state a service stores and restores.
 */
export interface ImageOffloadOccurrence {
  /** Where the image rides: the carrying event and its index among that event's images. */
  readonly target: ImageOffloadTarget
  /** Identity of the message carrying the image; a same-message rewrite inherits the occurrence. */
  readonly messageId: MessageId
  /** Attachment the image reads; an inherited occurrence is matched by it. */
  readonly attachmentId: string
  /** Later user-message turns appended after the carrying event. */
  readonly age: number
}

/** One image-offload fold over a durable log, applied one event at a time. */
export interface ImageOffloadFold {
  /**
   * Carry one later event, in log order, into the fold.
   * @param event - the event that follows every event the fold has applied.
   */
  apply(this: void, event: SessionEvent): void
  /** The occurrences still active at the fold's current position, in creation order. */
  readonly occurrences: readonly ImageOffloadOccurrence[]
}

/** Options for one offload decision point. */
export interface ImageOffloadOptions {
  /** The parsed global setting; `parseImageOffloadSetting` validates stored values. */
  readonly setting: ImageOffloadSetting
  /**
   * Number of images the provider says must unload now (its pressure
   * demand). Defaults to 0 — no pressure-driven offload.
   */
  readonly pressureCount?: number
  /**
   * Whether the model the next request routes to accepts image input.
   * Defaults to `true`. When `false`, every active occurrence unloads with
   * reason `'modality'` — a request-boundary settlement that keeps the
   * whole retained image history model-requestable on a text-only route.
   */
  readonly routeAcceptsImages?: boolean
}

/** Whether a runtime value is a non-negative safe integer. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Whether a value is a stored occurrence state this contract produced: an
 * array of occurrences whose target, identities, and age are well-formed.
 * @param value - the state read back from a boundary or a store.
 * @returns whether the value can seed {@link createImageOffloadFold}.
 */
export function isImageOffloadOccurrences(value: unknown): value is readonly ImageOffloadOccurrence[] {
  if (!Array.isArray(value)) return false
  return value.every((entry: unknown) => {
    if (entry === null || typeof entry !== 'object') return false
    const { target, messageId, attachmentId, age } = entry as Record<string, unknown>
    return target !== null && typeof target === 'object'
      && isCount((target as Record<string, unknown>)['messageSeq'])
      && isCount((target as Record<string, unknown>)['imageIndex'])
      && typeof messageId === 'string' && messageId.length > 0
      && typeof attachmentId === 'string' && attachmentId.length > 0
      && isCount(age)
  })
}

/**
 * Start one offload fold, optionally from the occurrences a stored state holds.
 * The fold keeps only active occurrences, which is all later events and the
 * decision can observe.
 * @param initial - occurrences restored from a boundary state; copied, never mutated.
 * @returns a fold positioned before the first event it will apply.
 */
export function createImageOffloadFold(initial: readonly ImageOffloadOccurrence[] = []): ImageOffloadFold {
  let occurrences: Occurrence[] = initial.map(occurrence => ({ ...occurrence, target: { ...occurrence.target } }))
  const apply = (event: SessionEvent): void => {
    if (event.type === 'user/message') {
      for (const occurrence of occurrences) occurrence.age += 1
    }
    if (event.type === 'image/offload') {
      for (const target of event.data.targets) {
        const settled = occurrences.findIndex(candidate =>
          candidate.target.messageSeq === target.messageSeq && candidate.target.imageIndex === target.imageIndex)
        if (settled >= 0) occurrences.splice(settled, 1)
      }
      return
    }
    const shadowed = 'surfaceOp' in event && typeof event.surfaceOp === 'object'
      && 'sourceEventSeqs' in event ? event.sourceEventSeqs
      : undefined
    // A rewrite retaining message identity is the same read occurrence. Only
    // a new tool result / message starts a fresh age, even with identical bytes.
    const messageId = event.type === 'user/message' ? event.data.id
      : event.type === 'tool/result' ? event.data.message.id : undefined
    const inherited = messageId === undefined || shadowed === undefined
      ? []
      : occurrences.filter(occurrence => occurrence.messageId === messageId && shadowed.includes(occurrence.target.messageSeq))
    if (shadowed !== undefined) {
      occurrences = occurrences.filter(occurrence => !shadowed.includes(occurrence.target.messageSeq))
    }
    if (messageId === undefined) return
    /* v8 ignore next -- messageId is defined only for these two carrier event types. */
    if (event.type !== 'user/message' && event.type !== 'tool/result') return
    for (const [imageIndex, image] of imagesOf(event).entries()) {
      const index = inherited.findIndex(occurrence => occurrence.attachmentId === image.attachment.attachmentId)
      const previous = index < 0 ? undefined : inherited.splice(index, 1)[0]
      occurrences.push({
        target: { messageSeq: event.seq, imageIndex },
        messageId,
        attachmentId: image.attachment.attachmentId,
        age: previous?.age ?? 0,
      })
    }
  }
  return { apply, get occurrences() { return occurrences } }
}

/**
 * Choose the image occurrences to offload at one request-assembly point,
 * given the occurrences a fold still tracks.
 *
 * A finite setting unloads each occurrence whose age has reached the limit —
 * immediately, not at the next compaction boundary — and `pressureCount`
 * additionally takes the oldest still-active occurrences.
 * `routeAcceptsImages: false` bypasses both rules and settles every active
 * occurrence with reason `'modality'` — the routed model accepts no image
 * input, so the whole retained image history unloads at this boundary.
 * @param occurrences - the active occurrences a fold holds, in any order.
 * @param options - the setting, optional pressure demand, and route modality for this decision.
 * @returns the decisions to append as one `image/offload` event, oldest
 * (smallest message seq, then image index) first; empty when nothing unloads.
 */
export function decideImageOffload(
  occurrences: readonly ImageOffloadOccurrence[],
  options: ImageOffloadOptions,
): ImageOffloadDecision[] {
  const oldestFirst = (a: ImageOffloadTarget, b: ImageOffloadTarget): number =>
    a.messageSeq - b.messageSeq || a.imageIndex - b.imageIndex
  if (options.routeAcceptsImages === false) {
    // A text-only route settles the entire retained image history at once:
    // age and pressure are moot when nothing may ride the request.
    return occurrences
      .map(occurrence => ({ target: occurrence.target, reason: 'modality' as const }))
      .sort((a, b) => oldestFirst(a.target, b.target))
  }
  const limit = options.setting === 'unlimited' ? Number.POSITIVE_INFINITY : options.setting
  const decisions: ImageOffloadDecision[] = occurrences
    .filter(occurrence => occurrence.age >= limit)
    .map(occurrence => ({ target: occurrence.target, reason: 'age' as const }))
  const pressureCount = options.pressureCount ?? 0
  if (pressureCount > 0) {
    const remaining = occurrences
      .filter(occurrence => !decisions.some(decision => decision.target === occurrence.target))
      .map(occurrence => occurrence.target)
      .sort(oldestFirst)
    for (const target of remaining.slice(0, pressureCount)) {
      decisions.push({ target, reason: 'pressure' })
    }
  }
  return decisions.sort((a, b) => oldestFirst(a.target, b.target))
}

/**
 * Choose the image occurrences to offload at one request-assembly point,
 * given the durable log so far.
 *
 * Aging counts later `user/message` events (direct prompts, injected context,
 * and continuation rounds alike); assistant messages, tool traffic, and
 * context snapshots never increment it. An occurrence already named by a prior
 * `image/offload`, or whose carrying event was shadowed by a compaction
 * replacement (a replace surface operation whose `sourceEventSeqs` cites it), is finished and is
 * never chosen again. Compaction replaces without `sourceEventSeqs` cite
 * nothing and settle no occurrences. A same-message rewrite inherits surviving
 * occurrences' ages; only a newly identified read starts at age zero.
 * @param events - the durable session log, in seq order.
 * @param options - the setting, optional pressure demand, and route modality for this decision.
 * @returns the decisions to append as one `image/offload` event, oldest
 * (smallest message seq, then image index) first; empty when nothing unloads.
 */
export function resolveImageOffloadDecisions(
  events: readonly SessionEvent[],
  options: ImageOffloadOptions,
): ImageOffloadDecision[] {
  const fold = createImageOffloadFold()
  for (const event of events) fold.apply(event)
  return decideImageOffload(fold.occurrences, options)
}
