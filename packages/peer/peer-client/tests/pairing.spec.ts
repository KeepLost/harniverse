/** Pairing against a real Loader-composed serving stack, and the link handshake against a scripted accepting endpoint. */

import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as Authentication from '@deepseek-ai/dsh-authentication-local'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Gateway from '@deepseek-ai/dsh-api-gateway'
import * as Typert from '@deepseek-ai/dsh-typert-registry'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import {
  createAuthenticationClientGrant,
  issueEnrollmentInvitation,
  listAuthenticationGrants,
} from '@deepseek-ai/dsh-authentication-local'
import {
  PEER_CAPABILITY,
  PeerError,
  acceptPeerLink,
  closePeerLink,
  encodePeerInvite,
  ensureInstanceIdentity,
  newPeerLinkId,
  peerGrantName,
  peerInstanceId,
  verifyPeerLinkConsent,
} from '@deepseek-ai/dsh-peer-protocol'
import type { PeerInvitePayload, PeerInstanceId, PeerLink, PeerRecord, PeerTarget } from '@deepseek-ai/dsh-peer-protocol'
import * as PeerHost from '@deepseek-ai/dsh-peer-host'
import {
  ensurePeerIdentityKey,
  installPeerCallGate,
  pairWithGrant,
  pairWithPeer,
  peerIdentityKeyPath,
  readPeerTargets,
  runPeerSurface,
  writePeerTargets,
} from '../src/index.ts'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { LinkTarget, UUID, consentOf, linkBetween } from './links.ts'
import type { Countersign } from './links.ts'

const directories: string[] = []
const contexts: Context[] = []
/** Scripted accepting endpoints, stopped with the suite. */
const linkTargets: LinkTarget[] = []
/** Gate installations, removed with the suite. */
const disposers: Array<() => void> = []
afterEach(async () => {
  while (disposers.length) disposers.pop()!()
  await Promise.all(linkTargets.splice(0).map(target => target.stop()))
  while (contexts.length) await contexts.pop()!.fiber.dispose()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function temporary(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  directories.push(path)
  return path
}

interface Serving {
  origin: string
  home: string
  identity: Awaited<ReturnType<typeof ensureInstanceIdentity>>
  invite: () => Promise<PeerInvitePayload>
  /** Revoke one paired peer from the accepting side, as its owner does. */
  revoke: (instanceId: PeerInstanceId) => Promise<PeerRecord>
}

/**
 * Boot the accepting stack — authentication, web server, gateway, connection, peer-host — through the Loader.
 * A stack booted with `requireLink` admits a peer only over an open link.
 */
async function serving(options: { requireLink?: boolean } = {}): Promise<Serving> {
  const home = await temporary('peer-target-')
  const identity = await ensureInstanceIdentity(home)
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(home).href + '/'
  const config = join(home, 'cordis.yml')
  await writeFile(config, JSON.stringify([
    { id: 'authentication', name: 'authentication', config: { dshHome: home, watch: false } },
    { id: 'webserver', name: 'webserver', inject: ['authentication'], config: { host: '127.0.0.1', port: 0 } },
    { id: 'peer-host', name: 'peer-host', config: { dshHome: home, requireLink: options.requireLink === true } },
    { id: 'typert', name: 'typert' },
    { id: 'gateway', name: 'gateway' },
    { id: 'connection', name: 'connection' },
  ]))
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = { version: 'v2', async import(specifier: string) {
    const modules: Record<string, object> = {
      authentication: Authentication, webserver: WebServer,
      'peer-host': PeerHost, typert: Typert, gateway: Gateway, connection: Connection,
    }
    const module = modules[specifier]
    if (!module) throw new Error(`unknown fixture module ${specifier}`)
    return module
  } } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } })
  await ctx.loader.await()
  const origin = `http://127.0.0.1:${String(ctx.webServer.port)}`
  const publicKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  await createAuthenticationClientGrant({ name: 'owner', publicKey, capabilities: ['harniverse.authorize'] }, { dshHome: home })
  const invite = async () => {
    const invitation = await issueEnrollmentInvitation({
      capabilities: ['harniverse.peer'], kind: 'peer', ttlMs: 60_000,
    }, { dshHome: home })
    return {
      version: 1 as const,
      instanceId: identity.instanceId,
      displayName: identity.displayName,
      endpoint: { origin },
      token: invitation.token,
    }
  }
  return {
    origin, home, identity, invite,
    revoke: async instanceId => await ctx.peerHost.revokePeer(instanceId),
  }
}

it('pairs an initiator with a real serving target end to end', async () => {
  const target = await serving()
  const initiatorHome = await temporary('peer-initiator-')
  const plain = await target.invite()
  await pairWithPeer({ invite: plain, home: initiatorHome, origin: target.origin })
  const secondHome = await temporary('peer-initiator-')
  const pinned = await target.invite()
  const withPin = { ...pinned, tlsFingerprint: 'A'.repeat(43) }
  await expect(pairWithPeer({ invite: withPin, home: secondHome, origin: target.origin }))
    .rejects.toThrowError(/PIN_MISMATCH \(a pinned target must be reached over HTTPS\)/)
  const result = await pairWithPeer({ invite: pinned, home: secondHome, origin: target.origin })
  expect(result.hello.instanceId).toBe(target.identity.instanceId)
  expect(result.hello.surface).toEqual({ delegate: true, message: true, list: true, artifacts: true })
  const grants = await listAuthenticationGrants({ dshHome: target.home })
  const peerGrant = grants.find(grant => grant.id === result.grantId)
  expect(peerGrant).toMatchObject({ kind: 'api-client', capabilities: ['harniverse.peer'], name: result.target.grantName })
  expect(await readFile(join(target.home, 'peers.json'), 'utf8')).toContain(result.target.grantName.slice('peer-'.length))
  const targets = await readPeerTargets(initiatorHome)
  expect(targets).toHaveLength(1)
  expect(targets[0]).toMatchObject({ targetInstanceId: target.identity.instanceId, status: 'active', transport: { kind: 'direct' } })
})

it('re-pairs over an existing target record and keeps exactly one entry', async () => {
  const target = await serving()
  const initiatorHome = await temporary('peer-initiator-')
  await pairWithPeer({ invite: await target.invite(), home: initiatorHome, origin: target.origin })
  await pairWithPeer({ invite: await target.invite(), home: initiatorHome, origin: target.origin })
  expect(await readPeerTargets(initiatorHome)).toHaveLength(1)
})

/** Identity of the initiator-side remote-hosts record a Grant-admitted target names. */
const REMOTE_HOST = '84fbdabb-7814-4d13-a19a-5afeb7b1eb50'

/** Boot one peer Grant on the serving target for a fresh initiator home, as its coordinator would. */
async function bootstrapped(target: Serving) {
  const home = await temporary('peer-initiator-')
  const identity = await ensureInstanceIdentity(home)
  const key = await ensurePeerIdentityKey(home)
  const grant = await createAuthenticationClientGrant({
    name: peerGrantName(identity.instanceId), publicKey: key.publicKey, capabilities: [PEER_CAPABILITY],
  }, { dshHome: target.home })
  return {
    home,
    identity,
    admit: (instanceId = target.identity.instanceId) => pairWithGrant({
      instanceId, displayName: 'Build workstation', grantName: grant.name, grantId: grant.id,
      home, origin: target.origin, transport: { kind: 'remote-host', host: REMOTE_HOST },
    }),
  }
}

/** Read the accepting target's stored peer records; a home that admitted nobody has none. */
async function recordsOf(home: string): Promise<PeerRecord[]> {
  const text = await readFile(join(home, 'peers.json'), 'utf8').catch(() => '{"peers":[]}')
  const parsed: unknown = JSON.parse(text)
  return (parsed as { peers: PeerRecord[] }).peers
}

it('pairs through a bootstrapped Grant as a coordinator-admitted remote-host target', async () => {
  const target = await serving()
  const initiator = await bootstrapped(target)
  const result = await initiator.admit()
  expect(result.hello.instanceId).toBe(target.identity.instanceId)
  expect(result.hello.surface).toEqual({ delegate: true, message: true, list: true, artifacts: true })
  expect(result.target).toEqual({
    targetInstanceId: target.identity.instanceId, displayName: 'Build workstation',
    transport: { kind: 'remote-host', host: REMOTE_HOST }, grantName: peerGrantName(initiator.identity.instanceId),
    grantId: result.grantId, status: 'active', addedAt: result.target.addedAt,
  })
  expect(result.target.addedAt).toEqual(expect.any(String))
  expect(await readPeerTargets(initiator.home)).toEqual([result.target])
  const [record] = await recordsOf(target.home)
  expect(record).toMatchObject({ instanceId: initiator.identity.instanceId, pairedVia: 'coordinator', status: 'active' })
})

it('keeps the admission an invitation pairing recorded when a coordinator-admitted hello follows it', async () => {
  const target = await serving()
  const home = await temporary('peer-initiator-')
  const invited = await pairWithPeer({ invite: await target.invite(), home, origin: target.origin })
  const firstSeenAt = (await recordsOf(target.home))[0]!.firstSeenAt
  const result = await pairWithGrant({
    instanceId: target.identity.instanceId, displayName: 'Build workstation',
    grantName: invited.target.grantName, grantId: invited.grantId,
    home, origin: target.origin, transport: { kind: 'remote-host', host: REMOTE_HOST },
  })
  expect(result.target.addedAt).toBe(invited.target.addedAt)
  expect((await recordsOf(target.home))[0]).toMatchObject({ pairedVia: 'invitation', firstSeenAt })
  expect(await readPeerTargets(home)).toEqual([result.target])
})

it('rejects a Grant-admitted hello whose readback names another instance and records no target', async () => {
  const target = await serving()
  const initiator = await bootstrapped(target)
  await expect(initiator.admit(peerInstanceId('99999999-1111-4222-8333-444455556666')))
    .rejects.toThrowError(/IDENTITY_MISMATCH/)
  expect(await readPeerTargets(initiator.home)).toEqual([])
})

it('rejects a spent invitation with the closed redeem reason', async () => {
  const target = await serving()
  const firstHome = await temporary('peer-initiator-')
  const invite = await target.invite()
  await pairWithPeer({ invite, home: firstHome, origin: target.origin })
  const secondHome = await temporary('peer-second-')
  await expect(pairWithPeer({ invite, home: secondHome, origin: target.origin })).rejects.toThrowError(/REDEEM_REJECTED/)
})

it('rejects an invitation whose asserted target identity does not match the serving instance', async () => {
  const target = await serving()
  const initiatorHome = await temporary('peer-initiator-')
  const invite = await target.invite()
  const tampered: PeerInvitePayload = {
    ...invite,
    instanceId: peerInstanceId('99999999-1111-4222-8333-444455556666'),
  }
  void encodePeerInvite
  await expect(pairWithPeer({
    invite: tampered,
    home: initiatorHome,
    origin: target.origin,
  })).rejects.toThrowError(/IDENTITY_MISMATCH/)
})

it('rejects an unreachable origin with the closed transport reason', async () => {
  const target = await serving()
  const initiatorHome = await temporary('peer-initiator-')
  const invite = await target.invite()
  await expect(pairWithPeer({
    invite,
    home: initiatorHome,
    origin: 'http://127.0.0.1:1',
    timeoutMs: 500,
  })).rejects.toThrowError(/TRANSPORT_FAILED/)
})

it('mints one P-256 signing identity per home and reports its public material', async () => {
  const initiatorHome = await temporary('peer-initiator-')
  const first = await ensurePeerIdentityKey(initiatorHome)
  const second = await ensurePeerIdentityKey(initiatorHome)
  expect(second.publicKey).toBe(first.publicKey)
  const signature = await first.signChallenge('payload')
  expect(typeof signature).toBe('string')
  expect(() => { void PeerError }).not.toThrow()
})

/** Scripted-fetch branch coverage; hello envelopes echo the request's rpcId. */
function scripted(responses: Array<{ status?: number; body?: unknown; raw?: string }>): typeof globalThis.fetch {
  let index = 0
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const reply = responses[Math.min(index, responses.length - 1)]!
    index += 1
    if (reply.raw !== undefined) {
      return new Response(reply.raw, { status: reply.status ?? 200 })
    }
    let body = reply.body === undefined ? {} : reply.body
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (typeof url === 'string' && /\/api\/peer\/(hello|challenge)$/.test(url) && init?.body !== undefined) {
      const request = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { rpcId?: string }
      if (typeof request.rpcId === 'string' && typeof body === 'object' && body !== null) {
        body = { ...body as Record<string, unknown>, rpcId: request.rpcId }
      }
    }
    return new Response(body === undefined ? '{}' : JSON.stringify(body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  })
}

async function pairingHome(): Promise<string> {
  return await temporary('peer-branch-')
}

function validInvite(): PeerInvitePayload {
  return {
    version: 1,
    instanceId: peerInstanceId('3f2a8f9e-1111-4222-8333-444455556666'),
    displayName: 'Target',
    endpoint: { origin: 'http://127.0.0.1:9' },
    token: `dshi1_${'A'.repeat(27)}`,
  }
}

it('rejects each orchestration stage with its closed reason', async () => {
  const home = await pairingHome()
  const cases: Array<{ responses: Array<{ status?: number; body?: unknown; raw?: string }>; pattern: RegExp }> = [
    { responses: [{ status: 409, body: {} }], pattern: /ENROLLMENT_REJECTED/ },
    { responses: [{ body: { state: 'unexpected' } }], pattern: /ENROLLMENT_REJECTED/ },
    { responses: [{ body: { state: 'pending', id: 'enr' } }, { status: 404, body: {} }], pattern: /REDEEM_REJECTED/ },
    { responses: [{ body: { state: 'pending', id: 'enr' } }, { body: { state: 'pending' } }], pattern: /REDEEM_REJECTED/ },
  ]
  for (const testCase of cases) {
    await expect(pairWithPeer({ invite: validInvite(), home, origin: 'http://127.0.0.1:9', timeoutMs: 1_000, fetch: scripted(testCase.responses) }))
      .rejects.toThrowError(testCase.pattern)
  }
})

it('rejects malformed hello envelopes, bodies, and surfaces', async () => {
  const home = await pairingHome()
  const grant = 'ZAmaIsTHXZPHHDnV'
  const approved = [
    { body: { state: 'pending', id: 'enr' } },
    { body: { state: 'approved', grantId: grant } },
    { body: { id: 'cha', payload: 'c2lnbg', expiresAt: new Date(Date.now() + 60_000).toISOString() } },
    { body: { accessToken: 'tok', expiresAt: new Date(Date.now() + 60_000).toISOString() } },
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { challenge: 'nonce' } } } },
  ]
  const cases: Array<{ responses: Array<{ status?: number; body?: unknown; raw?: string }>; pattern: RegExp }> = [
    { responses: [...approved, { status: 500, body: {} }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { raw: 'not json' }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'other', result: { ok: true } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: 'x' } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { instanceId: 'nope' } } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: '3f2a8f9e-1111-4222-8333-444455556666', displayName: 'T', platform: 'linux', arch: 'x64', version: '1', surface: { delegate: true },
    } } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: false } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: '3f2a8f9e-1111-4222-8333-444455556666', displayName: 'x'.repeat(65), platform: 'linux', arch: 'x64', version: '1', surface: { delegate: true, message: true, list: true, artifacts: true },
    } } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: '3f2a8f9e-1111-4222-8333-444455556666', displayName: 'T', platform: 5, arch: 'x64', version: '1', surface: { delegate: true, message: true, list: true, artifacts: true },
    } } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: '3f2a8f9e-1111-4222-8333-444455556666', displayName: '', platform: 'linux', arch: 'x64', version: '1', surface: { delegate: true, message: true, list: true, artifacts: true },
    } } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: '3f2a8f9e-1111-4222-8333-444455556666', displayName: 'T', platform: 'linux', arch: 'x64', version: '1', surface: { delegate: true, message: 'x', list: true },
    } } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: '3f2a8f9e-1111-4222-8333-444455556666', displayName: 'T', platform: 'linux', arch: 5, version: '1', surface: { delegate: true, message: true, list: true, artifacts: true },
    } } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: '3f2a8f9e-1111-4222-8333-444455556666', displayName: 'T', platform: 'linux', arch: 'x64', version: 5, surface: { delegate: true, message: true, list: true, artifacts: true },
    } } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: '3f2a8f9e-1111-4222-8333-444455556666', displayName: 'T', platform: 'linux', arch: 'x64', version: '1', surface: { delegate: 'x', message: true, list: true },
    } } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: '3f2a8f9e-1111-4222-8333-444455556666', displayName: 'T', platform: 'linux', arch: 'x64', version: '1', surface: { delegate: true, message: true, list: 'x' },
    } } } }], pattern: /HELLO_REJECTED/ },
    { responses: [...approved, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: '3f2a8f9e-1111-4222-8333-444455556666', displayName: 'T', platform: 'linux', arch: 'x64', version: '1', surface: 'x',
    } } } }], pattern: /HELLO_REJECTED/ },
  ]
  for (const testCase of cases) {
    await expect(pairWithPeer({ invite: validInvite(), home, origin: 'http://127.0.0.1:9', timeoutMs: 1_000, fetch: scripted(testCase.responses) }))
      .rejects.toThrowError(testCase.pattern)
  }
})

it('rejects non-JSON enrollment responses with the transport reason', async () => {
  const home = await pairingHome()
  await expect(pairWithPeer({ invite: validInvite(), home, origin: 'http://127.0.0.1:9', timeoutMs: 1_000, fetch: scripted([{ raw: '<html>' }]) }))
    .rejects.toThrowError(/TRANSPORT_FAILED/)
})

it('maps identity-key mint failures onto the closed store reason', async () => {
  const blockedHome = await temporary('peer-blocked-')
  const { writeFile } = await import('node:fs/promises')
  const { peerIdentityKeyPath, ensurePeerIdentityKey } = await import('../src/index.ts')
  const { dirname } = await import('node:path')
  const target = peerIdentityKeyPath(blockedHome)
  await writeFile(dirname(target), 'a plain file blocks key creation')
  void target
  await expect(ensurePeerIdentityKey(blockedHome)).rejects.toThrowError(/STORE_FAILED/)
})

it('rejects a non-EC identity key file with the closed corrupt reason', async () => {
  const initiatorHome = await temporary('peer-rsa-')
  const { generateKeyPairSync } = await import('node:crypto')
  const pem: string = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    .export({ type: 'pkcs8', format: 'pem' })
  const { peerIdentityKeyPath } = await import('../src/index.ts')
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  const target = peerIdentityKeyPath(initiatorHome)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, pem)
  const { ensurePeerIdentityKey } = await import('../src/index.ts')
  await expect(ensurePeerIdentityKey(initiatorHome)).rejects.toThrowError(/CORRUPT_INSTANCE/)
})

it('records a pinned target through a completed HTTPS pairing', async () => {
  const target = await serving()
  const initiatorHome = await temporary('peer-initiator-')
  const invite = await target.invite()
  const pin = 'A'.repeat(43)
  const origin = 'https://build.example.org:8443'
  // Serve the whole pairing flow from one scripted fetch; the pin rides the transport, not the wire.
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const path = new URL(url).pathname
    const json = (value: unknown): Response => new Response(JSON.stringify(value))
    if (path === '/auth/enrollment') return json({ id: 'enr', state: 'pending' })
    if (path === '/auth/enrollment/redeem') return json({ state: 'approved', grantId: 'grant-9' })
    if (path === '/auth/challenge') return json({ id: 'cha', payload: 'c2lnbg', expiresAt: new Date(Date.now() + 60_000).toISOString() })
    if (path === '/auth/token') return json({ accessToken: 'tok', expiresAt: new Date(Date.now() + 60_000).toISOString() })
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { rpcId?: string; method?: string }
    if (body.method === 'peer/challenge') {
      return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { challenge: 'cha-1' } } }))
    }
    return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: {
      instanceId: invite.instanceId, displayName: invite.displayName, platform: 'linux', arch: 'x64', version: '1.0.0',
      surface: { delegate: true, message: true, list: true, artifacts: true },
    } } }))
  })
  const pinnedInvite = { ...invite, endpoint: { origin }, tlsFingerprint: pin }
  const result = await pairWithPeer({ invite: pinnedInvite, home: initiatorHome, origin, fetch: fetchImpl, timeoutMs: 5000 })
  expect(result.target.tlsFingerprint).toBe(pin)
  expect(result.target.endpoint?.origin).toBe(origin)
  expect(result.grantId).toBe('grant-9')
})

/** Identity of the scripted accepting endpoint every link handshake below pairs with. */
const LINK_TARGET = peerInstanceId('5b1d6c2e-7777-4888-9999-aaaabbbbcccc')

/** Another instance a countersignature may wrongly name. */
const OTHER_INSTANCE = peerInstanceId('99999999-1111-4222-8333-444455556666')

/** Boot one scripted accepting endpoint and return it beside an invitation to it. */
async function linkServing(): Promise<{ target: LinkTarget; origin: string; invite: PeerInvitePayload }> {
  const target = new LinkTarget(LINK_TARGET)
  linkTargets.push(target)
  const origin = await target.start()
  return {
    target, origin,
    invite: { version: 1, instanceId: LINK_TARGET, displayName: 'Link target', endpoint: { origin }, token: `dshi1_${'A'.repeat(27)}` },
  }
}

/** Store the record of an earlier pairing with the scripted endpoint, carrying `link` when it holds one. */
async function storedTarget(home: string, origin: string, link?: PeerLink): Promise<PeerTarget> {
  const identity = await ensureInstanceIdentity(home)
  const target: PeerTarget = {
    targetInstanceId: LINK_TARGET, displayName: 'Link target', endpoint: { origin }, transport: { kind: 'direct' },
    grantName: peerGrantName(identity.instanceId), grantId: 'grant-link', status: 'active', addedAt: '2026-12-01T00:00:00.000Z',
    ...(link === undefined ? {} : { link }),
  }
  await writePeerTargets(home, [target])
  return target
}

it('leaves a legacy pairing untouched: no link is proposed, returned, or stored', async () => {
  const far = await linkServing()
  const home = await temporary('peer-legacy-')
  const legacy = await pairWithPeer({ invite: far.invite, home, origin: far.origin })
  expect(Object.keys(far.target.hellos[0]!)).toEqual(['challenge', 'identity', 'proof'])
  expect(legacy.hello).not.toHaveProperty('link')
  expect(legacy.target).not.toHaveProperty('link')
  expect(await readPeerTargets(home)).toEqual([legacy.target])
  // A gate that requires no link keeps the hello legacy as well.
  const gated = await temporary('peer-legacy-gated-')
  const linkOpened = vi.fn(async () => {})
  disposers.push(installPeerCallGate(gated, { linkRequired: false, authorize: async () => 'permit', linkOpened }))
  const result = await pairWithPeer({ invite: far.invite, home: gated, origin: far.origin })
  expect(Object.keys(far.target.hellos[1]!)).toEqual(['challenge', 'identity', 'proof'])
  expect(result.hello).not.toHaveProperty('link')
  expect(result.target).not.toHaveProperty('link')
  expect(linkOpened).not.toHaveBeenCalled()
})

it('proposes a link from a governed home, stores both consents, and hands the new link to the gate', async () => {
  const far = await linkServing()
  far.target.requireLink = true
  const home = await temporary('peer-governed-')
  const linkOpened = vi.fn(async () => {})
  const authorize = vi.fn(async () => 'permit')
  disposers.push(installPeerCallGate(home, { linkRequired: true, authorize, linkOpened }))
  const { hello, target } = await pairWithPeer({ invite: far.invite, home, origin: far.origin })
  const identity = await ensureInstanceIdentity(home)
  const proposal = far.target.hellos[0]!.link!
  expect(far.target.hellos).toHaveLength(1)
  expect(proposal.linkId).toMatch(UUID)
  expect(proposal.consent.publicKey).toBe((await ensurePeerIdentityKey(home)).publicKey)
  expect(proposal.consent).toEqual(verifyPeerLinkConsent(proposal.consent, {
    linkId: proposal.linkId, left: identity.instanceId, right: LINK_TARGET, instanceId: identity.instanceId,
  }, Date.now()))
  const counter = far.target.counters[0]!
  expect(hello.link).toEqual(counter)
  expect(target.link).toEqual(acceptPeerLink(proposal.linkId,
    { instanceId: identity.instanceId, consent: proposal.consent },
    { instanceId: LINK_TARGET, consent: counter }, new Date(target.link!.openedAt)))
  expect(target.link?.consents.map(consent => consent.instanceId)).toEqual([identity.instanceId, LINK_TARGET])
  expect(linkOpened).toHaveBeenCalledOnce()
  expect(linkOpened).toHaveBeenCalledWith(target.link, counter)
  // Pairing is no business use: the gate authorizes nothing here.
  expect(authorize).not.toHaveBeenCalled()
  expect(await readPeerTargets(home)).toEqual([target])
})

it('retries a legacy hello once behind a fresh challenge when the target requires a link', async () => {
  const far = await linkServing()
  far.target.requireLink = true
  const home = await temporary('peer-required-')
  const identity = await ensureInstanceIdentity(home)
  const { target } = await pairWithPeer({ invite: far.invite, home, origin: far.origin })
  expect(far.target.challenges).toHaveLength(2)
  expect(far.target.challenges[0]).not.toBe(far.target.challenges[1])
  expect(far.target.hellos.map(request => request.challenge)).toEqual(far.target.challenges)
  expect(far.target.hellos[0]).not.toHaveProperty('link')
  const proposal = far.target.hellos[1]!.link!
  expect(proposal.linkId).toMatch(UUID)
  expect(proposal.consent.instanceId).toBe(identity.instanceId)
  expect(target.link).toMatchObject({ linkId: proposal.linkId, left: identity.instanceId, right: LINK_TARGET, state: 'open' })
  // A target that keeps refusing is asked exactly twice.
  far.target.refuseAlways = true
  const refused = await temporary('peer-refused-')
  await expect(pairWithPeer({ invite: far.invite, home: refused, origin: far.origin })).rejects.toThrowError(/PEER_LINK_REQUIRED/)
  expect(far.target.hellos).toHaveLength(4)
  expect(await readPeerTargets(refused)).toEqual([])
  // A hello that expects no identity cannot bind a consent, so it has nothing to retry with.
  const unpinned = await temporary('peer-unpinned-')
  const unanchored = await ensureInstanceIdentity(unpinned)
  await expect(pairWithGrant({
    displayName: 'Link target', grantName: peerGrantName(unanchored.instanceId), grantId: 'grant-link', home: unpinned, origin: far.origin,
  } as never)).rejects.toThrowError(/PEER_LINK_REQUIRED/)
  expect(far.target.hellos).toHaveLength(5)
  expect(far.target.hellos[4]).not.toHaveProperty('link')
  expect(await readPeerTargets(unpinned)).toEqual([])
})

it('rejects a hello whose countersignature names another instance or link, carries a garbage key, or is absent', async () => {
  const serving = await linkServing()
  const far = serving.target
  far.requireLink = true
  const cases: Array<{ label: string; countersign: Countersign }> = [
    { label: 'another instance', countersign: async proposal =>
      await consentOf(far.key, proposal.linkId, proposal.consent.instanceId, OTHER_INSTANCE, OTHER_INSTANCE, Date.now()) },
    { label: 'another link', countersign: async (_proposal, initiator) => await far.consent(newPeerLinkId(), initiator) },
    { label: 'a garbage key', countersign: async (proposal, initiator) =>
      ({ ...await far.consent(proposal.linkId, initiator), publicKey: 'AAAA' }) },
    { label: 'no countersignature', countersign: async () => undefined },
  ]
  for (const [index, testCase] of cases.entries()) {
    far.countersign = testCase.countersign
    const home = await temporary(`peer-counter-${String(index)}-`)
    disposers.push(installPeerCallGate(home, { linkRequired: true, authorize: async () => 'permit' }))
    await expect(pairWithPeer({ invite: serving.invite, home, origin: serving.origin }), testCase.label)
      .rejects.toThrowError(/HELLO_REJECTED/)
    expect(await readPeerTargets(home), testCase.label).toEqual([])
  }
  expect(far.hellos).toHaveLength(4)
})

it('resumes a stored link under its own id with a fresh consent, which is no new link to the gate', async () => {
  const serving = await linkServing()
  const home = await temporary('peer-resume-')
  const identity = await ensureInstanceIdentity(home)
  const linkId = newPeerLinkId()
  const stored = await storedTarget(home, serving.origin,
    await linkBetween(identity.instanceId, LINK_TARGET, linkId, Date.now() - 60_000))
  const linkOpened = vi.fn(async () => {})
  disposers.push(installPeerCallGate(home, { linkRequired: true, authorize: async () => 'permit', linkOpened }))
  const { target } = await pairWithPeer({ invite: serving.invite, home, origin: serving.origin })
  expect(serving.target.hellos).toHaveLength(1)
  const proposal = serving.target.hellos[0]!.link!
  expect(proposal.linkId).toBe(linkId)
  // The consent is this run's: fresher than the one the stored link kept.
  expect(proposal.consent.expiresAt).toBeGreaterThan(stored.link!.consents[0].expiresAt)
  expect(proposal.consent).toEqual(verifyPeerLinkConsent(proposal.consent, {
    linkId, left: identity.instanceId, right: LINK_TARGET, instanceId: identity.instanceId,
  }, Date.now()))
  expect(target.link).toMatchObject({
    linkId, state: 'open', left: identity.instanceId, right: LINK_TARGET,
    consents: [proposal.consent, serving.target.counters[0]],
  })
  expect(target.link?.openedAt).not.toBe(stored.link!.openedAt)
  expect(linkOpened).not.toHaveBeenCalled()
  expect(await readPeerTargets(home)).toEqual([target])
})

it('refuses a stored closed link before anything reaches the target when no invitation reopened it', async () => {
  const serving = await linkServing()
  const home = await temporary('peer-closed-')
  const identity = await ensureInstanceIdentity(home)
  const closed = closePeerLink(await linkBetween(identity.instanceId, LINK_TARGET, newPeerLinkId()), LINK_TARGET, new Date())
  await storedTarget(home, serving.origin, closed)
  await expect(pairWithGrant({
    instanceId: LINK_TARGET, displayName: 'Link target', grantName: peerGrantName(identity.instanceId), grantId: 'grant-link',
    home, origin: serving.origin, transport: { kind: 'direct' },
  })).rejects.toThrowError(/PEER_LINK_CLOSED/)
  expect(serving.target.requests).toEqual([])
  expect(await readPeerTargets(home)).toMatchObject([{ link: closed }])
})

it('replaces a stored closed link with a new link both endpoints sign when the owner invites the pairing again', async () => {
  const serving = await linkServing()
  const home = await temporary('peer-reinvited-')
  const identity = await ensureInstanceIdentity(home)
  const closed = closePeerLink(await linkBetween(identity.instanceId, LINK_TARGET, newPeerLinkId()), LINK_TARGET, new Date())
  await storedTarget(home, serving.origin, closed)
  const { target } = await pairWithPeer({ invite: serving.invite, home, origin: serving.origin })
  expect(target.link).toMatchObject({ state: 'open', left: identity.instanceId, right: LINK_TARGET })
  expect(target.link?.linkId).not.toBe(closed.linkId)
  expect(serving.target.hellos[0]).toMatchObject({ link: { linkId: target.link?.linkId } })
  expect(await readPeerTargets(home)).toEqual([target])
})

it('closes its own copy of a link the accepting endpoint already closed, and refuses it from then on', async () => {
  const serving = await linkServing()
  const home = await temporary('peer-remote-closed-')
  const identity = await ensureInstanceIdentity(home)
  const open = await linkBetween(identity.instanceId, LINK_TARGET, newPeerLinkId())
  await storedTarget(home, serving.origin, open)
  serving.target.closedLink = open.linkId
  await expect(pairWithGrant({
    instanceId: LINK_TARGET, displayName: 'Link target', grantName: peerGrantName(identity.instanceId), grantId: 'grant-link',
    home, origin: serving.origin, transport: { kind: 'direct' },
  })).rejects.toThrowError(/PEER_LINK_CLOSED/)
  expect(await readPeerTargets(home)).toMatchObject([{ link: { state: 'closed', closedBy: LINK_TARGET } }])
})

it('keeps a link both sides consented to when the gate cannot register it', async () => {
  const serving = await linkServing()
  const home = await temporary('peer-unregistered-')
  disposers.push(installPeerCallGate(home, {
    linkRequired: true, authorize: async () => 'permit', linkOpened: async () => { throw new Error('root unreachable') },
  }))
  const { target } = await pairWithPeer({ invite: serving.invite, home, origin: serving.origin })
  expect(target.link?.state).toBe('open')
  expect(await readPeerTargets(home)).toEqual([target])
})

it('leaves a present but unusable identity key exactly as it is', async () => {
  const home = await temporary('peer-malformed-')
  const path = peerIdentityKeyPath(home)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, 'not a pem')
  await expect(ensurePeerIdentityKey(home)).rejects.toThrowError(/CORRUPT_INSTANCE/)
  expect(await readFile(path, 'utf8')).toBe('not a pem')
  expect(await readdir(dirname(path))).toEqual(['identity.pem'])
})

it('T01: two free instances requiring links hold a peer only over a link both signed, stop at either end\'s refusal, and resume over a new link', async () => {
  const target = await serving({ requireLink: true })
  const home = await temporary('peer-t01-')
  const authorize = vi.fn(async () => 'permit')
  disposers.push(installPeerCallGate(home, { linkRequired: true, authorize }))
  const self = (await ensureInstanceIdentity(home)).instanceId
  const identity = { instanceId: self, key: await ensurePeerIdentityKey(home) }
  const surface = { delegate: true, message: true, list: true, artifacts: true } as const
  const grantsBefore = async () => (await listAuthenticationGrants({ dshHome: target.home })).map(grant => grant.id).sort()

  // Both consent: the governed initiator signs a proposal, the accepting side countersigns it, and the first use runs.
  const paired = await pairWithPeer({ invite: await target.invite(), home, origin: target.origin })
  const call = (record: PeerTarget, fetch?: typeof globalThis.fetch) =>
    runPeerSurface({ target: record, home, origin: target.origin, ...(fetch === undefined ? {} : { fetch }) }, identity, surface)
  expect(paired.target.link).toMatchObject({ state: 'open', left: self, right: target.identity.instanceId })
  expect(await call(paired.target)).toEqual({ pending: false, surface })
  expect(authorize).toHaveBeenCalledOnce()

  // One side alone establishes nothing: a paired record without a link both endpoints signed is no peer to use.
  // The refusal is the initiator's own: no byte leaves the home and no authorization is asked for.
  const { link: opened, ...withoutLink } = paired.target
  expect(opened?.state).toBe('open')
  const unlinked: PeerTarget = withoutLink
  await writePeerTargets(home, [unlinked])
  const first = vi.fn(globalThis.fetch)
  await expect(call(unlinked, first)).rejects.toThrowError(/LINK_REQUIRED/)
  expect(first).not.toHaveBeenCalled()
  expect(authorize).toHaveBeenCalledOnce()
  await writePeerTargets(home, [paired.target])

  // The accepting side revokes. The initiator reconnects with the old carrier — the same Grant and the same link id —
  // and is refused without a new remote session.
  await target.revoke(self)
  const grants = await grantsBefore()
  await expect(pairWithGrant({
    instanceId: target.identity.instanceId, displayName: target.identity.displayName, grantName: peerGrantName(self),
    grantId: paired.grantId, home, origin: target.origin, transport: { kind: 'direct' },
  })).rejects.toThrowError(/PEER_LINK_CLOSED/)
  expect(await grantsBefore()).toEqual(grants)

  // The initiating side refuses too, and nothing of it reaches the target.
  const [stored] = await readPeerTargets(home)
  expect(stored).toMatchObject({ link: { linkId: paired.target.link?.linkId, state: 'closed', closedBy: target.identity.instanceId } })
  const third = vi.fn(globalThis.fetch)
  await expect(call(stored as PeerTarget, third)).rejects.toThrowError(/PEER_LINK_CLOSED/)
  expect(third).not.toHaveBeenCalled()
  // The refusal comes before any authorization: the closed link is the initiator's own knowledge.
  expect(authorize).toHaveBeenCalledOnce()

  // A new link both endpoints sign restores the peer, under its own id.
  const again = await pairWithPeer({ invite: await target.invite(), home, origin: target.origin })
  expect(again.target.link).toMatchObject({ state: 'open', left: self, right: target.identity.instanceId })
  expect(await call(again.target)).toEqual({ pending: false, surface })
  expect(again.target.link?.linkId).not.toBe(paired.target.link?.linkId)
  expect(authorize).toHaveBeenCalledTimes(2)
})
