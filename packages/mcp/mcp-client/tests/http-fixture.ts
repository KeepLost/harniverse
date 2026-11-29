/**
 * Loopback Streamable HTTP MCP server for specs. It issues session ids, can
 * forget them so that later requests on them are refused, answers each
 * `tools/call` by echoing its tool name and arguments, and records what it
 * received.
 */
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

/** One `tools/call` the fixture received. */
export interface FixtureCall {
  /** Session id the request carried. */
  readonly session: string | undefined
  /** Tool name sent on the wire. */
  readonly name: string
  /** Arguments sent on the wire; absent when the request carried none. */
  readonly args: unknown
}

/** Knobs a spec sets before the fixture serves its first request. */
export interface HttpFixtureOptions {
  /** Status that refuses a request on a session the fixture no longer knows; 400 carries a body naming the session (default 404). */
  readonly refusal?: 404 | 400
  /** Whether to serve the event-stream GET of a known session as an open SSE stream; the default answers 405. */
  readonly eventStream?: boolean
  /** Whether to issue session ids at all; a stateless fixture never refuses a request for its session (default true). */
  readonly sessions?: boolean
}

/** Running fixture and what it received. */
export interface HttpMcpFixture {
  /** Endpoint URL of the MCP server. */
  readonly url: string
  /** Session ids issued, in order. */
  readonly sessionIds: readonly string[]
  /** `METHOD session` of every POST received, in arrival order; `-` when the request carried no session id. */
  readonly requests: readonly string[]
  /** `tools/call` requests in arrival order, refused ones included. */
  readonly calls: readonly FixtureCall[]
  /** Session ids of the `ping` requests received, in arrival order. */
  readonly pings: readonly (string | undefined)[]
  /** Forget every session id: later requests on them are refused. */
  expireSessions(): void
  /** Forget the next session as soon as it is issued. */
  expireNextSession(): void
  /** Answer the next `count` `initialize` requests with 500. */
  failInitializes(count: number): void
  /** Tool names listed to sessions initialized from now on; the first session lists `echo`. */
  listTools(...names: string[]): void
  /** Answer every `tools/call` of `name` with this JSON-RPC error instead of running it. */
  failTool(name: string, message: string): void
  /** Answer the next `tools/call` with `status` and `body` instead of running it. */
  refuseNextCall(status: number, body: string): void
  /** Forget every session before each of the next `count` `tools/call` requests is judged, so each is refused. */
  expireOnCalls(count: number): void
  /** Leave later `tools/call` requests unanswered until {@link HttpMcpFixture.answer}. */
  hold(): void
  /** Answer later `tools/call` requests immediately again. */
  resume(): void
  /** Answer the `count` calls held longest; every held call when omitted. */
  answer(count?: number): void
  /** Answer the next event-stream GET with 404, even of a session the fixture still knows. */
  refuseNextStream(): void
  /** End every open event stream. */
  closeStreams(): void
  close(): Promise<void>
}

/** The fields of one JSON-RPC request the fixture dispatches on. */
interface JsonRpcRequest {
  readonly id: number | undefined
  readonly method: string
  readonly params: Record<string, unknown>
}

function parseRequest(body: string): JsonRpcRequest {
  const value: unknown = JSON.parse(body)
  if (typeof value !== 'object' || value === null || !('method' in value) || typeof value.method !== 'string') {
    throw new Error(`fixture: not a JSON-RPC request: ${body}`)
  }
  const params = 'params' in value ? value.params : undefined
  return {
    id: 'id' in value && typeof value.id === 'number' ? value.id : undefined,
    method: value.method,
    params: typeof params === 'object' && params !== null ? params as Record<string, unknown> : {},
  }
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Start the fixture on a loopback port.
 * @param options - Knobs read for as long as the fixture serves.
 * @returns The running fixture.
 */
export async function startHttpMcpFixture(options: HttpFixtureOptions = {}): Promise<HttpMcpFixture> {
  const sessions = new Set<string>()
  const sessionIds: string[] = []
  const streams = new Map<string, ServerResponse>()
  const failures = new Map<string, string>()
  const held: Array<() => void> = []
  const requests: string[] = []
  const calls: FixtureCall[] = []
  const pings: Array<string | undefined> = []
  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      response.writeHead(500).end(String(error))
    })
  })
  let initializeFailures = 0
  let expiringSessions = 0
  let expiringCalls = 0
  let tools: string[] = ['echo']
  let holding = false
  let nextCall: { status: number; body: string } | undefined
  let nextStreamRefused = false
  let closing: Promise<void> | undefined

  const send = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers })
    response.end(JSON.stringify(body))
  }

  const refuse = (response: ServerResponse): void => {
    const message = options.refusal === 400 ? 'Bad Request: Session not found' : 'Session not found'
    send(response, options.refusal ?? 404, { jsonrpc: '2.0', error: { code: -32_000, message }, id: null })
  }

  const answer = (response: ServerResponse, id: number, result: unknown): void => {
    send(response, 200, { jsonrpc: '2.0', id, result })
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const header = request.headers['mcp-session-id']
    const session = typeof header === 'string' ? header : undefined
    const stateless = options.sessions === false
    if (request.method === 'GET') {
      if (session === undefined || !sessions.has(session) || nextStreamRefused) {
        nextStreamRefused = false
        response.writeHead(404).end()
        return
      }
      if (options.eventStream !== true) {
        response.writeHead(405).end()
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(': stream\n\n')
      streams.set(session, response)
      response.on('close', () => { streams.delete(session) })
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end()
      return
    }
    const message = parseRequest(await readBody(request))
    requests.push(`${message.method} ${session ?? '-'}`)
    const call = message.method === 'tools/call' ? message.params as { name: string; arguments?: unknown } : undefined
    // Calls and pings are recorded before their session is judged, refused ones included.
    if (call !== undefined) calls.push({ session, name: call.name, args: call.arguments })
    if (message.method === 'ping') pings.push(session)
    if (message.method === 'initialize') {
      if (initializeFailures > 0) {
        initializeFailures -= 1
        response.writeHead(500).end('initialize failed')
        return
      }
      const params = message.params as { protocolVersion?: unknown }
      const issued = stateless ? undefined : randomUUID()
      if (issued !== undefined) {
        sessions.add(issued)
        sessionIds.push(issued)
        if (expiringSessions > 0) {
          expiringSessions -= 1
          sessions.clear()
        }
      }
      send(response, 200, {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'http-fixture', version: '1.0.0' },
        },
      }, issued === undefined ? {} : { 'mcp-session-id': issued })
      return
    }
    if (!stateless && (session === undefined || !sessions.has(session))) {
      if (session === undefined) send(response, 400, { jsonrpc: '2.0', error: { code: -32_000, message: 'Bad Request: Server not initialized' }, id: null })
      else refuse(response)
      return
    }
    if (message.id === undefined) {
      response.writeHead(202).end()
      return
    }
    switch (message.method) {
      case 'ping':
        answer(response, message.id, {})
        return
      case 'tools/list':
        answer(response, message.id, { tools: tools.map(name => ({ name, inputSchema: { type: 'object' } })) })
        return
      case 'tools/call': {
        const name = call!.name
        const args = call!.arguments
        if (expiringCalls > 0) {
          expiringCalls -= 1
          sessions.clear()
          refuse(response)
          return
        }
        if (nextCall !== undefined) {
          const { status, body } = nextCall
          nextCall = undefined
          response.writeHead(status).end(body)
          return
        }
        const failure = failures.get(name)
        if (failure !== undefined) {
          send(response, 200, { jsonrpc: '2.0', id: message.id, error: { code: -32_602, message: failure } })
          return
        }
        const reply = (): void => {
          // A caller that cancelled its request is gone; its answer has nowhere to go.
          if (!response.destroyed && message.id !== undefined) answer(response, message.id, { content: [{ type: 'text', text: `${name}:${JSON.stringify(args ?? {})}` }] })
        }
        if (holding) held.push(reply)
        else reply()
        return
      }
      default:
        send(response, 200, { jsonrpc: '2.0', id: message.id, error: { code: -32_601, message: `Method not found: ${message.method}` } })
    }
  }

  const listening: PromiseWithResolvers<void> = Promise.withResolvers()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('HTTP MCP fixture has no TCP address')
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    sessionIds,
    requests,
    calls,
    pings,
    expireSessions: () => { sessions.clear() },
    expireNextSession: () => { expiringSessions = 1 },
    failInitializes: (count) => { initializeFailures = count },
    listTools: (...names) => { tools = names },
    failTool: (name, message) => { failures.set(name, message) },
    refuseNextCall: (status, body) => { nextCall = { status, body } },
    expireOnCalls: (count) => { expiringCalls = count },
    hold: () => { holding = true },
    resume: () => { holding = false },
    answer: (count = held.length) => {
      for (const reply of held.splice(0, count)) reply()
    },
    refuseNextStream: () => { nextStreamRefused = true },
    closeStreams: () => {
      for (const stream of streams.values()) stream.end()
    },
    close: () => {
      closing ??= (async () => {
        for (const stream of streams.values()) stream.end()
        for (const reply of held.splice(0)) reply()
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error === undefined) resolve()
            else reject(error)
          })
        })
      })()
      return closing
    },
  }
}
