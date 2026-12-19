/**
 * The bridge orchestrator: adapter run loops, inbound admission, command
 * dispatch, prompt submission, and mux frame fan-out. Policy lives here and
 * only here; adapters and the Harniverse client stay policy-free.
 * @module @deepseek-ai/dsh-chat-bridge/bridge
 */

import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import {
  ChatAdapterError, chatAdapterKey,
  type ChatAdapter, type ChatIdentity, type ChatInbound, type ChatInboundSink,
} from '@deepseek-ai/dsh-chat-adapter'
import {
  HarniverseError, type HarniverseMux, type MuxDelivery, type MuxState, type UnaryValue,
} from '@deepseek-ai/dsh-chat-harniverse-client'
import { expandHomePath } from '@deepseek-ai/dsh-home-paths'
import { DomainError } from '@deepseek-ai/dsh-storage-domain'
import { Interactions, type OwnerRoute } from './interactions.ts'
import { authorize, helpText, parseInput, strangerHelp, type CommandName, type ParsedInput } from './commands.ts'
import { liveSession, type LiveSession, type Origin } from './live.ts'
import { identityKey, memberActor, ownerActor, type Actor, type Config, type MemberConfig, type OwnerActor } from './members.ts'
import { Messenger, type AdapterDirectory, type Log, type Sleeper } from './messenger.ts'
import { OwnerBindings, type OwnerBinding } from './owners.ts'
import { issueCode, redeemCode } from './pairing.ts'
import type { BridgeClient } from './ports.ts'
import { KeyedQueue, conversationKey } from './router.ts'
import { pickedWorkspace, type BridgeSessionRecord, type BridgeState, type MemberBinding, type MemberRow } from './state.ts'
import { TurnRenderer } from './turns.ts'
import type { AdapterStatus, BotSettingsProvider, ChatBotSettings, ChatBridgeService } from './types.ts'
import { assertNever } from './never.ts'
import { truncate } from './render.ts'

type MessageEvent = Extract<ChatInbound, { type: 'message' }>
type InteractionEvent = Extract<ChatInbound, { type: 'interaction' }>

/** One workspace as `workspace.list` reports it. */
type HostWorkspace = UnaryValue<'workspace.list'>['items'][number]
/** One session as `session.list` reports it. */
type HostSession = UnaryValue<'session.list'>['items'][number]

/** What redeeming a pairing code granted: an owner binding the Host recorded, or a configured member. */
type Pairing = { kind: 'owner'; binding: OwnerBinding } | { kind: 'member'; memberId: string }

/** Where a new session lives: the Host workspace it is accounted under, or only its working directory. */
interface Placement {
  cwd: string
  workspaceId?: string
}

/** One row of `/sessions`: a session the conversation's workspace accounts for. */
interface SessionRow {
  session: HostSession
  current: boolean
}

/** Everything the bridge is built from. */
export interface BridgeOptions {
  config: Config
  state: BridgeState
  client: BridgeClient
  adapters: AdapterDirectory & { list(): readonly ChatAdapter[] }
  log: Log
  sleep: Sleeper
  /** Observation hook around each queued conversation task. */
  dispatched?: (phase: 'start' | 'end', key: string) => void
  /** Ask the process to exit (long-running mode only). */
  exit?: (code: number) => void
}

/** Where a reply to one inbound message goes. */
interface Reply {
  adapter: ChatAdapter
  event: MessageEvent
}

/** One inbound message being handled on behalf of an identified sender. */
interface Handling extends Reply {
  actor: Actor
  conversation: string
}

/** One inbound message from an owner. */
type OwnerHandling = Handling & { actor: OwnerActor }

/** One inbound message the bridge may answer without knowing who sent it. */
type Asker = Pick<Handling, 'adapter' | 'event' | 'conversation'> & { actor?: undefined }

/** Whether the message comes from an owner. */
function isOwner(h: Handling | Asker): h is OwnerHandling {
  return h.actor?.role === 'owner'
}

/** Longest display name a binding records, as the Host limits it. */
const MAX_DISPLAY_NAME = 256

/**
 * The display name an owner binding may record: one line of at most {@link MAX_DISPLAY_NAME} characters,
 * absent when the sender has none.
 */
function recordedName(sender: ChatIdentity): { displayName?: string } {
  const name = sender.displayName?.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (name === undefined || name === '') return {}
  return { displayName: name.slice(0, MAX_DISPLAY_NAME).trim() }
}

/** Whether the message is `/id`, the one command answered without reading the owner bindings. */
function isId(parsed: ParsedInput): boolean {
  return parsed.kind === 'command' && parsed.name === 'id'
}

/** Cursor write debounce. */
const CURSOR_FLUSH_MS = 1_000
/** Run time after which an adapter failure resets its backoff. */
const HEALTHY_RUN_MS = 30_000
const IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const NO_WORKSPACE = 'This chat has no workspace registered with Harniverse. Send /ws to pick one.'

/**
 * Render a failure for the person who sent the message.
 * @param error - whatever the handler threw.
 * @returns a short, non-technical sentence.
 */
export function userMessage(error: unknown): string {
  if (error instanceof HarniverseError) {
    if (error.code === 'rpc-rejected') {
      return error.rpcCode === 'session-not-found'
        ? 'That session no longer exists. Send /new to start another.'
        : `The assistant service rejected the request (${error.rpcCode ?? 'unknown'}).`
    }
    if (error.code === 'transport-failed' || error.code === 'authentication-failed' || error.code === 'credential-missing') {
      return 'The assistant service is unavailable right now.'
    }
  }
  return 'Something went wrong handling that message.'
}

/** The chat bridge. */
export class Bridge {
  private readonly messenger: Messenger
  private readonly renderer: TurnRenderer
  private readonly interactions: Interactions
  private readonly queue: KeyedQueue
  private readonly live = new Map<string, LiveSession>()
  private readonly runners = new Map<string, { controller: AbortController; adapter: ChatAdapter; done: Promise<void> }>()
  private readonly adapterStatus = new Map<string, AdapterStatus>()
  private readonly botSettingProviders = new Set<{ provider: BotSettingsProvider }>()
  private readonly muxes = new Map<string, HarniverseMux>()
  private readonly muxStates = new Map<string, MuxState>()
  private readonly cursors = new Map<string, Record<string, number>>()
  private readonly dirtyCursors = new Set<string>()
  private readonly lastBot = new Map<string, string>()
  private readonly owners = new OwnerBindings({
    fetch: async () => (await this.o.client.typert('chatBots/snapshot', {})).owners,
    warn: (message, error) => { this.o.log.warn(message, error) },
  })
  private cursorTimer: ReturnType<typeof setTimeout> | undefined
  private stopped = false

  constructor(private readonly o: BridgeOptions) {
    this.messenger = new Messenger(o.adapters, o.log, o.sleep)
    this.renderer = new TurnRenderer(o.config, this.messenger, o.log)
    this.queue = new KeyedQueue({
      start: (key) => { o.dispatched?.('start', key) },
      end: (key) => { o.dispatched?.('end', key) },
    })
    this.interactions = new Interactions({
      config: o.config,
      messenger: this.messenger,
      client: o.client,
      session: sessionId => this.live.get(sessionId),
      owners: () => this.ownerRoutes(),
      actor: key => this.actorByKey(key),
      log: o.log,
    })
  }

  // ---- lifecycle ----

  /** Load durable state, open the event streams, and start every registered adapter. */
  start(): void {
    for (const [sessionId, record] of this.o.state.table('sessions').entries()) this.live.set(sessionId, liveSession(record))
    for (const [stream, cursor] of this.o.state.table('cursors').entries()) {
      this.cursors.set(stream, { ...cursor })
      for (const [sessionId, seq] of Object.entries(cursor)) {
        const live = this.live.get(sessionId)
        if (live !== undefined) live.applied = seq
      }
    }
    for (const remote of this.streamHosts()) this.openStream(remote)
    for (const adapter of this.o.adapters.list()) this.attach(adapter)
  }

  /** Stop adapters and streams, cancel timers, and persist cursors. */
  async stop(): Promise<void> {
    this.stopped = true
    for (const mux of this.muxes.values()) mux.close()
    for (const runner of this.runners.values()) runner.controller.abort()
    await Promise.all([...this.runners.values()].map(runner => runner.adapter.stop().catch(() => undefined)))
    await Promise.all([...this.runners.values()].map(runner => runner.done))
    this.interactions.dispose()
    await this.flushCursors()
  }

  /**
   * Start the run loop of a newly registered adapter.
   * @param adapter - the adapter.
   */
  attach(adapter: ChatAdapter): void {
    const key = chatAdapterKey(adapter.platform, adapter.botId)
    if (this.stopped || this.runners.has(key)) return
    const controller = new AbortController()
    this.runners.set(key, { controller, adapter, done: this.runLoop(adapter, controller.signal, key) })
  }

  /**
   * Stop the run loop of an adapter that left the registry.
   * @param adapter - the adapter.
   */
  detach(adapter: ChatAdapter): void {
    const key = chatAdapterKey(adapter.platform, adapter.botId)
    const runner = this.runners.get(key)
    if (runner === undefined) return
    this.runners.delete(key)
    this.adapterStatus.delete(key)
    runner.controller.abort()
    void runner.adapter.stop().catch(() => undefined)
  }

  private async runLoop(adapter: ChatAdapter, signal: AbortSignal, key: string): Promise<void> {
    const sink: ChatInboundSink = { accept: event => this.inbound(adapter, event) }
    let failures = 0
    const stopped = (): boolean => signal.aborted
    while (!stopped()) {
      this.adapterStatus.set(key, { state: 'running' })
      const startedAt = Date.now()
      try {
        await adapter.run(sink, signal)
        if (!stopped()) this.adapterStatus.set(key, { state: 'stopped' })
        return
      } catch (error) {
        if (stopped()) return
        const code = error instanceof ChatAdapterError ? error.code : 'network'
        if (code === 'auth-failed') {
          this.adapterStatus.set(key, { state: 'credential-rejected', message: 'the platform credential is invalid, contact the owner' })
          this.o.log.warn(`adapter ${key} stopped: credential rejected`, error)
          return
        }
        if (code === 'poll-conflict') {
          this.adapterStatus.set(key, { state: 'conflict', message: 'another instance is polling this bot; stopped' })
          this.o.log.warn(`adapter ${key} stopped: another instance is polling this bot`, error)
          this.o.exit?.(1)
          return
        }
        this.adapterStatus.set(key, { state: 'reconnecting', message: 'platform connection interrupted, reconnecting' })
        if (Date.now() - startedAt >= HEALTHY_RUN_MS) failures = 0
        const wait = code === 'rate-limited' && error instanceof ChatAdapterError
          ? error.retryAfterMs ?? 0
          : Math.min(30_000, 1_000 * 2 ** failures)
        if (code !== 'rate-limited') failures += 1
        this.o.log.warn(`adapter ${key} failed (${code}); retrying in ${String(wait)} ms`, error)
        await this.o.sleep(wait, signal)
      }
    }
  }

  // ---- event streams ----

  private streamHosts(): Array<string | undefined> {
    const hosts = new Set<string | undefined>([undefined])
    for (const member of this.o.config.members) hosts.add(member.dshRemoteHost)
    for (const live of this.live.values()) hosts.add(live.record.remoteHost)
    return [...hosts]
  }

  private openStream(remote: string | undefined): void {
    const key = remote ?? 'local'
    const mux = this.o.client.openMux({
      remoteHost: remote,
      cursors: { ...this.cursors.get(key) },
      onFrame: delivery => this.onFrame(delivery),
      onCursor: (sessionId, seq) => { this.recordCursor(key, sessionId, seq) },
      onHostRestart: () => { void this.onHostRestart(remote) },
      onState: (state) => { this.muxStates.set(key, state) },
    })
    this.muxes.set(key, mux)
    void mux.whenOpen().then(() => this.catchUp(remote), () => undefined)
  }

  private recordCursor(stream: string, sessionId: string, seq: number): void {
    const cursor = this.cursors.get(stream) ?? {}
    cursor[sessionId] = seq
    this.cursors.set(stream, cursor)
    this.dirtyCursors.add(stream)
    this.cursorTimer ??= setTimeout(() => {
      this.cursorTimer = undefined
      void this.flushCursors()
    }, CURSOR_FLUSH_MS)
    this.cursorTimer.unref()
  }

  private async flushCursors(): Promise<void> {
    if (this.cursorTimer !== undefined) clearTimeout(this.cursorTimer)
    this.cursorTimer = undefined
    const table = this.o.state.table('cursors')
    for (const stream of [...this.dirtyCursors]) {
      this.dirtyCursors.delete(stream)
      try {
        await table.put(stream, { ...this.cursors.get(stream) })
      } catch (error) {
        // Whole-app shutdown disposes sibling plugins concurrently, so the state may already be closed;
        // a lost cursor update only widens the next replay.
        if (!(error instanceof DomainError && error.code === 'closed')) this.o.log.warn(`persisting cursors for ${stream} failed`, error)
      }
    }
  }

  private async onFrame(delivery: MuxDelivery): Promise<void> {
    const { frame, rpcId, remoteHost } = delivery
    switch (frame.type) {
      case 'session/event': {
        const live = this.live.get(frame.sessionId)
        if (live === undefined) return
        await this.applyEvent(live, frame.event)
        return
      }
      case 'approval/requested': return this.interactions.approvalRequested(rpcId, frame, remoteHost)
      case 'approval/resolved': return this.interactions.approvalResolved(frame)
      case 'question/requested': return this.interactions.questionRequested(rpcId, frame, remoteHost)
      case 'question/resolved': return this.interactions.questionResolved(frame)
      /* v8 ignore next 2 -- MuxFrame is a closed union */
      default: return assertNever(frame)
    }
  }

  private async applyEvent(live: LiveSession, event: { type: string; seq: number; time: number; data: unknown }): Promise<void> {
    if (live.applied !== undefined && event.seq <= live.applied) return
    live.applied = event.seq
    try {
      await this.renderer.apply(live, event)
    } catch (error) {
      this.o.log.warn(`rendering ${event.type} for session ${live.record.sessionId} failed`, error)
    }
  }

  private async onHostRestart(remote: string | undefined): Promise<void> {
    await this.interactions.hostRestarted(remote)
    await this.catchUp(remote)
  }

  /** Replay durable history past each session's applied cursor; sessions that never streamed are skipped. */
  private async catchUp(remote: string | undefined): Promise<void> {
    for (const live of this.live.values()) {
      if (live.record.remoteHost !== remote || live.applied === undefined) continue
      try {
        for (;;) {
          const page = await this.o.client.call('session.history', {
            sessionId: live.record.sessionId, afterSeq: live.applied, maxEvents: 200,
          }, remote === undefined ? {} : { remoteHost: remote })
          for (const entry of page.events) await this.applyEvent(live, entry.event)
          if (!page.hasMore || page.events.length === 0) break
        }
      } catch (error) {
        this.o.log.warn(`catching up session ${live.record.sessionId} failed`, error)
      }
    }
  }

  // ---- identity ----

  private actorByKey(key: string): Actor | undefined {
    const split = key.indexOf(':')
    return this.cachedActor(key.slice(0, split), key.slice(split + 1))
  }

  /**
   * Identify a sender: an owner the Host binds, else a configured member, else nobody. The owner bindings are
   * read when the cache is stale, and read again when a sender nobody knows may have been bound since.
   */
  private async identify(platform: string, userId: string): Promise<Actor | undefined> {
    if (!this.owners.fresh || this.cachedActor(platform, userId) === undefined) await this.owners.latest()
    return this.cachedActor(platform, userId)
  }

  /** The sender's actor from what the bridge holds right now: a cached owner binding first, then a configured member. */
  private cachedActor(platform: string, userId: string): Actor | undefined {
    if (this.owners.get(platform, userId) !== undefined) return ownerActor(platform, userId)
    const bound = this.o.state.table('members').get(identityKey(platform, userId))
    const member = this.memberFor(platform, userId, bound)
    return member === undefined ? undefined : memberActor(member, platform, userId)
  }

  private memberFor(platform: string, userId: string, bound: MemberBinding | undefined): MemberConfig | undefined {
    const memberId = bound?.role === 'member' ? bound.memberId : undefined
    return this.o.config.members.find(entry => entry.platform === platform && (entry.userId === userId || entry.id === memberId))
  }

  /** The cached owners and the private chat each is reachable on. */
  private async ownerRoutes(): Promise<OwnerRoute[]> {
    if (!this.owners.fresh) await this.owners.latest()
    return this.owners.all.map((owner) => {
      const { platform, userId } = owner
      return { key: identityKey(platform, userId), target: this.directTarget(platform, userId) }
    })
  }

  private directTarget(platform: string, userId: string): OwnerRoute['target'] {
    const remembered = this.lastBot.get(identityKey(platform, userId))
    const adapter = (remembered === undefined ? undefined : this.o.adapters.get(platform, remembered))
      ?? this.o.adapters.list().find(candidate => candidate.platform === platform)
    const route = adapter?.directRoute(userId)
    return adapter === undefined || route === undefined ? undefined : { platform, botId: adapter.botId, route }
  }

  // ---- inbound ----

  private async inbound(adapter: ChatAdapter, event: ChatInbound): Promise<void> {
    // Adapters still report group routes and `addressed`; the bridge admits private chats only.
    if (event.route.kind !== 'direct') return
    switch (event.type) {
      case 'message': {
        const conversation = conversationKey(adapter.botId, event.route)
        await this.queue.run(conversation, () => this.processMessage(adapter, event, conversation))
        return
      }
      case 'interaction': return this.onInteraction(adapter, event)
      // An edited or deleted message never re-runs or retracts a prompt that was already sent.
      case 'message-edited':
      case 'message-deleted': return
      /* v8 ignore next 2 -- ChatInbound is a closed union */
      default: return assertNever(event)
    }
  }

  private async processMessage(adapter: ChatAdapter, event: MessageEvent, conversation: string): Promise<void> {
    const seenKey = `${adapter.platform}:${adapter.botId}:${event.messageId}`
    const seen = this.o.state.table('seen')
    if (seen.get(seenKey) !== undefined) return
    try {
      await this.admit(adapter, event, conversation)
    } catch (error) {
      this.o.log.warn(`handling message ${seenKey} failed`, error)
      await this.messenger.reply(adapter, event.route, userMessage(error))
    }
    await seen.put(seenKey, Date.now())
    if (seen.size > this.o.config.seenLimit) {
      const oldest = [...seen.entries()]
        .sort((left, right) => left[1] - right[1])
        .slice(0, Math.max(1, Math.floor(this.o.config.seenLimit / 10)))
      for (const [key] of oldest) await seen.delete(key)
    }
  }

  private async admit(adapter: ChatAdapter, event: MessageEvent, conversation: string): Promise<void> {
    if (event.sender.isBot) return
    const parsed = parseInput(event.controlText)
    const reply: Reply = { adapter, event }
    // /id needs neither the Host nor a session, so it never reads the owner bindings.
    let actor: Actor | undefined
    if (isId(parsed)) actor = this.cachedActor(adapter.platform, event.sender.userId)
    else actor = await this.identify(adapter.platform, event.sender.userId)
    if (actor === undefined) return this.stranger({ ...reply, conversation }, parsed)
    this.lastBot.set(actor.key, adapter.botId)
    const handling: Handling = { ...reply, actor, conversation }
    switch (parsed.kind) {
      case 'text': {
        if (!actor.commands.has('ask')) return void await this.say(handling, 'You cannot send prompts here.')
        return this.ask(handling, parsed.text, 'queue')
      }
      case 'unknown': return void await this.say(handling, 'Unknown command. Send /help for the list.')
      case 'command': {
        if (parsed.name === 'pair') return void await this.say(handling, 'You are already paired.')
        const denial = authorize(actor, parsed.name)
        if (denial !== undefined) return void await this.say(handling, denial === 'owner-only' ? 'Only an owner can use that command.' : 'That command is not enabled for you.')
        return this.command(handling, parsed.name, parsed.args)
      }
      /* v8 ignore next 2 -- ParsedInput is a closed union */
      default: return assertNever(parsed)
    }
  }

  /** A sender the bridge knows nobody about gets `/id`, `/help`, `/whoami`, `/status`, and `/pair`; everything else is dropped. */
  private async stranger(asker: Asker, parsed: ParsedInput): Promise<void> {
    if (parsed.kind !== 'command') return
    switch (parsed.name) {
      case 'id': return void await this.say(asker, this.idText(asker))
      case 'help': return void await this.say(asker, strangerHelp())
      case 'whoami': return void await this.say(asker, await this.whoami(asker))
      case 'status': return void await this.say(asker, await this.status(asker))
      case 'pair': return this.pair(asker, parsed.args)
      default: return
    }
  }

  /** `/id`: the platform and platform user id the bridge puts in the origin of this sender's prompts. */
  private idText(target: Reply): string {
    return `Platform: ${target.adapter.platform}\nUser ID: ${target.event.sender.userId}`
  }

  private say(target: Reply, text: string): Promise<unknown> {
    return this.messenger.reply(target.adapter, target.event.route, text)
  }

  private async redeem(target: Reply, code: string): Promise<Pairing | undefined> {
    if (code === '') return undefined
    const member = await redeemCode(this.o.state.table('codes'), code, Date.now())
    if (member?.kind === 'member') return { kind: 'member', memberId: member.memberId }
    const { adapter, event } = target
    try {
      const { binding } = await this.o.client.typert('chatBots/redeemOwnerCode', {
        input: { code, platform: adapter.platform, userId: event.sender.userId, ...recordedName(event.sender) },
      })
      return { kind: 'owner', binding }
    } catch (error) {
      if (error instanceof HarniverseError && error.code === 'rpc-rejected'
        && (error.rpcCode === 'invalid-code' || error.rpcCode === 'expired-code')) return undefined
      throw error
    }
  }

  private async pair(target: Reply, code: string): Promise<void> {
    const { adapter, event } = target
    const { config, state } = this.o
    const grant = await this.redeem(target, code)
    const key = identityKey(adapter.platform, event.sender.userId)
    const member = grant?.kind === 'member' ? config.members.find(entry => entry.id === grant.memberId) : undefined
    const members = state.table('members')
    const taken = member !== undefined && [...members.entries()].some(([, binding]) => binding.role === 'member' && binding.memberId === member.id)
    if (grant === undefined) {
      await this.say(target, 'That pairing code is not valid or has expired.')
    } else if (grant.kind === 'owner') {
      await this.owners.latest()
      this.o.log.info(`chat-bridge: ${key} paired as owner`)
      await this.say(target, 'Paired as owner. Send /help for the commands.')
    } else if (member === undefined || member.platform !== adapter.platform || member.userId !== undefined || taken) {
      await this.say(target, 'That pairing code cannot be used here.')
    } else {
      await members.put(key, { role: 'member', memberId: member.id, pairedAt: Date.now() })
      this.o.log.info(`chat-bridge: ${key} paired as member ${member.id}`)
      await this.say(target, `Paired as ${member.id}. Send /help for the commands.`)
    }
  }

  private async onInteraction(adapter: ChatAdapter, event: InteractionEvent): Promise<void> {
    const actor = this.cachedActor(adapter.platform, event.sender.userId)
    if (actor === undefined || event.sender.isBot) return
    const [kind, id, option] = event.actionId.split(':')
    let reply: string | undefined
    if ((kind === 'approve' || kind === 'reject') && id !== undefined) {
      reply = await this.interactions.answerApproval(id, kind === 'approve', actor.key)
    } else if (kind === 'answer' && id !== undefined && option !== undefined && /^\d+$/.test(option)) {
      reply = await this.interactions.answerQuestion(id, { option: Number(option) }, actor.key)
    }
    if (reply !== undefined) await this.messenger.reply(adapter, event.route, reply)
  }

  // ---- commands ----

  private async command(h: Handling, name: Exclude<CommandName, 'pair'>, args: string): Promise<void> {
    const { actor } = h
    switch (name) {
      case 'id': return void await this.say(h, this.idText(h))
      case 'help': return void await this.say(h, helpText(actor))
      case 'whoami': return void await this.say(h, await this.whoami(h))
      case 'status': return void await this.say(h, await this.status(h))
      case 'new': return void await this.say(h, await this.newCommand(h, args))
      case 'ask':
      case 'steer': {
        if (args === '' && h.event.attachments.length === 0) return void await this.say(h, `Send ${name === 'ask' ? '/ask' : '/steer'} <text>.`)
        return this.ask(h, args, name === 'ask' ? 'queue' : 'steer')
      }
      case 'stop': return void await this.say(h, await this.stopTurn(h))
      case 'queue': return void await this.say(h, this.queued(h))
      case 'unqueue': return void await this.say(h, await this.unqueue(h, args))
      case 'sessions': return void await this.say(h, await this.sessionList(h))
      case 'session': return void await this.say(h, await this.switchSession(h, args))
      case 'ws': return void await this.say(h, await this.workspace(h, args))
      case 'model': return void await this.say(h, await this.model(h, args))
      case 'title': return void await this.say(h, await this.title(h, args))
      case 'compact':
      case 'plan':
      case 'reset': return void await this.say(h, await this.slash(h, name, args))
      case 'approve':
      case 'reject': return void await this.say(h, await this.interactions.answerApproval(args.split(/\s+/, 1).join(''), name === 'approve', actor.key))
      case 'answer': return void await this.say(h, await this.answer(h, args))
      case 'invite': return void await this.say(h, await this.invite(args))
      case 'members': return void await this.say(h, this.memberList())
      case 'revoke': return void await this.say(h, await this.revoke(args))
      /* v8 ignore next 2 -- CommandName is a closed union */
      default: return assertNever(name)
    }
  }

  /** `/whoami`: who the sender is to the bridge, and for an owner the workspace and session of the conversation. */
  private async whoami(h: Handling | Asker): Promise<string> {
    const lines = [this.roleLine(h)]
    if (isOwner(h)) lines.push(...await this.ownerLines(h))
    return lines.join('\n')
  }

  private roleLine(h: Handling | Asker): string {
    const { actor } = h
    if (actor === undefined) return `${identityKey(h.adapter.platform, h.event.sender.userId)} - not paired`
    if (actor.role === 'owner') return `${actor.key} - owner`
    return `${actor.key} - member ${actor.memberId}`
  }

  /**
   * `/status`: whether the bridge reaches the Host and its event stream, and for an owner the platform adapters,
   * the workspace and session of the conversation, and the state of the owner's latest prompt.
   */
  private async status(h: Handling | Asker): Promise<string> {
    const lines: string[] = []
    const remote = h.actor?.remoteHost
    const owner = isOwner(h) ? h : undefined
    if (owner !== undefined) lines.push(...[...this.adapterStatus].map(([key, status]) => `Platform ${key}: ${status.message ?? status.state}`))
    const events = this.muxStates.get(remote ?? 'local')
    if (events !== undefined) lines.push(`Harniverse events: ${events}`)
    let reachable = false
    try {
      await this.o.client.describeHost(remote === undefined ? {} : { remoteHost: remote })
      reachable = true
    } catch {
      // The line below says the host is unreachable, which is the whole answer to this probe.
    }
    lines.push(reachable ? 'Harniverse host: connected' : 'Harniverse host: unreachable')
    if (owner === undefined) return lines.join('\n')
    lines.push(...await this.ownerLines(owner))
    const live = this.boundSession(owner.conversation)
    const latest = live === undefined
      ? undefined
      : [...live.prompts.values()].filter(prompt => prompt.actorKey === owner.actor.key && prompt.messageId !== undefined).at(-1)
    if (reachable && live !== undefined && latest !== undefined) {
      const work = await this.o.client.call('session.workStatus', { sessionId: live.record.sessionId, messageId: latest.messageId }, this.remote(live))
      lines.push(`Last prompt: ${work.status.state}`)
    }
    return lines.join('\n')
  }

  /** The workspace and session of an owner's conversation. */
  private async ownerLines(h: Handling): Promise<string[]> {
    const workspace = `Workspace: ${await this.workspaceTitle(h)}`
    const live = this.boundSession(h.conversation)
    if (live === undefined) return [workspace, 'Session: none']
    const running = live.turn === undefined ? '' : ' (running)'
    return [workspace, `Session: ...${live.record.sessionId.slice(-8)}${running}`]
  }

  /**
   * The title of the conversation's workspace: `(default)` for the bot default, or `(unavailable)` when the Host
   * cannot list workspaces.
   */
  private async workspaceTitle(h: Handling): Promise<string> {
    try {
      const current = this.currentWorkspace(h, await this.workspaces())
      return current === undefined ? '(default)' : current.title
    } catch {
      // An unreachable Host must not hide the rest of /whoami and /status.
      return '(unavailable)'
    }
  }

  private remote(live: LiveSession): { remoteHost?: string } {
    return live.record.remoteHost === undefined ? {} : { remoteHost: live.record.remoteHost }
  }

  private boundSession(conversation: string): LiveSession | undefined {
    const sessionId = this.o.state.table('bindings').get(conversation)?.sessionId
    return sessionId === undefined ? undefined : this.live.get(sessionId)
  }

  // ---- sessions ----

  /** Whether the conversation keeps talking to `record` instead of starting a new session. */
  private isolated(h: Handling, record: BridgeSessionRecord): boolean {
    const { actor } = h
    if (record.remoteHost !== actor.remoteHost) return false
    // Bot defaults only shape sessions created later, so an owner accepts a bound session whatever its Preset.
    if (actor.role === 'owner') return true
    return record.agentProfile === actor.agentProfile && record.workspaceId === undefined
  }

  /** Bot defaults for the adapter that received the message; members never read them. */
  private botSettings(h: Handling): ChatBotSettings | undefined {
    if (h.actor.role !== 'owner') return undefined
    for (const { provider } of this.botSettingProviders) {
      const settings = provider(h.adapter.platform, h.adapter.botId)
      if (settings !== undefined) return settings
    }
    return undefined
  }

  /** The Agent Preset a new session of this sender starts with. */
  private profileFor(h: Handling): string | undefined {
    return h.actor.agentProfile ?? this.botSettings(h)?.agentProfile
  }

  private botWorkspace(settings: ChatBotSettings | undefined): string | undefined {
    const workspace = settings?.workspace
    if (workspace === undefined || isAbsolute(workspace)) return workspace
    this.o.log.warn(`ignoring the bot workspace ${JSON.stringify(workspace)}: it is not an absolute path`)
    return undefined
  }

  private async newCommand(h: Handling, profile: string): Promise<string> {
    if (profile !== '' && profile !== this.profileFor(h)) return 'That profile is not available to you.'
    const live = await this.createSession(h)
    return `Started a new session (...${live.record.sessionId.slice(-8)}).`
  }

  /** Every workspace the Host registered, in its display order. */
  private workspaces(): Promise<HostWorkspace[]> {
    return this.o.client.call('workspace.list', {}).then(list => list.items)
  }

  /** The workspace an owner's next session is created in: the one `/ws` picked, else the registered workspace at the bot default path. */
  private currentWorkspace(h: Handling, items: readonly HostWorkspace[]): HostWorkspace | undefined {
    const picked = pickedWorkspace(this.o.state.table('bindings').get(h.conversation))
    if (picked !== undefined) return items.find(item => item.workspaceId === picked.workspaceId)
    const cwd = this.botWorkspace(this.botSettings(h)) ?? this.ownerDirectory()
    return items.find(item => resolve(item.path) === resolve(cwd))
  }

  private ownerDirectory(): string {
    return join(expandHomePath(this.o.config.imRoot), 'owner')
  }

  /** Where a new session of this sender is created: a member's own directory, or an owner's current workspace. */
  private async placement(h: Handling): Promise<Placement> {
    if (h.actor.role === 'member') return { cwd: join(expandHomePath(this.o.config.imRoot), 'members', h.actor.label) }
    const items = await this.workspaces()
    const current = this.currentWorkspace(h, items)
    if (current !== undefined) return { cwd: current.path, workspaceId: current.workspaceId }
    return { cwd: this.botWorkspace(this.botSettings(h)) ?? this.ownerDirectory() }
  }

  private async createSession(h: Handling): Promise<LiveSession> {
    const { actor, adapter, event } = h
    const { state } = this.o
    const settings = this.botSettings(h)
    const profile = this.profileFor(h)
    const bindings = state.table('bindings')
    const previous = bindings.get(h.conversation)
    const { cwd, workspaceId } = await this.placement(h)
    const sessionId = `chat-${randomUUID()}`
    const record: BridgeSessionRecord = {
      sessionId, ownerKey: actor.key, botId: adapter.botId, platform: adapter.platform,
      route: event.route, cwd, createdAt: Date.now(),
      ...workspaceId === undefined ? {} : { workspaceId },
      ...actor.remoteHost === undefined ? {} : { remoteHost: actor.remoteHost },
      ...profile === undefined ? {} : { agentProfile: profile },
    }
    // The bridge state is written before the API call so a crash in between can be replayed with the same id.
    await state.table('sessions').put(sessionId, record)
    await bindings.put(h.conversation, { sessionId, ...pickedWorkspace(previous) })
    try {
      // The Host takes a workspace or a working directory, never both.
      await this.o.client.call('session.create', {
        sessionId, ...workspaceId === undefined ? { cwd } : { workspaceId }, ...profile === undefined ? {} : { agentProfile: profile },
      }, {
        idempotencyKey: this.idempotencyKey(adapter, event.messageId),
        ...actor.remoteHost === undefined ? {} : { remoteHost: actor.remoteHost },
      })
    } catch (error) {
      await state.table('sessions').delete(sessionId)
      if (previous === undefined) await bindings.delete(h.conversation)
      else await bindings.put(h.conversation, previous)
      throw error
    }
    const live = liveSession(record)
    this.live.set(sessionId, live)
    if (settings?.model !== undefined) await this.selectBotModel(h, live, settings.model)
    return live
  }

  /**
   * Select the bot's model for the session just created and for that session only; unlike `session.selectModel`
   * it never changes the Host's shared default model. A failure leaves the session on its own model.
   */
  private async selectBotModel(h: Handling, live: LiveSession, model: NonNullable<ChatBotSettings['model']>): Promise<void> {
    const { sessionId } = live.record
    const { provider, model: id, reasoningEffort } = model
    try {
      await this.o.client.call('session.selectModelTarget', {
        sessionId,
        target: { kind: 'model', selection: { provider, model: id, ...reasoningEffort === undefined ? {} : { reasoningEffort } } },
      }, { idempotencyKey: this.idempotencyKey(h.adapter, `${h.event.messageId}:default-model`), ...this.remote(live) })
    } catch (error) {
      this.o.log.warn(`applying the default model to session ${sessionId} failed`, error)
    }
  }

  /** The session this conversation talks to, creating one when none fits. */
  private async sessionFor(h: Handling): Promise<LiveSession> {
    const existing = this.boundSession(h.conversation)
    if (existing !== undefined && this.isolated(h, existing.record)) return existing
    return this.createSession(h)
  }

  /**
   * The sessions `/sessions` lists: those the conversation's workspace accounts for, blank ones left out, in the
   * workspace's order. Undefined when the Host lists no workspace for this chat.
   */
  private async sessionRows(h: Handling): Promise<{ workspace: HostWorkspace; rows: SessionRow[] } | undefined> {
    const workspace = this.currentWorkspace(h, await this.workspaces())
    if (workspace === undefined) return undefined
    const { items } = await this.o.client.call('session.list', {})
    const current = this.o.state.table('bindings').get(h.conversation)?.sessionId
    const rows = workspace.sessionIds.flatMap((sessionId) => {
      const session = items.find(item => item.sessionId === sessionId)
      return session === undefined || session.blank ? [] : [{ session, current: sessionId === current }]
    })
    return { workspace, rows }
  }

  private async sessionList(h: Handling): Promise<string> {
    const listed = await this.sessionRows(h)
    if (listed === undefined) return NO_WORKSPACE
    const rows = listed.rows.map(({ session, current }, index) => {
      const updated = new Date(session.updatedAt).toISOString().slice(0, 16).replace('T', ' ')
      return `${String(index + 1)}. ...${session.sessionId.slice(-8)} ${updated} UTC${session.running ? ' (running)' : ''}${current ? ' (current)' : ''}`
    })
    return rows.length === 0 ? 'This workspace has no sessions yet.' : rows.join('\n')
  }

  /** Bind the conversation to a session the Host already holds, registering it with the bridge when it did not create it. */
  private async switchSession(h: Handling, args: string): Promise<string> {
    const listed = await this.sessionRows(h)
    if (listed === undefined) return NO_WORKSPACE
    const picked = listed.rows[Number(args) - 1]
    if (!/^\d+$/.test(args) || picked === undefined) return 'Send /session <n> with a number from /sessions.'
    const { session } = picked
    const { adapter, event } = h
    if (!this.live.has(session.sessionId)) {
      const record: BridgeSessionRecord = {
        sessionId: session.sessionId, ownerKey: h.actor.key, botId: adapter.botId, platform: adapter.platform,
        route: event.route, cwd: session.cwd ?? listed.workspace.path, createdAt: Date.now(), workspaceId: listed.workspace.workspaceId,
        ...session.agentProfile === undefined ? {} : { agentProfile: session.agentProfile },
      }
      await this.o.state.table('sessions').put(session.sessionId, record)
      this.live.set(session.sessionId, liveSession(record))
    }
    const bindings = this.o.state.table('bindings')
    await bindings.put(h.conversation, { ...bindings.get(h.conversation), sessionId: session.sessionId })
    return `Switched to session ...${session.sessionId.slice(-8)}.`
  }

  /** `/ws`: list the Host's workspaces, marking the one this chat uses, or pick one by its number for the next `/new`. */
  private async workspace(h: Handling, args: string): Promise<string> {
    const items = await this.workspaces()
    if (args === '') {
      const current = this.currentWorkspace(h, items)?.workspaceId
      const rows = items.map((item, index) => `${String(index + 1)}. ${item.title}${item.workspaceId === current ? ' (current)' : ''}`)
      return rows.length === 0 ? 'Harniverse has no workspace. New sessions use the bot default.' : `Workspaces:\n${rows.join('\n')}`
    }
    const picked = items[Number(args) - 1]
    if (!/^\d+$/.test(args) || picked === undefined) return 'Send /ws <n> with a number from /ws.'
    const bindings = this.o.state.table('bindings')
    await bindings.put(h.conversation, { ...bindings.get(h.conversation), workspaceId: picked.workspaceId, workspacePath: picked.path })
    return `New sessions will use ${picked.title}. Send /new to start one.`
  }

  private async model(h: Handling, choice: string): Promise<string> {
    const live = this.boundSession(h.conversation)
    if (live === undefined) return 'No session yet. Send a message or /new first.'
    const sessionId = live.record.sessionId
    const models = await this.o.client.call('session.models', { sessionId }, this.remote(live))
    const catalog = models.groups.flatMap(group => group.models.map(model => `${group.id}/${model.id}`))
    if (choice === '') return `Current: ${models.current.provider}/${models.current.model}\nAvailable: ${catalog.slice(0, 30).join(', ')}`
    const split = choice.indexOf('/')
    if (split <= 0 || !catalog.includes(choice)) return 'Send /model <provider/model> with one of the available models.'
    const picked = await this.o.client.call('session.selectModel', { sessionId, provider: choice.slice(0, split), model: choice.slice(split + 1) },
      { idempotencyKey: this.idempotencyKey(h.adapter, h.event.messageId), ...this.remote(live) })
    return `Model set to ${picked.selected.provider}/${picked.selected.model}.`
  }

  private async title(h: Handling, title: string): Promise<string> {
    const live = this.boundSession(h.conversation)
    if (live === undefined) return 'No session yet. Send a message or /new first.'
    if (title === '') return 'Send /title <text>.'
    const renamed = await this.o.client.call('session.rename', { sessionId: live.record.sessionId, title },
      { idempotencyKey: this.idempotencyKey(h.adapter, h.event.messageId), ...this.remote(live) })
    return `Title set to "${renamed.title}".`
  }

  private async slash(h: Handling, name: 'compact' | 'plan' | 'reset', args: string): Promise<string> {
    const live = this.boundSession(h.conversation)
    if (live === undefined) return 'No session yet. Send a message or /new first.'
    const line = `/${name}${args === '' ? '' : ` ${args}`}`
    const options = { idempotencyKey: this.idempotencyKey(h.adapter, h.event.messageId), ...this.remote(live) }
    const execution = await this.o.client.typert('commands/execute', { agentId: live.record.sessionId, line, images: [] }, options) as
      { result?: { kind?: string; text?: string } } | undefined
    if (execution === undefined) return 'Harniverse did not recognize that command.'
    return execution.result?.text ?? (execution.result?.kind === 'error' ? 'The command failed.' : 'Done.')
  }

  private async stopTurn(h: Handling): Promise<string> {
    const live = this.boundSession(h.conversation)
    if (live === undefined) return 'No session yet.'
    const origin = live.turn?.origin
    if (live.turn === undefined) return 'Nothing is running.'
    if (origin !== undefined && origin.actorKey !== h.actor.key && h.actor.role !== 'owner') {
      return 'Only the person who started this turn, or an owner, can stop it.'
    }
    await this.o.client.call('session.cancel', { sessionId: live.record.sessionId },
      { idempotencyKey: this.idempotencyKey(h.adapter, h.event.messageId), ...this.remote(live) })
    return 'Stopping.'
  }

  private queuedPrompts(h: Handling): Array<{ live: LiveSession; origin: Origin }> {
    const live = this.boundSession(h.conversation)
    if (live === undefined) return []
    return [...live.prompts.values()]
      .filter(origin => origin.messageId !== undefined && (h.actor.role === 'owner' || origin.actorKey === h.actor.key))
      .map(origin => ({ live, origin }))
  }

  private queued(h: Handling): string {
    const rows = this.queuedPrompts(h).map(({ origin }, index) => `${String(index + 1)}. [${origin.mode}] ${origin.preview}`)
    return rows.length === 0 ? 'Nothing is queued.' : rows.join('\n')
  }

  private async unqueue(h: Handling, args: string): Promise<string> {
    const rows = this.queuedPrompts(h)
    const picked = args === '' ? rows.at(-1) : rows[Number(args) - 1]
    if (picked === undefined || (args !== '' && !/^\d+$/.test(args))) return 'Nothing to remove. Send /queue to see your queued prompts.'
    await this.o.client.call('session.updateQueue', {
      sessionId: picked.live.record.sessionId, itemId: picked.origin.messageId, action: { kind: 'remove' },
    }, { idempotencyKey: this.idempotencyKey(h.adapter, h.event.messageId), ...this.remote(picked.live) })
    picked.live.prompts.delete(picked.origin.rpcId)
    return 'Removed from the queue.'
  }

  private async answer(h: Handling, args: string): Promise<string> {
    const gap = args.search(/\s/)
    if (gap < 1) return 'Send /answer <id> <answers>.'
    return this.interactions.answerQuestion(args.slice(0, gap), { text: args.slice(gap).trim() }, h.actor.key)
  }

  // ---- owner administration ----

  private async invite(memberId: string): Promise<string> {
    const { config, state } = this.o
    const member = config.members.find(entry => entry.id === memberId)
    if (member === undefined) return 'Send /invite <member> with a configured member id.'
    if (member.userId !== undefined || [...state.table('members').entries()].some(([, binding]) => binding.role === 'member' && binding.memberId === member.id)) {
      return `${member.id} is already paired. Use /revoke first to issue a new code.`
    }
    const expiresAt = Date.now() + config.pairing.memberCodeTtlMs
    const code = await issueCode(state.table('codes'), { kind: 'member', memberId: member.id, expiresAt })
    return `Pairing code for ${member.id}: ${code}. It works once and expires in ${String(Math.round(config.pairing.memberCodeTtlMs / 3_600_000 * 10) / 10)} hours. They send it as /pair <code> to this bot in a private chat.`
  }

  private memberList(): string {
    const paired = new Map([...this.o.state.table('members').entries()]
      .filter((entry): entry is [string, MemberRow] => entry[1].role === 'member')
      .map(([key, row]): [string, string] => [row.memberId, key]))
    const rows = this.o.config.members.map(member =>
      `${member.id} (${member.platform}): ${member.userId !== undefined ? 'static identity' : paired.has(member.id) ? 'paired' : 'not paired'}; ${member.commands.join(',') || 'no commands'}`)
    return rows.length === 0 ? 'No members are configured.' : rows.join('\n')
  }

  private async revoke(memberId: string): Promise<string> {
    const { config, state } = this.o
    const member = config.members.find(entry => entry.id === memberId)
    if (member === undefined) return 'Send /revoke <member> with a configured member id.'
    if (member.userId !== undefined) return `${member.id} is bound in the configuration; edit the configuration to remove them.`
    const members = state.table('members')
    const bound = [...members.entries()].filter(([, binding]) => binding.role === 'member' && binding.memberId === member.id)
    if (bound.length === 0) return `${member.id} is not paired.`
    for (const [key] of bound) await members.delete(key)
    return `${member.id} was unbound.`
  }

  // ---- management service ----

  /**
   * The management surface `ctx.chatBridge` exposes.
   * @returns a service bound to this bridge.
   */
  service(): ChatBridgeService {
    return {
      adapterState: (platform, botId) => this.adapterStatus.get(chatAdapterKey(platform, botId)),
      useBotSettings: provider => this.useBotSettings(provider),
    }
  }

  private useBotSettings(provider: BotSettingsProvider): () => void {
    const entry = { provider }
    this.botSettingProviders.add(entry)
    return () => { this.botSettingProviders.delete(entry) }
  }

  // ---- prompts ----

  private idempotencyKey(adapter: ChatAdapter, messageId: string): string {
    return createHash('sha256').update(`${adapter.platform}:${adapter.botId}:${messageId}`).digest('hex')
  }

  private async ask(h: Handling, text: string, mode: 'queue' | 'steer'): Promise<void> {
    const { actor, adapter, event } = h
    let live: LiveSession | undefined
    if (mode === 'steer') {
      live = this.boundSession(h.conversation)
      if (live?.turn === undefined) return void await this.say(h, 'Nothing is running to steer. Send a normal message instead.')
    }
    const content = await this.content(h, text)
    if (content.length === 0) return
    live ??= await this.sessionFor(h)
    const rpcId = randomUUID()
    const origin: Origin = {
      rpcId, actorKey: actor.key, label: actor.label, platform: adapter.platform, botId: adapter.botId,
      route: event.route, mode, preview: truncate(text.replace(/\s+/g, ' '), 40),
    }
    live.prompts.set(rpcId, origin)
    try {
      // The origin is what the Host logs for this prompt: a bot channel, never a web or CLI one.
      const accepted = await this.o.client.call('session.prompt', {
        sessionId: live.record.sessionId, mode, content,
        origin: { channel: 'bot', platform: adapter.platform, platformUserId: event.sender.userId },
      }, { rpcId, idempotencyKey: this.idempotencyKey(adapter, event.messageId), ...this.remote(live) })
      origin.messageId = accepted.messageId
      this.o.log.info(`chat-bridge: prompt sender=${actor.key} member=${actor.label} message=${event.messageId} inbox=${accepted.messageId} session=${live.record.sessionId}`)
    } catch (error) {
      live.prompts.delete(rpcId)
      throw error
    }
  }

  private async content(h: Handling, text: string): Promise<Array<Record<string, unknown>>> {
    const { adapter, event, actor } = h
    const parts: Array<Record<string, unknown>> = []
    if (text !== '') parts.push({ type: 'text', text })
    const { maxFiles, maxFileBytes, maxInlineImageBytes } = this.o.config.inbound
    if (event.attachments.length > maxFiles) await this.say(h, `Only the first ${String(maxFiles)} attachments were used.`)
    for (const ref of event.attachments.slice(0, maxFiles)) {
      try {
        const { bytes, mediaType } = await this.download(adapter, ref, maxFileBytes)
        if (IMAGE_TYPES.has(mediaType) && bytes.byteLength <= maxInlineImageBytes) {
          parts.push({ type: 'image', mediaType, data: Buffer.from(bytes).toString('base64'), ...ref.name === undefined ? {} : { name: ref.name } })
        } else {
          const stored = await this.o.client.upload(bytes, { ...ref.name === undefined ? {} : { name: ref.name }, mediaType },
            actor.remoteHost === undefined ? {} : { remoteHost: actor.remoteHost })
          parts.push({ type: 'file', attachmentId: stored.attachmentId, bytes: stored.bytes, ...ref.name === undefined ? {} : { name: ref.name }, mediaType })
        }
      } catch (error) {
        this.o.log.warn(`attachment ${ref.attachmentId} could not be used`, error)
        await this.say(h, `Could not use the attachment ${ref.name ?? ref.attachmentId}.`)
      }
    }
    return parts
  }

  private async download(adapter: ChatAdapter, ref: Parameters<ChatAdapter['fetchAttachment']>[0], cap: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; mediaType: string }> {
    const { stream, mediaType } = await adapter.fetchAttachment(ref, cap, AbortSignal.timeout(60_000))
    const reader = stream.getReader() as ReadableStreamDefaultReader<Uint8Array>
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > cap) {
        await reader.cancel()
        throw new Error('attachment exceeds the size limit')
      }
      chunks.push(next.value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { bytes, mediaType }
  }
}
