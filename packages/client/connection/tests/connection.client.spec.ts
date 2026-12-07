/**
 * ConnectionController: stream pumping into sinks, the strict readiness
 * handshake (describe + both streams' onOpen, timeout-guarded), generation
 * abort on loss, backoff reconnection, state transitions, and sink-exception
 * isolation. Real (short) timers — the timeout and backoff are configurable,
 * so tests run them at millisecond scale.
 */

import { describe, expect, it, vi } from 'vitest'
import { authenticationGrantId } from '@deepseek-ai/dsh-authentication'
import type { MuxFrame, SessionId } from '../src/client/api.ts'
import type { ConnectionState } from '../src/client/connection.ts'
import { ConnectionController } from '../src/client/connection.ts'
import { FakeApiClient, deferred, ok } from './fake-api.client.ts'

const SID = 'fk-c1' as SessionId
const FAST = { backoffBaseMs: 10, backoffFactor: 1, backoffMaxMs: 10, streamOpenTimeoutMs: 500, slowHostOpenTimeoutMs: 500 }

function subscribedFrame(lastSeq = 0) {
  return { type: 'session/subscribed', sessionId: SID, lastSeq } as const
}

describe('connection lifecycle', () => {
  it('drops frames after readiness when no business sink is installed', async () => {
    const api = new FakeApiClient()
    let connected = false
    const delivered = Promise.withResolvers<undefined>()
    const controller = new ConnectionController(api, {
      onConnected: () => { connected = true },
      onHostEnvelope: () => { delivered.resolve(undefined) },
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(true) })
      api.pushMux(subscribedFrame(4))
      api.pushHost({ type: 'host/session-removed', sessionId: SID })
      await delivered.promise
      expect(api.openMuxCount).toBe(1)
    } finally { controller.stop() }
  })

  it('drops a late frame from a stream that ignores generation cancellation', async () => {
    const api = new FakeApiClient()
    const frame = Promise.withResolvers<undefined>()
    const drained = Promise.withResolvers<undefined>()
    const connected = Promise.withResolvers<undefined>()
    const seen: unknown[] = []
    api.events.mux = (_payload, _signal, onOpen, onAuthenticated) => ({
      async *[Symbol.asyncIterator]() {
        onOpen?.(); onAuthenticated?.({ kind: 'bypass' })
        try {
          await frame.promise
          yield { rpcId: 'late' as never, payload: subscribedFrame(99) }
        } finally { drained.resolve(undefined) }
      },
    })
    const controller = new ConnectionController(api, {
      onConnected: () => { connected.resolve(undefined) }, onMuxEnvelope: envelope => seen.push(envelope),
    })
    controller.start()
    await connected.promise
    controller.stop()
    frame.resolve(undefined)
    await drained.promise
    expect(seen).toEqual([])
  })

  it('announces connected after describe + both streams open, then pumps frames to sinks', async () => {
    const api = new FakeApiClient()
    const muxSeen: string[] = []
    const descriptions: boolean[] = []
    let connected = 0
    const controller = new ConnectionController(api, {
      onMuxEnvelope: envelope => muxSeen.push(envelope.payload.type),
      onConnected: (description) => {
        connected++
        descriptions.push(description.canOpenPath)
      },
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      api.pushMux(subscribedFrame())
      await vi.waitFor(() => { expect(muxSeen).toEqual(['session/subscribed']) })
      expect(api.callsOf('host.describe')).toHaveLength(1)
      expect(descriptions).toEqual([true])
    } finally {
      controller.stop()
    }
  })

  it('refuses a generation when cookie-backed unary and stream principals differ', async () => {
    const api = new FakeApiClient()
    api.muxAuthentication = { kind: 'grant', grantId: authenticationGrantId('tab-a'), grantRevision: 1 }
    api.hostAuthentication = { kind: 'grant', grantId: authenticationGrantId('tab-a'), grantRevision: 1 }
    api.onDescribe = () => Promise.resolve({
      ...ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }),
      authentication: { kind: 'grant', grantId: authenticationGrantId('tab-b'), grantRevision: 1 },
    } as never)
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.callsOf('host.describe').length).toBeGreaterThan(1) })
      expect(connected).toBe(0)
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('discards immediate business frames when stream and unary principals mismatch', async () => {
    const api = new FakeApiClient()
    const describe = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    api.onDescribe = () => describe.promise
    api.muxAuthentication = { kind: 'grant', grantId: authenticationGrantId('stream-a'), grantRevision: 1 }
    api.hostAuthentication = { kind: 'grant', grantId: authenticationGrantId('stream-a'), grantRevision: 1 }
    const muxSeen: string[] = []
    const hostSeen: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onMuxEnvelope: envelope => muxSeen.push(envelope.payload.type),
      onHostEnvelope: envelope => hostSeen.push(envelope.payload.type),
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      api.pushMux(subscribedFrame())
      api.pushHost({ type: 'host/session-removed', sessionId: SID })
      await Promise.resolve()
      expect(muxSeen).toEqual([])
      expect(hostSeen).toEqual([])

      describe.resolve({
        ...ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }),
        authentication: { kind: 'grant', grantId: authenticationGrantId('unary-b'), grantRevision: 1 },
      })
      await vi.waitFor(() => { expect(api.callsOf('host.describe').length).toBeGreaterThan(1) })
      expect(muxSeen).toEqual([])
      expect(hostSeen).toEqual([])
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('flushes immediate business frames only after all carrier identities agree', async () => {
    const api = new FakeApiClient()
    const describe = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    api.onDescribe = () => describe.promise
    const muxSeen: string[] = []
    const hostSeen: string[] = []
    const controller = new ConnectionController(api, {
      onMuxEnvelope: envelope => muxSeen.push(envelope.payload.type),
      onHostEnvelope: envelope => hostSeen.push(envelope.payload.type),
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      api.pushMux(subscribedFrame())
      api.pushHost({ type: 'host/session-removed', sessionId: SID })
      await Promise.resolve()
      expect([...muxSeen, ...hostSeen]).toEqual([])

      describe.resolve(ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }))
      await vi.waitFor(() => {
        expect(muxSeen).toEqual(['session/subscribed'])
        expect(hostSeen).toEqual(['host/session-removed'])
      })
    } finally {
      controller.stop()
    }
  })

  it('fails a stalled readiness generation before buffered business frames exceed the bound', async () => {
    const api = new FakeApiClient()
    const firstDescribe = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    let describeCalls = 0
    api.onDescribe = () => {
      describeCalls += 1
      return describeCalls === 1
        ? firstDescribe.promise
        : Promise.resolve(ok({
          bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true,
        }))
    }
    const seen: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onMuxEnvelope: envelope => seen.push(envelope.payload.type),
    }, { ...FAST, preReadyBufferMaxFrames: 2 })
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      for (let seq = 1; seq <= 10; seq += 1) api.pushMux(subscribedFrame(seq))

      await vi.waitFor(() => { expect(describeCalls).toBe(2) })
      expect(seen).toEqual([])
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('reconnects with a fresh generation when a stream fails, and stop() ends the loop', async () => {
    const api = new FakeApiClient()
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      api.failStreams(new Error('stream torn'))
      await vi.waitFor(() => { expect(connected).toBe(2) }) // new generation after backoff
      expect(api.openMuxCount).toBe(1) // the dead generation's stream is gone, exactly one live
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
    // stop() aborts the live generation (streams tear down) and no reconnect follows.
    await vi.waitFor(() => { expect(api.openMuxCount).toBe(0) })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(api.openMuxCount).toBe(0)
  })

  it('samples fresh mux resume cursors for every connection generation', async () => {
    const api = new FakeApiClient()
    let cursor = 3
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      muxSince: () => ({ [SID]: cursor }),
      onConnected: () => { connected++ },
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      const firstCalls = api.callsOf('events.mux') as Array<Record<string, unknown>>
      expect(firstCalls).toEqual([{ page: expect.any(String), since: { [SID]: 3 } }]) // oxlint-disable-line typescript/no-unsafe-assignment
      cursor = 8
      api.failStreams(new Error('stream torn'))
      await vi.waitFor(() => { expect(connected).toBe(2) })
      const retryCalls = api.callsOf('events.mux') as Array<Record<string, unknown>>
      expect(retryCalls).toEqual([
        // oxlint-disable-next-line typescript/no-unsafe-assignment
        { page: expect.any(String), since: { [SID]: 3 } },
        // oxlint-disable-next-line typescript/no-unsafe-assignment
        { page: expect.any(String), since: { [SID]: 8 } },
      ])
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('treats describe failure as generation failure and retries', async () => {
    const api = new FakeApiClient()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    let describeCalls = 0
    api.onDescribe = () => {
      describeCalls++
      return describeCalls === 1 ? Promise.reject(new Error('host down')) : gate.promise
    }
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(describeCalls).toBe(2) }) // retried after backoff
      expect(connected).toBe(0) // never announced during the failed generation
      gate.resolve(ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }))
      await vi.waitFor(() => { expect(connected).toBe(1) })
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('treats a host.describe business error as generation failure', async () => {
    const api = new FakeApiClient()
    let describeCalls = 0
    api.onDescribe = () => {
      describeCalls += 1
      if (describeCalls === 1) {
        return Promise.resolve({
          rpcId: 'bad-describe' as never,
          result: {
            ok: false as const,
            error: { code: 'internal' as const, message: 'not ready', details: {} },
          },
        })
      }
      return Promise.resolve(ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }))
    }
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(describeCalls).toBe(2) })
      await vi.waitFor(() => { expect(connected).toBe(1) })
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('converges stream/error frames into reconnect instead of dispatching them', async () => {
    const api = new FakeApiClient()
    const muxSeen: string[] = []
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onMuxEnvelope: envelope => muxSeen.push(envelope.payload.type),
      onConnected: () => { connected++ },
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      api.pushMux({ type: 'stream/error', error: { code: 'internal', message: 'impl broke', details: {} } })
      await vi.waitFor(() => { expect(connected).toBe(2) }) // treated as loss → reconnect
      expect(muxSeen).toEqual([]) // never forwarded to the business sink
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('isolates sink exceptions from the pump', async () => {
    const api = new FakeApiClient()
    const seen: string[] = []
    let connected = 0
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onMuxEnvelope: (envelope) => {
        seen.push(envelope.payload.type)
        throw new Error('business layer bug')
      },
      onConnected: () => { connected++ },
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      api.pushMux(subscribedFrame(1))
      api.pushMux(subscribedFrame(2))
      await vi.waitFor(() => { expect(seen).toHaveLength(2) }) // second frame still pumped
      expect(connected).toBe(1) // no reconnect triggered by the sink throw
    } finally {
      controller.stop()
      errorSpy.mockRestore()
    }
  })

  it('holds onConnected until both streams establish even after describe succeeds', async () => {
    const api = new FakeApiClient()
    api.holdStreamOpen = true // describe resolves immediately; stream establishment is in the case's hand
    let connected = 0
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.callsOf('host.describe')).toHaveLength(1) })
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(connected).toBe(0) // describe alone must not announce
      api.releaseStreamOpens()
      await vi.waitFor(() => { expect(connected).toBe(1) })
    } finally {
      controller.stop()
    }
  })

  it('waits for a slow host on the leading attempts instead of failing the handshake', async () => {
    const api = new FakeApiClient()
    api.holdStreamAuthentication = true // the host accepts the streams but authenticates them seconds later
    const states: ConnectionState[] = []
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onConnected: () => { connected++ },
      onStateChange: state => states.push(state),
    }, { ...FAST, streamOpenTimeoutMs: 20, slowHostOpenTimeoutMs: 5_000 })
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.callsOf('host.describe')).toHaveLength(1) })
      await new Promise(resolve => setTimeout(resolve, 150)) // well past the ordinary deadline
      expect(connected).toBe(0)
      api.releaseStreamAuthentications()
      await vi.waitFor(() => { expect(connected).toBe(1) })
      expect(states).toEqual(['slow', 'connected'])
      expect(api.callsOf('host.describe')).toHaveLength(1) // the first attempt was never abandoned
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('retries at one fixed cap while the host stays slow, then resumes the ordinary deadline and backoff', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(1) // jitterless: every delay equals its cap
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const api = new FakeApiClient()
    api.holdStreamAuthentication = true // the authentication never arrives
    const controller = new ConnectionController(api, {}, {
      backoffBaseMs: 10, backoffFactor: 2, backoffMaxMs: 10_000,
      streamOpenTimeoutMs: 10, slowHostOpenTimeoutMs: 1_000, slowHostAttempts: 2,
    })
    try {
      controller.start()
      // Two slow-host attempts one second apart, separated by the fixed 20 ms cap.
      await vi.advanceTimersByTimeAsync(1_030)
      expect(api.callsOf('host.describe')).toHaveLength(2)
      // The ordinary 10 ms deadline and the growing caps (40, 80, 160, 320 ms) resume from the third attempt.
      await vi.advanceTimersByTimeAsync(2_070)
      expect(api.callsOf('host.describe')).toHaveLength(7)
    } finally {
      controller.stop()
      warnSpy.mockRestore()
      random.mockRestore()
      vi.useRealTimers()
    }
  })

  it('rejects a generation whose streams end during readiness and retries', async () => {
    const api = new FakeApiClient()
    const firstDescribe = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    let describeCalls = 0
    api.onDescribe = () => {
      describeCalls++
      return describeCalls === 1
        ? firstDescribe.promise
        : Promise.resolve(ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }))
    }
    const states: ConnectionState[] = []
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onConnected: () => { connected++ },
      onStateChange: state => states.push(state),
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      api.endStreams()
      firstDescribe.resolve(ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }))

      await vi.waitFor(() => { expect(describeCalls).toBe(2) })
      await vi.waitFor(() => { expect(connected).toBe(1) })
      expect(states).toEqual(['reconnecting', 'connected'])
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('proceeds as connected via the timeout guard when a carrier never fires onOpen', async () => {
    const api = new FakeApiClient()
    api.suppressStreamOpen = true // misbehaving carrier: streams open but onOpen never fires
    let connected = 0
    const controller = new ConnectionController(
      api,
      { onConnected: () => { connected++ } },
      { ...FAST, streamOpenTimeoutMs: 20, slowHostOpenTimeoutMs: 20 },
    )
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) }) // handshake resolved by the guard, not wedged
    } finally {
      controller.stop()
    }
  })

  it('emits deduplicated connected/reconnecting state transitions', async () => {
    const api = new FakeApiClient()
    const states: ConnectionState[] = []
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onConnected: () => { connected++ },
      onStateChange: state => states.push(state),
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      expect(states).toEqual(['connected'])
      api.failStreams(new Error('torn'))
      await vi.waitFor(() => { expect(connected).toBe(2) })
      expect(states).toEqual(['connected', 'reconnecting', 'connected'])
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('does not announce a generation stopped synchronously by its connected state sink', async () => {
    const api = new FakeApiClient()
    const states: ConnectionState[] = []
    let connected = 0
    const controller = new ConnectionController(api, {
      onConnected: () => { connected++ },
      onStateChange: (state) => {
        states.push(state)
        if (state === 'connected') controller.stop()
      },
    }, FAST)

    controller.start()
    await vi.waitFor(() => { expect(states).toEqual(['connected']) })
    await vi.waitFor(() => { expect(api.openMuxCount).toBe(0) })
    expect(connected).toBe(0)
  })

  it('deduplicates consecutive reconnecting emissions across two straight failures', async () => {
    const api = new FakeApiClient()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    let describeCalls = 0
    api.onDescribe = () => {
      describeCalls++
      return describeCalls <= 2 ? Promise.reject(new Error('down')) : gate.promise
    }
    const states: ConnectionState[] = []
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onConnected: () => { connected++ },
      onStateChange: state => states.push(state),
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(describeCalls).toBe(3) })
      gate.resolve(ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }))
      await vi.waitFor(() => { expect(connected).toBe(1) })
      expect(states).toEqual(['reconnecting', 'connected']) // two failures, one reconnecting emission
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('runs with no sinks at all (every callback slot optional)', async () => {
    const api = new FakeApiClient()
    const controller = new ConnectionController(api, {}, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.callsOf('host.describe')).toHaveLength(1) })
      api.pushMux(subscribedFrame()) // pumped with sink undefined: dropped silently
      await new Promise(resolve => setTimeout(resolve, 20))
    } finally {
      controller.stop()
    }
  })

  it('start() is idempotent (one loop, one stream set)', async () => {
    const api = new FakeApiClient()
    let connected = 0
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      expect(api.openMuxCount).toBe(1)
      expect(api.callsOf('host.describe')).toHaveLength(1)
    } finally {
      controller.stop()
    }
  })
})

/** The baseline seq of a subscribed frame, which is all these fences assert. */
function seqOf(frame: MuxFrame): number {
  return frame.type === 'session/subscribed' ? frame.lastSeq : -1
}

describe('connection generation fences', () => {
  it('ignores invalidate() before start and after stop', async () => {
    const api = new FakeApiClient()
    const controller = new ConnectionController(api, {}, FAST)
    // No generation exists yet, so there is nothing to retire.
    expect(() => { controller.invalidate() }).not.toThrow()
    expect(api.openMuxCount).toBe(0)

    controller.start()
    await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
    controller.stop()
    await vi.waitFor(() => { expect(api.openMuxCount).toBe(0) })
    // A stopped controller owns no generation, so invalidate() is inert.
    expect(() => { controller.invalidate() }).not.toThrow()
    expect(api.openMuxCount).toBe(0)
  })

  it('refuses a non-positive or fractional pre-ready buffer bound', () => {
    const api = new FakeApiClient()
    for (const preReadyBufferMaxFrames of [0, -1, 1.5, Number.NaN]) {
      expect(() => new ConnectionController(api, {}, { preReadyBufferMaxFrames }))
        .toThrow(/preReadyBufferMaxFrames must be a positive integer/)
    }
  })

  it('abandons buffered frames when a sink stops the controller mid-flush', async () => {
    const api = new FakeApiClient()
    const describe = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    api.onDescribe = () => describe.promise
    const seen: number[] = []
    const owner: { controller?: ConnectionController } = {}
    owner.controller = new ConnectionController(api, {
      onMuxEnvelope: (envelope) => {
        seen.push(seqOf(envelope.payload))
        // The business layer may synchronously stop the loop while its own
        // buffered baseline is still being admitted.
        owner.controller?.stop()
      },
    }, FAST)
    owner.controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      api.pushMux(subscribedFrame(1))
      api.pushMux(subscribedFrame(2))
      // Let the pump buffer both before readiness admits either of them.
      await Promise.resolve()
      await Promise.resolve()
      expect(seen).toEqual([])

      describe.resolve(ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }))
      await vi.waitFor(() => { expect(seen).toEqual([1]) })
      // The remaining queued frames belong to a generation that no longer
      // exists, so they are never delivered.
      await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
      expect(seen).toEqual([1])
    } finally {
      owner.controller.stop()
    }
  })

  it('drops a buffered baseline whose generation is aborted before admission', async () => {
    const api = new FakeApiClient()
    const describe = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    let describeCalls = 0
    api.onDescribe = () => {
      describeCalls += 1
      return describeCalls === 1
        ? describe.promise
        : Promise.resolve(ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }))
    }
    const seen: number[] = []
    const states: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onMuxEnvelope: envelope => seen.push(seqOf(envelope.payload)),
      onStateChange: state => states.push(state),
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      api.pushMux(subscribedFrame(1))
      // Invalidating between the handshake's resolution and its admission
      // retires the generation, so its buffer is discarded rather than mixed
      // into the next one.
      controller.invalidate()
      describe.resolve(ok({ bootId: 'boot' as never, version: '0', cwd: '/f', attachedSessions: 0, canOpenPath: true }))

      await vi.waitFor(() => { expect(states).toContain('reconnecting') })
      await vi.waitFor(() => { expect(describeCalls).toBe(2) })
      expect(seen).toEqual([])
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })
})
