/** Failure, cancellation, bounds, and the client processes of the system OpenSSH transport. */
import { Context } from '@deepseek-ai/cordis'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RemoteHostSsh from '../src/index.ts'
import type { RemoteHostSshConnection } from '../src/types.ts'
import { encryptedKey, fixture, privateKey } from './fixture.ts'

const key = { kind: 'key' as const, privateKey }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.unstubAllEnvs()
})

/** A private directory removed with the test. */
async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'remote-hosts-ssh-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** A client program standing in for `ssh`: it records its arguments, answers readiness checks, and plays the master. */
const CLIENT = `#!${process.execPath}
const fs = require('node:fs')
const { createHash, generateKeyPairSync } = require('node:crypto')
const args = process.argv.slice(2)
const directory = process.env.FAKE_DIR
const { dirname } = require('node:path')
// Readiness is marked per connection: both the master and a check carry the connection's ControlPath directory.
const connection = () => dirname(args.find((arg) => arg.startsWith('ControlPath=')).slice('ControlPath='.length))
const blob = directory + '/blob'
if (!fs.existsSync(blob)) {
  const field = (value) => { const length = Buffer.alloc(4); length.writeUInt32BE(value.length); return Buffer.concat([length, value]) }
  const der = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' })
  fs.writeFileSync(blob, Buffer.concat([field(Buffer.from('ssh-ed25519')), field(der.subarray(der.length - 32))]).toString('base64'))
}
const blobText = fs.readFileSync(blob, 'utf8')
const line = '[127.0.0.1]:22 ssh-ed25519 ' + blobText + '\\n'
// A second, unrelated key shares the recorded host.
const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
const request = args[0] === '--fingerprint' ? 'fingerprint' : args.includes('-O') ? args[args.indexOf('-O') + 1] : args.includes('-N') ? 'master' : 'login'
if (request === 'forward' && args.some((arg) => arg.startsWith('127.0.0.1:0:'))) process.stdout.write('not-a-port\\n')
if (request !== 'fingerprint') fs.appendFileSync(directory + '/argv', JSON.stringify(args) + '\\n')
if (request === 'master') {
  const known = process.env.FAKE_KNOWN
  fs.writeFileSync(args.find((arg) => arg.startsWith('UserKnownHostsFile=')).slice('UserKnownHostsFile='.length),
    known === 'empty' ? '' : known === 'foreign' ? line + '[127.0.0.1]:22 ssh-ed25519 ' + other + '\\n' : line)
  fs.writeFileSync(connection() + '/known_hosts.ready', 'recorded')
  if (process.env.FAKE_STUBBORN === '1') process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
}
// Output written to a pipe only arrives once the process ends by itself.
process.stdout.write(request === 'fingerprint'
  ? 'SHA256:' + createHash('sha256').update(Buffer.from(blobText, 'base64')).digest('base64').replace(/=+$/, '')
  : '')
process.exitCode = request === 'check' && !fs.existsSync(connection() + '/known_hosts.ready') ? 255 : 0
`

/** Put the standing client first on the path, with nothing else but what the test links beside it. */
async function fakeClient(options: { known?: 'empty' | 'foreign'; stubborn?: boolean } = {}): Promise<{ directory: string; bin: string; fingerprint: string }> {
  const directory = await scratch()
  const bin = await scratch()
  await writeFile(join(bin, 'ssh'), CLIENT, { mode: 0o700 })
  const env = { ...process.env, FAKE_DIR: directory, FAKE_KNOWN: options.known ?? 'recorded', FAKE_STUBBORN: options.stubborn ? '1' : '' }
  vi.stubEnv('PATH', bin + delimiter + (process.env.PATH ?? ''))
  vi.stubEnv('FAKE_DIR', directory)
  vi.stubEnv('FAKE_KNOWN', env.FAKE_KNOWN)
  vi.stubEnv('FAKE_STUBBORN', env.FAKE_STUBBORN)
  return { directory, bin, fingerprint: execFileSync(join(bin, 'ssh'), ['--fingerprint'], { env, encoding: 'utf8' }) }
}

/** The client binaries of this host, by their absolute path. */
async function clients(): Promise<Record<'ssh' | 'sftp' | 'ssh-keygen', string>> {
  const found: Partial<Record<'ssh' | 'sftp' | 'ssh-keygen', string>> = {}
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    for (const name of ['ssh', 'sftp', 'ssh-keygen'] as const) {
      if (found[name] === undefined && existsSync(join(entry, name))) found[name] = join(entry, name)
    }
  }
  for (const name of ['ssh', 'sftp', 'ssh-keygen'] as const) {
    if (found[name] === undefined) throw new Error(`This host has no ${name}`)
  }
  return found as Record<'ssh' | 'sftp' | 'ssh-keygen', string>
}

/** A path that holds the given client binaries and nothing else. */
async function only(names: Array<'ssh' | 'sftp' | 'ssh-keygen'>): Promise<void> {
  const found = await clients()
  const bin = await scratch()
  for (const name of names) await symlink(found[name], join(bin, name))
  vi.stubEnv('PATH', bin)
}

describe.skipIf(process.platform === 'win32')('the system OpenSSH transport over its lifetime', () => {
  let host: Awaited<ReturnType<typeof fixture>>
  let ctx: Context
  let service: RemoteHostSsh
  const target = () => ({ ...host.config, transport: 'openssh' as const })
  beforeEach(async () => {
    host = await fixture()
    ctx = new Context()
    service = new RemoteHostSsh(ctx, { operationTimeoutMs: 5_000 })
  })
  afterEach(async () => { await ctx.fiber.dispose(); await host.close() })

  it('ends the master with its private directory on dispose and reports a connection the server ends', async () => {
    const connection = await service.open(target(), key)
    const closing = [...host.peers].map(peer => once(peer, 'close'))
    await connection.dispose()
    await Promise.all(closing)
    expect(await readdir(tmpdir())).not.toContain(expect.stringContaining('dsh-openssh-'))
    await expect(connection.exec('echo late')).rejects.toMatchObject({ code: 'CLOSED' })
    await connection.dispose()
    const lost = await service.open(target(), key)
    const ended = once(lost.signal, 'abort')
    for (const peer of host.peers) peer.end()
    await ended
    expect(lost.signal.reason).toMatchObject({ code: 'CONNECT_FAILED' })
    await lost.closed
  }, 30_000)

  it('reports a refused login, a client that never becomes ready, and a cancelled establishment', async () => {
    const foreign = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' })
    await expect(service.open(target(), { kind: 'key', privateKey: foreign })).rejects.toMatchObject({ code: 'CONNECT_FAILED' })
    host.holds.add('authentication')
    const bounded = new RemoteHostSsh(new Context(), { connectTimeoutMs: 300 })
    cleanups.push(() => bounded.dispose())
    await expect(bounded.open(target(), key)).rejects.toMatchObject({ code: 'TIMED_OUT' })
    const controller = new AbortController()
    const opening = service.open(target(), key, controller.signal)
    await once(host.events, 'authentication')
    controller.abort()
    await expect(opening).rejects.toMatchObject({ code: 'ABORTED' })
  }, 30_000)

  it('rejects a destination, a client, and a jump host it cannot pass to the system client', async () => {
    await expect(service.open({ ...target(), host: '-oProxyCommand=evil' }, key)).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
    for (const config of [{ transport: 'plink' }, { transport: 'ssh2', proxyJump: 'jump' }, { transport: 'openssh', proxyJump: 'a b' }, { transport: 'openssh', proxyJump: 'a/b' }]) {
      await expect(service.open({ ...target(), ...config } as never, key)).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
      await expect(service.verify({ ...target(), ...config } as never, key, 'uname -s')).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
    }
    vi.stubEnv('PATH', await scratch())
    await expect(service.open(target(), key)).rejects.toMatchObject({ code: 'TRANSPORT_UNAVAILABLE' })
  }, 30_000)

  it('ends the connection on an operation that times out, overflows, or is cancelled', async () => {
    const held = await fixture({ holdExec: true })
    cleanups.push(() => held.close())
    const bounded = new RemoteHostSsh(new Context(), { operationTimeoutMs: 300 })
    cleanups.push(() => bounded.dispose())
    const slow = await bounded.open({ ...held.config, transport: 'openssh' }, key)
    await expect(slow.exec('hang')).rejects.toMatchObject({ code: 'TIMED_OUT' })
    await slow.closed
    const loud = new RemoteHostSsh(new Context(), { maxOutputBytes: 64 })
    cleanups.push(() => loud.dispose())
    const overflowing = await loud.open(target(), key)
    await expect(overflowing.exec('echo', 'x'.repeat(100))).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
    await overflowing.closed
    const cancelled = await service.open({ ...held.config, transport: 'openssh' }, key)
    await expect(cancelled.exec('echo', undefined, AbortSignal.abort())).rejects.toMatchObject({ code: 'ABORTED' })
    const controller = new AbortController()
    const running = cancelled.exec('hang', undefined, controller.signal)
    await expect.poll(() => held.commands).toContain('hang')
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    await cancelled.closed
  }, 30_000)

  it('stops a download at the read bound, whether it completes between two measurements or crawls', async () => {
    const bounded = new RemoteHostSsh(new Context(), { maxReadBytes: 1024 })
    cleanups.push(() => bounded.dispose())
    host.files.set('/small', { data: Buffer.alloc(4096, 7), mode: 0o600 })
    const quick = await bounded.open(target(), key)
    await expect(quick.readFile('/small')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
    await quick.closed
    const patient = new RemoteHostSsh(new Context(), { maxReadBytes: 256 * 1024 })
    cleanups.push(() => patient.dispose())
    host.files.set('/large', { data: Buffer.alloc(2 * 1024 * 1024, 7), mode: 0o600 })
    host.holds.add('slow-read')
    const crawling = await patient.open(target(), key)
    const started = Date.now()
    await expect(crawling.readFile('/large')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
    // Thirty-two kilobytes every fifteen milliseconds need a full second for the file: the bound ended the transfer early.
    expect(Date.now() - started).toBeLessThan(800)
    await crawling.closed
  }, 30_000)
})

describe.skipIf(process.platform === 'win32')('the client processes the transport starts', () => {
  let host: Awaited<ReturnType<typeof fixture>>
  let service: RemoteHostSsh
  const target = () => ({ ...host.config, transport: 'openssh' as const })
  beforeEach(async () => {
    host = await fixture()
    const ctx = new Context()
    service = new RemoteHostSsh(ctx, { operationTimeoutMs: 5_000 })
    cleanups.push(() => ctx.fiber.dispose())
  })
  afterEach(() => host.close())

  it('dials the jump hop through the operator\'s own client configuration', async () => {
    const home = await scratch()
    vi.stubEnv('HOME', home)
    const fake = await fakeClient()
    const { port: _port, ...unported } = target()
    const connection: RemoteHostSshConnection = await service.open({ ...unported, fingerprint: fake.fingerprint, proxyJump: "ops@o'neil:2222" }, key)
    const master = (await readFile(join(fake.directory, 'argv'), 'utf8')).split('\n').filter(line => line !== '')
      .map(line => JSON.parse(line) as string[]).find(args => args.includes('-N'))
    expect(master?.slice(-4)).toEqual(['-p', '22', '--', 'fixture@127.0.0.1'])
    expect(master).toContain(`ProxyCommand=ssh -F '${join(home, '.ssh', 'config')}' -W '[%h]:%p' -- 'ops@o'\\''neil:2222'`)
    await connection.dispose()
  }, 30_000)

  it('forces a master that ignores the termination signal to leave', async () => {
    const fake = await fakeClient({ stubborn: true })
    const connection = await service.open({ ...target(), fingerprint: fake.fingerprint }, key)
    const started = Date.now()
    await connection.dispose()
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_900)
  }, 30_000)

  it('verifies the recorded host key against the pin and rejects a report it cannot read as a port', async () => {
    for (const known of ['empty', 'foreign'] as const) {
      const fake = await fakeClient({ known })
      await expect(service.open({ ...target(), fingerprint: fake.fingerprint }, key)).rejects.toMatchObject({ code: 'HOST_KEY_MISMATCH' })
    }
    const fake = await fakeClient()
    const connection = await service.open({ ...target(), fingerprint: fake.fingerprint }, key)
    await expect(connection.reverse({ localHost: '127.0.0.1', localPort: 80 })).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
    expect(connection.signal.aborted).toBe(true)
    await connection.closed
    const second = await service.open({ ...target(), fingerprint: fake.fingerprint }, key)
    // Nothing listens on the port a recording client chose: the probe reads that as a refusal.
    expect((await second.forward('127.0.0.1', 80, undefined, { bridge: 'never runs' })).port).toBeGreaterThan(0)
  }, 60_000)

  it('reports a client binary that is missing once the master is up', async () => {
    await only(['ssh'])
    await expect(service.open(target(), { kind: 'key', privateKey: encryptedKey, passphrase: 'fixture-passphrase' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_UNAVAILABLE' })
    const connection = await service.open(target(), key)
    await expect(connection.upload(join(homedir(), 'no-file'), '/payload')).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
    // The local file is missing before the transfer client is ever asked for.
    expect(connection.signal.aborted).toBe(false)
    const payload = join(await scratch(), 'payload')
    await writeFile(payload, 'bytes')
    await expect(connection.upload(payload, '/payload')).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
    expect(connection.signal.aborted).toBe(true)
  }, 30_000)
})
