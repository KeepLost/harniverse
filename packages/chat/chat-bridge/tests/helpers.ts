/** Shared boot and event builders for the bridge suites. */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ChatAdapters, { type ChatInbound, type ChatRoute } from '@deepseek-ai/dsh-chat-adapter'
import { FakeChatAdapter, type FakeOutbound } from '@deepseek-ai/dsh-chat-adapter-fake'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as Bridge from '../src/index.ts'
import type { ConfigInput } from '../src/index.ts'
import { bridgeDomainSpec, type BridgeState } from '../src/state.ts'
import { FakeClient, type FakeSession, type FakeWorkspace } from './fixtures/fake-client.ts'

export const REMOTE = '3f2a8c6e-1b4d-4e7a-9c05-8d2e6f1a7b39'

const roots: string[] = []
const contexts: Context[] = []

/** Dispose every booted context and temp root. */
export async function cleanup(): Promise<void> {
  vi.useRealTimers()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
}

/** A booted bridge with its fakes. */
export interface Harness {
  ctx: Context
  client: FakeClient
  adapter: FakeChatAdapter
  root: string
  exits: number[]
  /** Dispose only the bridge plugin, leaving storage and the adapter registry alive. */
  stopBridge(): Promise<void>
  /** Remove the harness adapter from the registry. */
  unregister(): void
  state(): BridgeState
  /** Deliver one inbound event through the adapter and wait for the bridge to accept it. */
  send(event: ChatInbound): Promise<void>
  /** Deliver a direct message from a user. */
  say(userId: string, text: string, options?: MessageOptions): Promise<void>
  /** Texts sent (send or edit) after the given transcript index. */
  sent(from?: number): string[]
}

/** Options for {@link message}. */
export interface MessageOptions {
  id?: string
  chatId?: string
  kind?: 'direct' | 'group'
  addressed?: boolean
  displayName?: string
  isBot?: boolean
  attachments?: Array<{ attachmentId: string; name?: string; mediaType?: string; bytes?: number }>
  threadId?: string
}

let counter = 0

/**
 * Build an inbound message event.
 * @param userId - sender id.
 * @param text - body; also used as the control text.
 * @param options - overrides.
 * @returns the event.
 */
export function message(userId: string, text: string, options: MessageOptions = {}): ChatInbound {
  counter += 1
  const kind = options.kind ?? 'direct'
  const route: ChatRoute = {
    kind, chatId: options.chatId ?? (kind === 'direct' ? userId : 'group-1'),
    ...options.threadId === undefined ? {} : { threadId: options.threadId },
  }
  return {
    type: 'message',
    messageId: options.id ?? `msg-${String(counter)}`,
    route,
    sender: { userId, isBot: options.isBot ?? false, ...options.displayName === undefined ? {} : { displayName: options.displayName } },
    addressed: options.addressed ?? true,
    text,
    controlText: text,
    attachments: options.attachments ?? [],
    platformTime: 1,
  }
}

/** A member entry with the common defaults. */
export function member(overrides: Record<string, unknown> = {}): NonNullable<ConfigInput['members']>[number] {
  return {
    id: 'alice', platform: 'fake', userId: '200',
    commands: ['new', 'ask', 'stop', 'steer', 'queue', 'unqueue', 'model', 'title', 'compact', 'plan'],
    answerOwnApprovals: false,
    ...overrides,
  }
}

/** A workspace as the fake Host registered it, with the common defaults. */
export function workspace(overrides: Partial<FakeWorkspace> = {}): FakeWorkspace {
  workspaceCounter += 1
  return {
    workspaceId: `ws-${String(workspaceCounter)}`, path: '/srv/untitled', title: 'untitled',
    sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}
let workspaceCounter = 0

/** A session as the fake Host lists it, with the common defaults. */
export function session(overrides: Partial<FakeSession> = {}): FakeSession {
  sessionCounter += 1
  return { sessionId: `session-${String(sessionCounter)}`, updatedAt: Date.UTC(2026, 0, 2, 3, 4), running: false, blank: false, ...overrides }
}
let sessionCounter = 0

/**
 * Boot a bridge over a real storage stack, the fake adapter, and the fake client.
 * @param options - configuration and adapter overrides.
 * @returns the harness, with the adapter already running.
 */
export async function boot(options: {
  config?: ConfigInput
  capabilities?: ConstructorParameters<typeof FakeChatAdapter>[0] extends infer O
    ? NonNullable<O> extends { capabilities?: infer C } ? C : never
    : never
  /** Platform user ids the fake Host binds as owner. */
  owners?: string[]
  adapter?: FakeChatAdapter
  client?: FakeClient
  /** Reuse a storage root seeded by {@link seedState} or {@link legacyState}. */
  root?: string
} = {}): Promise<Harness> {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'dsh-chat-bridge-'))
  if (options.root === undefined) roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  const client = options.client ?? new FakeClient()
  if (options.client === undefined) {
    client.owners = (options.owners ?? ['100']).map(userId => ({ key: `fake:${userId}`, platform: 'fake', userId, pairedAt: 1 }))
  }
  const exits: number[] = []
  await ctx.plugin(ChatAdapters)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(root, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  ctx.provide('harniverseClient', client.asClient())
  ctx.provide('appExit', (code: number) => { exits.push(code) })
  const adapter = options.adapter ?? new FakeChatAdapter({ capabilities: options.capabilities })
  const unregister = ctx.chatAdapters.register(adapter)
  const config = Bridge.Config({
    imRoot: join(root, 'im'),
    streamIntervalMs: 0,
    ...options.config,
  })
  const bridge = await ctx.plugin(Bridge, config)
  await vi.waitFor(() => { expect(adapter.running).toBe(true) })
  const harness: Harness = {
    ctx, client, adapter, root, exits,
    stopBridge: () => bridge.dispose(),
    unregister,
    state: () => ctx.storageDomain.get(bridgeDomainSpec.name) as unknown as BridgeState,
    send: event => adapter.enqueue(event),
    say: (userId, text, messageOptions) => adapter.enqueue(message(userId, text, messageOptions)),
    sent: (from = 0) => adapter.transcript.slice(from).flatMap((entry: FakeOutbound) => {
      switch (entry.kind) {
        case 'send':
        case 'edit': return [entry.message.text]
        case 'interaction': return [entry.prompt.body]
        default: return []
      }
    }),
  }
  return harness
}

/** Open the bridge state stored under `root`, run `use`, and close it again. */
async function withState<T>(root: string | undefined, use: (state: BridgeState, root: string) => Promise<T>): Promise<T> {
  const dir = root ?? await mkdtemp(join(tmpdir(), 'dsh-chat-bridge-'))
  if (root === undefined) roots.push(dir)
  const ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(dir, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  const state = await ctx.storageDomain.open(bridgeDomainSpec)
  try {
    return await use(state, dir)
  } finally {
    await state.close()
    await ctx.fiber.dispose()
  }
}

/**
 * Create a temp root whose bridge state was written by `seed`, as a previous run would have left it.
 * @param seed - writes the state.
 * @returns the root to pass to {@link boot}.
 */
export function seedState(seed: (state: BridgeState) => Promise<void>): Promise<string> {
  return withState(undefined, async (state, root) => { await seed(state); return root })
}

/**
 * Create a temp root whose bridge state is a version-1 unit, as an install before Host-side owners left it.
 * @param tables - the unit's tables; a `groups` table is among the rows version 1 could hold.
 * @returns the root to pass to {@link boot}.
 */
export async function legacyState(tables: Record<string, Record<string, unknown>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-chat-bridge-'))
  roots.push(dir)
  await mkdir(join(dir, 'storage'), { recursive: true })
  await writeFile(join(dir, 'storage', 'chat_bridge.json'),
    `${JSON.stringify({ unit: { name: 'chat_bridge', version: 1 }, global: null, tables }, null, 2)}\n`)
  return dir
}

/**
 * Read the state a finished run left under `root`.
 * @param root - the harness root.
 * @param read - inspects the state.
 * @returns what `read` returned.
 */
export function readState<T>(root: string, read: (state: BridgeState) => T): Promise<T> {
  return withState(root, state => Promise.resolve(read(state)))
}
