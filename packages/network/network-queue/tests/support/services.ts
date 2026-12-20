/**
 * Test-only services the queue composes with: a recording session queue, and for the link client's unit tests a
 * scripted authority with a fake link port, provided into a composition that mounts no real authority.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { NetworkAuthority, NetworkBusinessLink, NetworkLinks } from '@deepseek-ai/dsh-network-authority'
import type { QueueService } from '@deepseek-ai/dsh-queue'
import type { QueueMessageInfo } from '@deepseek-ai/dsh-queue/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createNetwork,
  resourceDigestOf,
  type AuthorizationInput,
  type AuthorizationResult,
  type HostAccountId,
  type NetworkNodeId,
  type NetworkPermitId,
  type NetworkState,
} from '@deepseek-ai/dsh-network-governance'
import type { JsonValue } from '@deepseek-ai/dsh-session/types'
import type { QueueRef } from '../../src/types.ts'

/** One message the fake session queue took. */
export interface Sent {
  readonly topicName: string
  readonly payload: JsonValue
  readonly headers: Readonly<Record<string, string>>
  readonly ttlMs: number | null
  readonly publisher: string
}

/** The session queue as the queue service sees it: it records and answers, or fails as scripted. */
export class FakeSessionQueue {
  readonly sent: Sent[] = []
  /** When set, `publish` rejects with it and records nothing. */
  failure: unknown = undefined
  /** Runs after one publish is recorded, before it answers. */
  afterPublish: (() => void | Promise<void>) | undefined = undefined

  async publish(
    topicName: string,
    payload: JsonValue,
    headers: Readonly<Record<string, string>>,
    ttlMs: number | null,
    publisher: string,
  ): Promise<QueueMessageInfo> {
    if (this.failure !== undefined) throw this.failure
    this.sent.push({ topicName, payload, headers, ttlMs, publisher })
    await this.afterPublish?.()
    return { topicId: 1, offset: this.sent.length, payload, headers, publisher, publishedAt: 0, expiresAt: 0, state: 'live' }
  }
}

/** The plugin that provides one fake session queue. */
export function sessionQueue(fake: FakeSessionQueue): { readonly name: string; apply(ctx: Context): void } {
  return {
    name: 'fake-session-queue',
    apply(ctx: Context): void {
      ctx.provide('queue', fake as unknown as QueueService)
    },
  }
}

/** One call the fake link port carried. */
export interface Invocation {
  readonly instanceId: NetworkNodeId
  readonly method: string
  readonly params: Record<string, unknown>
}

/** The authority's link port as the queue dials it: it records every call and answers as scripted. */
export class FakeLinks implements NetworkLinks {
  readonly invocations: Invocation[] = []
  /** When set, `link` rejects with it before any call is recorded. */
  unreachable: unknown = undefined
  /** The answer of one call; a void Remote's answer by default. */
  answer: (invocation: Invocation) => Promise<unknown> = async () => undefined

  async link(instanceId: NetworkNodeId): Promise<NetworkBusinessLink> {
    if (this.unreachable !== undefined) throw this.unreachable
    const link: NetworkBusinessLink = {
      instanceId,
      invoke: async (method, params) => {
        const invocation = { instanceId, method, params }
        this.invocations.push(invocation)
        return await this.answer(invocation)
      },
      request: () => {
        throw new Error('the queue issues no business request')
      },
    }
    return link
  }
}

/** The plugin that provides one fake link port. */
export function links(fake: FakeLinks): { readonly name: string; apply(ctx: Context): void } {
  return {
    name: 'fake-links',
    apply(ctx: Context): void {
      ctx.provide('networkLinks', fake)
    },
  }
}

/**
 * A scripted authority for the link client's unit tests: the home is governed, the one queue it names is registered
 * at another instance, and every permit asked for is issued.
 */
export class ScriptedAuthority {
  readonly governed = true
  readonly isRoot = false
  /** Every request a permit was issued for, in order. */
  readonly issued: AuthorizationInput[] = []
  private readonly state: NetworkState

  constructor(readonly self: NetworkNodeId, readonly ref: QueueRef) {
    this.state = {
      ...createNetwork({ networkId: ref.networkId, rootId: ref.brokerId, rootKey: 'root-key', hostAccountId: brandString<HostAccountId>('uid:1000') }),
      registrations: [{ networkId: ref.networkId, brokerId: ref.brokerId, queueId: ref.queueId, registeredRevision: 1 }],
    }
  }

  snapshot(): NetworkState {
    return this.state
  }

  async authorize(input: AuthorizationInput, options: { readonly executorId?: NetworkNodeId }): Promise<AuthorizationResult> {
    this.issued.push(input)
    return {
      kind: 'permit',
      permit: {
        permitId: brandString<NetworkPermitId>(randomUUID()),
        actorId: input.actorId,
        audience: this.ref.networkId,
        executorId: options.executorId ?? input.actorId,
        action: input.action,
        resourceDigest: resourceDigestOf(input.resource),
        pathAdmissionIds: [],
        revision: 1,
        expiresAt: Date.now() + 5_000,
        signature: 'scripted',
      },
    }
  }
}

/** The plugin that provides one scripted authority into a composition that mounts no real one. */
export function authority(scripted: ScriptedAuthority): { readonly name: string; apply(ctx: Context): void } {
  return {
    name: 'scripted-authority',
    apply(ctx: Context): void {
      ctx.provide('networkAuthority', scripted as unknown as NetworkAuthority)
    },
  }
}
