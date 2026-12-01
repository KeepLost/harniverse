/**
 * Real Loader composition: credentials, the adapter registry, the QQ row, a consumer that runs adapters, and a
 * manager stand-in. Only the platform and the socket are faked.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import ChatAdapters, { type ChatInbound } from '@deepseek-ai/dsh-chat-adapter'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import * as Qq from '../src/index.ts'
import * as QqInvariant from '../src/invariant.ts'
import { internals, qqDescriptor } from '../src/platform.ts'
import { APP_ID, FakeQq, HELLO, READY, c2cText, groupAt } from './fixtures/qq.ts'

const originals = { fetch: internals.fetch, createSocket: internals.createSocket }

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  internals.fetch = originals.fetch
  internals.createSocket = originals.createSocket
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

function consumer(events: ChatInbound[]): { name: string; inject: string[]; apply(ctx: Context): void } {
  return {
    name: 'test-consumer',
    inject: ['chatAdapters'],
    apply(ctx) {
      ctx.on('chat-adapter/registered', (adapter) => {
        const controller = new AbortController()
        ctx.effect(() => () => { controller.abort() })
        void adapter.run({
          accept: (event) => {
            events.push(event)
            if (event.type !== 'message' || event.controlText !== 'reject me') return Promise.resolve()
            // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- a sink may reject with anything
            return Promise.reject('plain failure')
          },
        }, controller.signal).catch(() => undefined)
      })
    },
  }
}

/** One managed bot as the chat manager stand-in receives it. */
interface ManagedRow {
  platform: string
  values: Record<string, string>
  secretRefs: Record<string, string>
}

/** A stand-in for the chat manager: mounts each configured managed bot through the descriptor its platform registered. */
const manager = {
  name: 'test-manager',
  inject: ['chatAdapters', 'credentials'],
  async apply(ctx: Context, config: { bots: ManagedRow[] }): Promise<void> {
    for (const bot of config.bots) {
      // Sibling rows activate in parallel; wait for the descriptor the manager
      // mounts through rather than assuming the provider row finished first.
      const descriptor = await vi.waitFor(() => {
        const found = ctx.chatAdapters.platform(bot.platform)
        if (found === undefined) throw new Error('platform descriptor not yet visible')
        return found
      })
      await descriptor.mount(ctx, bot)
    }
  },
}

async function load(
  credentials: Record<string, string>, row: string[], events: ChatInbound[] = [], after: string[] = [],
): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-qq-loader-'))
  const credentialsPath = join(root, 'credentials.yaml')
  await writeFile(credentialsPath, Object.entries(credentials).map(([key, value]) => `${key}: ${value}\n`).join(''), { mode: 0o600 })
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-credentials-local'", '  config:', `    path: ${JSON.stringify(credentialsPath)}`, '    watch: false',
    "- name: '@deepseek-ai/dsh-chat-adapter'",
    '- name: test-consumer',
    "- name: '@deepseek-ai/dsh-chat-adapter-qq'",
    ...row,
    ...after,
    '',
  ].join('\n'))
  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-credentials-local', CredentialsLocal],
    ['@deepseek-ai/dsh-chat-adapter', ChatAdapters],
    ['test-consumer', consumer(events)],
    ['test-manager', manager],
    ['@deepseek-ai/dsh-chat-adapter-qq', Qq],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await context.loader.await()
  for (const row of context.loader.entries()) {
    if (row.fiber !== undefined) await row.fiber.await()
  }
  const composition = context
  await vi.waitFor(() => {
    if (composition.chatAdapters.platform('qq') === undefined) throw new Error('qq descriptor not yet visible')
  })
  for (const row of context.loader.entries()) {
    if (!row.disabled && row.fiber !== undefined && row.fiber.state === FiberState.FAILED) await row.fiber.await()
  }
  return context
}

const ROW = ['  config:', '    apps:', `      - appId: ${APP_ID}`, '        secretRef: QQ_SECRET']

function fakes(): FakeQq {
  const fake = new FakeQq()
  internals.fetch = fake.fetch
  internals.createSocket = () => fake.internals.createSocket('wss://api.sgroup.qq.com/websocket')
  return fake
}

describe('real Loader composition', () => {
  it('registers an app from a credential reference, receives events over the gateway, and sends text', async () => {
    const fake = fakes()
    const events: ChatInbound[] = []
    const loaded = await load({ QQ_SECRET: 's3cret' }, ROW, events)
    const unloaded = [...loaded.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)
    expect(unloaded).toEqual([])
    const adapter = loaded.chatAdapters.get('qq', APP_ID)
    expect(adapter).toBeDefined()
    expect(loaded.chatAdapters.platforms()).toEqual([qqDescriptor])
    await vi.waitFor(() => { expect(fake.socket.listenerCount('message')).toBe(1) })
    fake.socket.emit('open')
    fake.socket.receive(HELLO)
    await vi.waitFor(() => { expect(fake.socket.sent).toHaveLength(1) })
    fake.socket.receive(READY)
    fake.socket.receive(groupAt('ROBOT1.0_g', ' hello there'))
    await vi.waitFor(() => { expect(events).toHaveLength(1) })
    expect(events[0]).toMatchObject({
      type: 'message', controlText: 'hello there', route: { kind: 'group', chatId: 'B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5' },
    })
    await adapter!.send({ kind: 'group', chatId: 'B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5' }, { text: 'reply', replyToMessageId: 'ROBOT1.0_g' })
    expect(fake.to('/messages')[0]?.json).toEqual({ msg_type: 0, content: 'reply', msg_id: 'ROBOT1.0_g', msg_seq: 1 })
    expect(fake.to('/app/getAppAccessToken')[0]?.json).toEqual({ appId: APP_ID, clientSecret: 's3cret' })
  })

  it('resolves the secret at every token fetch, so a rotated credential applies on the next token', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const fake = fakes()
    const loaded = await load({ QQ_SECRET: 's3cret' }, ROW)
    const adapter = loaded.chatAdapters.get('qq', APP_ID)!
    await loaded.credentials.set(credentialRef('QQ_SECRET'), 'rotated')
    await adapter.send({ kind: 'direct', chatId: 'u1' }, { text: 'cached token' })
    expect(fake.to('/app/getAppAccessToken').at(-1)?.json).toMatchObject({ clientSecret: 's3cret' })
    vi.setSystemTime(Date.now() + 7_200_000)
    await adapter.send({ kind: 'direct', chatId: 'u1' }, { text: 'fresh token' })
    expect(fake.to('/app/getAppAccessToken').at(-1)?.json).toMatchObject({ clientSecret: 'rotated' })
    vi.setSystemTime(Date.now() + 7_200_000)
    await loaded.credentials.unset(credentialRef('QQ_SECRET'))
    await expect(adapter.send({ kind: 'direct', chatId: 'u1' }, { text: 'no secret' })).rejects.toMatchObject({ code: 'network' })
    vi.useRealTimers()
  })

  it('registers only the platform descriptor for an empty app list, and removes everything with its fiber', async () => {
    fakes()
    const empty = await load({}, ['  config:', '    apps: []'])
    expect(empty.chatAdapters.list()).toHaveLength(0)
    expect(empty.chatAdapters.platform('qq')).toBe(qqDescriptor)
    const row = [...empty.loader.entries()].find(candidate => candidate.options.name === '@deepseek-ai/dsh-chat-adapter-qq')
    await row!.fiber!.dispose()
    expect(empty.chatAdapters.platforms()).toEqual([])
    await empty.fiber.dispose()
    context = undefined
    fakes()
    const loaded = await load({ QQ_SECRET: 's3cret' }, ROW)
    const entry = [...loaded.loader.entries()].find(candidate => candidate.options.name === '@deepseek-ai/dsh-chat-adapter-qq')
    await entry!.fiber!.dispose()
    expect(loaded.chatAdapters.get('qq', APP_ID)).toBeUndefined()
    expect(loaded.chatAdapters.platform('qq')).toBeUndefined()
  })

  it('lets a generic host probe and mount a managed app through the registered descriptor', async () => {
    const fake = fakes()
    const events: ChatInbound[] = []
    const managed = [
      '- name: test-manager', '  config:', '    bots:', '      - platform: qq', '        values:', `          appId: "${APP_ID}"`,
      '          sandbox: production', '        secretRefs:', '          appSecret: QQ_MANAGED',
    ]
    const loaded = await load({ QQ_MANAGED: 's3cret' }, [], events, managed)
    const descriptor = loaded.chatAdapters.platform('qq')!
    const typed = await descriptor.probe({ appId: APP_ID, appSecret: 'typed-secret' }, new AbortController().signal)
    expect(typed).toEqual({ botId: APP_ID, displayName: '群pro测试机器人' })
    expect(fake.to('/app/getAppAccessToken').at(-1)?.json).toMatchObject({ clientSecret: 'typed-secret' })
    expect(loaded.chatAdapters.get('qq', APP_ID)).toBeDefined()
    await vi.waitFor(() => { expect(fake.socket.listenerCount('message')).toBe(1) })
    const host = [...loaded.loader.entries()].find(candidate => candidate.options.name === 'test-manager')
    await host!.fiber!.dispose()
    expect(loaded.chatAdapters.get('qq', APP_ID)).toBeUndefined()
    expect(loaded.chatAdapters.platform('qq')).toBe(qqDescriptor)
  })

  it('rejects a second provider row for the same platform', async () => {
    fakes()
    await expect(load({}, [], [], ["- name: '@deepseek-ai/dsh-chat-adapter-qq'"])).rejects.toThrow('platform qq is already registered')
  })

  it('refuses to mount with a malformed AppID, a missing secret, or a duplicate app', async () => {
    fakes()
    const malformed = ['  config:', '    apps:', '      - appId: nope', '        secretRef: QQ_SECRET']
    await expect(load({ QQ_SECRET: 's' }, malformed)).rejects.toThrow('is not a QQ AppID')
    await context?.fiber.dispose()
    await expect(load({}, ROW)).rejects.toThrow('credential QQ_SECRET is unset')
    await context?.fiber.dispose()
    const twice = [...ROW, `      - appId: ${APP_ID}`, '        secretRef: QQ_SECRET']
    await expect(load({ QQ_SECRET: 's' }, twice)).rejects.toThrow('already registered')
  })

  it('warns through the logger about gateway problems and about a handler that fails with a non-Error', async () => {
    const fake = fakes()
    const loaded = await load({ QQ_SECRET: 's3cret' }, ROW)
    const warn = vi.spyOn(loaded.logger, 'warn')
    await vi.waitFor(() => { expect(fake.socket.listenerCount('message')).toBe(1) })
    fake.socket.emit('open')
    fake.socket.receive(HELLO)
    await vi.waitFor(() => { expect(fake.socket.sent).toHaveLength(1) })
    fake.socket.receive(READY)
    fake.socket.receiveBytes(new TextEncoder().encode('not json'))
    const warned = (): boolean => warn.mock.calls.some(call => String(call[0]).startsWith('dropping a frame that is not JSON: '))
    await vi.waitFor(() => { expect(warned()).toBe(true) })
    fake.socket.receive(c2cText('ROBOT1.0_reject', 'reject me'))
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('handling a dispatch failed: plain failure') })
  })

  it('supports the default transports', async () => {
    const socket = originals.createSocket('ws://127.0.0.1:1/x')
    socket.on('error', () => undefined)
    socket.terminate()
    await expect(originals.fetch(new URL('http://127.0.0.1:1/'), { method: 'GET' })).rejects.toThrow()
  })
})

describe('invariant companion', () => {
  it('registers under the package name', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry)
    await ctx.plugin(QqInvariant)
    await ctx.fiber.dispose()
  })
})
