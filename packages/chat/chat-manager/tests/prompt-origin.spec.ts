/**
 * The manager's half of the prompt origin: which caller may declare a bot
 * origin, when the sender becomes model-visible, the marker a request derives,
 * and that the marker stays inside the request-reconstruction invariant.
 */

import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { authenticationGrantId } from '@deepseek-ai/dsh-authentication'
import type { AuthenticationGrantSummary, AuthenticationPrincipal } from '@deepseek-ai/dsh-authentication'
import * as AgentLoopInvariant from '@deepseek-ai/dsh-agent-loop/invariant'
import * as ImageOffload from '@deepseek-ai/dsh-compaction-image-offload'
import { createUserMessage, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, DurablePromptOrigin, PromptOrigin } from '@deepseek-ai/dsh-llm'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { boot, type World } from './fixtures/world.ts'

const signal = (): AbortSignal => new AbortController().signal
const TOKEN = '111:ZZSECRETZZ-0123456789abcdef'
const BOT: PromptOrigin = { channel: 'bot', platform: 'telegram', platformUserId: '123456789' }
const VISIBLE: DurablePromptOrigin = { ...BOT, modelVisible: true }
const MARKER = '[User 123456789 from Telegram]\n'
const TEXT: ContentBlock = { type: 'text', text: 'hello' }
const IMAGE: ContentBlock = {
  type: 'image', attachment: { attachmentId: 'attachment-1' as never, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
}
const capabilities: AuthenticationGrantSummary['capabilities'] = ['harniverse.observe', 'harniverse.operate']

let world: World | undefined
let counter = 0

afterEach(async () => {
  await world?.close()
  world = undefined
  vi.restoreAllMocks()
})

async function up(options?: Parameters<typeof boot>[0]): Promise<World> {
  world = await boot(options)
  return world
}

function principal(grantId: string, name: string): Extract<AuthenticationPrincipal, { kind: 'grant' }> {
  return {
    kind: 'grant', grantId: authenticationGrantId(grantId), name, grantRevision: 1, capabilities,
    expiresAt: '2099-01-01T00:00:00.000Z',
  }
}

function summary(id: string, name: string, kind: AuthenticationGrantSummary['kind']): AuthenticationGrantSummary {
  return { id: authenticationGrantId(id), name, kind, revision: 1, capabilities, createdAt: '2026-12-19T00:00:00.000Z' }
}

/** A session of the working directory `cwd`. */
function sessionIn(w: World, cwd: string): SessionId {
  counter += 1
  return w.ctx.sessions.create(SessionId(`session-${String(counter)}`), { meta: { cwd } }).id
}

/** Ask the composed listeners about one declared origin; `fallback` is what an unanswered question returns. */
function ask(
  w: World, sessionId: SessionId, origin: PromptOrigin, caller?: AuthenticationPrincipal, fallback?: DurablePromptOrigin,
): Promise<DurablePromptOrigin | undefined> {
  return w.ctx.waterfall(
    'llm/prompt-origin',
    { sessionId, origin, ...(caller === undefined ? {} : { principal: caller }) },
    () => Promise.resolve(fallback),
  )
}

/** Append one prompt with the given origin and return what the session derives for it. */
function logged(w: World, sessionId: SessionId, origin: DurablePromptOrigin | undefined, content: ContentBlock[] = [TEXT]): UserMessage {
  const session = w.ctx.sessions.get(sessionId)!
  session.append('user/message', createUserMessage({
    content, source: { kind: 'user', ...(origin === undefined ? {} : { origin }) },
  }), { surfaceOp: 'append' })
  return session.deriveMessages().at(-1) as UserMessage
}

/** Register a platform descriptor whose label is `Telegram`. */
function telegram(w: World): void {
  w.ctx.chatAdapters.registerPlatform({
    platform: 'telegram', label: 'Telegram', fields: [], probe: () => Promise.reject(new Error('not probed')), mount: async () => {},
  })
}

describe('llm/prompt-origin listener', () => {
  it('accepts the bot origin for the Grant of the embedded bridge, whatever that Grant is named now', async () => {
    const w = await up()
    await w.manager.addBot({ platform: 'stub', values: { token: TOKEN } }, signal())
    const sessionId = sessionIn(w, '/proj')
    const embedded = w.credentials.values.get('DSH_CHAT_BRIDGE_GRANT_ID')!
    expect(await ask(w, sessionId, BOT, principal(embedded, 'renamed by the owner'))).toEqual(BOT)
    // The same conventional name on another Grant is not the embedded bridge.
    expect(await ask(w, sessionId, BOT, principal('grant-other', 'chat-bridge'))).toBeUndefined()
  })

  it('accepts the bot origin for the Grant `dsh chat init` registers, by its kind and its conventional name', async () => {
    const w = await up()
    const sessionId = sessionIn(w, '/proj')
    w.authentication.grants.push(summary('grant-plain', 'chat-bridge', 'api-client'), summary('grant-stamped', 'chat-bridge-20261219120000', 'api-client'))
    expect(await ask(w, sessionId, BOT, principal('grant-plain', 'chat-bridge'))).toEqual(BOT)
    expect(await ask(w, sessionId, BOT, principal('grant-stamped', 'chat-bridge-20261219120000'))).toEqual(BOT)
  })

  it('refuses the bot origin for any other Grant, for bypass, and for an in-process caller', async () => {
    const w = await up()
    const sessionId = sessionIn(w, '/proj')
    w.authentication.grants.push(
      summary('grant-short', 'chat-bridge-2', 'api-client'),
      summary('grant-named', 'chat-bridge', 'device'),
      summary('grant-client', 'phone-app', 'api-client'),
    )
    const refused: Array<AuthenticationPrincipal | undefined> = [
      principal('grant-short', 'chat-bridge-2'),
      principal('grant-named', 'chat-bridge'),
      principal('grant-client', 'phone-app'),
      principal('grant-unknown', 'chat-bridge'),
      { kind: 'bypass', capabilities },
      undefined,
    ]
    for (const caller of refused) expect(await ask(w, sessionId, BOT, caller, BOT), JSON.stringify(caller)).toBeUndefined()
  })

  it('refuses a bot origin that lacks its platform identity, for a bridge Grant too', async () => {
    const w = await up()
    await w.manager.addBot({ platform: 'stub', values: { token: TOKEN } }, signal())
    const embedded = w.credentials.values.get('DSH_CHAT_BRIDGE_GRANT_ID')!
    expect(await ask(w, sessionIn(w, '/proj'), { channel: 'bot', platform: 'telegram' }, principal(embedded, 'chat-bridge'), BOT))
      .toBeUndefined()
  })

  it('leaves a web or cli origin to the remaining listeners', async () => {
    const w = await up()
    const sessionId = sessionIn(w, '/proj')
    for (const origin of [{ channel: 'web' }, { channel: 'cli' }] as const) {
      expect(await ask(w, sessionId, origin, principal('grant-unknown', 'x'), origin)).toEqual(origin)
    }
  })

  describe('modelVisible', () => {
    it('is set when the session runs in a bot default workspace, compared by realpath', async () => {
      const w = await up()
      const bot = await w.manager.addBot({ platform: 'stub', values: { token: TOKEN } }, signal())
      const real = await mkdtemp(join(w.dshHome, 'bot-ws-'))
      const alias = join(w.dshHome, 'bot-ws-alias')
      await symlink(real, alias)
      try {
        await w.manager.updateBot({ id: bot.id, settings: { workspace: alias } })
        w.authentication.grants.push(summary('grant-x', 'chat-bridge', 'api-client'))
        expect(await ask(w, sessionIn(w, real), BOT, principal('grant-x', 'chat-bridge'))).toEqual(VISIBLE)
        expect(await ask(w, sessionIn(w, join(w.dshHome, 'other-ws')), BOT, principal('grant-x', 'chat-bridge'))).toEqual(BOT)
      } finally {
        await rm(alias, { force: true })
        await rm(real, { recursive: true, force: true })
      }
    })

    it('stays absent while no bot names a workspace, and for a session the Host does not hold', async () => {
      const w = await up()
      w.authentication.grants.push(summary('grant-x', 'chat-bridge', 'api-client'))
      const caller = principal('grant-x', 'chat-bridge')
      expect(await ask(w, sessionIn(w, '/proj'), BOT, caller)).toEqual(BOT)

      const bot = await w.manager.addBot({ platform: 'stub', values: { token: TOKEN } }, signal())
      await w.manager.updateBot({ id: bot.id, settings: { workspace: '/srv/bot-ws' } })
      expect(await ask(w, sessionIn(w, '/proj'), BOT, caller)).toEqual(BOT)
      expect(await ask(w, SessionId('session-not-here'), BOT, caller)).toEqual(BOT)
    })

    it('compares the strings when the workspace does not exist on disk', async () => {
      const w = await up()
      const bot = await w.manager.addBot({ platform: 'stub', values: { token: TOKEN } }, signal())
      await w.manager.updateBot({ id: bot.id, settings: { workspace: '/srv/unregistered-ws' } })
      w.authentication.grants.push(summary('grant-x', 'chat-bridge', 'api-client'))
      const caller = principal('grant-x', 'chat-bridge')
      expect(await ask(w, sessionIn(w, '/srv/unregistered-ws'), BOT, caller)).toEqual(VISIBLE)
      expect(await ask(w, sessionIn(w, '/srv/unregistered-ws/'), BOT, caller)).toEqual(BOT)
    })
  })
})

describe('identity marker projection', () => {
  it('puts the marker at the head of the prompt text, naming the platform by its registered label', async () => {
    const w = await up()
    telegram(w)
    const derived = logged(w, sessionIn(w, '/proj'), VISIBLE)
    expect(derived.content).toEqual([{ type: 'text', text: `${MARKER}hello` }])
    expect(Object.isFrozen(derived)).toBe(true)
    // The logged event is untouched; only the derived message carries the marker.
    const event = w.ctx.sessions.list().at(-1)!.events.at(-1)! as SessionEvent<'user/message'>
    expect(event.data.content).toEqual([TEXT])
    expect(event.data).not.toBe(derived)
  })

  it('names the platform by its declared id while no descriptor is registered', async () => {
    const w = await up()
    expect(logged(w, sessionIn(w, '/proj'), VISIBLE).content).toEqual([{ type: 'text', text: '[User 123456789 from telegram]\nhello' }])
  })

  it('leaves every other prompt exactly as logged', async () => {
    const w = await up()
    telegram(w)
    const sessionId = sessionIn(w, '/proj')
    const session = w.ctx.sessions.get(sessionId)!
    const others: Array<DurablePromptOrigin | undefined> = [
      BOT, { ...BOT, modelVisible: false }, { channel: 'web', modelVisible: true }, { channel: 'cli' }, undefined,
    ]
    for (const origin of others) {
      const before = session.events.length
      const derived = logged(w, sessionId, origin)
      expect(derived).toBe(session.eventAt(before)!.data)
    }
  })

  it('names no sender for a malformed logged origin', async () => {
    const w = await up()
    telegram(w)
    const session = w.ctx.sessions.get(sessionIn(w, '/proj'))!
    const malformed: unknown[] = [
      null, 'bot', { channel: 'bot', modelVisible: true },
      { channel: 'bot', modelVisible: true, platform: 'telegram', platformUserId: 7 },
    ]
    for (const origin of malformed) {
      session.append('user/message', createUserMessage({ content: [TEXT], source: { kind: 'user', origin } as never }), { surfaceOp: 'append' })
    }
    expect(session.deriveMessages().map(message => message.content)).toEqual([[TEXT], [TEXT], [TEXT], [TEXT]])
  })

  it('never moves a block: an image keeps its position, and a prompt without text gets a trailing marker', async () => {
    const w = await up()
    telegram(w)
    const withImage = logged(w, sessionIn(w, '/proj'), VISIBLE, [{ type: 'text', text: 'look' }, IMAGE])
    expect(withImage.content).toEqual([{ type: 'text', text: `${MARKER}look` }, IMAGE])
    expect(logged(w, sessionIn(w, '/proj'), VISIBLE, [IMAGE]).content).toEqual([IMAGE, { type: 'text', text: MARKER }])
  })

  it('composes with the image-offload projection, which locates images by their durable position', async () => {
    const w = await up()
    telegram(w)
    await w.ctx.plugin(ImageOffload)
    const session = w.ctx.sessions.get(sessionIn(w, '/proj'))!
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'look' }, IMAGE], source: { kind: 'user', origin: VISIBLE },
    }), { surfaceOp: 'append' })
    session.append('image/offload', { targets: [{ messageSeq: 0, imageIndex: 0 }] })
    const [derived, ...rest] = session.deriveMessages()
    expect(rest).toEqual([])
    const [head, stub] = derived!.content
    expect(head).toEqual({ type: 'text', text: `${MARKER}look` })
    expect(stub).toMatchObject({ type: 'text' })
    expect((stub as { text: string }).text).not.toContain(MARKER)
  })

  it('passes the request-reconstruction invariant, which rejects the same prompt without the marker', async () => {
    const w = await up()
    telegram(w)
    await w.ctx.plugin(InvariantRegistry, { enabled: true })
    await w.ctx.plugin(AgentLoopInvariant)
    const session = w.ctx.sessions.create(SessionId('session-invariant'), { meta: { cwd: '/proj' } })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [TEXT], source: { kind: 'user', origin: VISIBLE },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('request/header', { header: { config: { provider: 'mock', model: 'm' } }, reason: 'initial' })
    const dispatch = (messages: readonly unknown[]): void => {
      const options = markAgentLoopRequest({ model: 'm', sessionId: session.id, messages: Object.freeze([...messages]) } as never)
      void w.ctx.waterfall('llm/stream', Object.freeze(options), () => (async function* () {})() as never)
    }
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: `${MARKER}hello` }])
    expect(() => { dispatch(session.deriveMessages()) }).not.toThrow()
    const unmarked = [createUserMessage({ content: [TEXT], source: { kind: 'user', origin: VISIBLE } })]
    expect(() => { dispatch(unmarked) }).toThrow(/diverges from the dispatch-time durable derivation/)
  })

  it('unregisters with the manager, so a disposed manager neither marks prompts nor answers the waterfall', async () => {
    const w = await up()
    telegram(w)
    const sessionId = sessionIn(w, '/proj')
    expect(logged(w, sessionId, VISIBLE).content).toEqual([{ type: 'text', text: `${MARKER}hello` }])
    await w.managerFiber.dispose()
    expect(w.ctx.sessions.messageProjections.map(projection => projection.type)).not.toContain('user/message')
    expect(await ask(w, sessionId, BOT, undefined, BOT)).toBe(BOT)
    // A session keeps the interpreters it was constructed with, so a fresh one derives without the marker.
    expect(logged(w, sessionIn(w, '/proj'), VISIBLE).content).toEqual([TEXT])
  })
})
