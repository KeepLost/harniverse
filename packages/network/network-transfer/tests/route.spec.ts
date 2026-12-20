/**
 * The chunk route over real HTTP: nothing is read before every header is decoded, each refusal answers with its typed
 * body, and the buffer of a chunk is released once the response is done.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { NetworkError } from '@deepseek-ai/dsh-network-governance'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { ChunkRangeError, ChunkRoute, type ChunkRequest, type ChunkSource, type ServedChunk } from '../src/route.ts'
import { encodeHeader, PERMIT_HEADER, PROOF_HEADER, TICKET_HEADER } from '../src/wire.ts'

const ID = '11111111-2222-4333-8444-555555555555'
const PATH = `/network/transfer/${ID}/chunk`

interface Answer {
  readonly status: number
  readonly headers: Headers
  readonly text: string
}

interface Serving {
  readonly origin: string
  readonly requests: ChunkRequest[]
  readonly failures: unknown[]
  /** Resolves once a peer hung up before the source answered its request. */
  readonly hungUp: Promise<void>
  get(path: string, headers?: Record<string, string>, signal?: AbortSignal): Promise<Answer>
  send(path: string, method: string, headers?: Record<string, string>): Promise<Answer>
  close(): Promise<void>
}

const servers: Server[] = []

/** Close one listener once; a listener a test already closed is nothing. */
async function close(server: Server): Promise<void> {
  if (!server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve()
      else reject(error)
    })
  })
}

afterEach(async () => {
  while (servers.length) await close(servers.pop() as Server)
})

/** Serve one chunk route behind a real loopback listener, recording every request the source saw and every defect it raised. */
async function serving(chunk: ChunkSource['chunk']): Promise<Serving> {
  const requests: ChunkRequest[] = []
  const route = new ChunkRoute({ chunk: async (request) => {
    requests.push(request)
    return await chunk(request)
  } })
  const failures: unknown[] = []
  const registration: WebRoute = route.route
  let hungUp: () => void = () => undefined
  const abandoned = new Promise<void>((resolve) => { hungUp = resolve })
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let answering = false
    res.once('close', () => {
      if (!answering) hungUp()
    })
    void Promise.resolve(registration.handler(req, res)).then(() => {
      answering = true
    }, (error: unknown) => {
      answering = true
      failures.push(error)
      res.writeHead(500)
      res.end()
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve() })
  })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const answer = async (response: Response): Promise<Answer> => ({
    status: response.status, headers: response.headers, text: await response.text(),
  })
  return {
    origin,
    requests,
    failures,
    hungUp: abandoned,
    get: async (path, headers = {}, signal) => {
      const init: RequestInit = { headers }
      if (signal !== undefined) init.signal = signal
      return await answer(await fetch(`${origin}${path}`, init))
    },
    send: async (path, method, headers = {}) => await answer(await fetch(`${origin}${path}`, { method, headers })),
    close: async () => {
      await close(server)
      servers.splice(servers.indexOf(server), 1)
    },
  }
}

const HEADERS = { [TICKET_HEADER]: encodeHeader('ticket'), [PROOF_HEADER]: encodeHeader('proof'), [PERMIT_HEADER]: encodeHeader('permit') }

describe('the chunk route', () => {
  it('registers as the prefix route of every chunk path', () => {
    const route = new ChunkRoute({ chunk: async () => ({ bytes: Buffer.alloc(0), sha256: '', released: () => undefined }) }).route
    expect(route.kind).toBe('prefix')
    expect(route.path).toBe('/network/transfer')
  })

  it('serves one chunk with its digest once the source verified every header, and releases the buffer when the response is done', async () => {
    const bytes = Buffer.alloc(5, 9)
    let released = 0
    const source = await serving(async (request) => {
      expect(request.offset).toBe(4096)
      return { bytes, sha256: 'digest', released: () => { released += 1 } }
    })
    try {
      const answer = await source.get(`${PATH}?offset=4096`, HEADERS)
      expect(answer.status).toBe(200)
      expect(answer.headers.get('content-type')).toBe('application/octet-stream')
      expect(answer.headers.get('content-length')).toBe('5')
      expect(answer.headers.get('x-dsh-network-sha256')).toBe('digest')
      expect(answer.headers.get('cache-control')).toBe('no-store')
      expect(Buffer.from(answer.text, 'latin1')).toEqual(bytes)
      expect(source.requests).toEqual([{ transferId: ID, offset: 4096, ticket: 'ticket', proof: 'proof', permit: 'permit' }])
      expect(released).toBe(1)
    } finally {
      await source.close()
    }
  })

  it('answers another path, another method, and a malformed offset before the source is asked', async () => {
    const source = await serving(async () => {
      throw new Error('the source was asked')
    })
    try {
      const absent = await source.get('/network/transfer/elsewhere', HEADERS)
      expect(absent).toMatchObject({ status: 404, text: JSON.stringify({ reason: 'NOT_FOUND', detail: 'no such route' }) })
      expect((await source.get(`/network/transfer/${ID}/chunks?offset=0`, HEADERS)).status).toBe(404)
      const alien = await source.get('/network/transfer/not-a-uuid/chunk?offset=0', HEADERS)
      expect(alien.status).toBe(404)
      const wrong = await source.send(`${PATH}?offset=0`, 'POST', HEADERS)
      expect(wrong.status).toBe(405)
      expect(wrong.headers.get('allow')).toBe('GET')
      const malformed = 'offset must be a non-negative safe integer'
      for (const query of ['', '?offset=', '?offset=-1', '?offset=1.5', '?offset=01', '?offset=abc', `?offset=${'9'.repeat(17)}`]) {
        expect(await source.get(`${PATH}${query}`, HEADERS)).toMatchObject({ status: 400, text: JSON.stringify({ reason: 'INVALID_COMMAND', detail: malformed }) })
      }
      expect(source.requests).toEqual([])
    } finally {
      await source.close()
    }
  })

  it('refuses a missing or malformed ticket, proof, or permit header before the source is asked', async () => {
    const source = await serving(async () => {
      throw new Error('the source was asked')
    })
    try {
      const missing = 'x-dsh-network-ticket must be one base64url header of at most 16384 characters'
      expect(await source.get(`${PATH}?offset=0`, {})).toMatchObject({ status: 403, text: JSON.stringify({ reason: 'INVALID_PROOF', detail: missing }) })
      expect(await source.get(`${PATH}?offset=0`, { ...HEADERS, [PROOF_HEADER]: 'not base64!' })).toMatchObject({
        status: 403, text: JSON.stringify({ reason: 'INVALID_PROOF', detail: 'x-dsh-network-proof must be one base64url header of at most 16384 characters' }),
      })
      expect(await source.get(`${PATH}?offset=0`, { ...HEADERS, [PERMIT_HEADER]: 'aGVsbG8' })).toMatchObject({
        status: 403, text: JSON.stringify({ reason: 'INVALID_PROOF', detail: 'x-dsh-network-permit is not JSON' }),
      })
      expect(source.requests).toEqual([])
    } finally {
      await source.close()
    }
  })

  it('answers each typed refusal of the source with its status and body, and lets a defect propagate', async () => {
    let refusal: NetworkError = new NetworkError('DENIED', 'not the source')
    const source = await serving(async () => {
      throw refusal
    })
    try {
      expect(await source.get(`${PATH}?offset=0`, HEADERS)).toMatchObject({ status: 403, text: JSON.stringify({ reason: 'DENIED', detail: 'not the source' }) })
      refusal = new NetworkError('EXPIRED', 'the ticket has expired')
      expect(await source.get(`${PATH}?offset=0`, HEADERS)).toMatchObject({ status: 403, text: JSON.stringify({ reason: 'EXPIRED', detail: 'the ticket has expired' }) })
      refusal = new NetworkError('NOT_FOUND', 'no such transfer')
      expect(await source.get(`${PATH}?offset=0`, HEADERS)).toMatchObject({ status: 404 })
      refusal = new NetworkError('INVALID_COMMAND', 'bad')
      expect(await source.get(`${PATH}?offset=0`, HEADERS)).toMatchObject({ status: 400 })
      refusal = new ChunkRangeError('off the grid')
      expect(await source.get(`${PATH}?offset=0`, HEADERS)).toMatchObject({ status: 416, text: JSON.stringify({ reason: 'INVALID_COMMAND', detail: 'off the grid' }) })
      expect(source.failures).toEqual([])
    } finally {
      await source.close()
    }
    const defect = await serving(async (): Promise<ServedChunk> => {
      throw new Error('the file is gone')
    })
    try {
      expect(await defect.get(`${PATH}?offset=0`, HEADERS)).toMatchObject({ status: 500 })
      expect(defect.failures).toHaveLength(1)
    } finally {
      await defect.close()
    }
  })

  it('releases the buffer of a chunk whose peer hung up before the source answered it', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    let arrived: () => void = () => undefined
    const reached = new Promise<void>((resolve) => { arrived = resolve })
    let letGo: () => void = () => undefined
    const released = new Promise<void>((resolve) => { letGo = resolve })
    const source = await serving(async () => {
      arrived()
      await held
      return { bytes: Buffer.alloc(3), sha256: 'digest', released: letGo }
    })
    const abort = new AbortController()
    const pending = source.get(`${PATH}?offset=0`, HEADERS, abort.signal).catch(() => undefined)
    try {
      await reached
      abort.abort()
      await source.hungUp
      release()
      await released
      expect(source.failures).toEqual([])
    } finally {
      await source.close()
      await pending
    }
  })
})
