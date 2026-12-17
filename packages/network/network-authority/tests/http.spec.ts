/** The network Remote through the real gateway: the capability a Grant carries decides whether a caller reaches the authority at all. */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as Gateway from '@deepseek-ai/dsh-api-gateway'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Typert from '@deepseek-ai/dsh-typert-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it } from 'vitest'
import { BIRTH_ACCOUNT, admissionHost, birth, identity } from '../../network-governance/tests/harness.ts'
import { ensureIdentityKey } from '../src/keys.ts'
import { boot, cleanup, envelope, rememberRoot, temporary, type BootOptions } from './harness.ts'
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
    expect(committed.body.result?.value).toMatchObject({ ok: true, replayed: false, receipt: { revision: 1 } })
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
})
