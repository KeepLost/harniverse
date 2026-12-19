import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  PEER_LINK_CONSENT_TTL_MS, PeerError, consentToPeerLink, ensureInstanceIdentity, newPeerLinkId, peerHelloMessage, peerInstanceId,
  peerLinkOpen, peerRequestMessage, readIdentityKey, verifyPeerLinkConsent,
} from '@deepseek-ai/dsh-peer-protocol'
import type { PeerRecord } from '@deepseek-ai/dsh-peer-protocol'
import { NetworkError } from '@deepseek-ai/dsh-network-governance'
import PeerHost from '../src/index.ts'
import { revokeStoredPeer } from '../src/store.ts'
import { parsePeerRecord, peerStorePath, readPeerStore, writePeerStore } from '../src/store.ts'
import { periodOf, readPeerGovernance, writePeerGovernance } from '../src/governance.ts'
import { readPeerSessions, writePeerSessions } from '../src/session-registry.ts'

const directories: string[] = []
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** Options of one hand-mounted host. */
interface MountOptions {
  /** The host's own `requireLink` configuration. */
  requireLink?: boolean
  /** A scripted network authority the composition binds before the host mounts. */
  authority?: ScriptedAuthority
}

/** One scripted stand-in for the optional `networkAuthority` service. */
interface ScriptedAuthority {
  /** Whether a network is registered here. */
  governed: boolean
  /** This instance's node id in its network. */
  self: string | undefined
  consume<T>(token: unknown, request: { expected: ConsumedUse['expected'] }, run: () => Promise<T>): Promise<T>
  /** Submits one operation to the root; absent where the authority only projects. */
  command?(operation: CloseOperation): Promise<unknown>
}

/** What an executor presents with one permit, as the scripted authorities record it. */
interface ConsumedUse {
  readonly token: unknown
  readonly expected: { executorId: string | undefined; actorId: string; action: string; resourceDigest: string }
  /** Whether the operation ran under this presentation. */
  ran: boolean
}

/** One operation submitted to the root, as the scripted authorities record it. */
interface CloseOperation {
  type: string
  linkId: string
  reason: string
}

async function mount(dshHome: string, options: MountOptions = {}): Promise<Context> {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountHost(ctx, dshHome, options)
  return ctx
}

/** Mount the peer host on one context, binding the scripted authority first when the test supplies one.
 * @param ctx - the context the host mounts on.
 * @param dshHome - the home the host serves.
 * @param options - the host's configuration and its scripted authority.
 */
async function mountHost(ctx: Context, dshHome: string, options: MountOptions): Promise<void> {
  if (options.authority !== undefined) ctx.provide('networkAuthority', options.authority as never)
  await ctx.plugin(PeerHost, { dshHome, ...(options.requireLink === undefined ? {} : { requireLink: options.requireLink }) })
}

async function home(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'peer-host-'))
  directories.push(path)
  return path
}

const initiator = {
  instanceId: peerInstanceId('3f2a8f9e-1111-4222-8333-444455556666'),
  displayName: 'Laptop',
  platform: 'darwin',
  arch: 'arm64',
  version: '1.0.0-rc.3',
}

/** One throwaway P-256 signing identity for hello proofs. */
function identityKey(): { publicKey: string; sign(payload: string): string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: payload => sign('sha256', Buffer.from(payload, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  }
}

/** Run one complete challenge/hello handshake against the mounted host.
 * @param host - the mounted peer host.
 * @param overrides - identity or key overrides for the proof under test.
 */
async function handshake(
  host: PeerHost,
  overrides: { identity?: Partial<typeof initiator>; key?: ReturnType<typeof identityKey>; challenge?: string } = {},
) {
  const key = overrides.key ?? identityKey()
  const challenge = overrides.challenge ?? (await host.challenge()).challenge
  const identity = { ...initiator, ...overrides.identity }
  return await host.hello({
    challenge,
    identity,
    proof: { publicKey: key.publicKey, signature: key.sign(peerHelloMessage(identity.instanceId, challenge)) },
  })
}

/** One signing identity shaped as the link protocol's consent signer expects. */
interface ConsentKey {
  publicKey: string
  sign(message: string): Promise<string>
}

/** The protocol-shaped form of one throwaway signing identity. */
function consentKey(key = identityKey()): ConsentKey {
  return { publicKey: key.publicKey, sign: async message => key.sign(message) }
}

/** A scripted network authority standing in for the optional `networkAuthority` service. */
class FakeAuthority implements ScriptedAuthority {
  /** Whether a network is registered; a test flips it to observe the call-time read. */
  governed = false
  self: string | undefined = undefined
  /** When set, `consume` refuses every presentation with this refusal before running the operation. */
  refusal: NetworkError | undefined = undefined
  /** When set, `consume` fails with a failure outside the authority's own vocabulary. */
  defect: Error | undefined = undefined
  /** When set, `command` rejects the way an unreachable root does. */
  commandFails = false
  /** Every permit presentation, in order. */
  readonly consumed: ConsumedUse[] = []
  /** Every operation submitted to the root, in order. */
  readonly commands: CloseOperation[] = []

  async consume<T>(token: unknown, request: { expected: ConsumedUse['expected'] }, run: () => Promise<T>): Promise<T> {
    const presentation: ConsumedUse = { token, expected: request.expected, ran: false }
    this.consumed.push(presentation)
    if (this.defect !== undefined) throw this.defect
    if (this.refusal !== undefined) throw this.refusal
    const result = await run()
    presentation.ran = true
    return result
  }

  async command(operation: CloseOperation): Promise<unknown> {
    this.commands.push(operation)
    if (this.commandFails) throw new Error('root unreachable')
    return { ok: true }
  }
}

/** One complete challenge/hello handshake whose hello proposes one link, as the initiating end scripts it.
 * @param host - the mounted peer host.
 * @param options - the signing key, the link id, the consent signer, the endpoints the consent names, and the signer's clock.
 * @returns the host's answer.
 */
async function linkHandshake(
  host: PeerHost,
  options: {
    key?: ReturnType<typeof identityKey>
    linkId?: string
    signer?: ConsentKey
    endpoints?: { self: string; other: string }
    now?: number
  } = {},
) {
  const key = options.key ?? identityKey()
  const linkId = options.linkId ?? newPeerLinkId()
  const self = (await ensureInstanceIdentity(host.home)).instanceId
  const endpoints = options.endpoints ?? { self: initiator.instanceId, other: self }
  const consent = await consentToPeerLink(
    options.signer ?? consentKey(key), linkId, endpoints.self, endpoints.other, endpoints.self, options.now ?? Date.now())
  const challenge = (await host.challenge()).challenge
  return await host.hello({
    challenge,
    identity: { ...initiator },
    proof: { publicKey: key.publicKey, signature: key.sign(peerHelloMessage(initiator.instanceId, challenge)) },
    link: { linkId, consent },
  })
}

/** The event-stream route a capturing web server received. */
type StreamHandler = (req: unknown, res: unknown) => void | Promise<void>

/** One capture-style response recorder for the event-stream route. */
interface StreamResponse {
  res: {
    writeHead(status: number, headers: Record<string, string>): void
    write(chunk: string): void
    end(): void
    on(event: 'close', listener: () => void): void
  }
  /** Every chunk written to the response. */
  readonly chunks: string[]
  /** The status line the route wrote. */
  readonly status: number
  readonly headers: Record<string, string>
  /** Whether the route ended the response. */
  readonly ended: boolean
  /** Play the client leaving. */
  close(): void
}

function streamResponse(): StreamResponse {
  const state = { chunks: [] as string[], status: 0, headers: {} as Record<string, string>, ended: false, listener: (): void => {} }
  return {
    res: {
      writeHead: (status: number, headers: Record<string, string>) => { state.status = status; state.headers = headers },
      write: (chunk: string) => { state.chunks.push(chunk) },
      end: () => { state.ended = true },
      on: (_event: 'close', listener: () => void) => { state.listener = listener },
    },
    get chunks() { return state.chunks },
    get status() { return state.status },
    get headers() { return state.headers },
    get ended() { return state.ended },
    close: () => { state.listener() },
  }
}

/** Mount the host with a capturing web server, so its event-stream route is registered and reachable.
 * @param root - the home the host serves.
 * @param options - the host's configuration and its scripted authority.
 * @returns the context, the registered routes, the stream handler, and the host.
 */
async function mountStreamed(root: string, options: MountOptions = {}) {
  const routes: Array<{ kind: string; path: string; handler: StreamHandler }> = []
  const ctx = new Context()
  ctx.provide('webServer', {
    register: (route: { kind: string; path: string; handler: StreamHandler }) => {
      routes.push(route)
      return () => routes.splice(routes.indexOf(route), 1)
    },
  })
  cleanups.push(() => ctx.fiber.dispose())
  await mountHost(ctx, root, options)
  return { ctx, routes, handler: routes[0]!.handler, host: ctx.peerHost }
}

/** One delegated session the paired initiator owns, as the registry records it. */
const HELD_SESSION = 'peer-01234567-89ab-cdef-0123-456789abcdef'

/** Record one delegated session of the paired initiator in the registry.
 * @param root - the home holding the registry.
 */
async function seedHeldSession(root: string): Promise<void> {
  await writePeerSessions(root, [{
    sessionId: HELD_SESSION, peerInstanceId: initiator.instanceId,
    createdAt: '2026-01-01T00:00:00.000Z', lastActivityAt: '2026-01-01T00:00:00.000Z', cwd: root, label: 'held',
  }])
}

/** Open one event stream of the paired initiator and wait until the route accepted it.
 * @param host - the mounted peer host.
 * @param handler - the registered stream handler.
 * @param key - the initiator's signing identity.
 * @returns the recorder and the stream's completion.
 */
async function openStream(host: PeerHost, handler: StreamHandler, key: ReturnType<typeof identityKey>) {
  const token = (await host.subscribe({ proof: requestProof(key) })).streamToken
  const response = streamResponse()
  const done = Promise.resolve(handler({ method: 'GET', url: `/api/peer/events?token=${encodeURIComponent(token)}` }, response.res))
  await vi.waitFor(() => { expect(response.status).toBe(200) })
  return { response, done }
}

it('answers hello with this instance identity and commits the first pinned record', async () => {
  const root = await home()
  const self = await ensureInstanceIdentity(root)
  const ctx = await mount(root)
  const host = ctx.peerHost
  const key = identityKey()
  const paired: PeerRecord[] = []
  ctx.on('peer/paired', (record: PeerRecord) => { paired.push(record) })
  const hello = await handshake(host, { key })
  expect(hello.instanceId).toBe(self.instanceId)
  expect(hello.surface).toEqual({ delegate: true, message: true, list: true, artifacts: true })
  const peers = await readPeerStore(root)
  expect(peers).toHaveLength(1)
  expect(peers[0]).toMatchObject({ instanceId: initiator.instanceId, displayName: 'Laptop', status: 'active', identityPublicKey: key.publicKey })
  expect(paired).toHaveLength(1)
})

it('refreshes an existing peer without re-emitting the paired event and keeps the pinned key authoritative', async () => {
  const root = await home()
  await ensureInstanceIdentity(root)
  const { peerHost: host } = await mount(root)
  const key = identityKey()
  await handshake(host, { key })
  const before = (await readPeerStore(root))[0]!
  await new Promise(resolve => setTimeout(resolve, 5))
  await handshake(host, { key, identity: { displayName: 'Renamed' } })
  const after = (await readPeerStore(root))[0]!
  expect(after.displayName).toBe('Renamed')
  expect(after.firstSeenAt).toBe(before.firstSeenAt)
  expect(after.identityPublicKey).toBe(key.publicKey)
  expect(Date.parse(after.lastSeenAt)).toBeGreaterThan(Date.parse(before.lastSeenAt))
})

it('expires outstanding challenges and evicts the oldest past the pending bound', async () => {
  const root = await home()
  await ensureInstanceIdentity(root)
  const { peerHost: host } = await mount(root)
  const first = (await host.challenge()).challenge
  vi.useFakeTimers()
  try {
    vi.setSystemTime(Date.now() + 6 * 60_000)
    for (let index = 0; index < 257; index += 1) await host.challenge()
  } finally {
    vi.useRealTimers()
  }
  await expect(handshake(host, { challenge: first })).rejects.toThrowError(/CHALLENGE_EXPIRED/)
  const { peerHost: fresh } = await mount(root)
  const expiryKey = identityKey()
  const minted = (await fresh.challenge()).challenge
  vi.useFakeTimers()
  try {
    vi.setSystemTime(Date.now() + 6 * 60_000)
    await expect(fresh.hello({
      challenge: minted,
      identity: { ...initiator },
      proof: { publicKey: expiryKey.publicKey, signature: expiryKey.sign(peerHelloMessage(initiator.instanceId, minted)) },
    })).rejects.toThrowError(/CHALLENGE_EXPIRED/)
  } finally {
    vi.useRealTimers()
  }
})

it('rejects unknown, reused, and stale challenges; forged proofs; and foreign keys', async () => {
  const root = await home()
  await ensureInstanceIdentity(root)
  const { peerHost: host } = await mount(root)
  const key = identityKey()
  const challenge = (await host.challenge()).challenge
  await expect(handshake(host, { key, challenge: 'never-minted' })).rejects.toThrowError(/CHALLENGE_EXPIRED/)
  await expect(handshake(host, { key, challenge })).resolves.toBeDefined()
  await expect(handshake(host, { key, challenge })).rejects.toThrowError(/CHALLENGE_EXPIRED/)
  const second = (await host.challenge()).challenge
  const foreign = identityKey()
  await expect(host.hello({
    challenge: second,
    identity: { ...initiator },
    proof: { publicKey: foreign.publicKey, signature: foreign.sign(peerHelloMessage(initiator.instanceId, second)) },
  })).rejects.toThrowError(/IDENTITY_MISMATCH/)
  const third = (await host.challenge()).challenge
  await expect(host.hello({
    challenge: third,
    identity: { ...initiator },
    proof: { publicKey: key.publicKey, signature: key.sign(peerHelloMessage(initiator.instanceId, third).toUpperCase()) },
  })).rejects.toThrowError(/INVALID_PROOF/)
})

it('pins a pre-proof record on its first proof-bearing hello', async () => {
  const root = await home()
  await ensureInstanceIdentity(root)
  const { peerHost: host } = await mount(root)
  await writePeerStore(root, [{ ...initiator, surface: { delegate: true, message: true, list: true, artifacts: true }, pairedVia: 'invitation', status: 'active', firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z' }])
  const key = identityKey()
  await expect(handshake(host, { key })).resolves.toBeDefined()
  expect((await readPeerStore(root))[0]!.identityPublicKey).toBe(key.publicKey)
})

it('rejects invalid hellos, revoked peers, VM worlds, and a malformed self identity', async () => {
  const root = await home()
  await ensureInstanceIdentity(root)
  const { peerHost: host } = await mount(root)
  const key = identityKey()
  const challenge = (await host.challenge()).challenge
  const proof = { publicKey: key.publicKey, signature: key.sign(peerHelloMessage(initiator.instanceId, challenge)) }
  await expect(host.hello({ challenge, identity: { ...initiator, displayName: '' }, proof })).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello({ challenge, identity: { ...initiator, arch: '' }, proof })).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello({ challenge, identity: { ...initiator, version: 5 as never }, proof })).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello({ challenge, identity: { ...initiator, platform: {} as never }, proof })).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello({ identity: { ...initiator }, proof } as never)).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello({ challenge, proof } as never)).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello({ challenge, identity: { ...initiator, extra: true }, proof } as never)).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello({ challenge, identity: { ...initiator, instanceId: 5 as never }, proof })).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello(null as never)).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello([] as never)).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello({ challenge, identity: { ...initiator, displayName: 'x'.repeat(65) }, proof })).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello({ challenge: 'x'.repeat(200), identity: { ...initiator }, proof })).rejects.toThrowError(/INVALID_HELLO/)
  await expect(host.hello({
    challenge, identity: { ...initiator }, proof: { publicKey: '', signature: '' },
  })).rejects.toThrowError(/INVALID_HELLO/)
  const fresh = (await host.challenge()).challenge
  await host.hello({
    challenge: fresh,
    identity: { ...initiator },
    proof: { publicKey: key.publicKey, signature: key.sign(peerHelloMessage(initiator.instanceId, fresh)) },
  })
  await writePeerStore(root, (await readPeerStore(root)).map(peer => ({ ...peer, status: 'revoked' as const })))
  await expect(handshake(host, { key })).rejects.toThrowError(/HELLO_REJECTED/)
  process.env.DSH_EXEC_WORLD = 'vm'
  try {
    await writePeerStore(root, [])
    await expect(host.challenge()).rejects.toThrowError(/PEER_UNAVAILABLE_VM/)
    await expect(handshake(host, { key })).rejects.toThrowError(/PEER_UNAVAILABLE_VM/)
  } finally {
    delete process.env.DSH_EXEC_WORLD
  }
  const broken = await home()
  await writeFile(join(broken, 'instance.json'), 'not an identity')
  const brokenCtx = await mount(broken)
  await expect(handshake(brokenCtx.peerHost)).rejects.toThrowError(/CORRUPT_INSTANCE/)
})

it('mints the home identity at the first hello of a home that has none', async () => {
  const bare = await home()
  const { peerHost: host } = await mount(bare)
  const hello = await handshake(host)
  expect(hello.instanceId).toMatch(/^[0-9a-f-]{36}$/)
  expect(await ensureInstanceIdentity(bare)).toMatchObject({ instanceId: hello.instanceId, platform: process.platform })
  expect((await readPeerStore(bare))[0]).toMatchObject({ pairedVia: 'invitation', status: 'active' })
})

it('records the declared admission of a first hello and keeps it for the pairing', async () => {
  const root = await home()
  await ensureInstanceIdentity(root)
  const { peerHost: host } = await mount(root)
  const key = identityKey()
  const declared = async (pairedVia?: string) => {
    const challenge = (await host.challenge()).challenge
    return await host.hello({
      challenge, identity: { ...initiator }, ...(pairedVia === undefined ? {} : { pairedVia }),
      proof: { publicKey: key.publicKey, signature: key.sign(peerHelloMessage(initiator.instanceId, challenge)) },
    } as never)
  }
  await declared('coordinator')
  expect((await readPeerStore(root))[0]).toMatchObject({ pairedVia: 'coordinator' })
  await declared()
  expect((await readPeerStore(root))[0]).toMatchObject({ pairedVia: 'coordinator' })
  await writePeerStore(root, (await readPeerStore(root)).map(peer => ({ ...peer, pairedVia: 'invitation' as const })))
  await declared('coordinator')
  expect((await readPeerStore(root))[0]).toMatchObject({ pairedVia: 'invitation' })
  await expect(declared('invitation')).rejects.toThrowError(/INVALID_HELLO/)
  await expect(declared('token')).rejects.toThrowError(/INVALID_HELLO/)
})

it('removes one paired record, reports the final state, and rejects unknown ids', async () => {
  const root = await home()
  await ensureInstanceIdentity(root)
  const ctx = await mount(root)
  const host = ctx.peerHost
  await handshake(host)
  const removed: PeerRecord[] = []
  ctx.on('peer/removed', (record: PeerRecord) => { removed.push(record) })
  const record = await host.removePeer(initiator.instanceId)
  expect(record.instanceId).toBe(initiator.instanceId)
  expect(await readPeerStore(root)).toEqual([])
  expect(removed).toHaveLength(1)
  await expect(host.removePeer(initiator.instanceId)).rejects.toThrowError(/RECORD_NOT_FOUND/)
})

it('stores and revalidates peer records through the durable store file', async () => {
  const root = await home()
  await ensureInstanceIdentity(root)
  expect(await readPeerStore(root)).toEqual([])
  const { peerHost: host } = await mount(root)
  await handshake(host)
  const stored = (await readPeerStore(root))[0]!
  expect(() => parsePeerRecord({ ...stored, status: 'other' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => parsePeerRecord({ ...stored, missing: true })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => parsePeerRecord({ ...stored, surface: { delegate: true } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => parsePeerRecord({ ...stored, identityPublicKey: 5 as never })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => parsePeerRecord({ ...stored, pairedVia: 'token' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(parsePeerRecord({ ...stored, pairedVia: 'coordinator' })).toMatchObject({ pairedVia: 'coordinator' })
  await writeFile(peerStorePath(root), 'not json')
  await expect(readPeerStore(root)).rejects.toThrowError(/CORRUPT_INSTANCE/)
})

it('maps store write failures onto the closed reason', async () => {
  const root = await home()
  const block = join(root, 'block')
  await writeFile(block, 'a plain file blocks recursive directory creation')
  await expect(writePeerStore(join(block, 'under'), [])).rejects.toThrowError(/STORE_FAILED/)
  await expect(mount(join(root, 'unwritable'))).resolves.toBeDefined()
  void PeerError
})

/** Rewrite the pinned initiator's granted surface in place.
 * @param host - the mounted peer host.
 * @param surface - the surface to force.
 */
async function forceSurface(
  host: PeerHost,
  surface: { delegate: boolean; message: boolean; list: boolean; artifacts: boolean },
): Promise<void> {
  await writePeerStore(host.home, (await readPeerStore(host.home)).map(record => ({ ...record, surface })))
}

/** One request proof minted for the pinned initiator key. */
function requestProof(key: ReturnType<typeof identityKey>): { instanceId: string; timestamp: number; nonce: string; signature: string } {
  const timestamp = Date.now()
  const nonce = randomUUID()
  const message = peerRequestMessage(initiator.instanceId, timestamp, nonce)
  return { instanceId: initiator.instanceId, timestamp, nonce, signature: key.sign(message) }
}

/** One mounted host whose peer store carries the pinned initiator. */
async function pairedHost(): Promise<{ host: PeerHost; key: ReturnType<typeof identityKey>; root: string }> {
  const root = await home()
  const key = identityKey()
  const record: PeerRecord = {
    instanceId: initiator.instanceId, displayName: initiator.displayName, platform: initiator.platform,
    arch: initiator.arch, version: initiator.version,
    surface: { delegate: true, message: true, list: true, artifacts: true }, pairedVia: 'invitation', status: 'active',
    identityPublicKey: key.publicKey, firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z',
  }
  await writePeerStore(root, [record])
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(PeerHost, { dshHome: root })
  return { host: ctx.peerHost, key, root }
}

it('subscribes the paired peer and rejects replayed proof nonces', async () => {
  const { host, key } = await pairedHost()
  const proof = requestProof(key)
  const granted = await host.subscribe({ proof })
  expect(granted.streamToken.length).toBeGreaterThan(0)
  expect(granted.heartbeatMs).toBeGreaterThan(0)
  await expect(host.subscribe({ proof })).rejects.toThrowError(/replayed nonce/)
  await expect(host.subscribe({ proof: requestProof({ ...key, sign: () => 'bad' }) })).rejects.toThrowError(/INVALID_PROOF/)
})

it('denies cancel and subscribe under restricted surfaces', async () => {
  const { host, key } = await pairedHost()
  const peers = await readPeerStore(host.home)
  await writePeerStore(host.home, [
    { ...peers[0]!, surface: { delegate: false, message: false, list: false, artifacts: false } },
  ])
  await expect(host.cancel({ proof: requestProof(key), sessionId: 'peer-01234567-89ab-cdef-0123-456789abcdef' }))
    .rejects.toThrowError(/SURFACE_DENIED/)
  await expect(host.subscribe({ proof: requestProof(key) })).rejects.toThrowError(/SURFACE_DENIED/)
})

it('commits narrowing surface requests immediately and retires any parked widening', async () => {
  const { host, key, root } = await pairedHost()
  const narrowing = await host.surface({ proof: requestProof(key),
    surface: { delegate: true, message: false, list: false, artifacts: true } })
  expect(narrowing).toEqual({ surface: { delegate: true, message: false, list: false, artifacts: true }, pending: false })
  const peers = await readPeerStore(root)
  expect(peers[0]!.surface).toEqual({ delegate: true, message: false, list: false, artifacts: true })
  expect('pendingSurface' in peers[0]!).toBe(false)
  // A parked widening followed by a narrowing: the narrowing commits and clears the park.
  await writePeerStore(root, [{ ...peers[0]!, pendingSurface: { delegate: true, message: true, list: true, artifacts: true } }])
  const again = await host.surface({ proof: requestProof(key),
    surface: { delegate: false, message: false, list: false, artifacts: false } })
  expect(again).toEqual({ surface: { delegate: false, message: false, list: false, artifacts: false }, pending: false })
  const after = (await readPeerStore(root))[0]!
  expect(after.surface).toEqual({ delegate: false, message: false, list: false, artifacts: false })
  expect('pendingSurface' in after).toBe(false)
})

it('parks widening surface requests for owner approval with latest-wins replacement', async () => {
  const { host, key, root } = await pairedHost()
  const first = await host.surface({ proof: requestProof(key), surface: { delegate: true, message: true, list: true, artifacts: true } })
  expect(first).toEqual({ surface: { delegate: true, message: true, list: true, artifacts: true }, pending: false })
  await forceSurface(host, { delegate: true, message: true, list: false, artifacts: true })
  const parked = await host.surface({ proof: requestProof(key), surface: { delegate: true, message: true, list: true, artifacts: true } })
  expect(parked).toEqual({ surface: { delegate: true, message: true, list: false, artifacts: true }, pending: true })
  const replaced = await host.surface({ proof: requestProof(key),
    surface: { delegate: true, message: false, list: true, artifacts: true } })
  expect(replaced.pending).toBe(true)
  const record = (await readPeerStore(root))[0]!
  expect(record.surface).toEqual({ delegate: true, message: true, list: false, artifacts: true })
  expect(record.pendingSurface).toEqual({ delegate: true, message: false, list: true, artifacts: true })
})

it('rejects malformed surface requests and unauthenticated callers', async () => {
  const { host, key } = await pairedHost()
  await expect(host.surface({ proof: requestProof(key), surface: { delegate: true, message: true } as never }))
    .rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.surface({ proof: requestProof(key), surface: 'none' as never })).rejects.toThrowError(/INVALID_PAYLOAD/)
  const stranger = identityKey()
  const strangerId = '3f2a8f9e-9999-4222-8333-444455557777'
  const timestamp = Date.now()
  const nonce = randomUUID()
  await expect(host.surface({
    proof: { instanceId: strangerId, timestamp, nonce, signature: stranger.sign(peerRequestMessage(strangerId, timestamp, nonce)) },
    surface: { delegate: true, message: true, list: true, artifacts: true },
  })).rejects.toThrowError(/RECORD_NOT_FOUND/)
})

it('answers the admin list with governance views newest activity first', async () => {
  const { host, key, root } = await pairedHost()
  const other = '3f2a8f9e-9999-4222-8333-444455557777'
  const peers = await readPeerStore(root)
  await writePeerStore(root, [{ ...peers[0]!, surface: { delegate: true, message: true, list: false, artifacts: true } }, {
    ...peers[0]!, instanceId: other, displayName: 'Tower', lastSeenAt: '2027-01-01T00:00:00.000Z',
  }])
  await writePeerSessions(root, [{ sessionId: 'peer-01234567-89ab-cdef-0123-456789abcdef', peerInstanceId: other, createdAt: '2026-11-01T00:00:00.000Z', lastActivityAt: '2026-11-02T00:00:00.000Z', cwd: '/tmp', label: 'audit me' }])
  await writePeerGovernance(root, [{ instanceId: other, monthlyTurns: 5, spent: { [periodOf(new Date())]: 2 } }])
  // A parked widening shows in the admin list so the owner can see the pending request.
  await host.surface({ proof: requestProof(key), surface: { delegate: true, message: true, list: true, artifacts: true } })
  const { peers: views } = await host.list()
  expect(views.map(view => view.instanceId)).toEqual([other, initiator.instanceId])
  expect(views[0]).toMatchObject({
    displayName: 'Tower', status: 'active', surface: { delegate: true, message: true, list: true, artifacts: true },
    monthlyTurns: 5, monthlyTurnsUsed: 2, sessionCount: 1,
  })
  expect(views[1]).toMatchObject({ sessionCount: 0, monthlyTurnsUsed: 0,
    pendingSurface: { delegate: true, message: true, list: true, artifacts: true } })
})

it('edits surfaces directly, decides parked requests, and reports unknown peers', async () => {
  const { host } = await pairedHost()
  const edited = await host.setSurface({ instanceId: initiator.instanceId,
    surface: { delegate: true, message: false, list: false, artifacts: true } })
  expect(edited.surface).toEqual({ delegate: true, message: false, list: false, artifacts: true })
  await expect(host.approveSurface({ instanceId: initiator.instanceId })).rejects.toThrowError(/no pending surface/)
  await expect(host.setSurface({ instanceId: '3f2a8f9e-9999-4222-8333-444455557777', surface: { delegate: true, message: true, list: true, artifacts: true } }))
    .rejects.toThrowError(/RECORD_NOT_FOUND/)
})

it('approves and rejects parked surfaces through the admin surface', async () => {
  const { host, key } = await pairedHost()
  await forceSurface(host, { delegate: true, message: true, list: false, artifacts: true })
  await host.surface({ proof: requestProof(key), surface: { delegate: true, message: false, list: true, artifacts: true } })
  const rejected = await host.rejectSurface({ instanceId: initiator.instanceId })
  expect(rejected.surface).toEqual({ delegate: true, message: true, list: false, artifacts: true })
  expect(rejected.pendingSurface).toBeUndefined()
  await expect(host.rejectSurface({ instanceId: initiator.instanceId })).rejects.toThrowError(/no pending surface/)
  await host.surface({ proof: requestProof(key), surface: { delegate: false, message: false, list: true, artifacts: true } })
  const approved = await host.approveSurface({ instanceId: initiator.instanceId })
  expect(approved.surface).toEqual({ delegate: false, message: false, list: true, artifacts: true })
})

it('sets and lifts budgets through the admin surface with strict input bounds', async () => {
  const { host, key } = await pairedHost()
  // Budget edits on a record carrying a parked request surface the park through the returned view.
  const peers = await readPeerStore(host.home)
  await writePeerStore(host.home, [{ ...peers[0]!, surface: { delegate: true, message: true, list: false, artifacts: true } }])
  await writePeerSessions(host.home, [{ sessionId: 'peer-01234567-89ab-cdef-0123-456789abcdef', peerInstanceId: initiator.instanceId, createdAt: '2026-11-01T00:00:00.000Z', lastActivityAt: '2026-11-02T00:00:00.000Z', cwd: '/tmp', label: 'capped work' }])
  await host.surface({ proof: requestProof(key), surface: { delegate: true, message: true, list: true, artifacts: true } })
  const parked = await host.setBudget({ instanceId: initiator.instanceId, monthlyTurns: 12 })
  expect(parked.pendingSurface).toEqual({ delegate: true, message: true, list: true, artifacts: true })
  expect(parked.sessionCount).toBe(1)
  const capped = parked
  expect(capped.monthlyTurns).toBe(12)
  expect(capped.monthlyTurnsUsed).toBe(0)
  const lifted = await host.setBudget({ instanceId: initiator.instanceId })
  expect(lifted.monthlyTurns).toBeUndefined()
  await expect(host.setBudget({ instanceId: initiator.instanceId, monthlyTurns: 0 })).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.setBudget({ instanceId: initiator.instanceId, monthlyTurns: 1.5 })).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.setBudget({ instanceId: initiator.instanceId, monthlyTurns: 1_000_001 })).rejects.toThrowError(/INVALID_PAYLOAD/)
  const extra = { instanceId: initiator.instanceId, monthlyTurns: 3, extra: 1 } as never
  await expect(host.setBudget(extra)).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.setBudget({ instanceId: 'nope' })).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.setBudget({ instanceId: '3f2a8f9e-9999-4222-8333-444455557777', monthlyTurns: 3 })).rejects.toThrowError(/RECORD_NOT_FOUND/)
  const bytes = await host.setBudget({ instanceId: initiator.instanceId, monthlyTurns: 3, monthlyBytes: 2 * 1024 * 1024 })
  expect(bytes.monthlyBytes).toBe(2 * 1024 * 1024)
  expect(bytes.monthlyBytesUsed).toBe(0)
  await expect(host.setBudget({ instanceId: initiator.instanceId, monthlyBytes: 0 })).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.setBudget({ instanceId: initiator.instanceId, monthlyBytes: 2 ** 40 + 1 })).rejects.toThrowError(/INVALID_PAYLOAD/)
  const liftedBytes = await host.setBudget({ instanceId: initiator.instanceId, monthlyTurns: 3 })
  expect(liftedBytes.monthlyBytes).toBeUndefined()
})

it('audits one peer\'s sessions and validates admin targets', async () => {
  const { host, root } = await pairedHost()
  await writePeerSessions(root, [
    { sessionId: 'peer-01234567-89ab-cdef-0123-456789abcdef', peerInstanceId: initiator.instanceId, createdAt: '2026-11-01T00:00:00.000Z', lastActivityAt: '2026-11-02T00:00:00.000Z', cwd: '/tmp', label: 'audit me' },
  ])
  const { sessions } = await host.audit({ instanceId: initiator.instanceId })
  expect(sessions).toEqual([{ sessionId: 'peer-01234567-89ab-cdef-0123-456789abcdef', createdAt: '2026-11-01T00:00:00.000Z', lastActivityAt: '2026-11-02T00:00:00.000Z', state: 'ended', label: 'audit me' }])
  await expect(host.audit({ instanceId: '3f2a8f9e-9999-4222-8333-444455557777' })).rejects.toThrowError(/RECORD_NOT_FOUND/)
  await expect(host.audit({ instanceId: 'nope' })).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.remove({ instanceId: 'nope' })).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.remove('nope' as never)).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.audit([] as never)).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.setSurface('nope' as never)).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.setSurface({ instanceId: initiator.instanceId } as never)).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.setBudget('nope' as never)).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.approveSurface([] as never)).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.surface('nope' as never)).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.surface({ surface: { delegate: true, message: true, list: true, artifacts: true } } as never))
    .rejects.toThrowError(/INVALID_PAYLOAD/)
  const partial = { instanceId: initiator.instanceId, surface: { delegate: true } } as never
  await expect(host.setSurface(partial)).rejects.toThrowError(/INVALID_PAYLOAD/)
})

it('removes through the admin surface and drops the governance entry', async () => {
  const { host, root } = await pairedHost()
  await host.setBudget({ instanceId: initiator.instanceId, monthlyTurns: 4 })
  const gone = host.remove({ instanceId: initiator.instanceId })
  await expect(gone).resolves.toBeUndefined()
  expect(await readPeerStore(root)).toEqual([])
  expect(await readPeerGovernance(root)).toEqual([])
  await expect(host.remove({ instanceId: initiator.instanceId })).rejects.toThrowError(/RECORD_NOT_FOUND/)
})

it('serves the event stream route through single-use tokens', async () => {
  const root = await home()
  const key = identityKey()
  const record: PeerRecord = {
    instanceId: initiator.instanceId, displayName: initiator.displayName, platform: initiator.platform,
    arch: initiator.arch, version: initiator.version,
    surface: { delegate: true, message: true, list: true, artifacts: true }, pairedVia: 'invitation', status: 'active',
    identityPublicKey: key.publicKey, firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z',
  }
  await writePeerStore(root, [record])
  const { routes, ctx, handler } = await mountStreamed(root)
  expect(routes.map(route => ({ kind: route.kind, path: route.path }))).toEqual([{ kind: 'exact', path: '/api/peer/events' }])
  expect(handler).toBeInstanceOf(Function)
  const host = ctx.peerHost
  const { streamToken } = await host.subscribe({ proof: requestProof(key) })
  const refused = streamResponse()
  await handler({ method: 'GET', url: '/api/peer/events?token=unknown' }, refused.res)
  expect(refused.status).toBe(403)
  expect(refused.ended).toBe(true)
  const wrongMethod = streamResponse()
  await handler({ method: 'POST', url: '/api/peer/events' }, wrongMethod.res)
  expect(wrongMethod.status).toBe(403)
  const live = streamResponse()
  const streamingOutcome = handler({ method: 'GET', url: `/api/peer/events?token=${encodeURIComponent(streamToken)}` }, live.res)
  const streaming = Promise.resolve(streamingOutcome)
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(live.status).toBe(200)
  expect(live.headers['content-type']).toBe('text/event-stream')
  live.close()
  await streaming
  expect(live.ended).toBe(true)
  const replayed = streamResponse()
  await handler({ method: 'GET', url: `/api/peer/events?token=${encodeURIComponent(streamToken)}` }, replayed.res)
  expect(replayed.status).toBe(403)
  const bare = streamResponse()
  await handler({ method: 'GET', url: '/api/peer/events' }, bare.res)
  expect(bare.status).toBe(403)
  const urlless = streamResponse()
  await handler({ method: 'GET' }, urlless.res)
  expect(urlless.status).toBe(403)

  // A registry session plus a live turn/end pushes one frame through the route's sink.
  const { writePeerSessions } = await import('../src/session-registry.ts')
  const second = await host.subscribe({ proof: requestProof(key) })
  await writePeerSessions(root, [{
    sessionId: 'peer-01234567-89ab-cdef-0123-456789abcdef', peerInstanceId: initiator.instanceId,
    createdAt: '2026-01-01T00:00:00.000Z', lastActivityAt: '2026-01-01T00:00:00.000Z', cwd: root, label: 'seed',
  }])
  const framed = streamResponse()
  const pushingOutcome = handler({ method: 'GET', url: `/api/peer/events?token=${encodeURIComponent(second.streamToken)}` }, framed.res)
  const pushing = Promise.resolve(pushingOutcome)
  await new Promise(resolve => setTimeout(resolve, 5))
  ctx.emit('session/event', { id: 'peer-01234567-89ab-cdef-0123-456789abcdef' } as never, { type: 'turn/end', data: { turn: 't', reason: { kind: 'completed' } } } as never)
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(framed.chunks).toEqual(['data: {"kind":"settled","sessionId":"peer-01234567-89ab-cdef-0123-456789abcdef"}\n\n'])
  framed.close()
  await pushing
})

it('countersigns a v1 hello and stores both consents as the open link', async () => {
  const root = await home()
  const self = await ensureInstanceIdentity(root)
  const ctx = await mount(root)
  const host = ctx.peerHost
  const key = identityKey()
  const paired: PeerRecord[] = []
  ctx.on('peer/paired', (record: PeerRecord) => { paired.push(record) })
  const linkId = newPeerLinkId()
  const hello = await linkHandshake(host, { key, linkId })
  const stored = (await readPeerStore(root))[0]!
  expect(stored).toMatchObject({ instanceId: initiator.instanceId, status: 'active', identityPublicKey: key.publicKey })
  expect(stored.link).toMatchObject({ linkId, left: initiator.instanceId, right: self.instanceId, state: 'open' })
  expect(peerLinkOpen(stored.link)).toBe(true)
  // The proposing endpoint's consent comes first and this home's countersignature second, each under its own key.
  expect(stored.link!.consents[0].publicKey).toBe(key.publicKey)
  expect(stored.link!.consents[1].publicKey).toBe((await readIdentityKey(root))!.publicKey)
  // The answer carries this home's countersignature over the link message the initiator signed, and it verifies as such.
  verifyPeerLinkConsent(hello.link!,
    { linkId, left: initiator.instanceId, right: self.instanceId, instanceId: self.instanceId }, Date.now())
  expect(hello.link!.expiresAt).toBeGreaterThanOrEqual(stored.link!.consents[0].expiresAt)
  expect(hello.link).toEqual(stored.link!.consents[1])
  expect(paired).toEqual([stored])
})

it('keeps an open stored link on a resumed hello and answers a fresh countersignature', async () => {
  const root = await home()
  const self = await ensureInstanceIdentity(root)
  const ctx = await mount(root)
  const host = ctx.peerHost
  const key = identityKey()
  const linkId = newPeerLinkId()
  const paired: PeerRecord[] = []
  ctx.on('peer/paired', (record: PeerRecord) => { paired.push(record) })
  const first = await linkHandshake(host, { key, linkId })
  const opened = (await readPeerStore(root))[0]!
  vi.useFakeTimers()
  try {
    vi.setSystemTime(Date.now() + PEER_LINK_CONSENT_TTL_MS / 2)
    const resumed = await linkHandshake(host, { key, linkId })
    verifyPeerLinkConsent(resumed.link!,
      { linkId, left: initiator.instanceId, right: self.instanceId, instanceId: self.instanceId }, Date.now())
    // The stored link is the one both endpoints opened, not the resumed pair of consents.
    expect((await readPeerStore(root))[0]!.link).toEqual(opened.link)
    expect(resumed.link!.expiresAt).toBeGreaterThan(first.link!.expiresAt)
  } finally {
    vi.useRealTimers()
  }
  expect(paired).toEqual([opened])
  expect((await readPeerStore(root))[0]).toMatchObject({ status: 'active', firstSeenAt: opened.firstSeenAt })
})

it('refuses a legacy hello where links are required, by configuration or by a mounted network, and accepts one elsewhere', async () => {
  const strict = await home()
  await ensureInstanceIdentity(strict)
  const { peerHost: strictHost } = await mount(strict, { requireLink: true })
  await expect(handshake(strictHost)).rejects.toThrowError(/PEER_LINK_REQUIRED/)
  expect(await readPeerStore(strict)).toEqual([])
  const strictSelf = (await ensureInstanceIdentity(strict)).instanceId
  await expect(linkHandshake(strictHost)).resolves.toMatchObject({ link: { instanceId: strictSelf } })
  expect(peerLinkOpen((await readPeerStore(strict))[0]!.link)).toBe(true)

  // A network registered here requires links whatever the configuration says, read from the mounted authority at each call.
  const networked = await home()
  await ensureInstanceIdentity(networked)
  const authority = new FakeAuthority()
  const { peerHost: networkedHost } = await mount(networked, { authority })
  const networkedKey = identityKey()
  const networkedSelf = (await ensureInstanceIdentity(networked)).instanceId
  await expect(handshake(networkedHost, { key: networkedKey })).resolves.toMatchObject({ instanceId: networkedSelf })
  expect('link' in (await readPeerStore(networked))[0]!).toBe(false)
  authority.governed = true
  await expect(handshake(networkedHost, { key: networkedKey })).rejects.toThrowError(/PEER_LINK_REQUIRED/)
  await expect(linkHandshake(networkedHost, { key: networkedKey })).resolves.toMatchObject({ link: { instanceId: networkedSelf } })
})

it('refuses the revoked link id and a second open link, and reactivates the record through a new link', async () => {
  const root = await home()
  const ctx = await mount(root)
  const host = ctx.peerHost
  const key = identityKey()
  const linkId = newPeerLinkId()
  const paired: PeerRecord[] = []
  ctx.on('peer/paired', (record: PeerRecord) => { paired.push(record) })
  await linkHandshake(host, { key, linkId })
  const opened = (await readPeerStore(root))[0]!
  // Another link id beside the open one is refused and changes nothing.
  await expect(linkHandshake(host, { key })).rejects.toThrowError(/PEER_LINK_OPEN/)
  expect((await readPeerStore(root))[0]!.link).toEqual(opened.link)

  await host.revokePeer(initiator.instanceId)
  // The old carrier never restores consent: its link id is refused, and a legacy hello is refused too.
  await expect(linkHandshake(host, { key, linkId })).rejects.toThrowError(/PEER_LINK_CLOSED/)
  await expect(handshake(host, { key })).rejects.toThrowError(/HELLO_REJECTED/)
  expect((await readPeerStore(root))[0]).toMatchObject({ status: 'revoked', link: { linkId, state: 'closed' } })
  // A new link both endpoints sign restores the record without pairing it a second time.
  const fresh = newPeerLinkId()
  const revived = await linkHandshake(host, { key, linkId: fresh })
  const stored = (await readPeerStore(root))[0]!
  expect(stored).toMatchObject({ status: 'active', firstSeenAt: opened.firstSeenAt, link: { linkId: fresh, state: 'open' } })
  expect(revived.link!.publicKey).toBe(stored.link!.consents[1].publicKey)
  expect(paired).toEqual([opened])
})

it('refuses a legacy hello to an active record whose link is closed', async () => {
  const root = await home()
  const { peerHost: host } = await mount(root)
  const key = identityKey()
  await linkHandshake(host, { key })
  // A record still active while its link is closed: only an out-of-band edit of the store leaves one.
  const stored = (await readPeerStore(root))[0]!
  await writePeerStore(root, [{ ...stored, link: { ...stored.link!, state: 'closed', closedAt: new Date().toISOString() } }])
  await expect(handshake(host, { key })).rejects.toThrowError(/HELLO_REJECTED.*the peer link is closed/)
  expect((await readPeerStore(root))[0]).toMatchObject({ status: 'active', link: { state: 'closed' } })
})

it("stores nothing on a consent that is not the pinned key's, is not over this pairing, or has expired", async () => {
  const root = await home()
  const self = (await ensureInstanceIdentity(root)).instanceId
  const { peerHost: host } = await mount(root)
  const key = identityKey()
  const linkId = newPeerLinkId()
  const outsider = peerInstanceId(randomUUID())
  // Signed under another key than the hello proof's.
  await expect(linkHandshake(host, { key, linkId, signer: consentKey() })).rejects.toThrowError(/INVALID_PROOF.*pinned key/)
  // Signed for another endpoint than the one proposing.
  await expect(linkHandshake(host, { key, linkId, endpoints: { self: outsider, other: initiator.instanceId } }))
    .rejects.toThrowError(/INVALID_PROOF.*names another endpoint/)
  // Signed towards another endpoint than this home.
  await expect(linkHandshake(host, { key, linkId, endpoints: { self: initiator.instanceId, other: outsider } }))
    .rejects.toThrowError(/INVALID_PROOF.*link consent/)
  // Signed at a moment whose consent deadline has passed.
  await expect(linkHandshake(host, { key, linkId, now: Date.now() - PEER_LINK_CONSENT_TTL_MS }))
    .rejects.toThrowError(/INVALID_PROOF.*expired/)
  expect(await readPeerStore(root)).toEqual([])
  expect(await readIdentityKey(root)).toBeUndefined()
  // The same link id under the pinned key pairs.
  await expect(linkHandshake(host, { key, linkId })).resolves.toMatchObject({ link: { instanceId: self } })
})

it('accepts exactly one optional link proposal beside the hello keys', async () => {
  const root = await home()
  const { peerHost: host } = await mount(root)
  const key = identityKey()
  const self = (await ensureInstanceIdentity(root)).instanceId
  const linkId = newPeerLinkId()
  const consent = await consentToPeerLink(consentKey(key), linkId, initiator.instanceId, self, initiator.instanceId, Date.now())
  const propose = async (link: unknown, extra: Record<string, unknown> = {}) => {
    const challenge = (await host.challenge()).challenge
    return await host.hello({
      challenge, identity: { ...initiator },
      proof: { publicKey: key.publicKey, signature: key.sign(peerHelloMessage(initiator.instanceId, challenge)) },
      ...extra, link,
    } as never)
  }
  for (const malformed of [
    'link', {}, { linkId }, { linkId: 'not-a-link-id', consent }, { linkId, consent: 'consent' }, { linkId, consent: null },
    { linkId, consent, extra: 1 },
  ]) {
    await expect(propose(malformed)).rejects.toThrowError(/INVALID_HELLO/)
  }
  await expect(propose({ linkId, consent }, { pairedVia: 'invitation' })).rejects.toThrowError(/INVALID_HELLO/)
  await expect(propose({ linkId, consent }, { pairedVia: 'coordinator', extra: true })).rejects.toThrowError(/INVALID_HELLO/)
  expect(await readPeerStore(root)).toEqual([])
  // A proposal whose consent does not hold is the proof's refusal, after the shape passed.
  await expect(propose({ linkId, consent: { instanceId: initiator.instanceId } })).rejects.toThrowError(/INVALID_PROOF/)
  // The proposal rides beside the declared admission channel.
  await expect(propose({ linkId, consent }, { pairedVia: 'coordinator' })).resolves.toMatchObject({ link: { instanceId: self } })
  expect((await readPeerStore(root))[0]).toMatchObject({ pairedVia: 'coordinator', status: 'active', link: { linkId, state: 'open' } })
})

it('revokePeer closes durably first, ends the live use, emits peer/revoked, and reports the closure best effort', async () => {
  const root = await home()
  const self = await ensureInstanceIdentity(root)
  const authority = new FakeAuthority()
  authority.self = self.instanceId
  const { ctx, handler, host } = await mountStreamed(root, { authority })
  const key = identityKey()
  const linkId = newPeerLinkId()
  await linkHandshake(host, { key, linkId })
  await seedHeldSession(root)
  // The registry reads the store at the moment the sessions are dropped, which makes the order of the close observable.
  const order: string[] = []
  class ObservingRegistry extends Service {
    constructor(ctx: Context) {
      super(ctx, 'agents')
    }

    get() {
      return { status: 'idle' }
    }

    async closeIfIdle(): Promise<'closed'> {
      const stored = (await readPeerStore(root))[0]!
      order.push(`sessions dropped over a ${stored.status} record with a ${stored.link?.state} link`)
      return 'closed'
    }
  }
  await ctx.plugin(ObservingRegistry)
  const revoked: PeerRecord[] = []
  ctx.on('peer/revoked', (record: PeerRecord) => { revoked.push(record); order.push('peer/revoked') })
  const { response: live, done } = await openStream(host, handler, key)
  const outstanding = (await host.subscribe({ proof: requestProof(key) })).streamToken
  // Whether the root hears of the closure is read from the mounted authority at the call, as every governance read is.
  authority.governed = true

  const closed = await host.revokePeer(initiator.instanceId)
  expect(closed).toMatchObject({ instanceId: initiator.instanceId, status: 'revoked', link: { linkId, state: 'closed', closedBy: self.instanceId } })
  expect((await readPeerStore(root))[0]).toEqual(closed)
  expect(await readPeerSessions(root)).toEqual([])
  expect(order).toEqual(['sessions dropped over a revoked record with a closed link', 'peer/revoked'])
  expect(revoked).toEqual([closed])
  expect(authority.commands).toEqual([{ type: 'peer.close', linkId, reason: 'revoked by the accepting endpoint' }])
  // The revoked peer's live stream ends and its outstanding token no longer redeems.
  await done
  expect(live.ended).toBe(true)
  const refused = streamResponse()
  await handler({ method: 'GET', url: `/api/peer/events?token=${encodeURIComponent(outstanding)}` }, refused.res)
  expect(refused.status).toBe(403)
  // Every later use of the revoked peer is refused, and a closed link never closes twice.
  await expect(host.sessions({ proof: requestProof(key) })).rejects.toThrowError(/HELLO_REJECTED/)
  await expect(host.revokePeer(initiator.instanceId)).rejects.toThrowError(/PEER_LINK_CLOSED/)

  // A root that refuses or cannot be reached changes nothing: the local close is already durable.
  authority.commandFails = true
  const second = newPeerLinkId()
  await linkHandshake(host, { key, linkId: second })
  await expect(host.revokePeer(initiator.instanceId)).resolves.toMatchObject({ status: 'revoked', link: { linkId: second } })
  expect(authority.commands).toHaveLength(2)
  // Without a registered network the closure stays local and nothing is submitted.
  authority.governed = false
  const third = newPeerLinkId()
  await linkHandshake(host, { key, linkId: third })
  await host.revokePeer(initiator.instanceId)
  expect(authority.commands).toHaveLength(2)
})

it('closes locally under an authority that only projects, submitting nothing', async () => {
  const root = await home()
  const authority: ScriptedAuthority = {
    governed: true,
    self: (await ensureInstanceIdentity(root)).instanceId,
    consume: async <T>(_token: unknown, _request: unknown, run: () => Promise<T>): Promise<T> => await run(),
  }
  const { peerHost: host } = await mount(root, { authority })
  await linkHandshake(host)
  await expect(host.revokePeer(initiator.instanceId)).resolves.toMatchObject({ status: 'revoked', link: { state: 'closed' } })
})

it('closeLink closes the local copy of a link a root decision closed and answers an unknown id with undefined', async () => {
  const root = await home()
  const { ctx, handler, host } = await mountStreamed(root)
  const key = identityKey()
  const linkId = newPeerLinkId()
  await linkHandshake(host, { key, linkId })
  await seedHeldSession(root)
  const revoked: PeerRecord[] = []
  ctx.on('peer/revoked', (record: PeerRecord) => { revoked.push(record) })
  // Two streams of one peer share its registration, and one of them leaving ends only itself.
  const first = await openStream(host, handler, key)
  const second = await openStream(host, handler, key)
  const outstanding = (await host.subscribe({ proof: requestProof(key) })).streamToken
  first.response.close()
  await first.done
  expect(first.response.ended).toBe(true)
  expect(second.response.ended).toBe(false)

  expect(await host.closeLink(newPeerLinkId())).toBeUndefined()
  expect(revoked).toEqual([])
  const closed = await host.closeLink(linkId)
  expect(closed).toMatchObject({ instanceId: initiator.instanceId, status: 'revoked', link: { linkId, state: 'closed' } })
  // This home learned of the closure and did not make it, so the stored link names no closing endpoint.
  expect(closed!.link).not.toHaveProperty('closedBy')
  expect((await readPeerStore(root))[0]).toEqual(closed)
  expect(await readPeerSessions(root)).toEqual([])
  expect(revoked).toEqual([closed])
  await second.done
  expect(second.response.ended).toBe(true)
  const refused = streamResponse()
  await handler({ method: 'GET', url: `/api/peer/events?token=${encodeURIComponent(outstanding)}` }, refused.res)
  expect(refused.status).toBe(403)
  // A link already closed is answered as stored, without a second teardown.
  expect(await host.closeLink(linkId)).toEqual(closed)
  expect(revoked).toHaveLength(1)
})

it('removePeer refuses a peer whose link is open and still deletes the tombstone of a revoked one', async () => {
  const linked = await home()
  const { peerHost: linkedHost } = await mount(linked)
  const key = identityKey()
  await linkHandshake(linkedHost, { key })
  await expect(linkedHost.removePeer(initiator.instanceId)).rejects.toThrowError(/PEER_LINK_OPEN/)
  await expect(linkedHost.remove({ instanceId: initiator.instanceId })).rejects.toThrowError(/PEER_LINK_OPEN/)
  expect((await readPeerStore(linked))[0]!.status).toBe('active')
  // A closed link cannot come back through a deleted record, so the revoked peer's tombstone is deletable.
  await linkedHost.revokePeer(initiator.instanceId)
  await expect(linkedHost.removePeer(initiator.instanceId)).resolves.toMatchObject({ status: 'revoked' })
  expect(await readPeerStore(linked)).toEqual([])
})

it('revokeStoredPeer closes the store without a service and keeps the tombstone', async () => {
  const root = await home()
  const self = await ensureInstanceIdentity(root)
  const { peerHost: host } = await mount(root)
  const key = identityKey()
  const linkId = newPeerLinkId()
  await linkHandshake(host, { key, linkId })
  const closed = await revokeStoredPeer(root, initiator.instanceId, new Date('2026-12-18T10:00:00.000Z'))
  expect(closed).toMatchObject({
    status: 'revoked', link: { linkId, state: 'closed', closedBy: self.instanceId, closedAt: '2026-12-18T10:00:00.000Z' },
  })
  expect((await readPeerStore(root))[0]).toEqual(closed)
  await expect(revokeStoredPeer(root, initiator.instanceId, new Date())).rejects.toThrowError(/PEER_LINK_CLOSED/)
  await expect(revokeStoredPeer(root, peerInstanceId(randomUUID()), new Date())).rejects.toThrowError(/RECORD_NOT_FOUND/)
  // A host serving the store afterwards keeps the closed link id refused.
  await expect(linkHandshake(host, { key, linkId })).rejects.toThrowError(/PEER_LINK_CLOSED/)
})

it('revokes through the owner admin surface, validating its target and keeping unlinked peers on removal', async () => {
  const root = await home()
  const { peerHost: host } = await mount(root)
  const key = identityKey()
  await linkHandshake(host, { key })
  await expect(host.revoke('nope' as never)).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.revoke({ instanceId: 'nope' })).rejects.toThrowError(/INVALID_PAYLOAD/)
  await expect(host.revoke({ instanceId: peerInstanceId(randomUUID()) })).rejects.toThrowError(/RECORD_NOT_FOUND/)
  const closed = await host.revoke({ instanceId: initiator.instanceId })
  expect(closed).toMatchObject({ instanceId: initiator.instanceId, status: 'revoked', link: { state: 'closed' } })
  expect((await readPeerStore(root))[0]).toEqual(closed)
  await expect(host.revoke({ instanceId: initiator.instanceId })).rejects.toThrowError(/PEER_LINK_CLOSED/)

  // A peer paired without a link holds nothing to close: the owner removes it instead.
  const legacy = await home()
  const { peerHost: legacyHost } = await mount(legacy)
  await handshake(legacyHost)
  await expect(legacyHost.revoke({ instanceId: initiator.instanceId })).rejects.toThrowError(/PEER_LINK_REQUIRED/)
  expect((await readPeerStore(legacy))[0]!.status).toBe('active')
})
