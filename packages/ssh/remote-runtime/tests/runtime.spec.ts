import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import EncryptedCredentialProvider from '@deepseek-ai/dsh-credentials-encrypted'
import { createAuthenticationClientGrant } from '@deepseek-ai/dsh-authentication-local'
import { SettingsProvider, settingsNamespace } from '@deepseek-ai/dsh-settings'
import ModelPolicy from '@deepseek-ai/dsh-model-policy'
import SessionStore from '@deepseek-ai/dsh-session'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import RemoteRuntime from '../src/index.ts'
import { LOCAL_KEY_FILE_ENV } from '../src/local-key.ts'
import type { RuntimeEndpoint } from '../src/types.ts'

class MemorySettings extends SettingsProvider {
  readonly writable = true
  protected load() { return Promise.resolve({}) }
  protected persist() { return Promise.resolve() }
}

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  Reflect.deleteProperty(process.env, LOCAL_KEY_FILE_ENV)
  while (cleanups.length) await cleanups.pop()!()
})

type Deployment = {
  host?: string
  mode?: string
  encrypted?: boolean
  ownerlessExitMs?: number
  ownerlessMaxMs?: number
  release?: string
  launch?: 'free' | 'managed' | 'exception'
}

async function mount(home?: string, deployment: Deployment = {}) {
  if (home === undefined) {
    home = await mkdtemp(join(tmpdir(), 'remote-runtime-'))
    const dir = home
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
  }
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  ctx.provide('webServer', { host: deployment.host ?? '127.0.0.1', port: 42001, protocol: 'http:' })
  ctx.provide('authentication', { mode: deployment.mode ?? 'authenticated' })
  if (deployment.launch !== undefined) ctx.provide('networkHost', { hostAccountId: 'uid:1001', launch: deployment.launch })
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(MemorySettings)
  if (deployment.encrypted === false) ctx.provide('credentials', { status: () => ({ locked: true }) })
  else await ctx.plugin(EncryptedCredentialProvider, { dshHome: home })
  const model = ctx.settings.register(settingsNamespace('llm-deepseek'), z.object({
    model: z.string().default('default'), credentialRef: z.string(),
  }))
  const search = ctx.settings.register(settingsNamespace('web-search-kagi'), z.object({
    enabled: z.boolean().default(false),
  }))
  const theme = ctx.settings.register(settingsNamespace('ui-theme'), z.object({ dark: z.boolean().default(false) }))
  const fiber = ctx.plugin(RemoteRuntime, { dshHome: home,
    ...(deployment.ownerlessExitMs === undefined ? {} : { ownerlessExitMs: deployment.ownerlessExitMs }),
    ...(deployment.ownerlessMaxMs === undefined ? {} : { ownerlessMaxMs: deployment.ownerlessMaxMs }),
    ...(deployment.release === undefined ? {} : { release: deployment.release }) })
  await fiber
  return { ctx, home, fiber, model, search, theme, runtime: ctx.remoteRuntime }
}

it('rejects locked admission, replaces credentials exactly, and restarts locked', async () => {
  const first = await mount()
  const { runtime, ctx, home } = first
  expect(runtime.status()).toMatchObject({ locked: true, platform: process.platform, arch: process.arch, busy: false })
  expect(() => { runtime.assertUnlocked() }).toThrow(/locked/)
  expect(() => { ctx.agents.assertAdmission({} as never) }).toThrow(/locked/)
  await expect(runtime.replaceCredentials({ KEY: 'value' })).rejects.toThrow(/locked/)
  const key = randomBytes(32).toString('base64url')
  await runtime.unlock(key)
  await runtime.replaceCredentials({ KEEP: 'secret', REMOVE: 'old' })
  await runtime.replaceCredentials({ KEEP: 'new' })
  expect(await ctx.credentials.resolve(credentialRef('REMOVE'))).toBeUndefined()
  expect(await ctx.credentials.resolve(credentialRef('KEEP'))).toEqual({ value: 'new', source: 'encrypted' })
  expect(() => { ctx.agents.assertAdmission({} as never) }).not.toThrow()
  const bootId = runtime.status().bootId
  await ctx.fiber.dispose()
  const next = await mount(home)
  expect(next.runtime.status().bootId).not.toBe(bootId)
  expect(next.runtime.status().locked).toBe(true)
  const successor = randomBytes(32).toString('base64url')
  await next.runtime.unlock(successor)
  expect(next.runtime.status().locked).toBe(false)
  expect(await next.ctx.credentials.resolve(credentialRef('KEEP'))).toBeUndefined()
  await next.runtime.replaceCredentials({ KEEP: 'successor' })
  expect(await next.ctx.credentials.resolve(credentialRef('KEEP'))).toEqual({ value: 'successor', source: 'encrypted' })
  const reverted = await mount(home)
  await reverted.runtime.unlock(key)
  expect(await reverted.ctx.credentials.resolve(credentialRef('KEEP'))).toBeUndefined()
})

it('adopts a different authority key without restarting the shared runtime', async () => {
  const { runtime, ctx } = await mount()
  const first = randomBytes(32).toString('base64url')
  await runtime.unlock(first)
  await runtime.replaceCredentials({ KEY: 'first' })
  const second = randomBytes(32).toString('base64url')
  await runtime.unlock(second)
  expect(runtime.status().locked).toBe(false)
  expect(await ctx.credentials.resolve(credentialRef('KEY'))).toBeUndefined()
  await runtime.replaceCredentials({ KEY: 'second' })
  expect(await ctx.credentials.resolve(credentialRef('KEY'))).toEqual({ value: 'second', source: 'encrypted' })
})

it('replaces model/search sections including omitted sections without changing unrelated settings', async () => {
  const { runtime, model, search, theme } = await mount()
  await runtime.unlock(randomBytes(32).toString('base64url'))
  await theme.replace({ dark: true })
  await runtime.syncSettings({ 'llm-deepseek': { model: 'local', credentialRef: 'KEEP' }, 'web-search-kagi': { enabled: true } })
  expect(model.get()).toEqual({ model: 'local', credentialRef: 'KEEP' })
  expect(search.get().enabled).toBe(true)
  await runtime.syncSettings({ 'llm-deepseek': { model: 'next' } })
  expect(model.get()).toEqual({ model: 'next' })
  expect(search.get().enabled).toBe(false)
  expect(theme.get().dark).toBe(true)
  await expect(runtime.syncSettings({ 'ui-theme': { dark: false } })).rejects.toThrow(/namespace/)
  await expect(runtime.syncSettings({ 'llm-deepseek': { model: 42 } })).rejects.toThrow()
  expect(model.get().model).toBe('next')
})

it('publishes an owner-only endpoint and removes only its own descriptor on disposal', async () => {
  const { runtime, ctx, home } = await mount()
  const path = join(home, 'server', 'endpoint.json')
  const descriptor = JSON.parse(await readFile(path, 'utf8')) as RuntimeEndpoint
  expect(descriptor).toEqual({ version: 1, host: '127.0.0.1', port: 42001, protocol: 'http:', pid: process.pid, bootId: runtime.status().bootId })
  if (process.platform !== 'win32') {
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await stat(join(home, 'server'))).mode & 0o777).toBe(0o700)
  }
  await writeFile(path, JSON.stringify({ ...descriptor, bootId: 'successor' }))
  await ctx.fiber.dispose()
  expect((JSON.parse(await readFile(path, 'utf8')) as RuntimeEndpoint).bootId).toBe('successor')
  const next = await mount(home)
  await next.ctx.fiber.dispose()
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('withdraws the admission policy and declares capability metadata on every Remote', async () => {
  const { ctx, runtime, fiber } = await mount()
  expect(remoteMethods(runtime).map(({ method, requiredCapability }) => [method, requiredCapability])).toEqual([
    ['status', 'harniverse.observe'], ['revokeGrant', 'harniverse.administer'], ['shutdown', 'harniverse.administer'],
    ['unlock', 'harniverse.administer'], ['replaceCredentials', 'harniverse.administer'], ['syncSettings', 'harniverse.administer'],
  ])
  await fiber.dispose()
  expect(() => { ctx.agents.assertAdmission({} as never) }).not.toThrow()
})

it('rejects status access after the runtime fiber has been disposed', async () => {
  const { ctx, runtime, fiber } = await mount()
  let stops = 0
  ctx.on('remote-runtime/shutdown', () => { stops++ })
  await fiber.dispose()
  expect(() => runtime.status()).toThrow(/disposed/)
  // A request racing disposal reaches a stopped runtime and emits nothing.
  runtime.shutdown()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(stops).toBe(0)
})

it('refuses non-loopback, bypass, and structurally similar credential providers', async () => {
  await expect(mount(undefined, { host: '0.0.0.0' })).rejects.toThrow(/127\.0\.0\.1/)
  await expect(mount(undefined, { mode: 'bypass' })).rejects.toThrow(/authentication/)
  await expect(mount(undefined, { encrypted: false })).rejects.toThrow(/EncryptedCredentialProvider/)
})

it('rejects malformed snapshots without resetting configured sections', async () => {
  const { runtime, model } = await mount()
  await runtime.unlock(randomBytes(32).toString('base64url'))
  await runtime.syncSettings({ 'llm-deepseek': { model: 'keep' } })
  for (const value of [null, [], new Date(), { 'llm-deepseek': [] }]) {
    await expect(runtime.syncSettings(value as never)).rejects.toThrow(/snapshot|namespace/)
    expect(model.get().model).toBe('keep')
  }
})

it('synchronizes the real model-policy namespace through its owning schema', async () => {
  const { ctx, runtime } = await mount()
  await ctx.plugin(SessionStore)
  await ctx.plugin(ModelPolicy)
  await runtime.unlock(randomBytes(32).toString('base64url'))
  await runtime.syncSettings({
    'model-policy': { routes: { local: { targets: [{ provider: 'deepseek-official', model: 'deepseek-chat' }] } } },
  })
  expect(ctx.settings.get(settingsNamespace('model-policy'))).toEqual({
    defaultProfile: 'unrestricted',
    profiles: {},
    routes: { local: { targets: [{ provider: 'deepseek-official', model: 'deepseek-chat' }] } },
  })
  await expect(runtime.syncSettings({ 'model-policy': { routes: { invalid: { targets: [{ model: 42 }] } } } })).rejects.toThrow()
  await expect(runtime.syncSettings({
    'model-policy': { profiles: { broken: { models: [], routes: ['ghost'], defaultTarget: { kind: 'route', route: 'ghost' } } } },
  })).rejects.toThrow('references unknown route "ghost"')
  await runtime.syncSettings({ 'model-policy': { routes: {} } })
  expect(ctx.settings.get(settingsNamespace('model-policy'))).toEqual({
    defaultProfile: 'unrestricted',
    profiles: {},
    routes: {},
  })
})

it('signals an ownerless runtime once per starvation episode and re-arms on owner contact', async () => {
  const { ctx, runtime } = await mount(undefined, { ownerlessExitMs: 250 })
  let episodes = 0
  ctx.on('remote-runtime/ownerless', () => { episodes++ })
  await new Promise(resolve => setTimeout(resolve, 600))
  expect(episodes).toBe(1)
  // A returning owner clears the episode flag; fresh starvation signals again.
  runtime.status()
  await new Promise(resolve => setTimeout(resolve, 120))
  expect(episodes).toBe(1)
  await new Promise(resolve => setTimeout(resolve, 500))
  expect(episodes).toBe(2)
}, 10_000)

it('stays owned while owner contact keeps arriving within the exit window', async () => {
  const { ctx, runtime } = await mount(undefined, { ownerlessExitMs: 250 })
  let episodes = 0
  ctx.on('remote-runtime/ownerless', () => { episodes++ })
  // The same 600 ms of contact, in short intervals: a loaded runner firing one 20 ms timer late
  // still leaves the next contact inside the window, where a late 150 ms sleep would not.
  for (let index = 0; index < 30; index++) {
    await new Promise(resolve => setTimeout(resolve, 20))
    runtime.status()
  }
  expect(episodes).toBe(0)
}, 10_000)

it('rejects an ownerless exit window outside the safe range', async () => {
  await expect(mount(undefined, { ownerlessExitMs: 100 })).rejects.toThrow(/ownerlessExitMs/)
  await expect(mount(undefined, { ownerlessMaxMs: 100 })).rejects.toThrow(/ownerlessMaxMs/)
  await expect(mount(undefined, { ownerlessExitMs: 500, ownerlessMaxMs: 400 })).rejects.toThrow(/shorter/)
  await expect(mount(undefined, { release: 'not-a-digest' })).rejects.toThrow(/release/)
})

/** Publish one live agent entry so the runtime observes real registry activity. */
function publish(ctx: Context, id: string, status: 'idle' | 'running', hasPending = false): () => void {
  const agent = { id, session: { id }, status, inbox: { hasPending } } as never
  return ctx.agents.enter(agent, undefined)
}

it('keeps serving running agents after the owner leaves and exits once they settle', async () => {
  const { ctx, runtime } = await mount(undefined, { ownerlessExitMs: 250 })
  let episodes = 0
  ctx.on('remote-runtime/ownerless', () => { episodes++ })
  const detach = publish(ctx, '11111111-1111-4111-8111-111111111111', 'running')
  await new Promise(resolve => setTimeout(resolve, 700))
  expect(episodes).toBe(0)
  expect(runtime.status().busy).toBe(true)
  detach()
  await new Promise(resolve => setTimeout(resolve, 400))
  expect(episodes).toBe(1)
}, 10_000)

it('counts a live owner terminal as busy but not as a reason to outlive the owner', async () => {
  const { ctx, runtime } = await mount(undefined, { ownerlessExitMs: 250 })
  let episodes = 0
  ctx.on('remote-runtime/ownerless', () => { episodes++ })
  let live = true
  ctx.provide('terminals', { hasOwnerActivity: () => live } as never)
  const detach = publish(ctx, '33333333-3333-4333-8333-333333333333', 'idle')
  expect(runtime.status().busy).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 500))
  // An idle agent's terminal is not work the absent owner started.
  expect(episodes).toBe(1)
  live = false
  expect(runtime.status().busy).toBe(false)
  detach()
}, 10_000)

it('counts pending input as activity and stops deferring once the bound passes', async () => {
  const { ctx, runtime } = await mount(undefined, { ownerlessExitMs: 250, ownerlessMaxMs: 600 })
  let episodes = 0
  ctx.on('remote-runtime/ownerless', () => { episodes++ })
  const detach = publish(ctx, '22222222-2222-4222-8222-222222222222', 'idle', true)
  expect(runtime.status().busy).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 800))
  // The owner is gone and the bound passed: a busy runtime still exits, bounded.
  expect(episodes).toBe(1)
  detach()
}, 10_000)

it('reports the running release and stops on an authorized shutdown request', async () => {
  const { ctx, runtime } = await mount(undefined, { release: 'a'.repeat(64) })
  expect(runtime.status()).toMatchObject({ busy: false, release: 'a'.repeat(64) })
  let stops = 0
  ctx.on('remote-runtime/shutdown', () => { stops++ })
  runtime.shutdown()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(stops).toBe(1)
  expect(runtime.status().busy).toBe(false)
})

it('forgets exactly the named coordinator or peer grant and refuses other grant names', async () => {
  const { runtime, home } = await mount()
  const name = 'remote-host-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const peer = 'peer-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  await expect(runtime.revokeGrant('device')).rejects.toThrow(/coordinator grant names/)
  await expect(runtime.revokeGrant('peer-laptop')).rejects.toThrow(/coordinator grant names/)
  expect(await runtime.revokeGrant(name)).toBe(false)
  expect(await runtime.revokeGrant(peer)).toBe(false)
  const spki = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
  await createAuthenticationClientGrant({ name, publicKey: spki,
    capabilities: ['harniverse.observe', 'harniverse.operate', 'harniverse.administer', 'harniverse.authorize'] }, { dshHome: home })
  // The registry requires an authorizing Grant first, exactly as the coordinator bootstraps its own before any companion.
  await createAuthenticationClientGrant({ name: peer, publicKey: spki, capabilities: ['harniverse.peer'] }, { dshHome: home })
  expect(await runtime.revokeGrant(name)).toBe(true)
  expect(await runtime.revokeGrant(name)).toBe(false)
  expect(await runtime.revokeGrant(peer)).toBe(true)
  expect(await runtime.revokeGrant(peer)).toBe(false)
})

/** Leave an encrypted store that only `key` opens, as a coordinator leaves its mirror after the first sync. */
async function seedStore(): Promise<{ home: string; key: string }> {
  const { ctx, home, runtime } = await mount()
  const key = randomBytes(32).toString('base64url')
  await runtime.unlock(key)
  await runtime.replaceCredentials({ KEEP: 'value' })
  await ctx.fiber.dispose()
  return { home, key }
}

/** The warnings the context logged that report a locally locked managed service. */
function localLockWarnings(ctx: Context): string[] {
  return ctx.logger.buffer
    .filter(message => message.type === 'warn')
    .map(message => message.args.map((arg: unknown) => String(arg)).join(' '))
    .filter(text => text.includes('LOCAL_CREDENTIALS_LOCKED'))
}

it('serves a managed service without an owner: boots unlocked from its local key file and never signals ownerless', async () => {
  const { home, key } = await seedStore()
  const file = join(home, 'local-key')
  await writeFile(file, ` ${key}\n`)
  process.env[LOCAL_KEY_FILE_ENV] = file
  const { ctx, runtime } = await mount(home, { launch: 'managed', ownerlessExitMs: 250 })
  expect(runtime.status()).toMatchObject({ locked: false, busy: false })
  expect(await ctx.credentials.resolve(credentialRef('KEEP'))).toEqual({ value: 'value', source: 'encrypted' })
  expect(() => { ctx.agents.assertAdmission({} as never) }).not.toThrow()
  expect(localLockWarnings(ctx)).toEqual([])
  let episodes = 0
  ctx.on('remote-runtime/ownerless', () => { episodes++ })
  await new Promise(resolve => setTimeout(resolve, 600))
  // No owner ever contacted the runtime: a managed service has no ownerless episode to signal.
  expect(episodes).toBe(0)
  expect(JSON.parse(await readFile(join(home, 'server', 'endpoint.json'), 'utf8'))).toMatchObject({ bootId: runtime.status().bootId })
  await runtime.replaceCredentials({ KEEP: 'next' })
  expect(await ctx.credentials.resolve(credentialRef('KEEP'))).toEqual({ value: 'next', source: 'encrypted' })
  let stops = 0
  ctx.on('remote-runtime/shutdown', () => { stops++ })
  runtime.shutdown()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(stops).toBe(1)
}, 10_000)

it.each([
  ['a missing key file', undefined, /local-key cannot be read: .*ENOENT/u],
  ['an unreadable key file', null, /local-key cannot be read: .*EISDIR/u],
  ['a malformed key', 'not-a-key', /local-key does not open the credential store: .*32-byte key/u],
  ['a wrong key', randomBytes(32).toString('base64url'), /local-key does not open the credential store: .*unlock failed/u],
] as const)('keeps a managed service locked under LOCAL_CREDENTIALS_LOCKED for %s until the coordinator unlocks', async (_case, text, reason) => {
  const { home, key } = await seedStore()
  const file = join(home, 'local-key')
  // `null` names a directory, which no process can read as a file.
  if (text === null) await mkdir(file)
  else if (text !== undefined) await writeFile(file, text)
  process.env[LOCAL_KEY_FILE_ENV] = file
  const { ctx, runtime } = await mount(home, { launch: 'managed' })
  const admission = () => { ctx.agents.assertAdmission({} as never) }
  expect(runtime.status().locked).toBe(true)
  expect(admission).toThrow('LOCAL_CREDENTIALS_LOCKED')
  expect(admission).toThrow(reason)
  expect(localLockWarnings(ctx)).toEqual([expect.stringMatching(reason)])
  await expect(runtime.replaceCredentials({ KEEP: 'next' })).rejects.toThrow('LOCAL_CREDENTIALS_LOCKED')
  await runtime.unlock(key)
  expect(runtime.status().locked).toBe(false)
  expect(admission).not.toThrow()
  // One warning reports the local lock at startup; the coordinator's unlock clears the state silently.
  expect(localLockWarnings(ctx)).toHaveLength(1)
}, 10_000)

it('reads a bounded prefix of the local key file, so an endless file leaves the managed service locked and serving', async () => {
  const { home, key } = await seedStore()
  process.env[LOCAL_KEY_FILE_ENV] = '/dev/zero'
  const { ctx, runtime } = await mount(home, { launch: 'managed' })
  expect(runtime.status().locked).toBe(true)
  expect(() => { ctx.agents.assertAdmission({} as never) }).toThrow('LOCAL_CREDENTIALS_LOCKED; /dev/zero does not open the credential store')
  await runtime.unlock(key)
  expect(runtime.status().locked).toBe(false)
})

it('keeps a managed service locked under LOCAL_CREDENTIALS_LOCKED when no local key file is configured', async () => {
  const { home, key } = await seedStore()
  Reflect.deleteProperty(process.env, LOCAL_KEY_FILE_ENV)
  const { ctx, runtime } = await mount(home, { launch: 'managed' })
  const admission = () => { ctx.agents.assertAdmission({} as never) }
  expect(runtime.status().locked).toBe(true)
  // The reason names the variable an operator sets, by its documented name.
  expect(admission).toThrow('LOCAL_CREDENTIALS_LOCKED; DSH_REMOTE_LOCAL_KEY_FILE is not set')
  expect(localLockWarnings(ctx)).toEqual([expect.stringContaining('DSH_REMOTE_LOCAL_KEY_FILE is not set')])
  await runtime.unlock(key)
  expect(runtime.status().locked).toBe(false)
  expect(admission).not.toThrow()
})

it.each(['free', 'exception'] as const)('keeps the attached contract for a %s launch', async (launch) => {
  const { home, key } = await seedStore()
  const file = join(home, 'local-key')
  await writeFile(file, `${key}\n`)
  process.env[LOCAL_KEY_FILE_ENV] = file
  const { ctx, runtime } = await mount(home, { launch, ownerlessExitMs: 250 })
  // The local key file serves managed services only: an attached runtime unlocks by the coordinator alone.
  expect(runtime.status().locked).toBe(true)
  expect(() => { ctx.agents.assertAdmission({} as never) }).toThrow('locked; reconnect and unlock before admitting agents')
  let episodes = 0
  ctx.on('remote-runtime/ownerless', () => { episodes++ })
  await new Promise(resolve => setTimeout(resolve, 600))
  // The same window starves an unbound runtime into exactly one episode.
  expect(episodes).toBe(1)
}, 10_000)
