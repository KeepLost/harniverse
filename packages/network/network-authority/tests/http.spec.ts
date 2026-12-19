/** The network Remote through the real gateway: the capability a Grant carries decides whether a caller reaches the authority at all. */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as Gateway from '@deepseek-ai/dsh-api-gateway'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Typert from '@deepseek-ai/dsh-typert-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanonicalValue, NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it } from 'vitest'
import { BIRTH_ACCOUNT, admissionHost, birth, grant, identity } from '../../network-governance/tests/harness.ts'
import { ensureIdentityKey } from '../src/keys.ts'
import { accepted, boot, cleanup, envelope, proofOf, rememberRoot, rest, storedTables, temporary, type BootOptions } from './harness.ts'
import FakeAuthentication from './support/fake-authentication.ts'

afterEach(cleanup)

/** The serving stack: a token authentication, the web server, the Typert registry, the gateway, and the connection. */
const SERVING: Pick<BootOptions, 'extra'> = {
  extra: {
    rows: [
      '- { id: authentication, name: fake-authentication }',
      '- { id: webserver, name: webserver, inject: [authentication], config: { host: 127.0.0.1, port: 0 } }',
      '- { id: typert, name: typert }',
      '- { id: gateway, name: gateway }',
      '- { id: connection, name: connection }',
    ],
    modules: {
      'fake-authentication': FakeAuthentication, webserver: WebServer, typert: Typert, gateway: Gateway, connection: Connection,
    },
  },
}

interface WireBody {
  readonly result?: {
    readonly ok?: boolean
    readonly value?: unknown
    readonly error?: { readonly code?: string; readonly details?: { readonly reason?: string } }
  }
}

/** One Connection RPC over HTTP, as a browser client or a peer instance sends it. */
async function call(
  origin: string, token: string | undefined, method: string, args: Record<string, unknown>,
): Promise<{ status: number; body: WireBody }> {
  const authorization = token === undefined ? {} : { authorization: `Bearer ${token}` }
  const response = await fetch(`${origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authorization },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }),
  })
  const text = await response.text()
  let body: WireBody = {}
  try {
    body = JSON.parse(text) as WireBody
  } catch {
    // A refused request answers with a plain word, not a result envelope.
  }
  return { status: response.status, body }
}

/** Boot the authority behind the serving stack over a fresh home. */
async function serving(
  authority: Record<string, unknown> = {},
): Promise<{ ctx: Awaited<ReturnType<typeof boot>>; origin: string; home: string }> {
  const home = await temporary('network-authority-http-')
  const ctx = await boot(home, { ...SERVING, authority })
  return { ctx, origin: `http://127.0.0.1:${String(ctx.webServer.port)}`, home }
}

describe('the network Remote behind the gateway', () => {
  it('lets only a Grant carrying harniverse.network reach it, and only an owner register a root', async () => {
    const { ctx, origin, home } = await serving({ hostAccountId: 'uid:1000' })
    expect((await call(origin, undefined, 'network/status', {})).status).toBe(401)
    expect((await call(origin, 'observer', 'network/status', {})).status).toBe(403)
    expect((await call(origin, 'network', 'network/create', { input: {} })).status).toBe(403)
    expect((await call(origin, 'owner', 'network/status', {})).body.result?.ok).toBe(true)
    const hosts = [{ hostAccountId: BIRTH_ACCOUNT, hostKey: admissionHost().publicKey }]
    const status = (await call(origin, 'owner', 'network/create', { input: { hosts } })).body.result?.value as { mode: string; rootId: string; networkId: string }
    expect(status.mode).toBe('normal')
    expect(await ctx.networkAuthority.status()).toMatchObject({ networkId: status.networkId })
    const key = await ensureIdentityKey(home)
    rememberRoot(status.networkId as never, status.rootId as never, key.publicKey)
    const root = {
      nodeId: brandString<NetworkNodeId>(status.rootId),
      publicKey: key.publicKey,
      privateKeyPem: readFileSync(join(home, 'peers', 'identity.pem'), 'utf8'),
    }
    const command = envelope(status.networkId as never, 0, root, birth(root.nodeId, identity()))
    const committed = await call(origin, 'network', 'network/apply', { input: { envelope: command } })
    expect(committed.status).toBe(200)
    // The wire answer carries the record the root committed beside the receipt.
    const record = ctx.networkAuthority.recordAt(1)
    if (record === undefined) throw new Error('revision one is not held')
    expect(committed.body.result?.value).toMatchObject({ ok: true, replayed: false, receipt: { revision: 1 }, record })
    expect((await call(origin, 'observer', 'network/apply', { input: { envelope: command } })).status).toBe(403)
    const malformed = await call(origin, 'network', 'network/apply', { input: { envelope: { command: { v: 2 }, proof: { signature: 'AAAA' } } } })
    expect(malformed.body.result?.value).toMatchObject({ ok: false, rejection: { reason: 'INVALID_COMMAND', retry: 'never' } })
    const forged = { viewerId: root.nodeId, timestamp: 1, nonce: 'n', signature: 'AAAA' }
    const lookup = await call(origin, 'network', 'network/operation', { input: { proof: forged, opId: command.command.opId } })
    expect(lookup.body.result?.value).toMatchObject({ ok: false, rejection: { reason: 'INVALID_PROOF' } })
  })

  it('carries the authority\'s typed failures onto the wire as network failures with their reason', async () => {
    const { origin } = await serving()
    const answer = await call(origin, 'owner', 'network/create', { input: {} })
    expect(answer.body.result?.ok).toBe(false)
    expect(answer.body.result?.error).toMatchObject({ code: 'network-failed', details: { reason: 'DENIED' } })
  })

  it('issues a node a permit only for itself and only over the exact parameters it signed, and a lease when it asks for one', async () => {
    const { ctx, origin, home } = await serving({ hostAccountId: 'uid:1000', offlineLeaseMaxMs: 10_000 })
    const hosts = [{ hostAccountId: BIRTH_ACCOUNT, hostKey: admissionHost().publicKey }]
    const status = (await call(origin, 'owner', 'network/create', { input: { hosts } })).body.result?.value as { rootId: string; networkId: string }
    const key = await ensureIdentityKey(home)
    rememberRoot(status.networkId as never, status.rootId as never, key.publicKey)
    const root = { nodeId: brandString<NetworkNodeId>(status.rootId), publicKey: key.publicKey, privateKeyPem: readFileSync(join(home, 'peers', 'identity.pem'), 'utf8') }
    const child = identity()
    const rule = { actions: ['rest.call' as const], targets: [{ kind: 'node' as const, id: child.nodeId }] }
    accepted(await ctx.networkAuthority.apply({ envelope: envelope(status.networkId as never, 0, root, birth(root.nodeId, child)) }))
    accepted(await ctx.networkAuthority.apply({ envelope: envelope(status.networkId as never, 1, root, grant(child.nodeId, rule)) }))
    /** Ask as the child, signing `params` exactly; the request carries what it names. */
    const ask = async (request: Record<string, unknown>, params: CanonicalValue) =>
      (await call(origin, 'network', 'network/authorize', { input: { ...request, proof: proofOf(child, 'network/authorize', params) } })).body.result?.value
    const input = rest(child)
    const own = { input, lease: false }
    expect(await ask(own, own)).toMatchObject({ kind: 'permit', permit: { actorId: child.nodeId, executorId: child.nodeId, action: 'rest.call' } })
    // An absent member is omitted from the proof exactly as from the request.
    expect(await ask({ input }, { input })).toMatchObject({ kind: 'permit', permit: { actorId: child.nodeId, executorId: child.nodeId } })
    // A proof over other parameters than the request carries is no proof, whoever signed it.
    expect(await ask(own, { input })).toMatchObject({ ok: false, rejection: { reason: 'INVALID_PROOF' } })
    expect(await ask(own, { input: rest(child, '/orders/2'), lease: false })).toMatchObject({ ok: false, rejection: { reason: 'INVALID_PROOF' } })
    expect(await ask({ input, lease: true }, own)).toMatchObject({ ok: false, rejection: { reason: 'INVALID_PROOF' } })
    // A node asks only for itself; the executor it names is the root's to judge.
    expect(await ask({ input: rest(root), lease: false }, { input: rest(root), lease: false })).toMatchObject({ ok: false, rejection: { reason: 'INVALID_PROOF' } })
    const named = { input, executorId: root.nodeId, lease: false }
    expect(await ask(named, named)).toMatchObject({ kind: 'permit', permit: { actorId: child.nodeId, executorId: root.nodeId } })
    // A lease is asked the same way and answered with the local refusals.
    const leased = { input, lease: true }
    const lease = await ask(leased, leased)
    expect(lease).toMatchObject({ kind: 'lease', lease: { holder: child.nodeId, executorId: child.nodeId } })
    const refused = { input: { ...input, action: 'file.export' }, lease: true }
    expect(await ask(refused, refused)).toMatchObject({ kind: 'rejected', rejection: { reason: 'DENIED' } })
    const malformed = { input: { ...input, extra: 1 }, lease: false }
    expect(await ask(malformed, malformed)).toMatchObject({ ok: false, rejection: { reason: 'INVALID_COMMAND' } })
    expect((await call(origin, 'observer', 'network/authorize', { input: own })).status).toBe(403)
    // The ledger was written as a local request writes it.
    const tables = await storedTables(home)
    expect(Object.keys(tables.permits ?? {})).toHaveLength(3)
    expect((lease as { lease: { leaseId: string } }).lease.leaseId in (tables.leases ?? {})).toBe(true)
  })
})
