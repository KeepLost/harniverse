import { sameAuthenticationPrincipalIdentity, type HostDescription, type IApiClient, type HostFrame, type MuxFrame, type RpcRequest } from './api.ts'
import type { AuthenticationPrincipalIdentity } from '@deepseek-ai/dsh-authentication'

/** Reconnect/backoff tunables (deployment-varying — no hardcoded tunables; these become the
 *  future `ctx.connection` plugin's Config). All fields optional; defaults below. */
export interface ConnectionConfig {
  /** First-retry backoff cap in ms (jittered: actual delay is cap/2..cap). */
  backoffBaseMs?: number
  /** Exponential growth factor per consecutive failed attempt. */
  backoffFactor?: number
  /** Upper bound for the backoff cap in ms. */
  backoffMaxMs?: number
  /** Cap on waiting for both streams' onOpen and authentication before onConnected, in ms, once the
   *  slow-host attempts are spent. The strict handshake waits for mux+host stream establishment plus
   *  describe; a carrier that never fires onOpen (misbehaving proxy) must not wedge the connection
   *  forever — on timeout the generation proceeds as connected and the live-gap repair path covers
   *  stragglers. */
  streamOpenTimeoutMs?: number
  /** Leading attempts of a connect sequence that allow a slow host. */
  slowHostAttempts?: number
  /** Open and authentication deadline of the slow-host attempts, in ms. A host whose event loop is
   *  busy for seconds still connects on its first attempt; a transport that fails outright still
   *  fails at once, so only a carrier that never answers pays the full wait. */
  slowHostOpenTimeoutMs?: number
  /** Maximum business frames retained per stream before readiness; overflow reconnects. */
  preReadyBufferMaxFrames?: number
}

/** Stable per-page presence token riding every mux open (session/notify routing). */
export const PAGE_TOKEN = crypto.randomUUID()

const CONNECTION_DEFAULTS: Required<ConnectionConfig> = {
  backoffBaseMs: 500,
  backoffFactor: 2,
  backoffMaxMs: 10_000,
  streamOpenTimeoutMs: 3_000,
  slowHostAttempts: 3,
  slowHostOpenTimeoutMs: 30_000,
  preReadyBufferMaxFrames: 1024,
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    function done(): void {
      clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })
}

/** Coarse connection state for the UI: 'connected' after each generation's handshake,
 *  'slow' while an attempt has outlived the ordinary deadline but not the slow-host one,
 *  'reconnecting' the moment the generation fails (covers the whole backoff+retry span). */
export type ConnectionState = 'connected' | 'slow' | 'reconnecting'

/** Frame sink callbacks: the Controller owns the physical streams; business dispatch belongs to
 *  SessionManager. */
export interface ConnectionSinks {
  /** Retire consumer-owned machine state before streams for a new target start. */
  onTargetChange?: () => void | Promise<void>
  /** Last contiguous durable seq per resident Session, sampled for each mux generation. */
  muxSince?: () => Parameters<IApiClient['events']['mux']>[0]['since']
  onMuxEnvelope?: (envelope: RpcRequest<MuxFrame>) => void
  onHostEnvelope?: (envelope: RpcRequest<HostFrame>) => void
  /** After each connection generation is established (both streams open + describe succeeded), first connect included. */
  onConnected?: (description: HostDescription, authentication: AuthenticationPrincipalIdentity) => void
  /** Coarse state transitions (deduplicated: fires only on change). The initial pre-connect
   *  span reports nothing — the UI treats "no state yet" as connecting, not as an outage. */
  onStateChange?: (state: ConnectionState) => void
}

interface StreamAdmission<F> {
  ready: boolean
  queued: RpcRequest<F>[]
  sink: ((envelope: RpcRequest<F>) => void) | undefined
}

/**
 * Opens both streams and keeps iterating (pull mode: nothing reads the socket and the tap
 * never fires unless someone for-awaits), reconnecting with exponential backoff on loss.
 * State (generation/attempt) is instance-private, never in the store.
 * The pump body feeds each frame to a sink (sink exceptions must
 * not kill the pump — a broken business layer must not drag down the connection layer).
 */
export class ConnectionController {
  private generation = 0
  private attempt = 0
  private current: AbortController | null = null
  private backoff: AbortController | null = null
  private running = false
  private lastState: ConnectionState | null = null
  private readonly config: Required<ConnectionConfig>

  constructor(
    private readonly api: IApiClient,
    private readonly sinks: ConnectionSinks = {},
    config: ConnectionConfig = {},
  ) {
    this.config = { ...CONNECTION_DEFAULTS, ...config }
    if (!Number.isInteger(this.config.preReadyBufferMaxFrames)
      || this.config.preReadyBufferMaxFrames <= 0) {
      throw new TypeError('preReadyBufferMaxFrames must be a positive integer')
    }
  }

  /** Idempotent: begin the connect/pump/reconnect loop. */
  start(): void {
    if (this.running) return
    this.running = true
    void this.loop()
  }

  /** Stop the loop and abort the current generation's streams. */
  stop(): void {
    this.running = false
    this.current?.abort()
    this.current = null
    this.backoff?.abort()
    this.backoff = null
  }

  /** Abort the current generation so the normal reconnect loop re-authenticates every carrier. */
  invalidate(): void {
    if (this.running) this.current?.abort()
  }

  private backoffDelay(attempt: number): number {
    const { backoffBaseMs, backoffFactor, backoffMaxMs, slowHostAttempts } = this.config
    // The slow-host attempts retry at one fixed cap: a busy host gains nothing from a tighter loop.
    const exponent = Math.max(slowHostAttempts - 1, Math.max(0, attempt - 1))
    const cap = Math.min(backoffMaxMs, backoffBaseMs * backoffFactor ** exponent)
    return cap / 2 + Math.random() * (cap / 2)
  }

  /** The open and authentication deadline of the current attempt. */
  private openDeadline(): number {
    const { streamOpenTimeoutMs, slowHostOpenTimeoutMs, slowHostAttempts } = this.config
    return this.attempt < slowHostAttempts ? Math.max(streamOpenTimeoutMs, slowHostOpenTimeoutMs) : streamOpenTimeoutMs
  }

  /** Read through a method: stop() flips the flag across awaits, so narrowing from the loop condition must not stick. */
  private isRunning(): boolean {
    return this.running
  }

  /** Re-read both mutable liveness guards after a potentially reentrant sink. */
  private isGenerationActive(controller: AbortController): boolean {
    return this.isRunning() && !controller.signal.aborted
  }

  private async loop(): Promise<void> {
    while (this.running) {
      const gen = ++this.generation
      const ac = new AbortController()
      this.current = ac

      /* v8 ignore next -- initializer placeholder: the Promise executor
       * below runs synchronously and replaces it before anyone can call it. */
      let muxOpened = (): void => {}
      /* v8 ignore next -- same placeholder pattern as muxOpened. */
      let hostOpened = (): void => {}
      const streamsOpen = Promise.all([
        new Promise<void>((resolve) => { muxOpened = resolve }),
        new Promise<void>((resolve) => { hostOpened = resolve }),
      ])
      let muxAuthenticated!: (identity: AuthenticationPrincipalIdentity) => void
      let hostAuthenticated!: (identity: AuthenticationPrincipalIdentity) => void
      const streamAuthentication = Promise.all([
        new Promise<AuthenticationPrincipalIdentity>((resolve) => { muxAuthenticated = resolve }),
        new Promise<AuthenticationPrincipalIdentity>((resolve) => { hostAuthenticated = resolve }),
      ])
      const muxAdmission: StreamAdmission<MuxFrame> = {
        ready: false, queued: [], sink: this.sinks.onMuxEnvelope,
      }
      const hostAdmission: StreamAdmission<HostFrame> = {
        ready: false, queued: [], sink: this.sinks.onHostEnvelope,
      }

      const failed = new Promise<void>((resolve) => {
        const settle = (): void => {
          if (gen === this.generation && !ac.signal.aborted) ac.abort()
          resolve()
        }
        ac.signal.addEventListener('abort', settle, { once: true })
        const since = this.sinks.muxSince?.()
        const muxPayload = since === undefined || Object.keys(since).length === 0
          ? { page: PAGE_TOKEN }
          : { page: PAGE_TOKEN, since }
        void this.pumpStream(this.api.events.mux(muxPayload, ac.signal, muxOpened, muxAuthenticated), muxAdmission, settle, ac)
        void this.pumpStream(this.api.events.host({}, ac.signal, hostOpened, hostAuthenticated), hostAdmission, settle, ac)
      })

      const timeout = new AbortController()
      const deadline = this.openDeadline()
      // A slow host is reported once the ordinary deadline has passed, not abandoned.
      const slowNotice = deadline > this.config.streamOpenTimeoutMs
        ? setTimeout(() => { this.emitState('slow') }, this.config.streamOpenTimeoutMs)
        : undefined
      try {
        // Strict readiness handshake: describe proves unary reachability, onOpen
        // proves each physical stream is established before any frame —
        // only then may onConnected fire, so the resync it triggers cannot outrun the
        // subscribed baseline. The deadline guards against a carrier that never fires onOpen
        // (see ConnectionConfig.streamOpenTimeoutMs).
        const authenticated = Promise.race([
          streamAuthentication,
          sleep(deadline, timeout.signal).then(() => {
            throw new Error('stream authentication handshake timed out')
          }),
        ])
        const readiness = Promise.all([
          this.api.host.describe({}, ac.signal),
          authenticated,
          Promise.race([streamsOpen, sleep(deadline, timeout.signal)]),
        ] as const)
        const [description, [muxIdentity, hostIdentity]] = await Promise.race([
          readiness,
          failed.then(() => { throw new Error('stream ended during readiness handshake') }),
        ])
        const descriptionResult = description.result
        if (!descriptionResult.ok) {
          throw new Error(`host.describe failed: ${descriptionResult.error.code}: ${descriptionResult.error.message}`)
        }
        const unaryIdentity = description.authentication
        if (!sameAuthenticationPrincipalIdentity(unaryIdentity, muxIdentity)
          || !sameAuthenticationPrincipalIdentity(unaryIdentity, hostIdentity)) {
          throw new Error('connection authentication identity mismatch')
        }
        if (ac.signal.aborted) throw new Error('generation aborted during readiness handshake')
        muxAdmission.ready = true
        hostAdmission.ready = true
        this.flushAdmission(muxAdmission, ac)
        this.flushAdmission(hostAdmission, ac)
        if (!this.isGenerationActive(ac)) throw new Error('generation aborted while admitting buffered frames')
        this.attempt = 0
        this.emitState('connected')
        // A state sink may synchronously stop this controller. Do not publish
        // a description for a generation that no longer exists afterward.
        if (this.isGenerationActive(ac)) {
          this.callSink(() => {
            this.sinks.onConnected?.(descriptionResult.value, unaryIdentity as AuthenticationPrincipalIdentity)
          })
        }
      } catch {
        muxAdmission.queued.length = 0
        hostAdmission.queued.length = 0
        // Transport failure: treat as generation failure, fall through to the shared backoff.
        if (!ac.signal.aborted) ac.abort()
      } finally {
        timeout.abort()
        if (slowNotice !== undefined) clearTimeout(slowNotice)
      }

      await failed
      if (!this.isRunning()) return
      this.emitState('reconnecting')
      this.attempt += 1
      console.warn(`[web-runtime] connection lost, retry #${this.attempt}`)
      const idle = new AbortController()
      this.backoff = idle
      await sleep(this.backoffDelay(this.attempt), idle.signal)
      if (this.backoff === idle) this.backoff = null
    }
  }

  /** Deduplicated state emission (sink isolation applies). */
  private emitState(state: ConnectionState): void {
    if (this.lastState === state) return
    this.lastState = state
    this.callSink(() => this.sinks.onStateChange?.(state))
  }

  private async pumpStream<F extends { type: string }>(
    stream: AsyncIterable<RpcRequest<F>>,
    admission: StreamAdmission<F>,
    onEnd: () => void,
    controller: AbortController,
  ): Promise<void> {
    try {
      for await (const envelope of stream) {
        if (!this.isGenerationActive(controller)) break
        if (envelope.payload.type === 'stream/error') break
        if (!admission.ready) {
          if (admission.sink === undefined) continue
          if (admission.queued.length >= this.config.preReadyBufferMaxFrames) break
          admission.queued.push(envelope)
        }
        else if (admission.sink !== undefined) {
          const sink = admission.sink
          this.callSink(() => { sink(envelope) })
        }
      }
    } catch {
      // Stream loss: converge on onEnd, which triggers the shared reconnect.
    }
    onEnd()
  }

  /** Publish frames received before all three carrier identities matched. */
  private flushAdmission<F>(admission: StreamAdmission<F>, controller: AbortController): void {
    const queued = admission.queued.splice(0)
    const sink = admission.sink
    if (sink === undefined) return
    for (const envelope of queued) {
      if (!this.isGenerationActive(controller)) return
      this.callSink(() => { sink(envelope) })
    }
  }

  /** Sink exception isolation: a business-layer throw is logged only, never affecting pump or reconnect semantics. */
  private callSink(fn: () => void): void {
    try {
      fn()
    } catch (error) {
      console.error('[web-runtime] connection sink threw:', error)
    }
  }
}
