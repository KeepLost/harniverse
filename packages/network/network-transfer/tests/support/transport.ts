/**
 * The scripted transport under the authority's link: every business call a home's link dials (the enrollment, the
 * transfer Remotes, and the chunk route) passes through here on its way to the peer's real loopback server, where it
 * is recorded and may be answered as a test scripts. The governance API and every other route pass untouched.
 */
import type { NetworkNodeId } from '@deepseek-ai/dsh-network-governance'

/** One control call a link dialed: the Remote and the parameter object it carried. */
export interface Invocation {
  readonly instanceId: NetworkNodeId
  readonly method: string
  readonly params: Record<string, unknown>
}

/** One data request a link dialed. */
export interface DataRequest {
  readonly instanceId: NetworkNodeId
  readonly path: string
  readonly init: RequestInit | undefined
}

/** One business enrollment a link dialed: who enrolled where, and the status the peer answered. */
export interface Enrollment {
  readonly instanceId: NetworkNodeId
  readonly enroller: NetworkNodeId
  readonly status: number
}

/** How one call is answered: the peer's real answer through `next`, or whatever the script returns. */
export type Script<T> = (call: T, next: () => Promise<Response>) => Promise<Response>

const ENROLL = '/network/network-enroll'
const CONTROL = '/api/networkTransfer/'
const DATA = '/network/transfer/'

/** The script that answers every call with the peer's real answer. */
export const through = (_call: unknown, next: () => Promise<Response>): Promise<Response> => next()

/** The JSON document one control call or enrollment carried as its body; throws naming a call that sent none. */
function carried(init: RequestInit | undefined): unknown {
  const body = init?.body
  if (typeof body !== 'string') throw new Error('the link did not send one JSON document')
  return JSON.parse(body)
}

/** Whether one path is a business call: the enrollment, a transfer Remote, or the chunk route. */
function business(path: string): boolean {
  return path === ENROLL || path.startsWith(CONTROL) || path.startsWith(DATA)
}

const transports: Transport[] = []

/** Release every transport of the process, the latest first; the process `fetch` is what it was before the first. */
export function releaseTransports(): void {
  while (transports.length) transports.pop()?.release()
}

/**
 * The scripted transport. A transport is installed as the process `fetch` while it lives: a call to the origin of a
 * home it serves is recorded as a business call and answered as scripted, and every other call passes through.
 */
export class Transport {
  readonly invocations: Invocation[] = []
  readonly requests: DataRequest[] = []
  readonly enrollments: Enrollment[] = []
  /** The peers no call reaches: each of their business calls fails before it leaves. */
  readonly offline = new Set<NetworkNodeId>()
  /** When set, every business call fails with it before it leaves. */
  unreachable: unknown = undefined
  /** The answer of one control call; the peer's real answer unless scripted. */
  answer: Script<Invocation> = through
  /** The answer of one data request; the peer's real answer unless scripted. */
  respond: Script<DataRequest> = through
  private readonly addresses = new Map<string, NetworkNodeId>()
  private readonly real: typeof globalThis.fetch

  constructor() {
    this.real = globalThis.fetch
    globalThis.fetch = (input, init) => this.carry(input, init)
    transports.push(this)
  }

  /**
   * Name the origin one home serves on; the business calls a link dials there are its calls. A home that restarted on
   * another port is served under its new origin alone.
   * @param instanceId - the home.
   * @param origin - the origin it serves on now.
   */
  serve(instanceId: NetworkNodeId, origin: string): void {
    for (const [held, owner] of this.addresses) {
      if (owner === instanceId) this.addresses.delete(held)
    }
    this.addresses.set(origin, instanceId)
  }

  /**
   * Send one request from outside every link, straight to the listener: the transport neither records nor scripts it.
   * @param input - the URL to request.
   * @param init - the request's method, headers, body, and signal.
   * @returns the listener's response.
   */
  direct(input: string | URL, init?: RequestInit): Promise<Response> {
    return this.real(input, init)
  }

  /** Uninstall the transport; a transport another one wrapped stays until that one is released. */
  release(): void {
    globalThis.fetch = this.real
  }

  private async carry(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (input instanceof Request) return await this.real(input, init)
    const url = new URL(String(input))
    const instanceId = this.addresses.get(url.origin)
    if (instanceId === undefined || !business(url.pathname)) return await this.real(input, init)
    if (this.unreachable !== undefined) throw this.unreachable
    if (this.offline.has(instanceId)) throw new Error(`no route reaches ${instanceId}`)
    if (url.pathname === ENROLL) return await this.enroll(instanceId, url, init)
    if (url.pathname.startsWith(CONTROL)) return await this.control(instanceId, url, init)
    return await this.data(instanceId, url, init)
  }

  private async enroll(instanceId: NetworkNodeId, url: URL, init?: RequestInit): Promise<Response> {
    const body = carried(init) as { readonly proof: { readonly instanceId: NetworkNodeId } }
    const response = await this.real(url, init)
    this.enrollments.push({ instanceId, enroller: body.proof.instanceId, status: response.status })
    return response
  }

  private async control(instanceId: NetworkNodeId, url: URL, init?: RequestInit): Promise<Response> {
    const envelope = carried(init) as {
      readonly method: string
      readonly payload: { readonly args: { readonly input: Record<string, unknown> } }
    }
    const call: Invocation = { instanceId, method: envelope.method, params: envelope.payload.args.input }
    this.invocations.push(call)
    return await this.answer(call, () => this.real(url, init))
  }

  private async data(instanceId: NetworkNodeId, url: URL, init?: RequestInit): Promise<Response> {
    const call: DataRequest = { instanceId, path: `${url.pathname}${url.search}`, init }
    this.requests.push(call)
    return await this.respond(call, () => this.real(url, init))
  }
}

/**
 * Resolve once the peer processed the next `networkTransfer/settle` call that reaches `instanceId` carrying a receipt
 * in one of `states`; the answer script installed here steps aside again. A copy the boot pass resumed, or one that
 * ended before `run` was called, reports after `run` answered, so a test waits here before it reads another home.
 * @param wire - the transport under the authority's link.
 * @param instanceId - the home the receipt reaches.
 * @param states - the receipt states to wait for.
 * @returns the receipt that reached the home.
 */
export function settled(wire: Transport, instanceId: NetworkNodeId, ...states: readonly string[]): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const answer = wire.answer
    wire.answer = async (call, next) => {
      const out = await next()
      const receipt = call.params.receipt as Record<string, unknown>
      if (call.method === 'networkTransfer/settle' && call.instanceId === instanceId && states.includes(String(receipt?.state))) {
        wire.answer = answer
        resolve(receipt)
      }
      return out
    }
  })
}
