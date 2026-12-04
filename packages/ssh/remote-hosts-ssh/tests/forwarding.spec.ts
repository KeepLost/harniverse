import { Context } from '@deepseek-ai/cordis'
import { spawn } from 'node:child_process'
import { createConnection, createServer } from 'node:net'
import { once } from 'node:events'
import type { ServerChannel } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RemoteHostSsh from '../src/index.ts'
import type { RemoteHostSshConnection } from '../src/types.ts'
import { fixture } from './fixture.ts'
import { echoServer, exchange } from './forwarding-fixture.ts'

let host: Awaited<ReturnType<typeof fixture>>
let echo: Awaited<ReturnType<typeof echoServer>>
let ctx: Context
let service: RemoteHostSsh
let connection: RemoteHostSshConnection
beforeEach(async () => {
  host = await fixture()
  echo = await echoServer()
  ctx = new Context()
  service = new RemoteHostSsh(ctx, { operationTimeoutMs: 1000 })
  connection = await service.open(host.config, { kind: 'password', password: 'fixture-password' })
})
afterEach(async () => {
  await ctx.fiber.dispose()
  await host.close()
  await echo.close()
})

it('forwards local loopback sockets through forwardOut and closes the listener', async () => {
  const forward = await connection.forward('127.0.0.1', echo.port)
  expect(await exchange(forward.port, 'forwarded')).toBe('forwarded')
  expect(host.forwarding[0]!.destinations[0]).toMatchObject({ destIP: '127.0.0.1', destPort: echo.port })
  await Promise.all([forward.close(), forward.close()])
  const socket = createConnection({ host: '127.0.0.1', port: forward.port })
  expect((await once(socket, 'error'))[0]).toMatchObject({ code: 'ECONNREFUSED' })
})

it('binds reverse forwarding only to remote loopback and passes bytes only to its configured destination', async () => {
  const reverse = await connection.reverse({ localHost: '127.0.0.1', localPort: echo.port })
  expect(host.forwarding[0]!.binds).toEqual([{ bindAddr: '127.0.0.1', bindPort: 0 }])
  expect(await exchange(reverse.port, 'reverse')).toBe('reverse')
  await reverse.close()
  expect(host.forwarding[0]!.listeners.size).toBe(0)
})

it('rejects unregistered destination addresses, ports and connections', async () => {
  const reverse = await connection.reverse({ localHost: '127.0.0.1', localPort: echo.port })
  const peer = [...host.peers][0]!
  for (const [address, port] of [['0.0.0.0', reverse.port], ['127.0.0.1', reverse.port === 65535 ? 1 : reverse.port + 1]] as const) {
    const error = await new Promise(resolve => peer.forwardOut(address, port, '127.0.0.1', 1234, (error, stream) => {
      stream?.destroy()
      resolve(error)
    }))
    expect(error).toBeInstanceOf(Error)
  }
  const second = await service.open(host.config, { kind: 'password', password: 'fixture-password' })
  const secondPeer = [...host.peers].find(value => value !== peer)!
  const error = await new Promise(resolve => secondPeer.forwardOut('127.0.0.1', reverse.port, '127.0.0.1', 1234, (error, stream) => {
    stream?.destroy()
    resolve(error)
  }))
  expect(error).toBeInstanceOf(Error)
  await second.dispose()
})

it('drains active sockets and removes both listeners during connection disposal', async () => {
  const forward = await connection.forward('127.0.0.1', echo.port)
  const reverse = await connection.reverse({ localHost: '127.0.0.1', localPort: echo.port })
  const sockets = [forward.port, reverse.port].map(port => createConnection({ host: '127.0.0.1', port }))
  for (const socket of sockets) socket.on('error', () => {})
  // A remote channel teardown may report ECONNRESET before its local close;
  // the close event is the lifecycle contract this test is asserting.
  const closed = sockets.map(socket => new Promise<void>((resolve) => { socket.once('close', () => { resolve() }) }))
  await Promise.all(sockets.map(socket => once(socket, 'connect')))
  await connection.dispose()
  await Promise.all(closed)
  await Promise.all([forward.close(), reverse.close(), connection.closed])
  expect(connection.signal.aborted).toBe(true)
  expect(host.commands).toEqual([])
})

it('rejects duplicate bindings and snapshots destinations before asynchronous bind completion', async () => {
  const target = { localHost: '127.0.0.1', localPort: echo.port }
  const binding = connection.reverse(target)
  target.localPort = 1
  const reverse = await binding
  await expect(connection.reverse({ remotePort: reverse.port, localHost: '127.0.0.1', localPort: echo.port }))
    .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  expect(await exchange(reverse.port, 'snapshot')).toBe('snapshot')
  await reverse.close()
})

it('reports refused remote binds without invalidating other operations', async () => {
  await expect(connection.reverse({ remotePort: echo.port, localHost: '127.0.0.1', localPort: echo.port }))
    .rejects.toMatchObject({ code: 'OPERATION_FAILED' })
  expect(connection.signal.aborted).toBe(false)
})

it('rejects an already-cancelled forward and stops on an inconsistent remote bind port', async () => {
  const cancelled = new AbortController()
  cancelled.abort()
  await expect(connection.forward('127.0.0.1', echo.port, cancelled.signal)).rejects.toMatchObject({ code: 'ABORTED' })
  const client = (connection as unknown as { client: { forwardIn: (...args: unknown[]) => void } }).client
  const forwardIn = vi.spyOn(client, 'forwardIn').mockImplementation((
    _address: unknown, port: unknown, callback: unknown,
  ) => { (callback as (error: Error | null, port: number) => void)(null, Number(port) + 1) })
  await expect(connection.reverse({ remotePort: 55_555, localHost: '127.0.0.1', localPort: echo.port }))
    .rejects.toMatchObject({ code: 'OPERATION_FAILED' })
  forwardIn.mockRestore()
  await connection.closed
  expect(connection.signal.aborted).toBe(true)
})

it('cancels a local forward while its loopback listener is starting', async () => {
  const controller = new AbortController()
  const opening = connection.forward('127.0.0.1', echo.port, controller.signal)
  controller.abort()
  await expect(opening).rejects.toMatchObject({ code: 'ABORTED' })
  await connection.closed
  expect(connection.signal.aborted).toBe(true)
})

it('drains a reverse channel when its local destination refuses the connection', async () => {
  const unavailable = createServer().listen(0, '127.0.0.1')
  await once(unavailable, 'listening')
  const address = unavailable.address()
  if (!address || typeof address === 'string') throw new Error('fixture port unavailable')
  await new Promise<void>(resolve => unavailable.close(() => { resolve() }))
  const reverse = await connection.reverse({ localHost: '127.0.0.1', localPort: address.port })
  const socket = createConnection({ host: '127.0.0.1', port: reverse.port })
  socket.on('error', () => {})
  await once(socket, 'connect')
  socket.destroy()
  await new Promise(resolve => setTimeout(resolve, 25))
  await reverse.close()
  expect(connection.signal.aborted).toBe(false)
})

it.each(['tcpip-forward', 'cancel-tcpip-forward', 'tcpip'])('bounds stalled %s acknowledgments and drains listeners', async (stage) => {
  if (stage === 'tcpip-forward') {
    host.holds.add(stage)
    await expect(connection.reverse({ localHost: '127.0.0.1', localPort: echo.port })).rejects.toMatchObject({ code: 'TIMED_OUT' })
  } else if (stage === 'cancel-tcpip-forward') {
    const reverse = await connection.reverse({ localHost: '127.0.0.1', localPort: echo.port })
    host.holds.add(stage)
    await reverse.close()
  } else {
    const forward = await connection.forward('127.0.0.1', echo.port)
    host.holds.add(stage)
    const started = once(host.events, stage)
    const socket = createConnection({ host: '127.0.0.1', port: forward.port })
    socket.on('error', () => {}) // The operation deadline closes this accepted socket.
    const closed = new Promise<void>((resolve) => { socket.once('close', () => { resolve() }) })
    await started
    await forward.close()
    await closed
  }
  await connection.closed
  expect(connection.signal.aborted).toBe(true)
})

it('joins a channel whose open acknowledgment arrives after forwarding close begins', async () => {
  const forward = await connection.forward('127.0.0.1', echo.port)
  host.holds.add('tcpip')
  const started = once(host.events, 'tcpip') as Promise<[() => ServerChannel]>
  const socket = createConnection({ host: '127.0.0.1', port: forward.port })
  socket.on('error', () => {}) // Closing the forwarding handle releases this socket.
  const [accept] = await started
  const closing = forward.close()
  const stream = accept()
  stream.resume()
  let closed = false
  stream.on('close', () => { closed = true })
  await closing
  expect(closed).toBe(true)
  expect(connection.signal.aborted).toBe(false)
})

describe('a server that prohibits forwarding channels', () => {
  const bridge = (port: number) => `${process.execPath} --input-type=module -e 'import net from "node:net";const socket=net.connect({host:"127.0.0.1",port:${port}});process.stdin.pipe(socket).on("error",()=>process.exit(1));socket.on("error",()=>process.exit(1));socket.pipe(process.stdout);process.stdin.on("end",()=>socket.end())'`
  let refusing: Awaited<ReturnType<typeof fixture>>
  let echo: Awaited<ReturnType<typeof echoServer>>
  let ctx: Context
  let service: RemoteHostSsh
  beforeEach(async () => {
    // Each exec channel runs the caller's command the way a remote login shell would.
    refusing = await fixture({ forwarding: false, exec: (stream, command) => {
      const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] })
      child.stdout.pipe(stream)
      child.stderr.resume()
      stream.pipe(child.stdin)
      child.once('exit', (code) => { stream.exit(code ?? 1); stream.end() })
      return true
    } })
    echo = await echoServer()
    ctx = new Context()
    service = new RemoteHostSsh(ctx, { operationTimeoutMs: 1000 })
  })
  afterEach(async () => {
    await ctx.fiber.dispose()
    await refusing.close()
    await echo.close()
  })

  it('bridges every accepted socket through the caller command instead of a refused channel', async () => {
    const connection = await service.open(refusing.config, { kind: 'password', password: 'fixture-password' })
    const forward = await connection.forward('127.0.0.1', echo.port, undefined, { bridge: bridge(echo.port) })
    expect(await exchange(forward.port, 'bridged')).toBe('bridged')
    // The second socket skips the channel round trip the server already refused.
    expect(await exchange(forward.port, 'again')).toBe('again')
    expect(refusing.commands).toEqual([bridge(echo.port), bridge(echo.port)])
    await forward.close()
    const socket = createConnection({ host: '127.0.0.1', port: forward.port })
    expect((await once(socket, 'error'))[0]).toMatchObject({ code: 'ECONNREFUSED' })
  })

  it('closes accepted sockets without a bridge and keeps the transport usable', async () => {
    const connection = await service.open(refusing.config, { kind: 'password', password: 'fixture-password' })
    const forward = await connection.forward('127.0.0.1', echo.port)
    const socket = createConnection({ host: '127.0.0.1', port: forward.port })
    expect(String(await once(socket, 'close'))).toBeDefined()
    expect((await connection.exec('echo alive')).stdout.toString()).toBe('alive\n')
    await expect(connection.forward('127.0.0.1', echo.port, undefined, { bridge: '' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await forward.close()
  })

  it('closes an accepted socket whose bridge command is refused or already gone', async () => {
    const connection = await service.open(refusing.config, { kind: 'password', password: 'fixture-password' })
    const forward = await connection.forward('127.0.0.1', echo.port, undefined, { bridge: bridge(echo.port) })
    expect(await exchange(forward.port, 'bridged')).toBe('bridged')
    // A socket closed before its exec channel opens releases the channel instead of piping it.
    const early = createConnection({ host: '127.0.0.1', port: forward.port })
    early.once('connect', () => { early.destroy() })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(await exchange(forward.port, 'later')).toBe('later')
    await forward.close()
    await connection.dispose()
  })

  it('destroys the socket of a bridge whose exec channel is refused', async () => {
    const host = await fixture({ forwarding: false, rejectExec: true })
    try {
      const connection = await service.open(host.config, { kind: 'password', password: 'fixture-password' })
      const forward = await connection.forward('127.0.0.1', echo.port, undefined, { bridge: bridge(echo.port) })
      const socket = createConnection({ host: '127.0.0.1', port: forward.port })
      expect(String(await once(socket, 'close'))).toBeDefined()
      await forward.close()
    } finally { await host.close() }
  })

  it('destroys the socket of a bridge still opening when the transport closes', async () => {
    const host = await fixture({ forwarding: false, holdExec: true })
    try {
      const connection = await service.open(host.config, { kind: 'password', password: 'fixture-password' })
      const forward = await connection.forward('127.0.0.1', echo.port, undefined, { bridge: bridge(echo.port) })
      const socket = createConnection({ host: '127.0.0.1', port: forward.port })
      await once(socket, 'connect')
      await expect.poll(() => host.commands.length).toBe(1)
      const closed = once(socket, 'close')
      await connection.dispose()
      await closed
    } finally { await host.close() }
  })
})
