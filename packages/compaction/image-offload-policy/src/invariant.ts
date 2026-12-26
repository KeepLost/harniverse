/** Package-owned session-event invariants for image offload. @module @deepseek-ai/dsh-image-offload-policy/invariant */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-image-offload-policy'

/** Cordis companion plugin name. */
export const name = 'image-offload-policy-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/* jscpd:ignore-start -- package companions share replay and dispatch plumbing */
/** Count image blocks of one surface event, 0 for events that carry none. */
function imageCountOf(event: SessionEvent): number {
  const blocks: readonly ContentBlock[] = event.type === 'user/message'
    ? event.data.content
    : event.type === 'tool/result'
      ? event.data.message.content[0].content
      : []
  let count = 0
  for (const block of blocks) {
    if (block.type === 'image') count += 1
  }
  return count
}
/* jscpd:ignore-end */

/** The identity of one target, as the settled state keys it. */
function targetKey(messageSeq: number, imageIndex: number): string {
  return `${messageSeq}#${imageIndex}`
}

/**
 * The earlier log one offload is validated against, as a session carries it:
 * which offload settled each target, and a lookup for the event a target names.
 */
interface PriorLog {
  /** Settled targets keyed by `messageSeq#imageIndex`, each with the seq of the offload that settled it. */
  readonly settled: ReadonlyMap<string, number>
  carrierAt(seq: number): SessionEvent | undefined
}

/**
 * Validate one `image/offload` event against the log before it: every target
 * must name an earlier surface event that exists and carries enough image
 * blocks, and must not repeat a target an earlier offload already settled.
 * An event that fails validation settles nothing.
 */
function validateEvent(prior: PriorLog, event: SessionEvent, fail: InvariantFailure): void {
  if (event.type !== 'image/offload') return
  const seen = new Set<string>()
  for (const target of event.data.targets) {
    const carrier = prior.carrierAt(target.messageSeq)
    if (carrier === undefined || carrier.seq >= event.seq) {
      fail(`image/offload targets seq ${target.messageSeq}, which no earlier event carries`)
      continue
    }
    if (target.imageIndex < 0 || target.imageIndex >= imageCountOf(carrier)) {
      fail(`image/offload target (${target.messageSeq}, ${target.imageIndex}) names no image block of its carrier event`)
    }
    const identity = targetKey(target.messageSeq, target.imageIndex)
    if (seen.has(identity)) fail(`image/offload repeats target (${target.messageSeq}, ${target.imageIndex}) in one event`)
    seen.add(identity)
    const settledSeq = prior.settled.get(identity)
    if (settledSeq !== undefined && settledSeq < event.seq) {
      fail(`image/offload re-settles target (${target.messageSeq}, ${target.imageIndex}) an earlier offload already recorded`)
    }
  }
}

/** Install validation for loaded and newly appended offload events. */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  const states = new WeakMap<Session, Map<string, number>>()
  const priorOf = (session: Session, settled: Map<string, number>): PriorLog =>
    ({ settled, carrierAt: (seq: number) => session.eventAt(seq) })
  /** Carry one accepted offload into the settled state the events after it are validated against. */
  const carry = (settled: Map<string, number>, event: SessionEvent): void => {
    if (event.type !== 'image/offload') return
    for (const target of event.data.targets) settled.set(targetKey(target.messageSeq, target.imageIndex), event.seq)
  }
  /** Replay a session's log into a fresh settled state, validating each offload against what precedes it. */
  const replay = (session: Session): Map<string, number> => {
    const settled = new Map<string, number>()
    states.set(session, settled)
    for (const event of session.events) {
      validateEvent(priorOf(session, settled), event, fail)
      carry(settled, event)
    }
    return settled
  }

  for (const session of ctx.sessions.list()) replay(session)
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = (args as [Session, SessionEvent])
    const settled = states.get(session) ?? replay(session)
    validateEvent(priorOf(session, settled), event, fail)
    carry(settled, event)
  }, { global: true })
}, { inject: ['sessions'] })

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
