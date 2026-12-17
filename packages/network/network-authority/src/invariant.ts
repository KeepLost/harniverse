/** Package-owned runtime invariant companion. */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { SignedDecision } from '@deepseek-ai/dsh-network-governance'
import type { AckRecord } from './types.ts'

/** Companion plugin name. */
export const name = 'network-authority-invariant'
/** The invariant registry owns registration lifetime. */
export const inject = ['invariants']

/**
 * Asserts that each announced fact is already durable state of the authority: a `network/decision` record is the
 * very record the authority holds at that revision, and an `network/ack` cursor never passes the committed revision.
 */
const install: InvariantInstaller = (ctx: Context, fail: InvariantFailure): void => {
  ctx.on('network/decision', (record: SignedDecision) => {
    const held = ctx.get('networkAuthority')?.recordAt(record.decision.revision)
    if (held === undefined || held.decision !== record.decision || held.signature !== record.signature) {
      fail(`network/decision announced revision ${String(record.decision.revision)} that the authority does not hold`)
    }
  })
  ctx.on('network/ack', (record: AckRecord) => {
    const revision = ctx.get('networkAuthority')?.revision ?? 0
    if (record.throughRevision > revision) fail(`network/ack announced cursor ${String(record.throughRevision)} past revision ${String(revision)}`)
  })
}

/** @param ctx - companion context registering package ownership. @returns effect-scoped disposer. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register('@deepseek-ai/dsh-network-authority', install))
