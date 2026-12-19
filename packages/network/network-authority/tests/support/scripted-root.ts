/** A scripted root for a node's control channel: a real loopback HTTP listener that answers each request as the test scripts it. */
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** One request the scripted root received. */
export interface ScriptedCall {
  /** The path the request named: a `network/<method>` endpoint, or `network/control-enroll`. */
  readonly path: string
  /** The parsed JSON body; `undefined` when the request carried none. */
  readonly body: unknown
  /** The response the script owns. */
  readonly response: ServerResponse
}

/** How one scripted request is answered: write the response, or hold it with `hold` for the test to answer later. */
export type Script = (call: ScriptedCall) => undefined | 'hold'

/** A running scripted root. */
export interface ScriptedRoot {
  /** Origin a node's control channel dials. */
  readonly origin: string
  /** Every request received so far, in order. */
  readonly calls: readonly ScriptedCall[]
  stop(): Promise<void>
}

/** The wire envelope of one Remote answer, as the connection bridge writes it. */
export function answered(rpcId: unknown, result: unknown): string {
  return JSON.stringify({ type: 'server-response', rpcId, result })
}

/** Answer one scripted Remote call with a successful result envelope. */
export function reply(call: ScriptedCall, value: unknown): void {
  call.response.writeHead(200, { 'content-type': 'application/json' })
  call.response.end(answered((call.body as { rpcId?: unknown }).rpcId, { ok: true, value }))
}

/** Refuse one scripted request with a plain status. */
export function refuse(call: ScriptedCall, status: number, text = 'forbidden'): void {
  call.response.writeHead(status, { 'content-type': 'text/plain' })
  call.response.end(text)
}

/** The error result of one failed Remote call. */
export function failed(
  code: string, message: string, details: Record<string, unknown> = {},
): { ok: false; error: { code: string; message: string; details: object } } {
  return { ok: false, error: { code, message, details } }
}

/**
 * Start one scripted root on an OS-assigned loopback port.
 * A request the script leaves unanswered is refused, as a root refuses what it does not know.
 * @param script - answers each request as it arrives.
 * @returns the running root.
 */
export async function scriptedRoot(script: Script): Promise<ScriptedRoot> {
  const calls: ScriptedCall[] = []
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      let body: unknown
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
      } catch {
        // A body that is not JSON reaches the script as none at all.
      }
      const call: ScriptedCall = { path: (req.url ?? '/').replace(/^\/(?:api\/)?/u, ''), body, response: res }
      calls.push(call)
      if (script(call) !== 'hold' && !res.writableEnded) {
        res.writeHead(403, { 'content-type': 'text/plain' })
        res.end('forbidden')
      }
    })()
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve() })
  })
  const { port } = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    calls,
    stop: () => new Promise<void>((resolve) => {
      server.close(() => { resolve() })
      server.closeAllConnections()
    }),
  }
}

/** The Remote method a scripted call named, when it named one. */
export function inputOf(call: ScriptedCall): Record<string, unknown> {
  const { args } = (call.body as { payload?: { args?: { input?: unknown } } }).payload ?? {}
  return (args?.input ?? {}) as Record<string, unknown>
}
