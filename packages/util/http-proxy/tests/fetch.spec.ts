import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fetchRefuses, fetchUnblocked, installProxyFromEnvironment } from '../src/index.ts'

/**
 * The bad-port list as the Fetch standard spells it, kept here as the oracle for the production copy:
 * https://fetch.spec.whatwg.org/#bad-port
 */
const SPEC_BAD_PORTS = [
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21,
  22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113,
  115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526, 530, 531,
  532, 540, 548, 554, 556, 563, 587, 601, 636, 989,
  990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190,
  5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080,
]

/**
 * Refused ports an unprivileged test server can bind and no common service claims, tried in order
 * until one is free: a development machine or a CI runner may already hold the first few. The set
 * shares no port with the one `dsh-llm-pi-ai`'s suite tries, so the two never race for a port.
 */
const REFUSED_BINDABLE = [10080, 6697, 6679, 6669, 6668, 6665, 6000, 5061, 4045, 3659]

/** One request as the origin received it. */
interface Seen {
  method: string
  url: string
  headers: IncomingMessage['headers']
  /** How many `content-length` header lines the request carried. */
  contentLengthHeaders: number
  body: string
}

type Answer = (seen: Seen, reply: ServerResponse) => void

/** The origin's current behavior; every case installs its own and the default echoes the request. */
let answer: Answer = (seen, reply) => {
  reply.writeHead(200, { 'content-type': 'application/json' })
  reply.end(JSON.stringify(seen))
}
let seen: Seen[] = []

function serve(request: IncomingMessage, reply: ServerResponse): void {
  let body = ''
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
  request.on('end', () => {
    const names = request.rawHeaders.filter((_value, index) => index % 2 === 0)
    const record: Seen = {
      method: request.method ?? '',
      url: request.url ?? '',
      headers: request.headers,
      contentLengthHeaders: names.filter(name => name.toLowerCase() === 'content-length').length,
      body,
    }
    seen.push(record)
    answer(record, reply)
  })
}

/** The same origin on two ports: one global fetch serves, one it refuses. */
const plain: Server = createServer(serve)
const origin: Server = createServer(serve)

/** Requests the fake proxy received, as `METHOD absolute-url`. */
let proxied: string[] = []
const proxy: Server = createServer((request, reply) => {
  let body = ''
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
  request.on('end', () => {
    proxied.push(`${request.method ?? ''} ${request.url ?? ''}`)
    reply.writeHead(200, { 'content-type': 'application/json' })
    reply.end(JSON.stringify({ via: 'proxy', url: request.url, body }))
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

/** Find the first refused port that is free, proving on the way that global fetch refuses it. */
async function freeRefusedPort(): Promise<string> {
  for (const port of REFUSED_BINDABLE) {
    const probe = createServer()
    try {
      await listen(probe, port)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE' || code === 'EACCES' || code === 'EPERM') continue
      throw error
    }
    await close(probe)
    const base = `http://127.0.0.1:${String(port)}`
    const refusal = await fetch(`${base}/`).catch((error: unknown) => error as Error)
    expect(refusal).toBeInstanceOf(TypeError)
    expect((refusal as Error & { cause?: Error }).cause?.message).toBe('bad port')
    return base
  }
  throw new Error(`no port the Fetch standard blocks is free for this test: ${REFUSED_BINDABLE.join(', ')}`)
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

/** The origin's answer for one request, as the JSON echo of what it received. */
async function echoed(url: string, init: RequestInit = {}): Promise<Seen> {
  const response = await fetchUnblocked(url, init)
  expect(response.status).toBe(200)
  return await response.json() as Seen
}

let originUrl: string
let refusedUrl: string
let proxyUrl: string

beforeAll(async () => {
  originUrl = `http://127.0.0.1:${String((await listen(plain, 0)).port)}`
  refusedUrl = await freeRefusedPort()
  await listen(origin, Number(new URL(refusedUrl).port))
  proxyUrl = `http://127.0.0.1:${String((await listen(proxy, 0)).port)}`
})

afterAll(async () => {
  await close(plain)
  await close(origin)
  await close(proxy)
})

afterEach(() => {
  seen = []
  proxied = []
  answer = (record, reply) => {
    reply.writeHead(200, { 'content-type': 'application/json' })
    reply.end(JSON.stringify(record))
  }
})

describe('fetchRefuses', () => {
  it('names exactly the ports the Fetch standard blocks', () => {
    const refused = [...SPEC_BAD_PORTS]
    for (let port = 0; port <= 65535; port++) {
      expect(fetchRefuses(new URL(`http://ports.test:${String(port)}/`))).toBe(refused.includes(port))
    }
    // The list is applied to HTTP(S) alone: the same port under another scheme is not refused.
    for (const url of ['http://ports.test/', 'https://ports.test/', 'https://ports.test:443/', 'ftp://ports.test:6666/', 'ws://ports.test:6666/', 'data:text/plain,x']) {
      expect(fetchRefuses(new URL(url))).toBe(false)
    }
  })

  it('agrees with the refusal global fetch itself makes', async () => {
    for (const port of SPEC_BAD_PORTS) {
      const refusal = await fetch(`http://127.0.0.1:${String(port)}/`).catch((error: unknown) => error as Error)
      // Refused before any dispatch: the port needs nothing listening for the answer to be the same.
      expect(refusal).toBeInstanceOf(TypeError)
      expect((refusal as Error & { cause?: Error }).cause?.message).toBe('bad port')
    }
  })
})

describe('fetchUnblocked', () => {
  it('hands global fetch every URL it serves', async () => {
    const via = vi.spyOn(globalThis, 'fetch')
    try {
      const url = `${originUrl}/plain?key=a%20b`
      const init: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' }
      expect((await echoed(url, init)).url).toBe('/plain?key=a%20b')
      expect(via).toHaveBeenCalledTimes(1)
      expect(via).toHaveBeenCalledWith(url, init)

      via.mockClear()
      const object = new URL(url)
      await fetchUnblocked(object)
      expect(via).toHaveBeenCalledTimes(1)
      expect(via).toHaveBeenCalledWith(object, undefined)

      via.mockClear()
      const request = new Request(url, { method: 'DELETE' })
      await fetchUnblocked(request, { headers: { 'x-probe': 'one' } })
      expect(via).toHaveBeenCalledTimes(1)
      expect(via).toHaveBeenCalledWith(request, { headers: { 'x-probe': 'one' } })

      // A refused port under another scheme is still global fetch's to refuse.
      via.mockClear()
      const unsupported = 'ftp://ports.test:6666/file'
      await expect(fetchUnblocked(unsupported)).rejects.toThrow()
      expect(via).toHaveBeenCalledTimes(1)
      expect(via).toHaveBeenCalledWith(unsupported, undefined)
    } finally {
      via.mockRestore()
    }
  })

  it('reaches a port global fetch refuses, streaming the answer as it arrives', async () => {
    const released = Promise.withResolvers<undefined>()
    answer = (_record, reply) => {
      reply.writeHead(200, { 'content-type': 'text/event-stream' })
      reply.write('data: first\n\n')
      void released.promise.then(() => { reply.end('data: last\n\n') })
    }

    const response = await fetchUnblocked(`${refusedUrl}/stream`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const chunks = chunksOf(response.body)
    // The first chunk is in hand while the origin still holds the second: nothing waited for the end.
    expect((await chunks.next()).value).toBe('data: first\n\n')
    released.resolve(undefined)
    const rest: string[] = []
    for await (const chunk of chunks) rest.push(chunk)
    expect(rest.join('')).toBe('data: last\n\n')
    expect(seen.map(record => record.url)).toEqual(['/stream'])
  })

  it('frames the request as fetch does', async () => {
    const body = JSON.stringify({ prompt: '回复 pong' })
    const record = await echoed(`${refusedUrl}/v1/chat/completions?trace=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer probe' },
      body,
    })
    const port = new URL(refusedUrl).port
    expect(record.method).toBe('POST')
    expect(record.url).toBe('/v1/chat/completions?trace=1')
    expect(record.body).toBe(body)
    expect(record.headers['content-length']).toBe(String(Buffer.byteLength(body)))
    expect(record.contentLengthHeaders).toBe(1)
    expect(record.headers['content-type']).toBe('application/json')
    expect(record.headers.authorization).toBe('Bearer probe')
    expect(record.headers.host).toBe(`127.0.0.1:${port}`)
  })

  it('ends a bodyless POST with content-length 0 and sends a GET with none', async () => {
    const posted = await echoed(`${refusedUrl}/none`, { method: 'POST' })
    expect(posted.body).toBe('')
    expect(posted.headers['content-length']).toBe('0')
    expect(posted.contentLengthHeaders).toBe(1)

    const empty = await echoed(`${refusedUrl}/empty`, { method: 'POST', body: '' })
    expect(empty.headers['content-length']).toBe('0')
    expect(empty.contentLengthHeaders).toBe(1)

    const got = await echoed(`${refusedUrl}/plain`)
    expect(got.method).toBe('GET')
    expect(got.headers['content-length']).toBeUndefined()
    expect(got.contentLengthHeaders).toBe(0)
  })

  it('sends a ReadableStream body in chunks', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('alpha '))
        controller.enqueue(encoder.encode('beta'))
        controller.close()
      },
    })
    const streamed: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half' }
    const record = await echoed(`${refusedUrl}/streamed`, streamed)
    expect(record.body).toBe('alpha beta')
    expect(record.headers['transfer-encoding']).toBe('chunked')
    expect(record.headers['content-length']).toBeUndefined()
    expect(record.contentLengthHeaders).toBe(0)
  })

  it('carries the body of a Request it is handed', async () => {
    const request = new Request(`${refusedUrl}/carried`, { method: 'POST', body: 'from a request' })
    const response = await fetchUnblocked(request)
    expect(response.status).toBe(200)
    const record = await response.json() as Seen
    expect(record.method).toBe('POST')
    expect(record.body).toBe('from a request')
    expect(record.headers['content-length']).toBe(String(Buffer.byteLength('from a request')))
  })

  it('sets content-length from the bytes it sends', async () => {
    const record = await echoed(`${refusedUrl}/counted`, {
      method: 'POST',
      headers: { 'content-length': '3' },
      body: '回复',
    })
    expect(record.body).toBe('回复')
    expect(record.headers['content-length']).toBe('6')
    expect(record.contentLengthHeaders).toBe(1)
  })

  it('keeps the content-length a caller gives a streaming body', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('sized'))
        controller.close()
      },
    })
    const sized: RequestInit & { duplex: 'half' } = { method: 'POST', headers: { 'content-length': '5' }, body, duplex: 'half' }
    const record = await echoed(`${refusedUrl}/sized`, sized)
    expect(record.body).toBe('sized')
    expect(record.headers['content-length']).toBe('5')
    expect(record.headers['transfer-encoding']).toBeUndefined()
    expect(record.contentLengthHeaders).toBe(1)
  })

  it('answers a null-body status without a body', async () => {
    answer = (_record, reply) => { reply.writeHead(204); reply.end() }
    const noContent = await fetchUnblocked(`${refusedUrl}/gone`)
    expect(noContent.status).toBe(204)
    expect(noContent.body).toBeNull()

    answer = (_record, reply) => { reply.writeHead(304); reply.end() }
    const notModified = await fetchUnblocked(`${refusedUrl}/cached`)
    expect(notModified.status).toBe(304)
    expect(notModified.body).toBeNull()
  })

  it('keeps the response headers the origin repeats', async () => {
    answer = (_record, reply) => {
      reply.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'], 'x-request-id': 'req_7' })
      reply.end('ok')
    }
    const response = await fetchUnblocked(`${refusedUrl}/cookies`)
    expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])
    expect(response.headers.get('x-request-id')).toBe('req_7')
    expect(await response.text()).toBe('ok')
  })

  it('refuses an aborted signal before anything leaves', async () => {
    const reason = new Error('caller gave up')
    await expect(fetchUnblocked(`${refusedUrl}/never`, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
    const defaultReason = await fetchUnblocked(`${refusedUrl}/never`, { signal: AbortSignal.abort() }).catch((error: unknown) => error)
    expect(defaultReason).toBeInstanceOf(DOMException)
    expect(defaultReason).toMatchObject({ name: 'AbortError' })
    expect(seen).toEqual([])
  })

  it('rejects an unreachable origin as fetch does', async () => {
    const failure = await fetchUnblocked('http://fetch-unresolvable.invalid:6666/v1/models').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(TypeError)
    expect(failure).toMatchObject({ message: 'fetch failed', cause: expect.any(Error) as Error })
  })

  it('fails the body when the origin dies mid-answer', async () => {
    answer = (_record, reply) => {
      reply.writeHead(200, { 'content-type': 'text/plain' })
      reply.write('half an answer', () => { reply.destroy() })
    }
    const response = await fetchUnblocked(`${refusedUrl}/cut`)
    expect(response.status).toBe(200)
    const chunks = chunksOf(response.body)
    expect((await chunks.next()).value).toBe('half an answer')
    await expect(chunks.next()).rejects.toThrow()
  })

  it('stops a waiting request when its signal aborts', async () => {
    const arrived = Promise.withResolvers<undefined>()
    answer = () => { arrived.resolve(undefined) }
    const controller = new AbortController()
    const reason = new Error('idle expiry')
    const pending = fetchUnblocked(`${refusedUrl}/hang`, { signal: controller.signal })
    await arrived.promise
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
  })

  it('errors a body still streaming when its signal aborts', async () => {
    const arrived = Promise.withResolvers<undefined>()
    answer = (_record, reply) => {
      reply.writeHead(200, { 'content-type': 'text/event-stream' })
      reply.write('data: first\n\n')
      arrived.resolve(undefined)
    }
    const controller = new AbortController()
    const response = await fetchUnblocked(`${refusedUrl}/slow`, { signal: controller.signal })
    const chunks = chunksOf(response.body)
    expect((await chunks.next()).value).toBe('data: first\n\n')
    controller.abort(new Error('caller stopped reading'))
    await expect(chunks.next()).rejects.toThrow()
  })

  it('sends through the installed policy\'s proxy', async () => {
    const dispose = await installProxyFromEnvironment(
      { get: name => (name === 'HTTP_PROXY' ? { value: proxyUrl } : undefined) },
      () => undefined,
    )
    try {
      const response = await fetchUnblocked('http://origin.test:6666/v1/models?limit=2', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"q":1}',
      })
      expect(await response.json()).toEqual({
        via: 'proxy',
        url: 'http://origin.test:6666/v1/models?limit=2',
        body: '{"q":1}',
      })
      // Loopback is never proxied: under the same policy a refused loopback port still goes direct.
      expect((await echoed(`${refusedUrl}/plain`)).url).toBe('/plain')
      expect(proxied).toEqual(['POST http://origin.test:6666/v1/models?limit=2'])
    } finally {
      await dispose()
    }
  })
})
