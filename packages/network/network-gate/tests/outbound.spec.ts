/** The outbound policy of a governed home: what is local or the owner's passes, and everything else needs the root's token. */
import { outboundPolicy, type OutboundDecision, type OutboundPolicy, type OutboundRequest, type OutboundScope } from '@deepseek-ai/dsh-http-proxy'
import type {} from '@deepseek-ai/dsh-network-authority'
import { resourceDigestOf, NetworkError, type NetworkPermit } from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it } from 'vitest'
import { HELD_LEASE, refused, SELF, ScriptedAuthority, STRANGER } from './support/authority.ts'
import { cleanup, mountGate } from './support/gate.ts'

afterEach(cleanup)

const PERMIT = { permitId: 'permit-1' } as unknown as NetworkPermit
const ORIGIN_DENIED: OutboundDecision = { kind: 'deny', reason: 'DENIED', detail: 'a run on behalf of a remote instance has no egress of its own' }
const CONTROL = 'https://root.example'

/** The policy the mounted gate set. */
function policy(): OutboundPolicy {
  const active = outboundPolicy()
  if (active === undefined) throw new Error('the gate set no outbound policy')
  return active
}

/** One HTTP request as a transport asks about it. */
function http(url: string, method = 'GET', scope?: OutboundScope): OutboundRequest {
  return { kind: 'http', url: new URL(url), method, ...(scope === undefined ? {} : { scope }) }
}

/** One dial as the egress relay asks about it. */
function dial(host: string, port: number, scope?: OutboundScope): OutboundRequest {
  return { kind: 'dial', host, port, ...(scope === undefined ? {} : { scope }) }
}

describe('the outbound policy', () => {
  it('lets a home bound to no network send everything untouched', async () => {
    const authority = new ScriptedAuthority()
    authority.governed = false
    await mountGate({ authority })
    const forward = { forward: { instanceId: STRANGER, action: 'POST /api/goals/list' } }
    const origin = { origin: { instanceId: STRANGER } }
    for (const request of [http('https://orders.example/v1'), http('https://orders.example/v1', 'POST', forward), http('https://orders.example/v1', 'GET', origin), dial('db.example', 5432)]) {
      await expect(policy().decide(request)).resolves.toEqual({ kind: 'allow' })
    }
    expect(authority.asked).toEqual([])
  })

  it('denies the egress of a run that executes on behalf of a remote instance, loopback and the root included', async () => {
    const authority = new ScriptedAuthority()
    authority.isRoot = true
    await mountGate({ authority })
    const origin = { origin: { instanceId: STRANGER } }
    for (const request of [http('https://orders.example/v1', 'GET', origin), http('http://127.0.0.1:8080/v1', 'GET', origin), dial('127.0.0.1', 5432, origin)]) {
      await expect(policy().decide(request)).resolves.toEqual(ORIGIN_DENIED)
    }
    expect(authority.asked).toEqual([])
  })

  it('lets the root send its own egress, which the local execution policy decides', async () => {
    const authority = new ScriptedAuthority()
    authority.isRoot = true
    await mountGate({ authority })
    await expect(policy().decide(http('https://orders.example/v1', 'POST'))).resolves.toEqual({ kind: 'allow' })
    expect(authority.asked).toEqual([])
  })

  it('still asks for the root token when the root forwards a call, since the forwarded instance executes it', async () => {
    const authority = new ScriptedAuthority()
    authority.isRoot = true
    await mountGate({ authority })
    const forward = { forward: { instanceId: STRANGER, action: 'POST /api/goals/list' } }
    await expect(policy().decide(http('http://127.0.0.1:2222/api/goals/list', 'POST', forward)))
      .resolves.toEqual({ kind: 'deny', reason: 'DENIED', detail: 'no rule allows this action' })
    expect(authority.asked).toEqual([{
      input: {
        actorId: SELF, action: 'rest.call',
        targets: [{ kind: 'endpoint', id: 'http://127.0.0.1:2222', method: 'POST', path: '/api/goals/list' }, { kind: 'node', id: STRANGER }],
        resource: { via: 'ssh-forward', instanceId: STRANGER, action: 'POST /api/goals/list' }, approvals: [],
      },
      executorId: STRANGER,
    }])
  })

  it.each(['127.0.0.1', '127.1.2.3', '127.255.0.9', 'localhost', '[::1]'])('lets a node send to loopback %s, which is this host', async (host) => {
    const authority = new ScriptedAuthority()
    await mountGate({ authority })
    await expect(policy().decide(http(`http://${host}:8080/v1`, 'POST'))).resolves.toEqual({ kind: 'allow' })
    expect(authority.asked).toEqual([])
  })

  it.each(['127.0.0.1', '127.9.9.9', 'localhost', '::1', '[::1]'])('lets a node dial loopback %s', async (host) => {
    const authority = new ScriptedAuthority()
    await mountGate({ authority })
    await expect(policy().decide(dial(host, 5432))).resolves.toEqual({ kind: 'allow' })
    expect(authority.asked).toEqual([])
  })

  it('asks for a permit for a node egress to another host and spends it in the same call', async () => {
    const { authority } = await mountGate()
    authority.authorization = { kind: 'permit', permit: PERMIT }
    const resource = { via: 'http', origin: 'https://orders.example', method: 'POST', path: '/api/v1' }
    await expect(policy().decide(http('HTTPS://Orders.Example:443/api/v1?x=1#f', 'post'))).resolves.toEqual({ kind: 'allow' })
    expect(authority.asked).toEqual([{
      input: {
        actorId: SELF, action: 'rest.call', targets: [{ kind: 'endpoint', id: 'https://orders.example', method: 'POST', path: '/api/v1' }],
        resource, approvals: [],
      },
      executorId: SELF,
    }])
    expect(authority.consumed).toEqual([{ token: PERMIT, expected: { executorId: SELF, actorId: SELF, action: 'rest.call', resourceDigest: resourceDigestOf(resource) }, ran: true }])
  })

  it('lets a business call to a registered endpoint of the network ride free, and asks for every other call as before', async () => {
    const { authority } = await mountGate()
    const broker = { endpointId: 'https://broker.example', ownerId: STRANGER, registeredRevision: 1 }
    authority.projection = { endpoints: [broker] }
    // The enrollment, the queue and transfer services, and the chunk route consume the permit the caller carries.
    for (const route of ['/network/network-enroll', '/api/networkQueue/publish', '/api/networkTransfer/prepare', '/network/transfer/t-1/chunk?offset=0']) {
      await expect(policy().decide(http(`https://broker.example${route}`, 'POST'))).resolves.toEqual({ kind: 'allow' })
    }
    expect(authority.asked).toEqual([])
    // Any other route of that endpoint, a business route to an endpoint the network did not register, a released
    // endpoint, and a forward of a business route are each still a `rest.call`.
    authority.authorization = { kind: 'permit', permit: PERMIT }
    const forward = { forward: { instanceId: STRANGER, action: 'POST /api/networkQueue/publish' } }
    await expect(policy().decide(http('https://broker.example/api/v1/orders', 'POST'))).resolves.toEqual({ kind: 'allow' })
    await expect(policy().decide(http('https://stranger.example/api/networkQueue/publish', 'POST'))).resolves.toEqual({ kind: 'allow' })
    await expect(policy().decide(http('https://broker.example/api/networkQueue/publish', 'POST', forward)))
      .resolves.toEqual({ kind: 'allow', headers: { 'x-dsh-network-permit': JSON.stringify(PERMIT) } })
    authority.projection = { endpoints: [{ ...broker, releasedRevision: 2 }] }
    await expect(policy().decide(http('https://broker.example/api/networkQueue/publish', 'POST'))).resolves.toEqual({ kind: 'allow' })
    authority.projection = undefined
    await expect(policy().decide(http('https://broker.example/api/networkQueue/publish', 'POST'))).resolves.toEqual({ kind: 'allow' })
    expect(authority.asked.map(ask => ask.input.resource)).toEqual([
      { via: 'http', origin: 'https://broker.example', method: 'POST', path: '/api/v1/orders' },
      { via: 'http', origin: 'https://stranger.example', method: 'POST', path: '/api/networkQueue/publish' },
      { via: 'ssh-forward', instanceId: STRANGER, action: 'POST /api/networkQueue/publish' },
      { via: 'http', origin: 'https://broker.example', method: 'POST', path: '/api/networkQueue/publish' },
      { via: 'http', origin: 'https://broker.example', method: 'POST', path: '/api/networkQueue/publish' },
    ])
  })

  it.each([
    ['wss://socket.example:443/chat', 'https://socket.example'],
    ['ws://socket.example:8080/chat', 'http://socket.example:8080'],
  ])('names the socket upgrade %s by the HTTP origin it rides', async (url, id) => {
    const { authority } = await mountGate()
    authority.authorization = { kind: 'permit', permit: PERMIT }
    await expect(policy().decide(http(url, 'GET'))).resolves.toEqual({ kind: 'allow' })
    expect(authority.asked[0]?.input.targets).toEqual([{ kind: 'endpoint', id, method: 'GET', path: '/chat' }])
    expect(authority.asked[0]?.input.resource).toEqual({ via: 'http', origin: id, method: 'GET', path: '/chat' })
  })

  it('names the forwarded instance as the executor of a dial made for a forward', async () => {
    const { authority } = await mountGate()
    authority.authorization = { kind: 'permit', permit: PERMIT }
    const forward = { forward: { instanceId: STRANGER, action: 'tunnel' } }
    await expect(policy().decide(dial('db.example', 5432, forward)))
      .resolves.toEqual({ kind: 'allow', headers: { 'x-dsh-network-permit': JSON.stringify(PERMIT) } })
    expect(authority.asked).toEqual([{
      input: { actorId: SELF, action: 'rest.call', targets: [{ kind: 'endpoint', id: 'http://db.example:5432' }], resource: { via: 'dial', host: 'db.example', port: 5432 }, approvals: [] },
      executorId: STRANGER,
    }])
    expect(authority.consumed).toEqual([])
  })

  it('refuses a destination the network vocabulary cannot name', async () => {
    const { authority } = await mountGate()
    await expect(policy().decide(http('ftp://files.example/report'))).resolves.toEqual({ kind: 'deny', reason: 'INVALID_COMMAND', detail: 'an endpoint is a bare http or https origin' })
    expect(authority.asked).toEqual([])
  })

  it.each([
    [443, 'https://db.example'],
    [80, 'http://db.example'],
    [8443, 'http://db.example:8443'],
  ] as const)('asks for a permit for a node dial to port %i, naming the endpoint %s', async (port, id) => {
    const { authority } = await mountGate()
    authority.authorization = { kind: 'permit', permit: PERMIT }
    const resource = { via: 'dial', host: 'db.example', port }
    await expect(policy().decide(dial('db.example', port))).resolves.toEqual({ kind: 'allow' })
    expect(authority.asked).toEqual([{ input: { actorId: SELF, action: 'rest.call', targets: [{ kind: 'endpoint', id }], resource, approvals: [] }, executorId: SELF }])
    expect(authority.consumed).toEqual([{ token: PERMIT, expected: { executorId: SELF, actorId: SELF, action: 'rest.call', resourceDigest: resourceDigestOf(resource) }, ran: true }])
  })

  it('brackets an IPv6 dial host the way a URL writes it', async () => {
    const { authority } = await mountGate()
    authority.authorization = { kind: 'permit', permit: PERMIT }
    await policy().decide(dial('2001:db8::1', 443))
    expect(authority.asked[0]?.input.targets).toEqual([{ kind: 'endpoint', id: 'https://[2001:db8::1]' }])
  })

  it('answers a forward with the permit as a header and leaves the spending to the receiving instance', async () => {
    const { authority } = await mountGate()
    authority.authorization = { kind: 'permit', permit: PERMIT }
    const forward = { forward: { instanceId: STRANGER, action: 'POST /api/goals/list' } }
    await expect(policy().decide(http('http://127.0.0.1:2222/api/goals/list', 'POST', forward)))
      .resolves.toEqual({ kind: 'allow', headers: { 'x-dsh-network-permit': JSON.stringify(PERMIT) } })
    expect(authority.asked).toEqual([{
      input: {
        actorId: SELF, action: 'rest.call',
        targets: [{ kind: 'endpoint', id: 'http://127.0.0.1:2222', method: 'POST', path: '/api/goals/list' }, { kind: 'node', id: STRANGER }],
        resource: { via: 'ssh-forward', instanceId: STRANGER, action: 'POST /api/goals/list' }, approvals: [],
      },
      executorId: STRANGER,
    }])
    expect(authority.consumed).toEqual([])
  })

  it('lets a forward reach a runtime outside the network that a node registered as its endpoint, at that owner', async () => {
    const { authority } = await mountGate()
    authority.authorization = { kind: 'permit', permit: PERMIT }
    const runtime = '77777777-7777-4777-8777-777777777777'
    authority.projection = { endpoints: [{ endpointId: `instance:${runtime}`, ownerId: STRANGER, registeredRevision: 1 }] }
    const forward = { forward: { instanceId: runtime, action: 'POST /api/goals/list' } }
    await expect(policy().decide(http('http://127.0.0.1:2222/api/goals/list', 'POST', forward)))
      .resolves.toEqual({ kind: 'allow', headers: { 'x-dsh-network-permit': JSON.stringify(PERMIT) } })
    expect(authority.asked).toEqual([{
      input: {
        actorId: SELF, action: 'rest.call',
        targets: [{ kind: 'endpoint', id: 'http://127.0.0.1:2222', method: 'POST', path: '/api/goals/list' }, { kind: 'node', id: STRANGER }],
        resource: { via: 'ssh-forward', endpoint: `instance:${runtime}`, action: 'POST /api/goals/list' }, approvals: [],
      },
      executorId: STRANGER,
    }])
    // A dial made for the same forward executes at the same owner, and binds what it dials.
    await expect(policy().decide(dial('db.example', 5432, forward)))
      .resolves.toEqual({ kind: 'allow', headers: { 'x-dsh-network-permit': JSON.stringify(PERMIT) } })
    expect(authority.asked[1]).toEqual({
      input: { actorId: SELF, action: 'rest.call', targets: [{ kind: 'endpoint', id: 'http://db.example:5432' }], resource: { via: 'dial', host: 'db.example', port: 5432 }, approvals: [] },
      executorId: STRANGER,
    })
  })

  it('names no owner for a forward to a runtime whose endpoint was released, or that no projection names', async () => {
    const { authority } = await mountGate()
    const runtime = '77777777-7777-4777-8777-777777777777'
    authority.projection = { endpoints: [{ endpointId: `instance:${runtime}`, ownerId: STRANGER, registeredRevision: 1, releasedRevision: 2 }] }
    const forward = { forward: { instanceId: runtime, action: 'POST /api/goals/list' } }
    const request = http('http://127.0.0.1:2222/api/goals/list', 'POST', forward)
    await expect(policy().decide(request)).resolves.toEqual({ kind: 'deny', reason: 'DENIED', detail: 'no rule allows this action' })
    authority.projection = undefined
    await expect(policy().decide(request)).resolves.toEqual({ kind: 'deny', reason: 'DENIED', detail: 'no rule allows this action' })
    expect(authority.asked.map(ask => ask.input)).toEqual([request, request].map(() => ({
      actorId: SELF, action: 'rest.call', approvals: [],
      targets: [{ kind: 'endpoint', id: 'http://127.0.0.1:2222', method: 'POST', path: '/api/goals/list' }, { kind: 'node', id: runtime }],
      resource: { via: 'ssh-forward', instanceId: runtime, action: 'POST /api/goals/list' },
    })))
    expect(authority.asked.map(ask => ask.executorId)).toEqual([runtime, runtime])
  })

  it('names no node for a forward to a runtime without an instance id, which the root then refuses', async () => {
    const { authority } = await mountGate()
    await expect(policy().decide(http('http://127.0.0.1:2222/api/goals/list', 'POST', { forward: { instanceId: '', action: 'POST /api/goals/list' } })))
      .resolves.toEqual({ kind: 'deny', reason: 'DENIED', detail: 'no rule allows this action' })
    expect(authority.asked).toEqual([{
      input: {
        actorId: SELF, action: 'rest.call',
        targets: [{ kind: 'endpoint', id: 'http://127.0.0.1:2222', method: 'POST', path: '/api/goals/list' }],
        resource: { via: 'ssh-forward', instanceId: '', action: 'POST /api/goals/list' }, approvals: [],
      },
      executorId: '',
    }])
  })

  it('falls back to the lease this home still holds when the root cannot be reached, and spends it', async () => {
    const { authority } = await mountGate()
    authority.authorization = { kind: 'rejected', rejection: refused('AUTHORITY_UNAVAILABLE', 'the root could not be reached') }
    authority.held = HELD_LEASE
    const resource = { via: 'http', origin: 'https://orders.example', method: 'GET', path: '/v1' }
    await expect(policy().decide(http('https://orders.example/v1'))).resolves.toEqual({ kind: 'allow' })
    expect(authority.heldFor).toEqual([{ executorId: SELF, actorId: SELF, action: 'rest.call', resourceDigest: resourceDigestOf(resource) }])
    expect(authority.consumed).toEqual([{ token: HELD_LEASE, expected: { executorId: SELF, actorId: SELF, action: 'rest.call', resourceDigest: resourceDigestOf(resource) }, ran: true }])
    expect(authority.leaseAsks).toEqual([])
  })

  it('denies with AUTHORITY_UNAVAILABLE when the root cannot be reached and no lease is held', async () => {
    const { authority } = await mountGate()
    authority.authorization = { kind: 'rejected', rejection: refused('AUTHORITY_UNAVAILABLE', 'the root could not be reached') }
    await expect(policy().decide(http('https://orders.example/v1'))).resolves.toEqual({ kind: 'deny', reason: 'AUTHORITY_UNAVAILABLE', detail: 'the root could not be reached' })
    expect(authority.consumed).toEqual([])
  })

  it('carries the network reason of every other refusal, a raised one included', async () => {
    const { authority } = await mountGate()
    await expect(policy().decide(http('https://orders.example/v1'))).resolves.toEqual({ kind: 'deny', reason: 'DENIED', detail: 'no rule allows this action' })
    authority.authorize = async () => {
      throw new NetworkError('STATE_CORRUPT', 'the medium is damaged')
    }
    await expect(policy().decide(http('https://orders.example/v1'))).resolves.toEqual({ kind: 'deny', reason: 'STATE_CORRUPT', detail: 'the medium is damaged' })
    expect(authority.heldFor).toEqual([])
  })

  it('denies a token the authority refuses to spend and lets a ledger failure through', async () => {
    const { authority } = await mountGate()
    authority.authorization = { kind: 'permit', permit: PERMIT }
    authority.refusal = new NetworkError('EXPIRED', 'the permit has expired')
    await expect(policy().decide(http('https://orders.example/v1'))).resolves.toEqual({ kind: 'deny', reason: 'EXPIRED', detail: 'the permit has expired' })
    authority.refusal = undefined
    authority.defect = new Error('the ledger is unreadable')
    await expect(policy().decide(http('https://orders.example/v1'))).rejects.toThrow('the ledger is unreadable')
  })

  it('denies when a defect outside the authority vocabulary answers the request for a token', async () => {
    const { authority } = await mountGate()
    authority.authorize = async () => {
      throw new Error('the ledger is unreadable')
    }
    await expect(policy().decide(dial('db.example', 5432))).rejects.toThrow('the ledger is unreadable')
  })

  it.each([
    '/auth/challenge', '/auth/token', '/network/control-enroll',
    '/api/network/authorize', '/api/network/apply', '/api/network/changes', '/api/network/ack', '/api/network/operation',
  ])('lets the control channel through %s, on behalf of a remote run included', async (path) => {
    const authority = new ScriptedAuthority()
    authority.controlOrigin = CONTROL
    await mountGate({ authority })
    await expect(policy().decide(http(`${CONTROL}${path}`, 'POST'))).resolves.toEqual({ kind: 'allow' })
    await expect(policy().decide(http(`${CONTROL}:443${path}`, 'POST', { origin: { instanceId: STRANGER } }))).resolves.toEqual({ kind: 'allow' })
    expect(authority.asked).toEqual([])
  })

  it('passes the control channel the authority itself opens while the gate asks the root, so an ask never waits on itself', async () => {
    const authority = new ScriptedAuthority()
    authority.controlOrigin = CONTROL
    await mountGate({ authority })
    // The authority reaches its root through this same policy: its request is the control channel, and the answer to
    // that request decides the request the gate is judging.
    authority.authorize = async (input, options) => {
      authority.asked.push({ input, executorId: options?.executorId })
      const channel = await policy().decide(http(`${CONTROL}/api/network/authorize`, 'POST'))
      return channel.kind === 'allow'
        ? { kind: 'permit', permit: PERMIT }
        : { kind: 'rejected', rejection: refused('AUTHORITY_UNAVAILABLE', 'the root could not be reached') }
    }
    await expect(policy().decide(http('https://orders.example/v1'))).resolves.toEqual({ kind: 'allow' })
    expect(authority.asked).toHaveLength(1)
    const resource = { via: 'http', origin: 'https://orders.example', method: 'GET', path: '/v1' }
    expect(authority.consumed).toEqual([{
      token: PERMIT, expected: { executorId: SELF, actorId: SELF, action: 'rest.call', resourceDigest: resourceDigestOf(resource) }, ran: true,
    }])
  })

  it('judges any other route of the control origin, the control routes of any other origin, and every dial', async () => {
    const authority = new ScriptedAuthority()
    authority.controlOrigin = CONTROL
    await mountGate({ authority })
    for (const request of [http(`${CONTROL}/api/goals/list`, 'POST'), http(`${CONTROL}/api/network`), http('https://other.example/api/network/authorize', 'POST'), dial('root.example', 443)]) {
      await expect(policy().decide(request)).resolves.toEqual({ kind: 'deny', reason: 'DENIED', detail: 'no rule allows this action' })
    }
    expect(authority.asked.map(ask => ask.input.targets)).toEqual([
      [{ kind: 'endpoint', id: CONTROL, method: 'POST', path: '/api/goals/list' }],
      [{ kind: 'endpoint', id: CONTROL, method: 'GET', path: '/api/network' }],
      [{ kind: 'endpoint', id: 'https://other.example', method: 'POST', path: '/api/network/authorize' }],
      [{ kind: 'endpoint', id: 'https://root.example' }],
    ])
  })
})
