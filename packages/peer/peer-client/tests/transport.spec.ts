/** Stored-transport dialing: direct routes, loopback validation, and SSH forwards. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent as HttpsAgent } from 'node:https'
import type { DetailedPeerCertificate } from 'node:tls'
import { createHash, randomBytes } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { PeerTarget } from '@deepseek-ai/dsh-peer-protocol'
import { pinnedFetchFor, pinnedIdentityChecker, remoteHostIdOf, verifyTlsFingerprint, withPeerOrigin, withPeerTransport, withRemoteHost } from '../src/transport.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** One seeded record value, or a thunk that needs its registry home before it can be written. */
type RecordSeed = ((home: string) => Promise<unknown>) | Record<string, unknown>

/** One remote-hosts registry home carrying the named records, or record thunks seeded with it. */
async function registryHost(seeds: RecordSeed[]): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'peer-transport-'))
  roots.push(home)
  const resolved: unknown[] = []
  for (const seed of seeds) {
    resolved.push(typeof seed === 'function' ? await seed(home) : seed)
  }
  await writeFile(join(home, 'remote-hosts.json'), JSON.stringify({ version: 1, hosts: resolved }))
  return home
}

interface FakeConnection {
  forward(host: string, port: number): Promise<{ port: number; close(): Promise<void> }>
  dispose(): Promise<void>
}

/** A context whose optional SSH provider records dials and serves local forwards. */
function sshContext(
  connections: FakeConnection[],
  options: { failOpen?: boolean } = {},
): Context {
  const ctx = new Context()
  const provider = {
    open: async () => {
      const connection: FakeConnection = {
        forward: async () => {
          const port = 44_000 + connections.length
          return { port, close: async () => { forwarded.push(port) } }
        },
        dispose: async () => { disposed += 1 },
      }
      connections.push(connection)
      return connection
    },
  }
  if (options.failOpen !== true) ctx.provide('remoteHostSsh', provider)
  return ctx
}

const forwarded: number[] = []
let disposed = 0

/** One valid SHA-256 fingerprint for registry records. */
const fingerprint = (): string => `SHA256:${randomBytes(32).toString('base64').replace(/=+$/, '')}`

/** One key-auth record whose private key file exists in the test home.
 * @param home - registry home the key file is written into.
 */
async function keyRecord(home: string): Promise<unknown> {
  const keyPath = join(home, 'id_ed25519')
  await writeFile(keyPath, '-----BEGIN PRIVATE KEY-----\nprobe\n-----END PRIVATE KEY-----\n')
  return {
    id: '45454545-4545-4455-8455-454545454545', name: 'keybox', host: 'keybox.invalid', port: 22, username: 'runner',
    fingerprint: fingerprint(), platform: 'linux', architecture: 'x64',
    authentication: { kind: 'key', keyPath }, reverseMappings: [],
  }
}

it('dials direct routes without touching the SSH provider', async () => {
  const origins: string[] = []
  const value = await withPeerOrigin(sshContext([]), '/tmp', { kind: 'direct' }, 'https://build.example.org:8443',
    async (origin) => { origins.push(origin); return 'ok' })
  expect(value).toBe('ok')
  expect(origins).toEqual(['https://build.example.org:8443'])
})

it('forwards an ssh route through the recorded host and closes the tunnel afterwards', async () => {
  forwarded.length = 0
  disposed = 0
  const connections: FakeConnection[] = []
  const home = await registryHost([keyRecord])
  const origins: string[] = []
  const value = await withPeerOrigin(sshContext(connections), home, { kind: 'ssh', host: 'keybox' },
    'http://127.0.0.1:8080', async (origin) => { origins.push(origin); return 42 })
  expect(value).toBe(42)
  expect(origins).toHaveLength(1)
  const port = new URL(origins[0]!).port
  expect(origins[0]).toBe(`http://127.0.0.1:${port}`)
  expect(connections).toHaveLength(1)
  expect(forwarded).toEqual([Number(port)])
  expect(disposed).toBe(1)
})

/** Identity of the remote-hosts record a coordinator-session target names. */
const REMOTE_HOST = '84fbdabb-7814-4d13-a19a-5afeb7b1eb50'

const coordinatorTarget: PeerTarget = {
  targetInstanceId: '3f2a8f9e-1111-4222-8333-444455556666',
  displayName: 'Build workstation',
  transport: { kind: 'remote-host', host: REMOTE_HOST },
  grantName: 'peer-x', grantId: 'g', status: 'active', addedAt: '2026-01-01T00:00:00.000Z',
}

/** A context whose remote-hosts coordinator reports the session origin, or none. */
function coordinatorContext(origin?: string | Error): Context {
  const ctx = new Context()
  ctx.provide('remoteHosts', {
    origin: async () => {
      if (origin instanceof Error) throw origin
      return origin ?? 'http://127.0.0.1:45678'
    },
  })
  return ctx
}

it('dials a remote-host target through the coordinator session of its record', async () => {
  const value = await withPeerTransport(coordinatorContext(), tmpdir(), coordinatorTarget, async origin => origin)
  expect(value).toBe('http://127.0.0.1:45678')
  expect(await withRemoteHost(coordinatorContext('http://127.0.0.1:1'), REMOTE_HOST, async origin => origin)).toBe('http://127.0.0.1:1')
  expect(remoteHostIdOf(REMOTE_HOST)).toBe(REMOTE_HOST)
})

it('reports a remote-host target as a transport failure without the coordinator or a connected session', async () => {
  await expect(withPeerTransport(new Context(), tmpdir(), coordinatorTarget, async () => 'x'))
    .rejects.toThrowError(/TRANSPORT_FAILED.*needs the remote-hosts service/)
  await expect(withPeerTransport(coordinatorContext(new Error('NOT_CONNECTED')), tmpdir(), coordinatorTarget, async () => 'x'))
    .rejects.toThrowError(/TRANSPORT_FAILED.*not connected/)
  await expect(withRemoteHost(coordinatorContext(), 'box', async () => 'x')).rejects.toThrowError(/CORRUPT_INSTANCE/)
  await expect(withRemoteHost(coordinatorContext(), 'not-an-id', async () => 'x')).rejects.toThrowError(/CORRUPT_INSTANCE/)
})

it('rejects a dialing target that records no origin', async () => {
  const originless = { ...coordinatorTarget, transport: { kind: 'direct' as const } }
  await expect(withPeerTransport(new Context(), tmpdir(), originless, async () => 'x')).rejects.toThrowError(/CORRUPT_INSTANCE/)
})

it('resolves one stored target through its recorded transport', async () => {
  const home = await registryHost([keyRecord])
  const target: PeerTarget = {
    targetInstanceId: '3f2a8f9e-1111-4222-8333-444455556666',
    displayName: 'Build workstation',
    endpoint: { origin: 'http://127.0.0.1:8080' },
    transport: { kind: 'ssh', host: 'keybox' },
    grantName: 'peer-x', grantId: 'g', status: 'active', addedAt: '2026-01-01T00:00:00.000Z',
  }
  const value = await withPeerTransport(sshContext([]), home, target, async origin => origin)
  expect(value).toContain('http://127.0.0.1:')
})

it('rejects ssh routes whose endpoint is not a loopback http origin, with or without the service', async () => {
  const home = await registryHost([keyRecord])
  await expect(withPeerOrigin(sshContext([]), home, { kind: 'ssh', host: 'keybox' }, 'https://build.example.org:8443', async () => 'x'))
    .rejects.toThrowError(/ssh targets require a loopback/)
  await expect(withPeerOrigin(sshContext([]), home, { kind: 'ssh', host: 'keybox' }, 'http://localhost:8080', async () => 'x'))
    .rejects.toThrowError(/ssh targets require a loopback/)
  await expect(withPeerOrigin(sshContext([], { failOpen: true }), home, { kind: 'ssh', host: 'keybox' }, 'http://127.0.0.1:8080', async () => 'x'))
    .rejects.toThrowError(/needs the remote-hosts-ssh service/)
})

it('names a missing remote-hosts record and maps host logins onto closed credentials', async () => {
  const home = await registryHost([])
  await expect(withPeerOrigin(sshContext([]), home, { kind: 'ssh', host: 'box' }, 'http://127.0.0.1:8080', async () => 'x'))
    .rejects.toThrowError(/no remote host named "box"/)
  const agentHome = await registryHost([{
    id: '44444444-4444-4444-8444-444444444444', name: 'box', host: 'box.invalid', port: 22, username: 'runner',
    fingerprint: fingerprint(), platform: 'linux', architecture: 'x64',
    authentication: { kind: 'agent', socket: '/run/agent.sock' }, reverseMappings: [],
  }])
  const connections: FakeConnection[] = []
  await expect(withPeerOrigin(sshContext(connections), agentHome, { kind: 'ssh', host: 'box' }, 'http://127.0.0.1:8080', async () => 'x'))
    .resolves.toBe('x')
  expect(connections).toHaveLength(1)
})

it('rejects stored logins it cannot express headlessly', async () => {
  const home = await registryHost([{
    id: '46464646-4646-4466-8466-464646464646', name: 'box', host: 'box.invalid', port: 22, username: 'runner',
    fingerprint: fingerprint(), platform: 'linux', architecture: 'x64',
    authentication: { kind: 'key', keyPath: '/nonexistent/key', passphraseRef: 'passphrase' }, reverseMappings: [],
  }])
  await expect(withPeerOrigin(sshContext([]), home, { kind: 'ssh', host: 'box' }, 'http://127.0.0.1:8080', async () => 'x'))
    .rejects.toThrowError(/UNSUPPORTED_CREDENTIALS/)
})

it('accepts https loopback endpoints for ssh forwards alongside plain http', async () => {
  const home = await registryHost([keyRecord])
  await expect(withPeerOrigin(sshContext([], { failOpen: true }), home, { kind: 'ssh', host: 'keybox' }, 'https://127.0.0.1:8443', async () => 'x'))
    .rejects.toThrowError(/needs the remote-hosts-ssh service/)
})

it('verifies pinned TLS fingerprints and builds rejecting identity checks', () => {
  const certificate = { raw: Buffer.from('presented-certificate') }
  const pin = createHash('sha256').update(certificate.raw).digest('base64')
  expect(verifyTlsFingerprint(pin, certificate)).toBe(true)
  expect(verifyTlsFingerprint('A'.repeat(43), certificate)).toBe(false)
  const checker = pinnedIdentityChecker(pin)
  expect(checker('host', certificate)).toBeUndefined()
  expect((checker('host', { raw: Buffer.from('other') }) as Error).message).toContain('PIN_MISMATCH')
})

it('pins fetches onto HTTPS and refuses pinned plain-HTTP origins', async () => {
  const plain = (async () => new Response('ok')) as typeof globalThis.fetch
  expect(pinnedFetchFor(undefined, 'http://127.0.0.1:8080', plain)).toBe(plain)
  expect(pinnedFetchFor(undefined, 'https://box.example.org:8443', plain)).toBe(plain)
  expect(() => { pinnedFetchFor('A'.repeat(43), 'http://127.0.0.1:8080', plain) })
    .toThrowError(/PIN_MISMATCH \(a pinned target must be reached over HTTPS\)/)
  const seen: Array<RequestInit | undefined> = []
  const capturing = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(init)
    return new Response('ok')
  })
  const raw = Buffer.from('presented-certificate')
  const certificate = { raw } as unknown as DetailedPeerCertificate
  const pin = createHash('sha256').update(raw).digest('base64')
  const target = 'https://box.example.org:8443'
  const pinned = pinnedFetchFor('A'.repeat(43), target, capturing)
  await pinned(`${target}/api/peer/result`, { method: 'POST' })
  // The pin is the HTTPS pool the call names: its handshake check refuses any other certificate.
  const agent = (seen[0] as { agent?: HttpsAgent } | undefined)?.agent
  expect(agent).toBeInstanceOf(HttpsAgent)
  expect(agent?.options.rejectUnauthorized).toBe(true)
  expect(agent?.options.checkServerIdentity?.('box.example.org', certificate)?.message).toContain('PIN_MISMATCH')
  const matching = pinnedFetchFor(pin, target, capturing)
  await matching(`${target}/api/peer/result`, { method: 'POST' })
  expect(((seen[1] as { agent?: HttpsAgent } | undefined)?.agent?.options.checkServerIdentity)?.('box.example.org', certificate)).toBeUndefined()
})

it('falls back to the process fetch when the caller passes no transport fetch', async () => {
  const landed = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('landed'))
  const wrapped = pinnedFetchFor(undefined, 'http://127.0.0.1:8080')
  expect(await (await wrapped('http://127.0.0.1:8080/nowhere')).text()).toBe('landed')
  expect(landed).toHaveBeenCalledWith('http://127.0.0.1:8080/nowhere', undefined)
  landed.mockRestore()
})
