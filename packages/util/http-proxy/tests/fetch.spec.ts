import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createPolicyFetch,
  installOutboundTransport,
  installPolicyFetch,
  installProxyFromEnvironment,
  policyFetch,
  type PolicyFetchInit,
  proxyRouteFor,
} from '../src/index.ts'

/**
 * Refused ports an unprivileged test server can bind and no common service claims, tried in order
 * until one is free. Each is on the Fetch standard's bad-port list
 * (https://fetch.spec.whatwg.org/#bad-port), the list Node's own `fetch` refuses before dispatch and
 * this transport has no reason to know about. The set shares no port with the one `dsh-llm-pi-ai`'s
 * suite tries, so the two never race for a port.
 */
const REFUSED_PORTS = [10080, 6697, 6679, 6669, 6668, 6665, 6000, 5061, 4045, 3659]

/** One request as an origin received it. */
interface Seen {
  method: string
  url: string
  headers: IncomingMessage['headers']
  /** Lowercased header names, in wire order. */
  names: string[]
  body: string
  /** Client port of the connection the request arrived on: equal ports mean one connection. */
  peerPort: number | undefined
}

type Answer = (seen: Seen, reply: ServerResponse) => void

/** Every request the origins received, in arrival order; every case starts from an empty record. */
const seen: Seen[] = []

/** How the origins answer; the default echoes the request back as JSON. */
let answer: Answer = (record, reply) => {
  reply.writeHead(200, { 'content-type': 'application/json' })
  reply.end(JSON.stringify(record))
}

function serve(request: IncomingMessage, reply: ServerResponse): void {
  let body = ''
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
  request.on('end', () => {
    const record: Seen = {
      method: request.method ?? '',
      url: request.url ?? '',
      headers: request.headers,
      names: request.rawHeaders.filter((_value, index) => index % 2 === 0).map(name => name.toLowerCase()),
      body,
      peerPort: request.socket.remotePort,
    }
    seen.push(record)
    answer(record, reply)
  })
}

/** The same origin on two ports, so a redirect can leave one origin for another. */
const plain: Server = createServer(serve)
const other: Server = createServer(serve)
const refused: Server = createServer(serve)
const fixture = readFileSync(new URL('fixtures/loopback-self-signed.pem', import.meta.url), 'utf8')
const [keyMaterial, certificateMaterial] = fixture.split('-----BEGIN CERTIFICATE-----')
const secure: HttpsServer = createHttpsServer(
  { key: keyMaterial, cert: `-----BEGIN CERTIFICATE-----${certificateMaterial}` },
  serve,
)

/** Absolute-form request targets the fake proxy received. */
let proxied: string[] = []
const proxy: Server = createServer((request, reply) => {
  request.resume()
  request.on('end', () => {
    proxied.push(`${request.method ?? ''} ${request.url ?? ''}`)
    reply.writeHead(200, { 'content-type': 'text/plain' })
    reply.end('VIA-PROXY')
  })
})

function listen(server: Server, port: number): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve(server.address() as AddressInfo)
    })
  })
}

/** Bind `server` to the first refused port that a throwaway listener can reserve. */
async function listenOnRefusedPort(server: Server): Promise<string> {
  for (const port of REFUSED_PORTS) {
    const probe = createServer()
    try {
      await listen(probe, port)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE' || code === 'EACCES' || code === 'EPERM') continue
      throw error
    }
    probe.close()
    await listen(server, port)
    return `http://127.0.0.1:${String(port)}`
  }
  throw new Error(`no port the Fetch standard blocks is free for this test: ${REFUSED_PORTS.join(', ')}`)
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  })
}

/** Every chunk a body yields, decoded, in arrival order; an empty body yields nothing. */
async function* chunksOf(body: ReadableStream<Uint8Array> | null): AsyncGenerator<string> {
  if (body === null) return
  const decoder = new TextDecoder()
  const reader = body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    yield decoder.decode(value, { stream: true })
  }
}

/** The origin's echo of one request. */
async function echoed(url: string, init: RequestInit = {}): Promise<Seen> {
  const response = await policyFetch(url, init)
  expect(response.status).toBe(200)
  return await response.json() as Seen
}

/** The failure a call ended in, whatever it was. */
async function failureOf(run: () => Promise<unknown>): Promise<Error & { cause?: unknown }> {
  return await run().then(
    () => { throw new Error('expected the call to fail') },
    (error: unknown) => error as Error & { cause?: unknown },
  )
}

/** A one-shot streaming body, the form a caller can send only once. */
function streamOf(...parts: string[]): RequestInit & { duplex: 'half' } {
  const encoder = new TextEncoder()
  return {
    duplex: 'half',
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part))
        controller.close()
      },
    }),
  }
}

let originUrl: string
let otherUrl: string
let refusedUrl: string
let secureUrl: string
let proxyUrl: string

beforeAll(async () => {
  originUrl = `http://127.0.0.1:${String((await listen(plain, 0)).port)}`
  otherUrl = `http://127.0.0.1:${String((await listen(other, 0)).port)}`
  refusedUrl = await listenOnRefusedPort(refused)
  secureUrl = `https://127.0.0.1:${String((await listen(secure, 0)).port)}`
  proxyUrl = `http://127.0.0.1:${String((await listen(proxy, 0)).port)}`
})

afterAll(async () => {
  await Promise.all([close(plain), close(other), close(refused), close(secure), close(proxy)])
})

afterEach(() => {
  vi.unstubAllEnvs()
  seen.length = 0
  proxied = []
  answer = (record, reply) => {
    reply.writeHead(200, { 'content-type': 'application/json' })
    reply.end(JSON.stringify(record))
  }
})

/** Answer `/hop` with `redirect` until a case changes it; everything else keeps the current answer. */
function redirectTo(status: number, location: string): void {
  answer = (record, reply) => {
    if (record.url === '/hop') {
      reply.writeHead(status, { location })
      reply.end()
      return
    }
    reply.writeHead(200, { 'content-type': 'text/plain' })
    reply.end(`landed ${record.method} ${record.body}`)
  }
}

describe('policyFetch', () => {
  it('sends the request Node\'s own fetch sends', async () => {
    const body = JSON.stringify({ prompt: '回复 pong' })
    const record = await echoed(`${refusedUrl}/v1/chat/completions?trace=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer probe' },
      body,
    })

    expect(record.method).toBe('POST')
    expect(record.url).toBe('/v1/chat/completions?trace=1')
    expect(record.body).toBe(body)
    expect(record.headers.host).toBe(new URL(refusedUrl).host)
    expect(record.headers.authorization).toBe('Bearer probe')
    expect(record.headers['content-length']).toBe(String(Buffer.byteLength(body)))
    expect(record.names).toEqual(expect.arrayContaining([
      'host', 'connection', 'content-type', 'content-length', 'authorization', 'accept', 'accept-language', 'accept-encoding', 'sec-fetch-mode', 'user-agent',
    ]))
    expect(record.headers.accept).toBe('*/*')
    expect(record.headers['accept-language']).toBe('*')
    expect(record.headers['accept-encoding']).toBe('gzip, deflate')
    expect(record.headers['sec-fetch-mode']).toBe('cors')
    expect(record.headers['user-agent']).toBe('node')
    expect(record.headers.connection).toBe('keep-alive')
  })

  it('keeps the headers and user agent a caller sets', async () => {
    const record = await echoed(`${originUrl}/own`, {
      headers: { 'user-agent': 'dsh-llm/1.0', accept: 'text/event-stream', 'accept-encoding': 'identity', 'accept-language': 'zh-CN' },
    })
    expect(record.headers['user-agent']).toBe('dsh-llm/1.0')
    expect(record.headers.accept).toBe('text/event-stream')
    expect(record.headers['accept-encoding']).toBe('identity')
    expect(record.headers['accept-language']).toBe('zh-CN')
    expect(record.headers['sec-fetch-mode']).toBe('cors')
  })

  it('streams the answer as it arrives', async () => {
    const released = Promise.withResolvers<undefined>()
    answer = (_record, reply) => {
      reply.writeHead(200, { 'content-type': 'text/event-stream' })
      reply.write('data: first\n\n')
      void released.promise.then(() => { reply.end('data: last\n\n') })
    }

    const response = await policyFetch(`${refusedUrl}/stream`)
    expect(response.status).toBe(200)
    expect(response.statusText).toBe('OK')
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const chunks = chunksOf(response.body)
    // The first chunk is in hand while the origin still holds the second: nothing waited for the end.
    expect((await chunks.next()).value).toBe('data: first\n\n')
    released.resolve(undefined)
    const rest: string[] = []
    for await (const chunk of chunks) rest.push(chunk)
    expect(rest.join('')).toBe('data: last\n\n')
  })

  it('carries a counted body, a streamed body, a Request body, and no body', async () => {
    const counted = await echoed(`${originUrl}/counted`, { method: 'POST', body: '回复' })
    expect(counted.body).toBe('回复')
    expect(counted.headers['content-length']).toBe('6')
    expect(counted.headers['transfer-encoding']).toBeUndefined()
    expect(counted.names.filter(name => name === 'content-length')).toHaveLength(1)

    const streamed = await echoed(`${originUrl}/streamed`, { ...streamOf('alpha ', 'beta'), method: 'POST' })
    expect(streamed.body).toBe('alpha beta')
    expect(streamed.headers['transfer-encoding']).toBe('chunked')
    expect(streamed.headers['content-length']).toBeUndefined()

    const carried = await policyFetch(new Request(`${originUrl}/carried`, { method: 'POST', body: 'from a request' }))
    const record = await carried.json() as Seen
    expect(record.method).toBe('POST')
    expect(record.body).toBe('from a request')
    expect(record.headers['content-length']).toBe(String(Buffer.byteLength('from a request')))

    const absent = await echoed(`${originUrl}/absent`, { method: 'POST' })
    expect(absent.body).toBe('')
    expect(absent.headers['content-length']).toBe('0')

    const empty = await echoed(`${originUrl}/empty`, { method: 'PUT', body: '' })
    expect(empty.headers['content-length']).toBe('0')

    const got = await echoed(`${originUrl}/plain`)
    expect(got.method).toBe('GET')
    expect(got.headers['content-length']).toBeUndefined()
  })

  it('sets content-length from the bytes it sends and keeps the one a streaming caller names', async () => {
    const counted = await echoed(`${originUrl}/counted`, { method: 'POST', headers: { 'content-length': '3' }, body: '回复' })
    expect(counted.headers['content-length']).toBe('6')
    expect(counted.names.filter(name => name === 'content-length')).toHaveLength(1)

    const sized = await echoed(`${originUrl}/sized`, { ...streamOf('sized'), method: 'POST', headers: { 'content-length': '5' } })
    expect(sized.body).toBe('sized')
    expect(sized.headers['content-length']).toBe('5')
    expect(sized.headers['transfer-encoding']).toBeUndefined()
  })

  it('answers a null-body status without a body and keeps the headers the origin repeated', async () => {
    answer = (_record, reply) => { reply.writeHead(204, 'No Content'); reply.end() }
    const noContent = await policyFetch(`${originUrl}/gone`)
    expect(noContent.status).toBe(204)
    expect(noContent.statusText).toBe('No Content')
    expect(noContent.body).toBeNull()

    answer = (_record, reply) => { reply.writeHead(304); reply.end() }
    expect((await policyFetch(`${originUrl}/cached`)).body).toBeNull()

    answer = (_record, reply) => {
      reply.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'], 'x-request-id': 'req_7' })
      reply.end('ok')
    }
    const response = await policyFetch(`${originUrl}/cookies`)
    expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])
    expect(response.headers.get('x-request-id')).toBe('req_7')
    expect(await response.text()).toBe('ok')
    expect(response.redirected).toBe(false)
    expect(response.url).toBe(`${originUrl}/cookies`)
  })

  it('takes a HEAD answer at its word: the coding and length it names, with no body to decode', async () => {
    const compressed = brotliCompressSync(Buffer.from('export const cached = true'))
    answer = (_record, reply) => {
      reply.writeHead(200, { 'content-type': 'text/javascript', 'content-encoding': 'br', 'content-length': String(compressed.length) })
      reply.end()
    }
    const response = await policyFetch(`${originUrl}/assets/index-12345678.js`, { method: 'HEAD', headers: { 'accept-encoding': 'br' } })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-encoding')).toBe('br')
    expect(response.headers.get('content-length')).toBe(String(compressed.length))
    expect(await response.text()).toBe('')
    expect(seen.at(-1)?.method).toBe('HEAD')
  })

  it('reuses the origin\'s connection across requests', async () => {
    await echoed(`${originUrl}/one`)
    await echoed(`${originUrl}/two`)
    await echoed(`${originUrl}/three`)
    // One client port for three requests: the second and third rode the first one's connection.
    expect(new Set(seen.map(record => record.peerPort)).size).toBe(1)
  })

  describe('redirects', () => {
    it('follows each status the way fetch does', async () => {
      const post: RequestInit = { method: 'POST', headers: { 'content-type': 'text/plain', authorization: 'Bearer t' }, body: 'x=1' }

      redirectTo(307, '/landed')
      const kept = await policyFetch(`${originUrl}/hop`, post)
      expect(await kept.text()).toBe('landed POST x=1')
      expect(seen.at(-1)?.headers.authorization).toBe('Bearer t')
      expect(kept.url).toBe(`${originUrl}/landed`)
      expect(kept.redirected).toBe(true)

      redirectTo(303, '/landed')
      expect(await (await policyFetch(`${originUrl}/hop`, post)).text()).toBe('landed GET ')
      expect(seen.at(-1)?.headers['content-type']).toBeUndefined()
      expect(seen.at(-1)?.headers['content-length']).toBeUndefined()

      redirectTo(301, '/landed')
      expect(await (await policyFetch(`${originUrl}/hop`, post)).text()).toBe('landed GET ')

      redirectTo(302, '/landed')
      expect(await (await policyFetch(`${originUrl}/hop`, { method: 'PUT', body: 'x=1' })).text()).toBe('landed PUT x=1')

      redirectTo(308, '/landed')
      expect(await (await policyFetch(`${originUrl}/hop`, post)).text()).toBe('landed POST x=1')

      redirectTo(302, '/landed')
      const followed = await policyFetch(`${originUrl}/hop`)
      expect(followed.status).toBe(200)
      expect(followed.url).toBe(`${originUrl}/landed`)
      expect(followed.redirected).toBe(true)
    })

    it('drops credentials on a redirect to another origin', async () => {
      redirectTo(307, `${otherUrl}/there`)
      const response = await policyFetch(`${originUrl}/hop`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'proxy-authorization': 'Basic p', cookie: 'c=1', 'x-keep': 'yes', 'content-type': 'text/plain' },
        body: 'x=1',
      })
      expect(await response.text()).toBe('landed POST x=1')
      const landed = seen.at(-1)
      expect(landed?.headers).not.toHaveProperty('authorization')
      expect(landed?.headers).not.toHaveProperty('proxy-authorization')
      expect(landed?.headers).not.toHaveProperty('cookie')
      expect(landed?.headers['x-keep']).toBe('yes')
      expect(landed?.headers['content-type']).toBe('text/plain')
      expect(landed?.headers.host).toBe(new URL(otherUrl).host)
      expect(response.url).toBe(`${otherUrl}/there`)
    })

    it('returns a redirect untouched under manual', async () => {
      redirectTo(302, '/landed')
      const response = await policyFetch(`${originUrl}/hop`, { redirect: 'manual' })
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe('/landed')
      expect(response.redirected).toBe(false)
      expect(response.url).toBe(`${originUrl}/hop`)
      expect(seen).toHaveLength(1)
      expect((await policyFetch(new Request(`${originUrl}/hop`, { redirect: 'manual' }))).status).toBe(302)
    })

    it('fails under error mode', async () => {
      redirectTo(302, '/landed')
      expect(await failureOf(() => policyFetch(`${originUrl}/hop`, { redirect: 'error' }))).toMatchObject({
        message: 'fetch failed',
        cause: expect.objectContaining({ message: 'unexpected redirect' }) as Error,
      })
      expect(seen).toHaveLength(1)
    })

    it('fails after twenty redirects', async () => {
      answer = (_record, reply) => { reply.writeHead(302, { location: '/hop' }); reply.end() }
      expect(await failureOf(() => policyFetch(`${originUrl}/hop`))).toMatchObject({
        message: 'fetch failed',
        cause: expect.objectContaining({ message: 'redirect count exceeded' }) as Error,
      })
      expect(seen).toHaveLength(21)
    })

    it('fails a redirect that would have to resend a streaming body', async () => {
      redirectTo(307, '/landed')
      expect(await failureOf(() => policyFetch(`${originUrl}/hop`, { ...streamOf('one shot'), method: 'POST' }))).toMatchObject({
        message: 'fetch failed',
      })
      expect(seen).toHaveLength(1)
    })

    it('refuses a redirect out of HTTP(S)', async () => {
      redirectTo(302, 'data:text/plain,hi')
      expect(await failureOf(() => policyFetch(`${originUrl}/hop`))).toMatchObject({
        message: 'fetch failed',
        cause: expect.objectContaining({ message: 'URL scheme must be a HTTP(S) scheme' }) as Error,
      })
    })

    it('returns a redirect that names no Location', async () => {
      answer = (_record, reply) => { reply.writeHead(302); reply.end('moved?') }
      const response = await policyFetch(`${originUrl}/hop`)
      expect(response.status).toBe(302)
      expect(await response.text()).toBe('moved?')
      expect(response.redirected).toBe(false)
    })
  })

  describe('content codings', () => {
    it('decodes what the origin encoded and leaves the headers as sent', async () => {
      const encoded: [string, Buffer][] = [
        ['gzip', gzipSync(Buffer.from('decoded body'))],
        ['deflate', deflateSync(Buffer.from('decoded body'))],
        ['br', brotliCompressSync(Buffer.from('decoded body'))],
        ['zstd', zstdCompressSync(Buffer.from('decoded body'))],
      ]
      for (const [coding, bytes] of encoded) {
        answer = (_record, reply) => {
          reply.writeHead(200, { 'content-encoding': coding, 'content-length': String(bytes.length) })
          reply.end(bytes)
        }
        const response = await policyFetch(`${originUrl}/encoded`)
        expect(response.headers.get('content-encoding')).toBe(coding)
        expect(response.headers.get('content-length')).toBe(String(bytes.length))
        expect(await response.text()).toBe('decoded body')
      }
    })

    it('decodes a coding only the caller asked for, and passes an unknown one through', async () => {
      const bytes = brotliCompressSync(Buffer.from('decoded on request'))
      answer = (_record, reply) => {
        reply.writeHead(200, { 'content-encoding': 'br', 'content-length': String(bytes.length) })
        reply.end(bytes)
      }
      expect(await (await policyFetch(`${originUrl}/asked`, { headers: { 'accept-encoding': 'br' } })).text()).toBe('decoded on request')

      answer = (_record, reply) => {
        reply.writeHead(200, { 'content-encoding': 'exotic' })
        reply.end('left alone')
      }
      expect(await (await policyFetch(`${originUrl}/exotic`)).text()).toBe('left alone')
    })
  })

  describe('timeouts', () => {
    const quick = createPolicyFetch({ headersMs: 80, idleMs: 80 })

    it('gives up on an origin that never answers', async () => {
      answer = () => {}
      expect(await failureOf(() => quick(`${originUrl}/silent`))).toMatchObject({
        message: 'fetch failed',
        cause: expect.objectContaining({ message: 'headers timeout' }) as Error,
      })
      expect(seen).toHaveLength(1)
    })

    it('gives up on a body that stops arriving', async () => {
      answer = (_record, reply) => {
        reply.writeHead(200, { 'content-type': 'text/plain' })
        reply.write('first')
      }
      const response = await quick(`${originUrl}/stalled`)
      const chunks = chunksOf(response.body)
      expect((await chunks.next()).value).toBe('first')
      await expect(chunks.next()).rejects.toMatchObject({
        message: 'fetch failed',
        cause: expect.objectContaining({ message: 'body timeout' }) as Error,
      })
    })
  })

  describe('abort', () => {
    it('refuses an aborted signal before anything leaves', async () => {
      const reason = new Error('caller gave up')
      await expect(policyFetch(`${originUrl}/never`, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
      const defaultReason = await policyFetch(`${originUrl}/never`, { signal: AbortSignal.abort() }).catch((error: unknown) => error)
      expect(defaultReason).toBeInstanceOf(DOMException)
      expect(defaultReason).toMatchObject({ name: 'AbortError' })
      expect(seen).toHaveLength(0)
    })

    it('stops a waiting request when its signal aborts', async () => {
      const arrived = Promise.withResolvers<undefined>()
      answer = () => { arrived.resolve(undefined) }
      const controller = new AbortController()
      const reason = new Error('idle expiry')
      const pending = policyFetch(`${originUrl}/hang`, { signal: controller.signal })
      await arrived.promise
      controller.abort(reason)
      await expect(pending).rejects.toBe(reason)
    })

    it('errors a body still streaming when its signal aborts', async () => {
      answer = (_record, reply) => {
        reply.writeHead(200, { 'content-type': 'text/event-stream' })
        reply.write('data: first\n\n')
      }
      const controller = new AbortController()
      const response = await policyFetch(`${originUrl}/slow`, { signal: controller.signal })
      const chunks = chunksOf(response.body)
      expect((await chunks.next()).value).toBe('data: first\n\n')
      const reason = new Error('caller stopped reading')
      controller.abort(reason)
      await expect(chunks.next()).rejects.toBe(reason)
    })

    it('keeps a streaming body bound to the caller\'s signal once the request it was parsed from is collected', async () => {
      answer = (_record, reply) => {
        reply.writeHead(200, { 'content-type': 'text/event-stream' })
        reply.flushHeaders()
      }
      const controller = new AbortController()
      const response = await policyFetch(`${originUrl}/slow`, { signal: controller.signal })
      const pending = chunksOf(response.body).next()
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      setFlagsFromString('--expose-gc')
      const collect = runInNewContext('gc') as () => void
      collect()
      const reason = new Error('caller stopped reading')
      controller.abort(reason)
      await expect(pending).rejects.toBe(reason)
    })

    it('follows the signal of a Request input and reads a null signal as none', async () => {
      answer = (record, reply) => {
        if (record.url === '/echo') {
          reply.writeHead(200, { 'content-type': 'application/json' })
          reply.end(JSON.stringify(record))
          return
        }
        reply.writeHead(200, { 'content-type': 'text/event-stream' })
        reply.flushHeaders()
      }
      const controller = new AbortController()
      const response = await policyFetch(new Request(`${originUrl}/slow`, { signal: controller.signal }))
      const pending = chunksOf(response.body).next()
      const reason = new Error('caller stopped reading a Request input')
      controller.abort(reason)
      await expect(pending).rejects.toBe(reason)
      const unbound = await policyFetch(`${originUrl}/echo`, { signal: null })
      expect(unbound.status).toBe(200)
      expect(await unbound.json()).toEqual(seen[1])
    })
  })

  describe('failures', () => {
    it('rejects an unreachable origin as fetch does', async () => {
      expect(await failureOf(() => policyFetch('http://fetch-unresolvable.invalid:6666/v1/models'))).toMatchObject({
        message: 'fetch failed',
        cause: expect.any(Error) as Error,
      })
    })

    it('refuses a status fetch cannot represent', async () => {
      answer = (_record, reply) => { reply.writeHead(999); reply.end('odd') }
      expect(await failureOf(() => policyFetch(`${originUrl}/odd`))).toMatchObject({
        message: 'fetch failed',
        cause: expect.objectContaining({ name: 'RangeError' }) as Error,
      })
    })

    it('fails the body when the origin dies mid-answer', async () => {
      answer = (_record, reply) => {
        reply.writeHead(200, { 'content-type': 'text/plain' })
        reply.write('half an answer', () => { reply.destroy() })
      }
      const response = await policyFetch(`${originUrl}/cut`)
      const chunks = chunksOf(response.body)
      expect((await chunks.next()).value).toBe('half an answer')
      await expect(chunks.next()).rejects.toMatchObject({ message: 'fetch failed' })
    })

    it('borrows the agent a caller names, TLS handshake options included', async () => {
      // A caller that trusts the fixture itself and pins an identity the certificate cannot match:
      // the handshake is authorized, and still refused by the caller's own check.
      const authority = `-----BEGIN CERTIFICATE-----${certificateMaterial}`
      const pinned: PolicyFetchInit = {
        agent: new HttpsAgent({ ca: authority, checkServerIdentity: () => new Error('peer: PIN_MISMATCH') }),
      }
      expect(await failureOf(() => policyFetch(`${secureUrl}/probe`, pinned))).toMatchObject({
        message: 'fetch failed',
        cause: expect.objectContaining({ message: expect.stringContaining('PIN_MISMATCH') as string }) as Error,
      })
      const trusted: PolicyFetchInit = { agent: new HttpsAgent({ ca: authority, checkServerIdentity: () => undefined }) }
      expect(await (await policyFetch(`${secureUrl}/probe`, trusted)).text()).toContain('/probe')
    })

    it('serves TLS only as far as the trust store allows', async () => {
      expect(await failureOf(() => policyFetch(`${secureUrl}/probe`))).toMatchObject({ message: 'fetch failed' })
      // The fixture certificate is self-signed; the standard opt-out is honored for this one call.
      vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0')
      expect(await (await policyFetch(`${secureUrl}/probe`)).text()).toContain('/probe')
    })
  })

  describe('routing', () => {
    it('sends through the installed policy\'s proxy and keeps loopback direct', async () => {
      const dispose = await installProxyFromEnvironment(
        { get: name => (name === 'HTTP_PROXY' ? { value: proxyUrl } : undefined) },
        () => undefined,
      )
      try {
        expect(proxyRouteFor(new URL('http://origin.test:6666/v1/models')).proxied).toBe(true)
        const response = await policyFetch('http://origin.test:6666/v1/models?limit=2', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"q":1}',
        })
        expect(await response.text()).toBe('VIA-PROXY')
        expect(response.url).toBe('http://origin.test:6666/v1/models?limit=2')
        // Loopback is never proxied: under the same policy it still goes straight to the origin.
        expect((await echoed(`${refusedUrl}/plain`)).url).toBe('/plain')
        expect(proxied).toEqual(['POST http://origin.test:6666/v1/models?limit=2'])
      } finally {
        await dispose()
      }
      expect(proxyRouteFor(new URL('http://origin.test/')).proxied).toBe(false)
    })

    it('hands a URL outside HTTP(S) to Node\'s own fetch', async () => {
      const response = await policyFetch('data:text/plain;base64,aGk=')
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('hi')
      expect(seen).toHaveLength(0)
    })
  })
})

describe('installing the transport', () => {
  /** A stand-in for whatever `fetch` was before, so the swap and its undo are both observable. */
  function sentinel(): ReturnType<typeof vi.fn> {
    const standIn = vi.fn()
    globalThis.fetch = standIn
    return standIn
  }
  const installed = globalThis.fetch

  afterEach(() => { globalThis.fetch = installed })

  it('installPolicyFetch makes policyFetch this process\'s fetch until disposed', async () => {
    const before = sentinel()
    const restore = installPolicyFetch()
    try {
      expect(globalThis.fetch).toBe(policyFetch)
      expect((await echoed(`${originUrl}/plain`)).url).toBe('/plain')
    } finally {
      restore()
    }
    expect(globalThis.fetch).toBe(before)
  })

  it('installOutboundTransport mounts the policy and the fetch together', async () => {
    const before = sentinel()
    const dispose = await installOutboundTransport(
      { get: name => (name === 'HTTP_PROXY' ? { value: proxyUrl } : undefined) },
      () => undefined,
    )
    try {
      expect(globalThis.fetch).toBe(policyFetch)
      expect(proxyRouteFor(new URL('http://origin.test/x')).proxied).toBe(true)
      expect(await (await fetch('http://origin.test/x')).text()).toBe('VIA-PROXY')
    } finally {
      await dispose()
    }
    expect(globalThis.fetch).toBe(before)
    expect(proxyRouteFor(new URL('http://origin.test/x')).proxied).toBe(false)
  })
})
