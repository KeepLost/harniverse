/** Host-side peer store and service types. No runtime code lives in this module. */
import type { JsonValue } from '@deepseek-ai/dsh-session/types'
import type { PeerInstanceId, PeerRecord, PeerSurface } from '@deepseek-ai/dsh-peer-protocol'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Emitted after one peer's first `peer/hello` appended its record.
     * @mode emit
     * @param record - the committed paired-peer record.
     */
    'peer/paired'(record: PeerRecord): void
    /**
     * Emitted after one paired-peer record was removed from the store.
     * @mode emit
     * @param record - the removed record's final state.
     */
    'peer/removed'(record: PeerRecord): void
    /**
     * Emitted after one paired peer's link was closed and its record set `revoked`, by this instance or by a root decision.
     * @mode emit
     * @param record - the committed record carrying the closed link.
     */
    'peer/revoked'(record: PeerRecord): void
  }
}
export type { PeerEndpoint, PeerHello, PeerHelloInput, PeerInstanceId, PeerRecord, PeerSessionSummary, PeerStoreFile, PeerSurface, PeerSurfaceRequest, PeerSurfaceResult, PeerTarget, PeerTargetFile, PeerTransport } from '@deepseek-ai/dsh-peer-protocol'

/**
 * One business request at the Remote boundary: the protocol's request with its permit typed as the JSON object it
 * travels as, because a Remote boundary carries no unconstrained `unknown` data.
 * @template T - the protocol's request type.
 */
export type PeerCarriedRequest<T extends { permit?: unknown }> =
  Omit<T, 'permit'> & { readonly permit?: Record<string, JsonValue> }

/** Home-relative peer store configuration. */
export interface PeerHostConfig {
  /** Harness home holding `instance.json` and `peers.json`; defaults to standard resolution. */
  dshHome?: string
  /**
   * Whether every peer needs an open bilateral link for `peer/hello` and for business use; `false` by default.
   * A governed instance requires links whatever this says.
   */
  requireLink?: boolean
}

/** Owner-facing governance view of one paired peer. */
export interface PeerAdminView {
  instanceId: PeerInstanceId
  displayName: string
  platform: string
  arch: string
  version: string
  status: 'active' | 'revoked'
  /** Surface currently in force. */
  surface: PeerSurface
  /** Complete desired surface parked by a widening peer request, awaiting owner decision. */
  pendingSurface?: PeerSurface
  firstSeenAt: string
  lastSeenAt: string
  /** Monthly delivered-turn cap; absent means unlimited. */
  monthlyTurns?: number
  /** Delivered turns in the labeled period. */
  monthlyTurnsUsed: number
  /** Monthly artifact-byte cap; absent means unlimited. */
  monthlyBytes?: number
  /** Artifact bytes carried in the labeled period. */
  monthlyBytesUsed: number
  monthlyTurnPeriod: string
  /** Delegated sessions currently on record for this peer. */
  sessionCount: number
}
