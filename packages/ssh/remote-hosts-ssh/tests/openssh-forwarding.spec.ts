/** Local forwards, the bridge that replaces a refused one, and remote listeners held by the system client's master. */
import { Context } from '@deepseek-ai/cordis'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import RemoteHostSsh from '../src/index.ts'
import type { RemoteHostSshConnection } from '../src/types.ts'
import { fixture, privateKey } from './fixture.ts'
import { echoServer, exchange } from './forwarding-fixture.ts'

const key = { kind: 'key' as const, privateKey }
const bridge = (port: number) => `${process.execPath} --input-type=module -e 'import net from "node:net";const socket=net.connect({host:"127.0.0.1",port:${port}});process.stdin.pipe(socket).on("error",()=>process.exit(1));socket.on("error",()=>process.exit(1));socket.pipe(process.stdout);process.stdin.on("end",()=>socket.end())'`
/** Each exec channel runs the caller's command the way a remote login shell would. */
const shell = (stream: import('ssh2').ServerChannel, command: string): boolean => {
  const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdout.pipe(stream)
  child.stderr.resume()
  stream.pipe(child.stdin)
  child.once('exit', (code) => { stream.exit(code ?? 1); stream.end() })
  return true
}
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

/** The forwarding peer of a fixture's first connection, which is the master's. */
function peer(server: Awaited<ReturnType<typeof fixture>>) {
  const [first] = server.forwarding
  if (first === undefined) throw new Error('The fixture installed no forwarding peer')
  return first
}

describe.skipIf(process.platform === 'win32')('a server that forwards channels, reached through the system client', () => {
  let host: Awaited<ReturnType<typeof fixture>>
  let echo: Awaited<ReturnType<typeof echoServer>>
  let ctx: Context
  let connection: RemoteHostSshConnection
  beforeEach(async () => {
    host = await fixture()
    echo = await echoServer()
    ctx = new Context()
    const service = new RemoteHostSsh(ctx, { operationTimeoutMs: 5_000 })
    connection = await service.open({ ...host.config, transport: 'openssh' }, key)
  })
  afterEach(async () => { await ctx.fiber.dispose(); await host.close(); await echo.close() })

  it('lets the master hold the local listener once one probe found the channel open, and releases it on close', async () => {
    const remote = await connection.reverse({ localHost: '127.0.0.1', localPort: echo.port })
    const forward = await connection.forward('127.0.0.1', echo.port, undefined, { bridge: bridge(echo.port) })
    // The probe is the only channel opened before the first exchange.
    expect(peer(host).destinations).toHaveLength(1)
    expect(await exchange(forward.port, 'forwarded')).toBe('forwarded')
    await forward.close()
    expect((await once(createConnection({ host: '127.0.0.1', port: forward.port }), 'error'))[0]).toMatchObject({ code: 'ECONNREFUSED' })
    // Closing again finds no listener and changes nothing, as little as closing after the connection ended.
    await forward.close()
    await connection.dispose()
    await forward.close()
    await remote.close()
  }, 30_000)

  it('opens no probe channel when nothing could replace a refused one', async () => {
    const forward = await connection.forward('127.0.0.1', echo.port)
    expect(peer(host).destinations).toHaveLength(0)
    expect(await exchange(forward.port, 'direct')).toBe('direct')
    await expect(connection.forward('', echo.port)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(connection.forward('127.0.0.1', 0)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(connection.forward('127.0.0.1', echo.port, undefined, { bridge: '' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  }, 30_000)

  it('binds remote loopback listeners through the master and reports the port each was given', async () => {
    const handle = await connection.reverse({ localHost: '127.0.0.1', localPort: echo.port })
    expect(handle.port).toBeGreaterThan(0)
    const [listener] = [...peer(host).listeners.values()]
    if (listener === undefined) throw new Error('The fixture opened no remote listener')
    const address = listener.address()
    if (address === null || typeof address === 'string') throw new Error('Fixture listener has no port')
    expect(await exchange(address.port, 'reverse')).toBe('reverse')
    // A port this connection already holds is not requested twice.
    await expect(connection.reverse({ localHost: '127.0.0.1', localPort: echo.port, remotePort: handle.port })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(connection.reverse({ localHost: '127.0.0.1', localPort: echo.port, remotePort: 40000 })).resolves.toMatchObject({ port: 40000 })
    expect(peer(host).binds).toEqual([{ bindAddr: '127.0.0.1', bindPort: 0 }, { bindAddr: '127.0.0.1', bindPort: 40000 }])
    for (const input of [null, { localHost: '', localPort: 1 }, { localHost: '127.0.0.1', localPort: 0 }, { localHost: '127.0.0.1', localPort: 1, remotePort: 65536 }]) {
      await expect(connection.reverse(input as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    }
    const cancelled = once(host.events, 'cancel-tcpip-forward')
    await handle.close()
    await cancelled
    await handle.close()
  }, 30_000)
})

describe.skipIf(process.platform === 'win32')('a server that prohibits forwarding channels, reached through the system client', () => {
  let refusing: Awaited<ReturnType<typeof fixture>>
  let echo: Awaited<ReturnType<typeof echoServer>>
  let ctx: Context
  let service: RemoteHostSsh
  beforeEach(async () => {
    refusing = await fixture({ forwarding: false, exec: shell })
    echo = await echoServer()
    ctx = new Context()
    service = new RemoteHostSsh(ctx, { operationTimeoutMs: 5_000 })
  })
  afterEach(async () => { await ctx.fiber.dispose(); await refusing.close(); await echo.close() })

  it('falls back to the bridge once the first channel is refused and skips the probe afterwards', async () => {
    const connection = await service.open({ ...refusing.config, transport: 'openssh' }, key)
    const forward = await connection.forward('127.0.0.1', echo.port, undefined, { bridge: bridge(echo.port) })
    expect(await exchange(forward.port, 'bridged')).toBe('bridged')
    expect(await exchange(forward.port, 'again')).toBe('again')
    await forward.close()
    await once(createConnection({ host: '127.0.0.1', port: forward.port }), 'error')
    const later = await connection.forward('127.0.0.1', echo.port, undefined, { bridge: bridge(echo.port) })
    expect(await exchange(later.port, 'skipped')).toBe('skipped')
    // The refused probe opened no exec channel; every later socket runs the bridge.
    expect(refusing.commands).toEqual([bridge(echo.port), bridge(echo.port), bridge(echo.port)])
  }, 30_000)

  it('closes accepted sockets without a bridge and keeps the transport usable', async () => {
    const connection = await service.open({ ...refusing.config, transport: 'openssh' }, key)
    const forward = await connection.forward('127.0.0.1', echo.port)
    await once(createConnection({ host: '127.0.0.1', port: forward.port }), 'close')
    expect((await connection.exec('printf alive')).stdout.toString()).toBe('alive')
    await forward.close()
  }, 30_000)

  it('refuses a remote listener the server rejects and keeps the transport usable', async () => {
    const connection = await service.open({ ...refusing.config, transport: 'openssh' }, key)
    await expect(connection.reverse({ localHost: '127.0.0.1', localPort: echo.port })).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
    expect((await connection.exec('printf alive')).stdout.toString()).toBe('alive')
  }, 30_000)

  it('destroys the socket of a bridge whose exec channel is refused', async () => {
    const rejecting = await fixture({ forwarding: false, rejectExec: true })
    cleanups.push(() => rejecting.close())
    const connection = await service.open({ ...rejecting.config, transport: 'openssh' }, key)
    const forward = await connection.forward('127.0.0.1', echo.port, undefined, { bridge: bridge(echo.port) })
    await once(createConnection({ host: '127.0.0.1', port: forward.port }), 'close')
  }, 30_000)
})
