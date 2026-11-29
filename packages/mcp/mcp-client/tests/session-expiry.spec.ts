/**
 * Real-SDK recovery after a Streamable HTTP server stops accepting the session
 * it issued: the supervisor reconnects within the outage budget and sends a
 * call the server refused for that session once more on the new connection.
 * The classification of the SDK's own error shapes sits beside it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { Config } from '@deepseek-ai/dsh-mcp-client'
import { resolveReconnectPolicy, startConnection, startSharedConnection } from '@deepseek-ai/dsh-mcp-client/src/connection.ts'
import type { ConnectionHandle, ReconnectConfig, SharedConnection } from '@deepseek-ai/dsh-mcp-client/src/connection.ts'
import { eventStreamRefused, McpSessionRefused, replacementWithin, sessionRejected } from '@deepseek-ai/dsh-mcp-client/src/session-expiry.ts'
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { startHttpMcpFixture } from './http-fixture.ts'
import type { HttpFixtureOptions, HttpMcpFixture } from './http-fixture.ts'

/** What a call the server refused for its session reports when it was not sent again. */
const NOT_RUN = 'MCP server session expired; this call was not run. A new call may succeed after the client reconnects. State the server kept for the expired session may be lost.'
/** Reconnect delays short enough for a real timer to fire while a test awaits one call. */
const QUICK = { initialDelayMs: 5, maxDelayMs: 40, maxAttempts: 5 }
/** Reconnect delays no test waits out with a real timer; such a test advances fake timers instead. */
const WAITING = { initialDelayMs: 10_000, maxDelayMs: 10_000, maxAttempts: 5 }

function httpConfig(url: string, reconnect: NonNullable<Config['reconnect']>, toolCallTimeoutMs = 60_000): Config {
  return { transport: 'streamable-http', serverName: 'srv', url, headers: {}, toolCallTimeoutMs, failOnStartupError: false, reconnect }
}

async function mountRegistry(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  return ctx
}

/** Capture the supervisor's logger lines by level on one context. */
function captureLogs(ctx: Context): { warns: string[]; errors: string[]; infos: string[] } {
  const warns: string[] = []
  const errors: string[] = []
  const infos: string[] = []
  ctx.logger.warn = ((message: unknown) => { warns.push(String(message)) }) as typeof ctx.logger.warn
  ctx.logger.error = ((message: unknown) => { errors.push(String(message)) }) as typeof ctx.logger.error
  ctx.logger.info = ((message: unknown) => { infos.push(String(message)) }) as typeof ctx.logger.info
  return { warns, errors, infos }
}

/** The message a promise rejects with; `resolved` when it does not. */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return 'resolved'
  } catch (error) {
    return (error as Error).message
  }
}

describe('session expiry over Streamable HTTP', () => {
  let ctx: Context
  let fixture: HttpMcpFixture
  let handle: ConnectionHandle | SharedConnection | undefined
  let seq = 0

  beforeEach(async () => {
    ctx = await mountRegistry()
  })

  afterEach(async () => {
    await handle?.dispose()
    await fixture?.close()
    vi.useRealTimers()
  })

  const serve = async (options?: HttpFixtureOptions): Promise<void> => {
    fixture = await startHttpMcpFixture(options)
  }
  /** Start a standalone connection over the fixture and wait for its initial synchronization. */
  const connect = async (
    options?: HttpFixtureOptions, reconnect: ReconnectConfig = QUICK, toolCallTimeoutMs?: number,
  ): Promise<ConnectionHandle> => {
    await serve(options)
    handle = startConnection(ctx, httpConfig(fixture.url, reconnect, toolCallTimeoutMs), resolveReconnectPolicy(reconnect, 'test'))
    await handle.ready
    return handle
  }
  /** Start a shared connection over the fixture and wait for its initial synchronization. */
  const share = async (options?: HttpFixtureOptions, reconnect: ReconnectConfig = QUICK): Promise<SharedConnection> => {
    await serve(options)
    const shared = startSharedConnection(ctx, httpConfig(fixture.url, reconnect), resolveReconnectPolicy(reconnect, 'test'))
    handle = shared
    await shared.ready
    return shared
  }
  const execute = (args: Record<string, unknown> = {}, signal = new AbortController().signal) =>
    ctx.tools.execute({ name: 'mcp__srv__echo', arguments: args, callId: CallId(`session-expiry-${++seq}`), signal })
  /** The `[session, name, arguments]` of every call the fixture received. */
  const recorded = () => fixture.calls.map(call => [call.session, call.name, call.args])
  const initializations = () => fixture.requests.filter(line => line.startsWith('initialize ')).length

  it.each([404, 400] as const)('reconnects after the server forgets the session (HTTP %i) and sends the refused call again', async (refusal) => {
    const connection = await connect({ refusal })
    const { warns, infos } = captureLogs(ctx)
    fixture.expireSessions()
    fixture.listTools('echo', 'late')

    const result = await execute({ value: 'x' })

    expect(result).toMatchObject({ isError: false, value: { content: [{ type: 'text', text: 'echo:{"value":"x"}' }] } })
    const [first, second] = fixture.sessionIds
    expect(recorded()).toEqual([[first, 'echo', { value: 'x' }], [second, 'echo', { value: 'x' }]])
    expect(connection.toolNames()).toEqual(['mcp__srv__echo', 'mcp__srv__late'])
    expect(warns.some(line => line.includes('connection lost; reconnecting in 5ms (attempt 1/5)'))).toBe(true)
    expect(infos.some(line => line.includes('reconnected and re-synced tools'))).toBe(true)
  })

  it('sends the refused call again on the shared connection', async () => {
    const connection = await share()
    fixture.expireSessions()
    fixture.listTools('echo', 'late')

    expect(await connection.callTool('echo', { value: 'x' }, {})).toEqual({ content: [{ type: 'text', text: 'echo:{"value":"x"}' }] })
    const [first, second] = fixture.sessionIds
    expect(recorded()).toEqual([[first, 'echo', { value: 'x' }], [second, 'echo', { value: 'x' }]])
    expect(connection.toolNames()).toEqual(['mcp__srv__echo', 'mcp__srv__late'])
    expect(connection.status().state).toBe('connected')
  })

  it('keeps the expired connection open for the reconnect delay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const connection = await share({}, WAITING)
    const states: string[] = []
    connection.subscribe(() => { states.push(connection.status().state) })
    fixture.hold()
    const accepted = connection.callTool('echo', { value: 'accepted' }, {})
    await vi.waitFor(() => { expect(fixture.calls).toHaveLength(1) })
    const unanswered = rejection(connection.callTool('echo', { value: 'unanswered' }, {}))
    await vi.waitFor(() => { expect(fixture.calls).toHaveLength(2) })

    fixture.expireSessions()
    const refused = connection.callTool('echo', { value: 'refused' }, {})
    await vi.waitFor(() => { expect(connection.status().state).toBe('reconnecting') })
    expect(connection.connected()).toBe(false)
    // A call that starts meanwhile goes out on the expired connection too.
    const meanwhile = connection.callTool('echo', { value: 'meanwhile' }, {})
    await vi.waitFor(() => { expect(fixture.calls).toHaveLength(4) })
    const first = fixture.sessionIds[0]
    expect(fixture.calls.map(call => call.session)).toEqual([first, first, first, first])
    // A request the server had accepted still returns its result during the delay.
    fixture.answer(1)
    expect(await accepted).toEqual({ content: [{ type: 'text', text: 'echo:{"value":"accepted"}' }] })
    expect(connection.status().state).toBe('reconnecting')

    fixture.resume()
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.waitFor(() => { expect(connection.connected()).toBe(true) })

    expect(await refused).toEqual({ content: [{ type: 'text', text: 'echo:{"value":"refused"}' }] })
    expect(await meanwhile).toEqual({ content: [{ type: 'text', text: 'echo:{"value":"meanwhile"}' }] })
    // A request still unanswered when the delay ends fails once with the closure reason and is not sent again.
    expect(await unanswered).toBe('MCP error -32000: Connection closed')
    expect(recorded()).toEqual([
      [first, 'echo', { value: 'accepted' }], [first, 'echo', { value: 'unanswered' }],
      [first, 'echo', { value: 'refused' }], [first, 'echo', { value: 'meanwhile' }],
      [fixture.sessionIds[1], 'echo', { value: 'refused' }], [fixture.sessionIds[1], 'echo', { value: 'meanwhile' }],
    ])
    expect(states).toEqual(['reconnecting', 'connected'])
  })

  it('reports the refused call as not run when reconnect is disabled, and closes the expired connection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const connection = await connect({}, { enabled: false })
    const { errors } = captureLogs(ctx)
    fixture.expireSessions()
    const pending = execute()
    await vi.waitFor(() => { expect(fixture.calls).toHaveLength(1) })

    expect(await pending).toMatchObject({ isError: true, error: { message: NOT_RUN } })
    expect(connection.connected()).toBe(false)
    expect(errors.some(line => line.includes('connection lost and reconnect is disabled'))).toBe(true)

    // The tools stay registered, but the expired connection closed right after the refusal: a later call is not sent.
    await vi.advanceTimersByTimeAsync(0)
    expect(ctx.tools.get('mcp__srv__echo')).toBeDefined()
    expect((await execute()).isError).toBe(true)
    expect(fixture.sessionIds).toHaveLength(1)
    expect(fixture.calls).toHaveLength(1)
  })

  it('gives up when each new session is refused inside the stability window, and closes the expired connection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const connection = await connect({}, { initialDelayMs: 5, maxDelayMs: 1_000, maxAttempts: 1 })
    const { errors } = captureLogs(ctx)
    fixture.expireOnCalls(2)
    const pending = execute()
    await vi.waitFor(() => { expect(fixture.calls).toHaveLength(1) })

    await vi.advanceTimersByTimeAsync(5)
    await vi.waitFor(() => { expect(fixture.calls).toHaveLength(2) })
    expect(await pending).toMatchObject({ isError: true, error: { message: NOT_RUN } })
    await vi.advanceTimersByTimeAsync(0)
    expect(errors.some(line => line.includes('giving up after 1 consecutive failed reconnect attempts'))).toBe(true)
    expect(ctx.tools.get('mcp__srv__echo')).toBeUndefined()
    expect(connection.connected()).toBe(false)
    expect(fixture.sessionIds).toHaveLength(2)
    expect(fixture.calls).toHaveLength(2)
  })

  it('reports the refused call as not run when the next connection attempt fails', async () => {
    const connection = await connect()
    fixture.expireSessions()
    fixture.failInitializes(1)

    const result = await execute()
    expect(result).toMatchObject({ isError: true, error: { message: NOT_RUN } })
    expect(fixture.calls).toHaveLength(1)
    // The attempt after that connects, but the call was not sent again.
    await vi.waitFor(() => { expect(connection.connected()).toBe(true) })
    expect(initializations()).toBe(3)
    expect(fixture.calls).toHaveLength(1)
  })

  it('reports the refused call as not run when the new connection does not list the tool', async () => {
    const connection = await connect()
    fixture.expireSessions()
    fixture.listTools('other')

    const result = await execute()
    expect(result).toMatchObject({ isError: true, error: { message: NOT_RUN } })
    expect(connection.toolNames()).toEqual(['mcp__srv__other'])
    expect(fixture.calls).toHaveLength(1)
  })

  it('reports the refused call as not run when the new connection does not connect within toolCallTimeoutMs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const connection = await connect({}, WAITING, 50)
    fixture.expireSessions()
    const pending = execute()
    await vi.waitFor(() => { expect(connection.connected()).toBe(false) })

    await vi.advanceTimersByTimeAsync(50)
    expect(await pending).toMatchObject({ isError: true, error: { message: NOT_RUN } })
    expect(fixture.calls).toHaveLength(1)
  })

  it('reports the refused call as not run when the client is disposed meanwhile', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const connection = await share({}, WAITING)
    fixture.expireSessions()
    const pending = rejection(connection.callTool('echo', {}, {}))
    await vi.waitFor(() => { expect(connection.status().state).toBe('reconnecting') })

    await connection.dispose()
    expect(await pending).toBe(NOT_RUN)
    expect(connection.status().state).toBe('disposed')
    expect(fixture.sessionIds).toHaveLength(1)
  })

  it('reports the refused call as not run when the replacement is disposed as it connects', async () => {
    const connection = await share({}, { initialDelayMs: 100, maxDelayMs: 1_000, maxAttempts: 5 })
    fixture.expireSessions()
    const pending = rejection(connection.callTool('echo', {}, {}))
    await vi.waitFor(() => { expect(connection.status().state).toBe('reconnecting') })
    connection.subscribe(() => {
      if (connection.connected()) void connection.dispose()
    })

    expect(await pending).toBe(NOT_RUN)
    expect(connection.status().state).toBe('disposed')
    expect(fixture.sessionIds).toHaveLength(2)
    expect(fixture.calls).toHaveLength(1)
  })

  it('ends the refused call with the rejection a call cancelled in flight gets', async () => {
    const connection = await connect({}, WAITING)
    const inFlight = new AbortController()
    fixture.hold()
    const cancelled = execute({ value: 'in flight' }, inFlight.signal)
    await vi.waitFor(() => { expect(fixture.calls).toHaveLength(1) })
    inFlight.abort()
    const today = await cancelled
    expect(today.isError).toBe(true)

    fixture.resume()
    fixture.expireSessions()
    const waiting = new AbortController()
    const refused = execute({ value: 'refused' }, waiting.signal)
    await vi.waitFor(() => { expect(connection.connected()).toBe(false) })
    waiting.abort()

    expect(await refused).toEqual(today)
    expect(fixture.calls).toHaveLength(2)
  })

  it('sends the refused call once only, also when the new session is refused as well', async () => {
    const connection = await connect()
    fixture.expireOnCalls(2)

    const result = await execute()
    expect(result).toMatchObject({ isError: true, error: { message: NOT_RUN } })
    const [first, second] = fixture.sessionIds
    expect(fixture.calls.map(call => call.session)).toEqual([first, second])
    await vi.waitFor(() => { expect(fixture.sessionIds).toHaveLength(3) })
    await vi.waitFor(() => { expect(connection.connected()).toBe(true) })
    expect(fixture.calls).toHaveLength(2)
  })

  it('reports another failure of the call sent again unchanged', async () => {
    const connection = await connect()
    fixture.failTool('echo', 'Invalid params')
    fixture.expireSessions()

    const result = await execute()
    expect(result).toMatchObject({ isError: true, error: { message: 'MCP error -32602: Invalid params' } })
    expect(fixture.calls).toHaveLength(2)
    expect(connection.connected()).toBe(true)
  })

  it('reports a resource request the server refused for its session as not run, and does not send it again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const connection = await share({}, WAITING)
    fixture.expireSessions()
    const pending = rejection(connection.resources.request({ method: 'resources/list' }, { signal: new AbortController().signal } as never))
    await vi.waitFor(() => { expect(connection.status().state).toBe('reconnecting') })
    expect(await pending).toBe(NOT_RUN)

    await vi.advanceTimersByTimeAsync(10_000)
    await vi.waitFor(() => { expect(connection.connected()).toBe(true) })
    expect(fixture.requests.filter(line => line.startsWith('resources/list '))).toHaveLength(1)
  })

  it('treats a session rejection before the initial synchronization completed as a failed attempt', async () => {
    const { warns } = captureLogs(ctx)
    await serve()
    fixture.expireNextSession()
    const started = startConnection(ctx, httpConfig(fixture.url, QUICK), resolveReconnectPolicy(QUICK, 'test'))
    handle = started

    const outcome = await started.ready
    expect(outcome.error).toMatchObject({ code: 404 })
    expect(warns.some(line => line.includes('connection attempt failed'))).toBe(true)
    expect(warns.some(line => line.includes('connection lost; reconnecting'))).toBe(false)
    await vi.waitFor(() => { expect(started.connected()).toBe(true) })
    expect(started.toolNames()).toEqual(['mcp__srv__echo'])
    expect(initializations()).toBe(2)
  })

  it('keeps the connection when the server refuses a request for another reason', async () => {
    const connection = await connect()
    fixture.refuseNextCall(400, 'Bad Request: invalid JSON')

    const result = await execute()
    expect(result.error?.message).toBe('Streamable HTTP error: Error POSTing to endpoint: Bad Request: invalid JSON')
    expect(connection.connected()).toBe(true)
    expect(fixture.sessionIds).toHaveLength(1)
  })

  it('ignores a session rejection on a connection without a session id', async () => {
    const connection = await connect({ sessions: false })
    fixture.refuseNextCall(404, 'Session not found')

    const result = await execute()
    expect(result.error?.message).toBe('Streamable HTTP error: Error POSTing to endpoint: Session not found')
    expect(connection.connected()).toBe(true)
    expect(fixture.sessionIds).toHaveLength(0)
  })

  it('asks the server with a ping after a refused event stream, without reconnecting while the session is alive', async () => {
    const connection = await share({ eventStream: true })
    fixture.refuseNextStream()
    fixture.closeStreams()

    // The SDK reconnects its event stream after its own one-second delay, and reports the refusal twice.
    await vi.waitFor(() => { expect(fixture.pings).toHaveLength(2) }, { timeout: 3_000 })
    expect(connection.connected()).toBe(true)
    expect(fixture.sessionIds).toHaveLength(1)
  })

  it('reconnects when the ping that follows a refused event stream meets an expired session', async () => {
    // A delay long enough for the reconnecting state to be observed.
    const connection = await share({ eventStream: true }, { initialDelayMs: 300, maxDelayMs: 1_000, maxAttempts: 5 })
    fixture.expireSessions()
    fixture.closeStreams()

    await vi.waitFor(() => { expect(connection.status().state).toBe('reconnecting') }, { timeout: 3_000 })
    expect(fixture.pings).toEqual([fixture.sessionIds[0], fixture.sessionIds[0]])
    expect(fixture.calls).toHaveLength(0)
    await vi.waitFor(() => { expect(connection.connected()).toBe(true) })
    expect(fixture.sessionIds).toHaveLength(2)
  })

  it('sends no ping for an event stream refused before the initial synchronization completed', async () => {
    await serve({ eventStream: true })
    fixture.refuseNextStream()
    handle = startSharedConnection(ctx, httpConfig(fixture.url, QUICK), resolveReconnectPolicy(QUICK, 'test'))

    expect(await handle.ready).toEqual({})
    expect(fixture.pings).toHaveLength(0)
    expect(handle.connected()).toBe(true)
  })
})

describe('session rejection classification', () => {
  /** The error the transport reports for a POST the server answered with `status` and `body`. */
  const post = (status: number, body: string | null): StreamableHTTPError =>
    new StreamableHTTPError(status, `Error POSTing to endpoint: ${body}`)
  /** The error the transport reports for an event-stream GET the server answered with 404. */
  const stream = (): StreamableHTTPError => new StreamableHTTPError(404, 'Failed to open SSE stream: Not Found')

  it.each([
    [404, 'Session not found'],
    [404, null],
    [400, 'Bad Request: No valid session ID provided'],
    [400, 'Bad Request: Server not initialized'],
  ])('reads a POST answered with %i %s as a session the server no longer knows', (status, body) => {
    expect(sessionRejected(post(status, body))).toBe(true)
  })

  it.each([
    [400, 'Bad Request: invalid JSON'],
    [500, 'session store unavailable'],
  ])('reads a POST answered with %i %s as an ordinary request failure', (status, body) => {
    expect(sessionRejected(post(status, body))).toBe(false)
  })

  it('keeps a refused event stream apart from a rejected session', () => {
    expect(sessionRejected(stream())).toBe(false)
    expect(eventStreamRefused(stream())).toBe(true)
    expect(eventStreamRefused(new Error('Failed to reconnect SSE stream: Streamable HTTP error: Failed to open SSE stream: Not Found'))).toBe(true)
    expect(eventStreamRefused(post(404, 'Session not found'))).toBe(false)
    expect(eventStreamRefused('Failed to open SSE stream')).toBe(false)
    expect(sessionRejected(new TypeError('fetch failed'))).toBe(false)
    expect(eventStreamRefused(new TypeError('fetch failed'))).toBe(false)
  })
})

describe('a refused request', () => {
  it('reports that it did not run and carries the outcome of its replacement', () => {
    const replacement = Promise.resolve(true)
    const refused = new McpSessionRefused(replacement)
    expect(refused).toBeInstanceOf(Error)
    expect(String(refused)).toBe(`McpSessionRefused: ${NOT_RUN}`)
    expect(refused.replacement).toBe(replacement)
  })

  it('waits for its replacement within the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      expect(await replacementWithin(new McpSessionRefused(Promise.resolve(true)), new AbortController().signal, 1_000)).toBe(true)
      expect(await replacementWithin(new McpSessionRefused(Promise.resolve(false)), new AbortController().signal, 1_000)).toBe(false)

      const pending = replacementWithin(new McpSessionRefused(new Promise<boolean>(() => {})), new AbortController().signal, 50)
      await vi.advanceTimersByTimeAsync(50)
      expect(await pending).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops waiting with the caller cancellation, as the SDK reports it', async () => {
    const pending = new McpSessionRefused(new Promise<boolean>(() => {}))
    const caller = new AbortController()
    const cancelled = replacementWithin(pending, caller.signal, 1_000)
    const own = new McpError(ErrorCode.RequestTimeout, 'deadline')
    const custom = new AbortController()
    const withOwnReason = replacementWithin(pending, custom.signal, 1_000)
    caller.abort()
    custom.abort(own)
    await expect(cancelled).rejects.toMatchObject({ name: 'McpError', code: ErrorCode.RequestTimeout, message: 'MCP error -32001: AbortError: This operation was aborted' })
    await expect(withOwnReason).rejects.toBe(own)

    // A caller that cancelled before the wait began does not wait at all.
    const gone = new AbortController()
    gone.abort()
    await expect(replacementWithin(pending, gone.signal, 1_000)).rejects.toMatchObject({ code: ErrorCode.RequestTimeout })
  })
})
