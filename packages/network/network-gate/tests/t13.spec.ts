/**
 * T13: one disabled business action, asked of a governed node through every entrance that reaches it — an outbound
 * request of its own code, a Web RPC, a direct Remote call, and an SSH forward — is refused at the point that makes
 * the decision, and nothing of it reaches a target. An authentication capability nothing can rescue, and a topology
 * reader reads the network and nothing else.
 */
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as Gateway from '@deepseek-ai/dsh-api-gateway'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import { outboundPolicy, policyFetch, runWithOutboundScope } from '@deepseek-ai/dsh-http-proxy'
import type {} from '@deepseek-ai/dsh-network-authority'
import * as PeerHost from '@deepseek-ai/dsh-peer-host'
import type { NetworkRejection } from '@deepseek-ai/dsh-network-governance'
import * as Typert from '@deepseek-ai/dsh-typert-registry'
import { grant } from '../../network-governance/tests/harness.ts'
import {
  admit, boot, cleanup, commit, controlBinding, nodeHome, rooted, type Rig, type WireBody,
} from '../../network-authority/tests/harness.ts'
import { failed, inputOf, refuse, reply, scriptedRoot, type ScriptedRoot } from '../../network-authority/tests/support/scripted-root.ts'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as Gate from '../src/index.ts'
import FakeAuthentication from './support/authentication.ts'

/** A governed node composed through the real Loader: the authority, the serving stack, the peer host, and the gate. */
interface Node {
  readonly ctx: Context
  readonly home: string
  readonly origin: string
}

/** One answer as the connection bridge wrote it: the HTTP status and the result envelope, when one came. */
interface Answer {
  readonly status: number
  readonly result?: WireBody['result']
}

/** Scripted control channels, stopped with the suite. */
const channels: ScriptedRoot[] = []

/** The observable target: a loopback server recording every request that reaches it. */
const landed: string[] = []
let target: Server
let targetOrigin = ''

beforeAll(async () => {
  target = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      landed.push(`${request.method ?? ''} ${request.url ?? ''}`)
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('landed')
    })
  })
  await new Promise<void>((resolve) => { target.listen(0, '127.0.0.1', () => { resolve() }) })
  targetOrigin = `http://127.0.0.1:${String((target.address() as AddressInfo).port)}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => { target.close(() => { resolve() }) })
})

afterEach(async () => {
  await Promise.all(channels.splice(0).map(channel => channel.stop()))
  await cleanup()
})

/**
 * A control channel that stands in front of the real root authority: it enrols the node without a Grant, serves the
 * decisions it is given, answers every authorization ask with what the root authority itself decides, and commits
 * nothing a node submits.
 */
async function liveRoot(rig: Rig, decisions: readonly unknown[]): Promise<ScriptedRoot> {
  const channel = await scriptedRoot((call) => {
    const after = (inputOf(call).afterRevision as number | undefined) ?? 0
    const later = decisions.filter(record => (record as { decision: { revision: number } }).decision.revision > after)
    const reached = (later.at(-1) as { decision: { revision: number } } | undefined)?.decision.revision ?? after
    switch (call.path) {
      case 'network/apply':
        refuse(call, 403)
        return 'hold'
      case 'network/control-enroll':
        call.response.writeHead(200, { 'content-type': 'application/json' })
        call.response.end('{}')
        return 'hold'
      case 'network/authorize':
        void rig.ctx.networkAuthority.authorizeOverLink(inputOf(call) as never).then((answer) => {
          if (isRefusal(answer)) {
            reply(call, failed('network-failed', `network: ${answer.rejection.reason} (${answer.rejection.detail})`, { ...answer.rejection }))
          } else {
            reply(call, answer)
          }
        })
        return 'hold'
      default:
        reply(call, call.path === 'network/changes'
          ? { networkId: rig.networkId, asOfRevision: reached, throughRevision: reached, decisions: later }
          : { ok: true, throughRevision: after })
        return 'hold'
    }
  })
  channels.push(channel)
  return channel
}

/** Whether the root authority answered a node's ask with a typed refusal. */
function isRefusal(answer: unknown): answer is { ok: false; rejection: NetworkRejection } {
  return typeof answer === 'object' && answer !== null && (answer as { ok?: unknown }).ok === false
}

/** Boot the home of one admitted child as a node of the rig with the whole stack a product start mounts. */
async function composeNode(rig: Rig, admitted: Awaited<ReturnType<typeof admit>>, channel: ScriptedRoot): Promise<Node> {
  const home = await nodeHome(admitted.child)
  const ctx = await boot(home, {
    authority: { syncIntervalMs: 0 },
    extra: {
      rows: [
        '- { id: authentication, name: fake-authentication }',
        '- { id: webserver, name: webserver, inject: [authentication], config: { host: 127.0.0.1, port: 0 } }',
        '- { id: typert, name: typert }',
        '- { id: gateway, name: gateway }',
        '- { id: connection, name: connection }',
        `- { id: peer-host, name: peer-host, config: { dshHome: ${JSON.stringify(home)} } }`,
        `- { id: network-gate, name: network-gate, config: { dshHome: ${JSON.stringify(home)} } }`,
      ],
      modules: {
        'fake-authentication': FakeAuthentication, webserver: WebServer, typert: Typert, gateway: Gateway, connection: Connection,
        'peer-host': PeerHost, 'network-gate': Gate,
      },
    },
  })
  await ctx.networkAuthority.bindNode(controlBinding(rig, admitted.child, admitted.decision, { controlOrigin: channel.origin }))
  await ctx.networkAuthority.sync()
  return { ctx, home, origin: `http://127.0.0.1:${String(ctx.webServer.port)}` }
}

/** One Connection RPC over HTTP as a Web page, a peer, or a coordinator forwards it, with the headers it carries. */
async function call(
  origin: string, token: string, method: string, args: unknown, headers: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }),
  })
  const text = await response.text()
  let body: WireBody = {}
  try {
    body = JSON.parse(text) as WireBody
  } catch {
    // A refused request answers with a plain word, not a result envelope.
  }
  return { status: response.status, ...(body.result === undefined ? {} : { result: body.result }) }
}

/** How an answer refused the call: the status, or the code of a failed result. */
function refusalOf(answer: Answer): string {
  return answer.result?.error === undefined ? `status:${String(answer.status)}` : `error:${String(answer.result.error.code)}`
}

/** The surface request a forwarded business call carries. */
function surfaceArgs(): Record<string, unknown> {
  return { request: { proof: { instanceId: randomUUID(), timestamp: Date.now(), nonce: 'n'.repeat(22), signature: 'AAAA' },
    surface: { delegate: true, message: true, list: true, artifacts: true } } }
}

describe('a governed node asked for a business action it holds no rule for', () => {
  it('T13: refuses it at every entrance, leaves no target-side side effect, and follows the root once it allows', async () => {
    const rig = await rooted()
    const admitted = await admit(rig)
    const channel = await liveRoot(rig, [admitted.decision])
    const node = await composeNode(rig, admitted, channel)
    const { ctx } = node
    const self = admitted.child.nodeId
    const business = new URL('https://business.example/orders')
    landed.length = 0

    // The outbound request of this node's own code — what a tool, a handler, or a child process asks for — is denied
    // by the policy before a connection is made, and nothing reaches an observable target.
    const decide = async (): Promise<unknown> => await outboundPolicy()!.decide({ kind: 'http', url: business, method: 'GET' })
    expect(await decide()).toMatchObject({ kind: 'deny', reason: 'DENIED' })
    await expect(policyFetch(business.href)).rejects.toMatchObject({ name: 'TypeError', cause: { name: 'OutboundDeniedError', reason: 'DENIED' } })
    const forward = { forward: { instanceId: self, action: 'GET /orders' } }
    await expect(runWithOutboundScope(forward, () => policyFetch(`${targetOrigin}/orders`)))
      .rejects.toMatchObject({ cause: { name: 'OutboundDeniedError', reason: 'DENIED' } })
    expect(landed).toEqual([])

    // A Web RPC and a direct Remote call share this wire: the gateway judges the caller before any method runs.
    // A topology reader reads the network and nothing else: no session, no command, though the network allows the node.
    const rule = await commit(rig, grant(self, { actions: ['rest.call'], targets: [{ kind: 'endpoint', id: business.origin }] }))
    await ctx.networkAuthority.sync()
    expect(await decide()).toMatchObject({ kind: 'allow' })
    expect((await call(node.origin, 'owner', 'network/status', {})).result?.ok).toBe(true)
    // The reader reaches the network's reads, but nothing it reads or signs goes through without a node's own
    // signature, and it never reaches a peer's sessions.
    const forged = { viewerId: self, timestamp: 1, nonce: 'n', signature: 'AAAA' }
    const topology = await call(node.origin, 'reader', 'network/topology', { proof: forged })
    expect([topology.status, topology.result?.ok]).toEqual([200, false])
    expect(refusalOf(await call(node.origin, 'reader', 'peer/sessions', { request: {} }))).toBe('status:403')
    const command = await call(node.origin, 'reader', 'network/apply', { input: { envelope: { command: { v: 2 }, proof: { signature: 'AAAA' } } } })
    expect(command.result?.value).toMatchObject({ ok: false })
    expect(String((command.result?.value as { rejection?: { reason?: string } }).rejection?.reason)).toMatch(/^[A-Z_]+$/u)
    expect(await ctx.peerHost.list()).toEqual({ peers: [] })
    expect((await rig.status()).revision).toBe(rule.decision.revision)
    expect(landed).toEqual([])

    // An SSH forward of a business endpoint: the coordinator's Grant carries no permit, so the gateway refuses the
    // call before the method, and the refusal names the missing permit.
    const noPermit = 'typert gateway: peer/surface: a forwarded business call carries no network permit'
    const bare = await call(node.origin, 'coordinator', 'peer/surface', surfaceArgs())
    expect(bare.result?.error).toMatchObject({ code: 'internal', message: noPermit })
    expect(await ctx.peerHost.list()).toEqual({ peers: [] })

    // The root signs a permit for exactly that call: the reviewer spends it on that invocation, which then reaches
    // the peer host and stops there for the caller's own reasons. The spent permit admits nothing again.
    await commit(rig, grant(rig.root.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: self }] }))
    await ctx.networkAuthority.sync()
    const permitted = await rig.ctx.networkAuthority.authorize({
      actorId: rig.root.nodeId, action: 'rest.call', targets: [{ kind: 'node', id: self }], approvals: [],
      resource: { via: 'ssh-forward', instanceId: self, action: 'POST /api/peer/surface' },
    }, { executorId: self })
    if (permitted.kind !== 'permit') throw new Error(permitted.rejection.detail)
    const header = { 'x-dsh-network-permit': JSON.stringify(permitted.permit) }
    const admittedCall = await call(node.origin, 'coordinator', 'peer/surface', surfaceArgs(), header)
    expect(JSON.stringify(admittedCall.result?.error)).not.toContain('network permit')
    expect(await ctx.peerHost.list()).toEqual({ peers: [] })
    const replayed = await call(node.origin, 'coordinator', 'peer/surface', surfaceArgs(), header)
    expect(replayed.result?.error?.code).toBe('internal')
    expect(replayed.result?.error?.message ?? '').toMatch(/^typert gateway: peer\/surface: [A-Z_]+: /u)
    expect(replayed.result?.error?.message).not.toBe(admittedCall.result?.error?.message)

    // A forward this node itself makes goes the whole way: once a rule covers the call, its policy admits the request
    // and carries the permit it obtained, and the receiving side judges that permit for itself — one the root signed
    // for another call is refused there, whatever the sending side allowed.
    await commit(rig, grant(self, { actions: ['rest.call'], targets: [{ kind: 'endpoint', id: node.origin }, { kind: 'node', id: self }] }))
    await ctx.networkAuthority.sync()
    const forwardCall = async (action: string): Promise<string> => {
      const response = await runWithOutboundScope({ forward: { instanceId: self, action } }, () => policyFetch(`${node.origin}/api/peer/surface`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer coordinator' },
        body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'peer/surface', payload: { args: surfaceArgs() } }),
      }))
      return await response.text()
    }
    expect(await forwardCall('POST /api/peer/sessions')).toContain('typert gateway: peer/surface: ')
    expect(await forwardCall('POST /api/peer/surface')).not.toContain('typert gateway: peer/surface: ')
    expect(await ctx.peerHost.list()).toEqual({ peers: [] })
    expect(landed).toEqual([])
  })
})
