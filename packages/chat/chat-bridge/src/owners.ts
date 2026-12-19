/**
 * The Host's owner bindings. The bridge never stores who is an owner: it reads
 * `chatBots/snapshot` and keeps the answer for {@link OWNER_TTL_MS}, so a
 * binding made or revoked elsewhere reaches a running bridge within that time.
 * @module @deepseek-ai/dsh-chat-bridge/owners
 */

import type { TypertValue } from '@deepseek-ai/dsh-chat-harniverse-client'

/** One owner binding as `chatBots/snapshot` reports it. */
export type OwnerBinding = TypertValue<'chatBots/snapshot'>['owners'][number]

/** How long one read satisfies lookups that do not miss. */
export const OWNER_TTL_MS = 30_000

/** What the cache needs from the bridge that owns it. */
export interface OwnerSource {
  /** Read the bindings through `chatBots/snapshot`; rejects when the Host cannot be reached. */
  fetch(): Promise<readonly OwnerBinding[]>
  warn(message: string, error?: unknown): void
}

/** Owner bindings of one bridge run, read on demand and cached for {@link OWNER_TTL_MS}. */
export class OwnerBindings {
  private bindings: readonly OwnerBinding[] = []
  private fetchedAt: number | undefined
  private inFlight: Promise<void> | undefined

  constructor(private readonly source: OwnerSource) {}

  /** Every binding of the last successful read; empty before the first one. */
  get all(): readonly OwnerBinding[] {
    return this.bindings
  }

  /** Whether the last successful read is younger than {@link OWNER_TTL_MS}. */
  get fresh(): boolean {
    return this.fetchedAt !== undefined && Date.now() - this.fetchedAt < OWNER_TTL_MS
  }

  /**
   * The cached binding of one platform identity.
   * @param platform - platform id.
   * @param userId - platform user id.
   * @returns the binding, or undefined when the last read did not list the identity.
   */
  get(platform: string, userId: string): OwnerBinding | undefined {
    return this.bindings.find(binding => binding.platform === platform && binding.userId === userId)
  }

  /**
   * Read the bindings again whatever the age of the cache.
   * @returns the bindings in use once the call settles.
   */
  async latest(): Promise<readonly OwnerBinding[]> {
    // Concurrent callers share one read; a failed read is reported and leaves the bindings in use untouched.
    this.inFlight ??= this.source.fetch().then(
      (bindings) => {
        this.bindings = bindings
        this.fetchedAt = Date.now()
      },
      (error: unknown) => {
        this.source.warn('reading the owner bindings from Harniverse failed; keeping those already read', error)
      },
    ).finally(() => { this.inFlight = undefined })
    await this.inFlight
    return this.bindings
  }
}
