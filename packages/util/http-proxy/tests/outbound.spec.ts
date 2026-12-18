/**
 * The outbound policy seam: what the policy is asked, when it is asked, and what a denial stops —
 * the policy `fetch` per hop, the exported transports per send, and the scope a run hands down.
 * Real loopback origins and a fake proxy record what reached the network.
 */
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { admit, mergeGrantedHeaders, mergeGrantedOptions, type GrantedHeaders } from '../src/admit.ts'
import {
  createPolicyFetch,
  currentOutboundScope,
  OutboundDeniedError,
  outboundPolicy,
  policyFetch,
  type ProxyHop,
  requestDirect,
  requestViaProxy,
  runWithOutboundScope,
  setOutboundPolicy,
  type OutboundDecision,
  type OutboundPolicy,
  type OutboundRequest,
} from '../src/index.ts'

/** One request as an origin received it. */
interface Seen {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
  /** The server name a TLS handshake announced; absent over plain HTTP. */
  servername: string | undefined
}

type Answer = (record: Seen, reply: ServerResponse) => void

/** How the origins answer; the default echoes the request line back. */
let answer: Answer = (_record, reply) => {
  reply.writeHead(200, { 'content-type': 'text/plain' })
  reply.end(`landed ${_record.method} ${_record.url}`)
}

/** Every request the origins received, in arrival order; every case starts from an empty record. */
const seen: Seen[] = []

function serve(request: IncomingMessage, reply: ServerResponse): void {
  let body = ''
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
  request.on('end', () => {
    const record: Seen = {
      method: request.method ?? '',
      url: request.url ?? '',
      headers: request.headers,
      body,
      servername: (request.socket as { servername?: string }).servername,
    }
    seen.push(record)
    answer(record, reply)
  })
}

/** The same origin on two ports, so a redirect can leave one origin for another. */
const plain: Server = createServer(serve)
const other: Server = createServer(serve)
const fixture = readFileSync(new URL('fixtures/loopback-self-signed.pem', import.meta.url), 'utf8')
const [keyMaterial, certificateMaterial] = fixture.split('-----BEGIN CERTIFICATE-----')
const secure: HttpsServer = createHttpsServer(
  { key: keyMaterial, cert: `-----BEGIN CERTIFICATE-----${certificateMaterial}` },
  serve,
)

/** One request as the fake proxy received it. */
interface Proxied {
  target: string
  headers: IncomingMessage['headers']
}

let proxied: Proxied[] = []
const proxy: Server = createServer((request, reply) => {
  request.resume()
  request.on('end', () => {
    proxied.push({ target: `${request.method ?? ''} ${request.url ?? ''}`, headers: request.headers })
    reply.writeHead(200, { 'content-type': 'text/plain' })
    reply.end('VIA-PROXY')
  })
})

let originUrl: string
let otherUrl: string
let securePort: number
let proxyUrl: string

beforeAll(async () => {
  originUrl = await address(plain)
  otherUrl = await address(other)
  securePort = Number.parseInt(new URL(await address(secure)).port, 10)
  proxyUrl = await address(proxy)
})

afterAll(async () => {
  await Promise.all([plain, other, secure, proxy].map(close))
})

afterEach(() => {
  vi.unstubAllEnvs()
  seen.length = 0
  proxied = []
  answer = (record, reply) => {
    reply.writeHead(200, { 'content-type': 'text/plain' })
    reply.end(`landed ${record.method} ${record.url}`)
  }
})

async function address(server: Server | HttpsServer): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

function close(server: Server | HttpsServer): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  })
}

/** Answer `/hop` with a redirect to `location`; everything else keeps the default answer. */
function redirectTo(status: number, location: string): void {
  answer = (record, reply) => {
    if (record.url === '/hop') {
      reply.writeHead(status, { location })
      reply.end()
      return
    }
    reply.writeHead(200, { 'content-type': 'text/plain' })
    reply.end(`landed ${record.method} ${record.url}`)
  }
}

const ALLOW: OutboundDecision = { kind: 'allow' }
const DENY: Extract<OutboundDecision, { kind: 'deny' }> = { kind: 'deny', reason: 'NO_PERMIT', detail: 'no rest.call permit for this destination' }

/** The target of a judged request: the URL of an HTTP request, the kind of anything else. */
function hrefOf(request: OutboundRequest): string {
  return request.kind === 'http' ? request.url.href : request.kind
}

/** A policy answering from a script, recording every request it judged. */
function scripted(
  answer: (request: OutboundRequest) => OutboundDecision | Promise<OutboundDecision>,
): OutboundPolicy & { asked: OutboundRequest[] } {
  const asked: OutboundRequest[] = []
  return {
    asked,
    async decide(request) {
      asked.push(request)
      return await answer(request)
    },
  }
}

/** Run one case under `policy`, then restore the policy that was set before. */
async function under(policy: OutboundPolicy | null, run: () => Promise<void>): Promise<void> {
  const restore = setOutboundPolicy(policy)
  try {
    await run()
  } finally {
    restore()
  }
}

/** The failure a call ended in, whatever it was. */
async function failureOf(run: () => Promise<unknown>): Promise<Error & { cause?: unknown }> {
  return await run().then(
    () => { throw new Error('expected the call to fail') },
    (error: unknown) => error as Error & { cause?: unknown },
  )
}

/** The text of one hop's answer. */
async function textOf(hop: ProxyHop): Promise<string> {
  let text = ''
  for await (const chunk of hop.response) text += String(chunk)
  return text
}

describe('the policy slot', () => {
  it('holds no policy until one is set, and a disposer restores the one before it', () => {
    const first: OutboundPolicy = { decide: async () => ALLOW }
    const second: OutboundPolicy = { decide: async () => ALLOW }
    const restoreFirst = setOutboundPolicy(first)
    try {
      expect(outboundPolicy()).toBe(first)
      const restoreSecond = setOutboundPolicy(second)
      expect(outboundPolicy()).toBe(second)
      restoreSecond()
      expect(outboundPolicy()).toBe(first)
    } finally {
      restoreFirst()
    }
    expect(outboundPolicy()).toBeUndefined()
  })

  it('clears the policy on null, and that disposer brings the cleared policy back', () => {
    const policy: OutboundPolicy = { decide: async () => ALLOW }
    const restore = setOutboundPolicy(policy)
    try {
      const clear = setOutboundPolicy(null)
      expect(outboundPolicy()).toBeUndefined()
      clear()
      expect(outboundPolicy()).toBe(policy)
    } finally {
      restore()
    }
  })

  it('lets a disposer run once: a second run cannot undo a policy set after it', () => {
    const earlier: OutboundPolicy = { decide: async () => ALLOW }
    const later: OutboundPolicy = { decide: async () => ALLOW }
    const restore = setOutboundPolicy(earlier)
    restore()
    const keep = setOutboundPolicy(later)
    try {
      restore()
      expect(outboundPolicy()).toBe(later)
    } finally {
      keep()
    }
    expect(outboundPolicy()).toBeUndefined()
  })
})

describe('OutboundDeniedError', () => {
  it('is a TypeError naming the reason and the detail', () => {
    const error = new OutboundDeniedError('NO_PERMIT', 'the instance holds no permit for this endpoint')
    expect(error).toBeInstanceOf(TypeError)
    expect(error).toBeInstanceOf(OutboundDeniedError)
    expect(error.name).toBe('OutboundDeniedError')
    expect(error.reason).toBe('NO_PERMIT')
    expect(error.detail).toBe('the instance holds no permit for this endpoint')
    expect(error.message).toBe('outbound request denied: NO_PERMIT (the instance holds no permit for this endpoint)')
    expect(new OutboundDeniedError('NO_PERMIT', '').message).toBe('outbound request denied: NO_PERMIT')
  })
})

describe('admit', () => {
  it('runs the send at once, unasked, while no policy is set', () => {
    const send = vi.fn(() => 'sent')
    expect(admit({ kind: 'http', url: new URL(`${originUrl}/x`), method: 'GET' }, send)).toBe('sent')
    expect(send).toHaveBeenCalledExactlyOnceWith(undefined)
  })

  it('runs the send with the granted headers once the policy allows the request', async () => {
    await under(scripted(() => ({ kind: 'allow', headers: { 'x-permit': 'p1' } })), async () => {
      const send = vi.fn((granted: GrantedHeaders) => granted)
      await expect(admit({ kind: 'dial', host: 'example.com', port: 443 }, send)).resolves.toEqual({ 'x-permit': 'p1' })
      expect(send).toHaveBeenCalledExactlyOnceWith({ 'x-permit': 'p1' })
    })
  })

  it('runs nothing on a denial, and reports the policy that failed to answer', async () => {
    const send = vi.fn(() => 'sent')
    await under(scripted(() => DENY), async () => {
      await expect(admit({ kind: 'http', url: new URL(`${originUrl}/x`), method: 'GET' }, send)).rejects.toBeInstanceOf(OutboundDeniedError)
    })
    const unavailable = new Error('authority unavailable')
    await under({ decide: async () => { throw unavailable } }, async () => {
      await expect(admit({ kind: 'http', url: new URL(`${originUrl}/x`), method: 'GET' }, send)).rejects.toBe(unavailable)
    })
    await under({ decide: async () => 'maybe' as unknown as OutboundDecision }, async () => {
      await expect(admit({ kind: 'http', url: new URL(`${originUrl}/x`), method: 'GET' }, send)).rejects.toThrow(/unexpected outbound decision/)
    })
    expect(send).not.toHaveBeenCalled()
  })
})

describe('granted headers', () => {
  it('leave the headers untouched when the allow carries none', () => {
    const flat = ['Accept', '*/*']
    const record = { accept: '*/*' }
    expect(mergeGrantedHeaders(flat, undefined)).toBe(flat)
    expect(mergeGrantedHeaders(record, undefined)).toBe(record)
    const options = { method: 'GET', headers: flat }
    expect(mergeGrantedOptions(options, undefined)).toBe(options)
  })

  it('replace a request header of the same name in either form, whatever their case', () => {
    expect(mergeGrantedHeaders(['Accept', '*/*', 'X-Permit', 'caller', 'X-Permit', 'twice'], { 'x-permit': 'granted', 'X-Extra': 'e' }))
      .toEqual(['Accept', '*/*', 'x-permit', 'granted', 'X-Extra', 'e'])
    expect(mergeGrantedHeaders({ Accept: '*/*', 'x-permit': ['caller', 'twice'] }, { 'X-Permit': 'granted' }))
      .toEqual({ Accept: '*/*', 'X-Permit': 'granted' })
    expect(mergeGrantedOptions({ method: 'POST', signal: undefined, headers: ['a', '1'] }, { b: '2' }))
      .toEqual({ method: 'POST', signal: undefined, headers: ['a', '1', 'b', '2'] })
  })
})

describe('runWithOutboundScope', () => {
  it('holds no scope outside a run', () => {
    expect(currentOutboundScope()).toBeUndefined()
  })

  it('returns what the body returns, sync or awaited, and the scope is gone afterwards', async () => {
    const scope = { origin: { instanceId: 'inst-7' } }
    expect(runWithOutboundScope(scope, () => currentOutboundScope())).toBe(scope)
    expect(currentOutboundScope()).toBeUndefined()
    await expect(runWithOutboundScope(scope, async () => {
      await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
      return currentOutboundScope()
    })).resolves.toBe(scope)
    expect(currentOutboundScope()).toBeUndefined()
  })

  it('keeps the scope across awaits, through nested calls, until the run returns', async () => {
    const outer = { origin: { instanceId: 'inst-outer' } }
    const inner = { forward: { instanceId: 'inst-inner', action: 'demo.act' } }
    const observed: (OutboundRequest['scope'])[] = []
    await runWithOutboundScope(outer, async () => {
      observed.push(currentOutboundScope())
      await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
      observed.push(currentOutboundScope())
      await runWithOutboundScope(inner, () => new Promise<void>((resolve) => {
        setTimeout(() => {
          observed.push(currentOutboundScope())
          resolve()
        }, 5)
      }))
      observed.push(currentOutboundScope())
    })
    expect(observed).toEqual([outer, outer, inner, outer])
    expect(currentOutboundScope()).toBeUndefined()
  })

  it('drops the scope when the body throws', () => {
    const reason = new Error('the run failed')
    const thrown = (() => {
      try {
        runWithOutboundScope({ origin: { instanceId: 'inst-9' } }, () => { throw reason })
      } catch (error: unknown) {
        return error
      }
      return undefined
    })()
    expect(thrown).toBe(reason)
    expect(currentOutboundScope()).toBeUndefined()
  })

  it('keeps concurrent runs in their own scopes', async () => {
    const gate = Promise.withResolvers<undefined>()
    const slow = { origin: { instanceId: 'slow' } }
    const fast = { origin: { instanceId: 'fast' } }
    const slowRun = runWithOutboundScope(slow, async () => {
      await gate.promise
      return currentOutboundScope()
    })
    const fastScope = await runWithOutboundScope(fast, async () => {
      await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
      return currentOutboundScope()
    })
    gate.resolve(undefined)
    expect(fastScope).toBe(fast)
    await expect(slowRun).resolves.toBe(slow)
    expect(currentOutboundScope()).toBeUndefined()
  })
})

describe('policyFetch under an outbound policy', () => {
  it('asks before the first send with the target and the method, and an allow sends the request', async () => {
    const policy = scripted(() => ALLOW)
    await under(policy, async () => {
      const response = await policyFetch(`${originUrl}/asked`, { method: 'POST', body: 'x' })
      expect(await response.text()).toBe('landed POST /asked')
    })
    expect(seen.map(record => [record.method, record.url, record.body])).toEqual([['POST', '/asked', 'x']])
    // The client judges the hop, and the transport that sends it judges it again.
    expect(policy.asked.map(request => request.kind)).toEqual(['http', 'http'])
    expect(policy.asked[0]).toMatchObject({ kind: 'http', method: 'POST', url: new URL(`${originUrl}/asked`) })
  })

  it('sends nothing the policy denies, and fails the call as fetch does, naming the refusal', async () => {
    const policy = scripted(() => DENY)
    await under(policy, async () => {
      const failure = await failureOf(() => policyFetch(`${originUrl}/denied`, { method: 'POST', body: 'x' }))
      expect(failure).toBeInstanceOf(TypeError)
      expect(failure.message).toBe('fetch failed')
      expect(failure.cause).toBeInstanceOf(OutboundDeniedError)
      expect(failure.cause).toMatchObject({ reason: 'NO_PERMIT', detail: 'no rest.call permit for this destination' })
    })
    expect(seen).toHaveLength(0)
    expect(policy.asked.map(hrefOf)).toEqual([`${originUrl}/denied`])
  })

  it('sets the headers an allow grants over the headers of the request, once under each name', async () => {
    const policy = scripted(() => ({ kind: 'allow', headers: { 'x-permit': 'granted', 'X-Extra': 'e' } }))
    await under(policy, async () => {
      expect((await policyFetch(`${originUrl}/merged`, { headers: { 'X-Keep': 'yes', 'x-permit': 'caller' } })).status).toBe(200)
    })
    expect(seen[0]?.headers).toMatchObject({ 'x-permit': 'granted', 'x-extra': 'e', 'x-keep': 'yes' })
  })

  it('carries the headers of each allow on its own hop alone', async () => {
    redirectTo(307, `${otherUrl}/there`)
    const policy = scripted(request => ({
      kind: 'allow',
      headers: { 'x-permit': request.kind === 'http' && request.url.pathname === '/hop' ? 'first' : 'second' },
    }))
    await under(policy, async () => {
      const response = await policyFetch(`${originUrl}/hop`)
      expect(await response.text()).toBe('landed GET /there')
      expect(response.url).toBe(`${otherUrl}/there`)
    })
    expect(seen.map(record => [record.url, record.headers['x-permit']])).toEqual([['/hop', 'first'], ['/there', 'second']])
  })

  it('judges a redirect hop on its own: a second origin the policy denies is never contacted', async () => {
    redirectTo(307, `${otherUrl}/there`)
    const other = new URL(otherUrl).origin
    const policy = scripted(request => request.kind === 'http' && request.url.origin === other ? DENY : ALLOW)
    await under(policy, async () => {
      const failure = await failureOf(() => policyFetch(`${originUrl}/hop`, { method: 'POST', body: 'x' }))
      expect(failure.message).toBe('fetch failed')
      expect(failure.cause).toBeInstanceOf(OutboundDeniedError)
    })
    expect(seen.map(record => record.url)).toEqual(['/hop'])
    expect(policy.asked.map(hrefOf)).toEqual([`${originUrl}/hop`, `${originUrl}/hop`, `${otherUrl}/there`])
  })

  it('hands the policy the scope of the run across an await, and none outside the run', async () => {
    const policy = scripted(() => ALLOW)
    await under(policy, async () => {
      const scope = { forward: { instanceId: 'inst-1', action: 'demo.act' } }
      await runWithOutboundScope(scope, async () => {
        await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
        await policyFetch(`${originUrl}/scoped`)
      })
      await policyFetch(`${originUrl}/plain`)
    })
    expect(policy.asked.slice(0, 2).map(request => request.scope)).toEqual([
      { forward: { instanceId: 'inst-1', action: 'demo.act' } },
      { forward: { instanceId: 'inst-1', action: 'demo.act' } },
    ])
    for (const request of policy.asked.slice(2)) expect(request).not.toHaveProperty('scope')
  })

  it('never asks about a URL outside HTTP(S)', async () => {
    const policy = scripted(() => DENY)
    await under(policy, async () => {
      expect(await (await policyFetch('data:text/plain;base64,aGk=')).text()).toBe('hi')
    })
    expect(policy.asked).toHaveLength(0)
    expect(seen).toHaveLength(0)
  })

  it('fails the call with the failure of a policy that cannot answer', async () => {
    const unavailable = new Error('authority unavailable')
    await under({ decide: async () => { throw unavailable } }, async () => {
      expect(await failureOf(() => policyFetch(`${originUrl}/unavailable`))).toMatchObject({
        message: 'fetch failed',
        cause: unavailable,
      })
    })
    expect(seen).toHaveLength(0)
  })

  it('sends nothing when the caller aborts while the policy is still deciding', async () => {
    const decision = Promise.withResolvers<undefined>()
    const reason = new Error('caller gave up')
    const controller = new AbortController()
    await under({ decide: async () => { await decision.promise; return ALLOW } }, async () => {
      const pending = policyFetch(`${originUrl}/slow-decision`, { signal: controller.signal })
      controller.abort(reason)
      decision.resolve(undefined)
      await expect(pending).rejects.toBe(reason)
    })
    expect(seen).toHaveLength(0)
  })

  it('fails a decision that outlasts the status-line bound as a headers timeout, sending nothing', async () => {
    const quick = createPolicyFetch({ headersMs: 40, idleMs: 5_000 })
    await under({ decide: () => new Promise<OutboundDecision>((resolve) => { setTimeout(() => { resolve(ALLOW) }, 400) }) }, async () => {
      expect(await failureOf(() => quick(`${originUrl}/slow-decision`))).toMatchObject({
        message: 'fetch failed',
        cause: expect.objectContaining({ message: 'headers timeout' }) as Error,
      })
    })
    expect(seen).toHaveLength(0)
  })
})

describe('the exported transports under an outbound policy', () => {
  it('requestDirect asks before it sends, and sends nothing on a denial', async () => {
    const policy = scripted(() => DENY)
    await under(policy, async () => {
      await expect(requestDirect(new URL(`${originUrl}/direct`), { method: 'POST', headers: ['x-a', '1'], body: [Buffer.from('body')] }))
        .rejects.toBeInstanceOf(OutboundDeniedError)
    })
    expect(seen).toHaveLength(0)
    expect(policy.asked.map(hrefOf)).toEqual([`${originUrl}/direct`])
    expect(policy.asked[0]).toMatchObject({ kind: 'http', method: 'POST' })
  })

  it('requestDirect carries the headers an allow grants, set over the flat headers of the request', async () => {
    const policy = scripted(() => ({ kind: 'allow', headers: { 'X-A': 'granted', 'x-b': '2' } }))
    await under(policy, async () => {
      const hop = await requestDirect(new URL(`${originUrl}/direct`), {
        method: 'POST',
        headers: ['accept', '*/*', 'x-a', 'caller'],
        body: [Buffer.from('body')],
      })
      expect(await textOf(hop)).toBe('landed POST /direct')
    })
    expect(seen[0]?.headers).toMatchObject({ accept: '*/*', 'x-a': 'granted', 'x-b': '2' })
    expect(seen[0]?.body).toBe('body')
  })

  it('requestDirect connects to the address it is pinned to, on a connection of its own, while the URL names the host', async () => {
    const port = new URL(originUrl).port
    await under(scripted(() => ALLOW), async () => {
      const hop = await requestDirect(new URL(`http://pinned.test:${port}/pinned`), {
        method: 'GET', headers: [], pinnedTo: { address: '127.0.0.1', family: 4 },
      })
      expect(await textOf(hop)).toBe('landed GET /pinned')
    })
    expect(seen[0]?.headers.host).toBe(`pinned.test:${port}`)
    expect(seen[0]?.headers.connection).toBe('close')
    expect(seen[0]?.servername).toBeUndefined()
  })

  it('requestDirect keeps the URL\'s host as the TLS server name of a pinned https hop', async () => {
    // The fixture certificate is self-signed; the standard opt-out is honored for this one hop.
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0')
    await under(scripted(() => ALLOW), async () => {
      const hop = await requestDirect(new URL(`https://pinned.test:${String(securePort)}/pinned`), {
        method: 'GET', headers: [], pinnedTo: { address: '127.0.0.1', family: 4 },
      })
      expect(await textOf(hop)).toBe('landed GET /pinned')
    })
    expect(seen[0]?.servername).toBe('pinned.test')
    expect(seen[0]?.headers.host).toBe(`pinned.test:${String(securePort)}`)
  })

  it('requestViaProxy asks about the origin, never the proxy, and reaches the proxy only on an allow', async () => {
    const denied = scripted(() => DENY)
    await under(denied, async () => {
      await expect(requestViaProxy(proxyUrl, new URL('http://origin.test/probe'), { method: 'GET', headers: [] }))
        .rejects.toBeInstanceOf(OutboundDeniedError)
    })
    expect(proxied).toEqual([])
    expect(denied.asked.map(hrefOf)).toEqual(['http://origin.test/probe'])

    const policy = scripted(() => ({ kind: 'allow', headers: { 'x-permit': 'via-proxy' } }))
    await under(policy, async () => {
      const hop = await requestViaProxy(proxyUrl, new URL('http://origin.test/probe'), { method: 'GET', headers: { accept: 'text/plain' } })
      expect(await textOf(hop)).toBe('VIA-PROXY')
    })
    expect(proxied).toEqual([{
      target: 'GET http://origin.test/probe',
      headers: expect.objectContaining({ host: 'origin.test', accept: 'text/plain', 'x-permit': 'via-proxy' }) as IncomingMessage['headers'],
    }])
    expect(policy.asked.map(hrefOf)).toEqual(['http://origin.test/probe'])
  })
})
