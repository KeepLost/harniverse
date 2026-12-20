/**
 * Loopback stands that sit under the authority's real link: a scripted peer that answers the business enrollment and
 * the queue's Remotes as a test scripts, and a carrier that forwards to a real home and can lose the answer of one
 * call or take the home offline. Every stand stops with the suite's `cleanup()`.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'

/** One Remote call a stand received: the method, its parameter object, and the rpc id an answer must carry. */
export interface StandCall {
  readonly method: string
  readonly params: Record<string, unknown>
  readonly rpcId: unknown
}

/** How a scripted peer answers one Remote call. */
export type StandAnswer =
  | { readonly value: unknown }
  | { readonly refused: { readonly reason: string; readonly detail: string; readonly retry?: string } }
  | { readonly raw: string; readonly status?: number }
  | { readonly hangup: true }

/** The stands still listening, stopped with the suite. */
const listening: Array<{ stop(): Promise<void> }> = []

/** Stop every stand a test started. */
export async function stopStands(): Promise<void> {
  await Promise.all(listening.splice(0).map(stand => stand.stop()))
}

/** Listen on an OS-assigned loopback port. */
async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
}

/** The origin a listening server serves on. */
function originOf(server: Server): string {
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${String(port)}`
}

/** Close a server and every connection it holds. */
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => { resolve() })
    server.closeAllConnections()
  })
}

/** Read one request body as JSON; `undefined` when it is not one JSON document. */
async function jsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    // Swallows the parser's own error only: a body that is not JSON carries nothing a stand answers.
    return undefined
  }
}

/** Answer with one JSON document. */
function reply(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(body)
}

/**
 * A scripted peer: the instance a registered address reaches, answering the business enrollment without a Grant and
 * every `networkQueue/*` Remote as the test scripts.
 */
export class ScriptedPeer {
  /** Every Remote call received, in order. */
  readonly calls: StandCall[] = []
  /** The enrollment requests received, each as the enrolling instance it named. */
  readonly enrollments: string[] = []
  /** How one Remote call is answered; a void Remote's answer by default. */
  answer: (call: StandCall) => StandAnswer = () => ({ value: undefined })
  private readonly server: Server

  private constructor() {
    this.server = createServer((req, res) => {
      void this.serve(req, res)
    })
  }

  /**
   * Start one scripted peer on an OS-assigned port.
   * @returns the listening peer.
   */
  static async start(): Promise<ScriptedPeer> {
    const peer = new ScriptedPeer()
    await listen(peer.server)
    listening.push(peer)
    return peer
  }

  /** The origin to register as the peer's address. */
  get origin(): string {
    return originOf(this.server)
  }

  /** Stop the peer. */
  async stop(): Promise<void> {
    await close(this.server)
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? '/'
    const body = await rpcBody(req)
    if (path === '/network/network-enroll') {
      this.enrollments.push(String(body?.proof?.instanceId))
      reply(res, 200, '{}')
      return
    }
    const call: StandCall = {
      method: path.replace(/^\/api\//u, ''),
      params: (body?.payload?.args?.input ?? {}) as Record<string, unknown>,
      rpcId: body?.rpcId,
    }
    this.calls.push(call)
    const answer = this.answer(call)
    if ('hangup' in answer) {
      res.socket?.destroy()
      return
    }
    if ('raw' in answer) {
      reply(res, answer.status ?? 200, answer.raw)
      return
    }
    const result = 'value' in answer
      ? { ok: true, ...(answer.value === undefined ? {} : { value: answer.value }) }
      : {
        ok: false,
        error: {
          code: 'network-failed',
          message: `network: ${answer.refused.reason} (${answer.refused.detail})`,
          details: { reason: answer.refused.reason, retry: answer.refused.retry ?? 'never' },
        },
      }
    reply(res, 200, JSON.stringify({ type: 'server-response', rpcId: call.rpcId, result }))
  }
}

/** The members of one request body a stand reads: an RPC envelope's id and argument, or an enrollment's proof. */
interface RequestBody {
  readonly rpcId?: unknown
  readonly payload?: { readonly args?: { readonly input?: unknown } }
  readonly proof?: { readonly instanceId?: unknown }
}

async function rpcBody(req: IncomingMessage): Promise<RequestBody | undefined> {
  return await jsonBody(req) as RequestBody | undefined
}

/** The headers a carrier owns for the connection it made itself. */
const REQUEST_HOP_BY_HOP: readonly string[] = ['connection', 'keep-alive']
const RESPONSE_HOP_BY_HOP: readonly string[] = ['connection', 'keep-alive', 'transfer-encoding']

/** One message's headers without the hop-by-hop terms, which belong to the connection they rode. */
function endToEnd(
  headers: Record<string, string | string[] | undefined>, hopByHop: readonly string[],
): Record<string, string | string[]> {
  const kept = (entry: [string, string | string[] | undefined]): entry is [string, string | string[]] =>
    entry[1] !== undefined && !hopByHop.includes(entry[0])
  return Object.fromEntries(Object.entries(headers).filter(kept))
}

/**
 * A carrier in front of one real home: the home's registered address is the carrier's origin, and the authority's
 * link reaches the home through it. A cut path is served by the home and its answer is then lost on the way back;
 * offline, every connection is dropped.
 */
export class Carrier {
  /** Path prefixes whose answer is lost after the home served the call. */
  readonly cuts: string[] = []
  /** Every request forwarded, as `METHOD path`. */
  readonly seen: string[] = []
  private readonly server: Server
  private readonly sockets = new Set<Socket>()
  private offline = false

  private constructor(private readonly target: URL) {
    this.server = createServer((req, res) => {
      this.serve(req, res)
    })
    this.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => { this.sockets.delete(socket) })
    })
  }

  /**
   * Start one carrier in front of a home.
   * @param upstream - the origin the home serves on.
   * @returns the listening carrier.
   */
  static async start(upstream: string): Promise<Carrier> {
    const carrier = new Carrier(new URL(upstream))
    await listen(carrier.server)
    listening.push(carrier)
    return carrier
  }

  /** The origin to register as the home's address. */
  get origin(): string {
    return originOf(this.server)
  }

  /** Drop every connection from now on, the open ones included. */
  goOffline(): void {
    this.offline = true
    for (const socket of this.sockets) socket.destroy()
  }

  /** Forward again. */
  goOnline(): void {
    this.offline = false
  }

  /** Stop the carrier. */
  async stop(): Promise<void> {
    await close(this.server)
  }

  private serve(req: IncomingMessage, res: ServerResponse): void {
    if (this.offline) {
      req.socket.destroy()
      return
    }
    const path = req.url ?? '/'
    this.seen.push(`${req.method ?? ''} ${path}`)
    const headers = { ...endToEnd(req.headers, REQUEST_HOP_BY_HOP), host: this.target.host }
    const forwarded = { hostname: this.target.hostname, port: this.target.port, path, method: req.method, headers }
    const upstream = httpRequest(forwarded, (answer) => {
      const chunks: Buffer[] = []
      answer.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      answer.on('end', () => {
        // The home served the call; only its answer is lost, as a connection that dropped after the commit.
        if (this.cuts.some(prefix => path.startsWith(prefix))) {
          res.socket?.destroy()
          return
        }
        res.writeHead(answer.statusCode ?? 502, endToEnd(answer.headers, RESPONSE_HOP_BY_HOP))
        res.end(Buffer.concat(chunks))
      })
    })
    upstream.on('error', () => {
      res.socket?.destroy()
    })
    req.pipe(upstream)
  }
}
