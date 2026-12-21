/**
 * The chunk route of one source: `GET /network/transfer/<transferId>/chunk?offset=<n>`.
 * The route is a raw business route outside the management API and guards itself: nothing is read before the source
 * behind it verified the ticket, the destination's proof, and the root's permit for exactly this chunk.
 * @module @deepseek-ai/dsh-network-transfer/route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { brandString } from '@deepseek-ai/dsh-brand'
import { NetworkError, type NetworkErrorReason } from '@deepseek-ai/dsh-network-governance'
import type { TransferId } from './types.ts'
import { CHUNK_CONTENT_TYPE, CHUNK_DIGEST_HEADER, decodeHeader, PERMIT_HEADER, PROOF_HEADER, TICKET_HEADER, TRANSFER_ROUTE_PREFIX } from './wire.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const CHUNK_URL = new RegExp(`^${TRANSFER_ROUTE_PREFIX}/([0-9a-f-]{36})/chunk$`, 'u')

/** The refusal of an offset that is off the chunk grid or past the end of the object; the route answers it with `416`. */
export class ChunkRangeError extends NetworkError {
  constructor(detail: string) {
    super('INVALID_COMMAND', detail)
  }
}

/** One chunk request after its headers were decoded. */
export interface ChunkRequest {
  readonly transferId: TransferId
  readonly offset: number
  readonly ticket: unknown
  readonly proof: unknown
  readonly permit: unknown
}

/** One chunk ready to leave: its bytes, their digest, and the release of the buffer once the response is done. */
export interface ServedChunk {
  readonly bytes: Buffer
  readonly sha256: string
  /** Called once the response finished with the bytes; the source counts the buffer until then. */
  readonly released: () => void
}

/** The source behind one chunk route. */
export interface ChunkSource {
  /**
   * Serve one chunk of an authorized transfer.
   * @param request - the decoded request.
   * @returns the chunk and the release of its buffer.
   * @throws a `NetworkError` naming the refusal; {@link ChunkRangeError} for an offset off the grid or past the end.
   */
  chunk(request: ChunkRequest): Promise<ServedChunk>
}

/** The offset one request names; a missing or malformed one is `INVALID_COMMAND`. */
function offsetOf(raw: string | null): number {
  if (raw === null || !/^(?:0|[1-9][0-9]*)$/u.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new NetworkError('INVALID_COMMAND', 'offset must be a non-negative safe integer')
  }
  return Number(raw)
}

/** The status one typed refusal is answered with. */
function statusOf(error: NetworkError): number {
  if (error instanceof ChunkRangeError) return 416
  if (error.reason === 'NOT_FOUND') return 404
  if (error.reason === 'INVALID_COMMAND') return 400
  return 403
}

function refuse(res: ServerResponse, status: number, reason: NetworkErrorReason, detail: string): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ reason, detail }))
}

/**
 * The route registration of one source's chunks: every `/network/transfer` path reaches it, and it answers exactly the
 * chunk path of one transfer.
 */
export class ChunkRoute {
  constructor(private readonly source: ChunkSource) {}

  /** The route registration; the caller owns its lifetime. */
  get route(): WebRoute {
    return { kind: 'prefix', path: TRANSFER_ROUTE_PREFIX, handler: (req, res) => this.serve(req, res) }
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    /* v8 ignore next -- node:http always sets the url of a server request */
    const url = new URL(req.url ?? '/', 'http://x')
    const id = CHUNK_URL.exec(url.pathname)?.[1]
    if (id === undefined || !UUID.test(id)) {
      refuse(res, 404, 'NOT_FOUND', 'no such route')
      return
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' })
      res.end()
      return
    }
    let served: ServedChunk
    try {
      served = await this.source.chunk({
        transferId: brandString<TransferId>(id),
        offset: offsetOf(url.searchParams.get('offset')),
        ticket: decodeHeader(req.headers[TICKET_HEADER], TICKET_HEADER),
        proof: decodeHeader(req.headers[PROOF_HEADER], PROOF_HEADER),
        permit: decodeHeader(req.headers[PERMIT_HEADER], PERMIT_HEADER),
      })
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error
      refuse(res, statusOf(error), error.reason, error.detail)
      return
    }
    // A peer that hung up while the chunk was read never receives it; its buffer is released here instead.
    if (res.destroyed) {
      served.released()
      return
    }
    res.once('close', served.released)
    res.writeHead(200, {
      'content-type': CHUNK_CONTENT_TYPE,
      'content-length': served.bytes.length,
      'cache-control': 'no-store',
      [CHUNK_DIGEST_HEADER]: served.sha256,
    })
    res.end(served.bytes)
  }
}
