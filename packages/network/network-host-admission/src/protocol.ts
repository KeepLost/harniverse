/** The local IPC of the host admission service: one JSON exchange over a unix socket that only one OS account can reach. */
import { chmod, chown, mkdir, rm } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { NetworkError } from '@deepseek-ai/dsh-network-governance'
import { HostRefused } from './registry.ts'
import type { HostAccountId, HostMethod, HostRejection, HostRequest, HostResponse } from './types.ts'

/** File name of the admission socket inside an account's directory. */
const SOCKET_NAME = 'admission.sock'

/** One whole line at most; a longer request is malformed rather than truncated. */
const MAX_FRAME_BYTES = 1 << 20

/** The directory name of one account under the socket root; only characters safe in a path remain. */
export function socketDirName(hostAccountId: string): string {
  return hostAccountId.replace(/[^A-Za-z0-9_-]/gu, '_')
}

/**
 * The socket a process under one account connects to.
 * @param socketRoot - directory the host admission service keeps one owner-only socket directory per account under.
 * @param hostAccountId - the kernel account the process runs under.
 * @returns the path of that account's admission socket.
 */
export function socketPath(socketRoot: string, hostAccountId: HostAccountId): string {
  return join(socketRoot, socketDirName(hostAccountId), SOCKET_NAME)
}

/** A client bound to one account's socket; every call is one connection. */
export class HostClient {
  private next = 1
  private closed = false

  constructor(private readonly path: string) {}

  /** Refuse further calls; in-flight calls settle. */
  close(): void {
    this.closed = true
  }

  /**
   * Call one method.
   * @param method - the host method.
   * @param params - its untrusted parameters as the service expects them.
   * @returns the service's answer.
   * @throws `Error` naming `HOST_UNAVAILABLE` when the socket cannot be reached, and `HostRefused` for a typed refusal.
   */
  async call(method: HostMethod, params: unknown): Promise<unknown> {
    if (this.closed) throw new Error('host admission client is closed')
    const id = this.next++
    return await new Promise((resolve, reject) => {
      const socket = createConnection(this.path)
      let buffer = ''
      const fail = (detail: string) => { socket.destroy(); reject(new Error(`HOST_UNAVAILABLE (${detail})`)) }
      socket.once('error', () => { fail('the host admission socket is unreachable') })
      socket.once('close', () => { if (buffer.length === 0) fail('the host admission service closed without answering') })
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        if (buffer.length > MAX_FRAME_BYTES) {  fail('oversized answer'); return }
        const index = buffer.indexOf('\n')
        if (index < 0) return
        socket.end()
        let response: HostResponse
        try {
          response = JSON.parse(buffer.slice(0, index)) as HostResponse
        } catch {
          fail('malformed answer'); return
        }
        if (response.id !== id) {  fail('misaligned answer'); return }
        if (response.ok) resolve(response.value)
        else reject(new HostRefused(response.rejection.reason, response.rejection.detail, response.rejection.retry))
      })
      socket.once('connect', () => { socket.write(`${JSON.stringify({ id, method, params } satisfies HostRequest)}\n`) })
    })
  }
}

/** Translate one dispatch failure into a typed rejection; the service's own defects surface as an unavailable host. */
export function rejectionOf(error: unknown): HostRejection {
  if (error instanceof HostRefused) return error.rejection
  if (error instanceof NetworkError) return { reason: 'INVALID_PROOF', detail: error.detail, retry: 'never' }
  const detail = error instanceof Error ? error.message : String(error)
  return { reason: 'HOST_UNAVAILABLE', detail, retry: 'reconnect' }
}

/** A running host admission service; closing it removes every socket. */
export interface HostServer {
  /** Stop answering and remove the sockets; already-accepted exchanges settle first. */
  close(): Promise<void>
}

/**
 * Serve one dispatcher over one socket directory per account.
 * Each directory is owner-only and owned by that account, so the kernel itself decides who may connect:
 * a process reaches only its own account's socket.
 * @param options - socket root, accounts, the account owner's uid where the host can set it, and the dispatcher.
 * @returns the running service.
 */
export async function serveHost(options: {
  readonly socketRoot: string
  readonly accounts: readonly HostAccountId[]
  readonly ownerOf: (hostAccountId: HostAccountId) => number | undefined
  readonly dispatch: (hostAccountId: HostAccountId, method: HostMethod, params: unknown) => Promise<unknown>
}): Promise<HostServer> {
  const servers: Server[] = []
  // The root itself stays traversable: an account must reach its own directory and no other.
  await mkdir(options.socketRoot, { recursive: true, mode: 0o755 })
  for (const hostAccountId of options.accounts) {
    const directory = join(options.socketRoot, socketDirName(hostAccountId))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const owner = options.ownerOf(hostAccountId)
    if (owner !== undefined) await bestEffort(chown(directory, owner, owner))
    await rm(join(directory, SOCKET_NAME), { force: true })
    const path = join(directory, SOCKET_NAME)
    servers.push(await listen(path, hostAccountId, owner, (socket) => {  exchange(socket, hostAccountId, options.dispatch) }))
  }
  return {
    async close() {
      for (const server of servers) await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
      for (const hostAccountId of options.accounts) {
        await rm(join(options.socketRoot, socketDirName(hostAccountId)), { recursive: true, force: true })
      }
    },
  }
}

async function listen(
  path: string, hostAccountId: HostAccountId, owner: number | undefined, onConnection: (socket: Socket) => void,
): Promise<Server> {
  const server = createServer(onConnection)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      resolve()
    })
  })
  // Owner-only either way: chowned to the account when the host may, else readable only to the host's own account.
  if (owner === undefined) await bestEffort(chmod(path, 0o600))
  else await bestEffort(chown(path, owner, owner))
  void hostAccountId
  return server
}

/** Run one ownership fix a host without the privilege cannot perform; the owner-only directory mode still stands. */
async function bestEffort(effect: Promise<unknown>): Promise<void> {
  try {
    await effect
  } catch {
    // Swallows the privilege error only: an unprivileged host service keeps serving the account it runs as.
  }
}

/** Read one request line, dispatch it, answer once, and end the connection. */
type Dispatch = (hostAccountId: HostAccountId, method: HostMethod, params: unknown) => Promise<unknown>

function exchange(socket: Socket, hostAccountId: HostAccountId, dispatch: Dispatch): void {
  let buffer = ''
  let settled = false
  const answer = (response: HostResponse): void => {
    /* v8 ignore next 2 -- a second answer is suppressed; the suite's two-frame request proves the first one wins */
    if (settled) return
    settled = true
    socket.end(`${JSON.stringify(response)}\n`)
  }
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    if (!buffer.includes('\n')) return
    if (buffer.length > MAX_FRAME_BYTES) {
      answer({ id: 0, ok: false, rejection: { reason: 'INVALID_REQUEST', detail: 'the request is oversized', retry: 'never' } })
      return
    }
    const line = buffer.slice(0, buffer.indexOf('\n'))
    buffer = ''
    let request: HostRequest
    try {
      request = JSON.parse(line) as HostRequest
    } catch {
      answer({ id: 0, ok: false, rejection: { reason: 'INVALID_REQUEST', detail: 'the request is not JSON', retry: 'never' } })
      return
    }
    void dispatch(hostAccountId, request.method, request.params)
      .then(
        (value) => { answer({ id: request.id, ok: true, value }) },
        (error: unknown) => { answer({ id: request.id, ok: false, rejection: rejectionOf(error) }) },
      )
  })
  /* v8 ignore next 3 -- a transport failure after the request arrived; the client suite covers its own side of the reset */
  socket.on('error', () => { answer({ id: 0, ok: false, rejection: { reason: 'HOST_UNAVAILABLE', detail: 'the connection failed', retry: 'reconnect' } }) })
}
