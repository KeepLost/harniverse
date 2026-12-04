import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { cleanReleases, isDeployed, terminateRemote } from '../src/deploy.ts'
import { bridgeCommand } from '../src/platform.ts'
import { HostSession, stopRuntime, upgrade } from '../src/session.ts'
import { RemoteHostsError, remoteHostId } from '../src/validation.ts'
import type { HostRecord } from '../src/types.ts'
import { fixturePlatform } from './fixture.ts'

const signal = new AbortController().signal
const host: HostRecord = { id: remoteHostId(randomUUID()), name: 'Fixture', host: 'fixture.invalid', port: 22, username: 'runner',
  fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', platform: fixturePlatform, architecture: 'x64',
  authentication: { kind: 'password' as const }, reverseMappings: [] }
const attached = { home: '/home/runner/.dsh', release: '/home/runner/.dsh/server/releases/aaaa',
  endpoint: { version: 1 as const, host: '127.0.0.1' as const, port: 4200, protocol: 'http:' as const, pid: 4242,
    bootId: 'ecaf46e5-b82a-40af-9b56-0a119053d7c8' } }

/** A connection whose every command answers from one table and leaves a log behind. */
function connection(answer: (command: string) => string, exit = 0) {
  const commands: string[] = []
  return { commands, transport: {
    signal, closed: Promise.resolve(), async dispose() {}, async realpath() { return '/home/runner' },
    async exec(command: string) {
      commands.push(command)
      return { stdout: Buffer.from(answer(command)), stderr: Buffer.alloc(0), exitCode: exit, signal: null }
    },
  } as never }
}

it('stops a runtime that predates the shutdown request by a signal from its verified Node', async () => {
  const { commands, transport } = connection(command => /SIGTERM/u.test(command) ? 'signaled' : 'dead')
  await stopRuntime(transport, host, attached, {}, signal, async () => { throw new RemoteHostsError('REMOTE_RPC_REJECTED') })
  expect(commands[0]).toContain("process.kill(4242,'")
  expect(commands[0]).toContain('SIGTERM')
  expect(commands[1]).toContain('process.kill(4242,0)')
})

it('waits for a stopped runtime that still answers before its process is gone', async () => {
  let answers = 2
  const { transport } = connection(() => { answers--; return answers >= 0 ? 'live' : 'dead' })
  let requests = 0
  const started = Date.now()
  await stopRuntime(transport, host, attached, {}, signal, async () => { requests++ })
  expect(requests).toBe(1)
  // Two live answers each cost one polling interval.
  expect(Date.now() - started).toBeGreaterThanOrEqual(350)
  await expect(stopRuntime(connection(() => 'live').transport, host, attached, { startupTimeoutMs: 250 }, signal, async () => {}))
    .rejects.toThrow('REMOTE_STOP_TIMED_OUT')
  // A stop request that fails for another reason still waits for the process to end.
  await expect(stopRuntime(connection(() => 'live').transport, host, attached, { startupTimeoutMs: 250 }, signal,
    async () => { throw new Error('transport gone') })).rejects.toThrow('REMOTE_STOP_TIMED_OUT')
})

it('signals only a valid process identifier', async () => {
  const { commands, transport } = connection(() => 'signaled')
  await expect(terminateRemote(transport, host, attached.home, attached.release, 0, signal)).rejects.toThrow('INVALID_PROCESS_STATUS')
  await expect(terminateRemote(transport, host, attached.home, attached.release, 1.5, signal)).rejects.toThrow('INVALID_PROCESS_STATUS')
  expect(commands).toEqual([])
  await terminateRemote(transport, host, attached.home, attached.release, 4242, signal)
  expect(commands[0]).toContain("process.kill(4242,'")
  expect(commands[0]).toContain("SIGTERM'")
})

it('counts the removed releases and rejects any other cleanup answer', async () => {
  const keep = 'a'.repeat(64)
  const { commands, transport } = connection(() => '2')
  expect(await cleanReleases(transport, host, attached.home, attached.release, keep, signal)).toBe(2)
  expect(commands[0]).toContain(`const keep="${keep}"`)
  await expect(cleanReleases(connection(() => 'nope').transport, host, attached.home, attached.release, keep, signal)).rejects.toThrow('REMOTE_COMMAND_FAILED')
  await expect(cleanReleases(connection(() => '-1').transport, host, attached.home, attached.release, keep, signal)).rejects.toThrow('REMOTE_COMMAND_FAILED')
})

it('asks each platform whether a remote home holds releases without deploying anything', async () => {
  const posix = connection(() => '', 0)
  expect(await isDeployed(posix.transport, host, signal)).toBe(true)
  expect(posix.commands[0]).toContain("if [ -d '/home/runner/.dsh/server/releases' ]; then exit 0; else exit 1; fi")
  const windows = { ...host, platform: 'win32' as const, dshHome: 'C:/Users/runner/.dsh' }
  const powershell = connection(() => '', 1)
  expect(await isDeployed(powershell.transport, windows, signal)).toBe(false)
  const encoded = powershell.commands[0]!
  expect(Buffer.from(encoded.slice(encoded.lastIndexOf(' ') + 1), 'base64').toString('utf16le')).toContain("if(Test-Path -LiteralPath 'C:/Users/runner/.dsh/server/releases' -PathType Container){exit 0}else{exit 1}")
})

it('builds the Windows bridge so the channel handles bypass the PowerShell console', () => {
  const encoded = bridgeCommand('win32', 'C:/r', 'C:/h', 8080)
  expect(encoded).toMatch(/^powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/u)
  const script = Buffer.from(encoded.slice(encoded.lastIndexOf(' ') + 1), 'base64').toString('utf16le')
  expect(script).toContain('& \'C:/r/node.exe\' --input-type=module -e \'import net from \'\'node:net\'\';const socket=net.connect({host:\'\'127.0.0.1\'\',port:8080});')
  expect(script).toContain("socket.pipe(process.stdout);process.stdin.on(''end'',()=>socket.end())'; exit $LASTEXITCODE")
  expect(script).not.toContain('ReadToEnd')
  const posix = bridgeCommand('darwin', '/r', '/h', 1)
  expect(posix).toContain("'/r/node' --input-type=module -e 'import net from ")
  expect(posix).toContain('port:1});')
})

it('refuses to upgrade a session that is not attached', async () => {
  const { transport } = connection(() => 'dead')
  const session = new HostSession(transport, new AbortController())
  await expect(upgrade(session, host, { artifactsRoot: '/artifacts' }, {} as never, {} as never, 10_000, () => {})).rejects.toThrow('NOT_CONNECTED')
  session.transport = {} as never
  await expect(upgrade(session, host, { artifactsRoot: '/artifacts' }, {} as never, {} as never, 10_000, () => {})).rejects.toThrow('NOT_CONNECTED')
})
