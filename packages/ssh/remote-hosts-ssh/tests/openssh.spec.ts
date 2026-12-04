/** The system OpenSSH client against the real protocol peer: a multiplexing master and the clients it serves. */
import { Context } from '@deepseek-ai/cordis'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RemoteHostSsh from '../src/index.ts'
import { encryptedKey, fixture, fingerprint, privateKey } from './fixture.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.unstubAllEnvs()
})

/** Start a real agent and load the fixture identity into it. */
async function agent(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'remote-hosts-ssh-agent-'))
  const socket = join(directory, 'agent.sock')
  const process = spawn('ssh-agent', ['-D', '-a', socket], { stdio: 'ignore' })
  cleanups.push(async () => { process.kill('SIGTERM'); await rm(directory, { recursive: true, force: true }) })
  for (let attempt = 0; ; attempt++) {
    try { return await exchangeAgent(socket) } catch (error) {
      /* v8 ignore next -- a loopback agent answers within its first seconds. */
      if (attempt > 100) throw error
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
}
async function exchangeAgent(socket: string): Promise<string> {
  const added = spawnSync('ssh-add', ['-'], { env: { ...process.env, SSH_AUTH_SOCK: socket }, input: privateKey, encoding: 'utf8' })
  if (added.status !== 0) throw new Error('agent not ready')
  return socket
}

describe.skipIf(process.platform === 'win32')('the system OpenSSH transport', () => {
  let host: Awaited<ReturnType<typeof fixture>>
  let ctx: Context
  let service: RemoteHostSsh
  const target = () => ({ ...host.config, transport: 'openssh' as const })
  const key = { kind: 'key' as const, privateKey }
  beforeEach(async () => {
    host = await fixture()
    ctx = new Context()
    service = new RemoteHostSsh(ctx, { operationTimeoutMs: 5_000 })
  })
  afterEach(async () => {
    await ctx.fiber.dispose()
    await host.close()
  })

  it('authenticates once, confirms the approved fingerprint, and runs every command through the master', async () => {
    const connection = await service.open(target(), key)
    expect(await service.verify({ host: '127.0.0.1', port: host.config.port, username: 'fixture', transport: 'openssh' }, key, 'uname -s'))
      .toEqual({ fingerprint, output: 'Linux\nx86_64\n' })
    expect(await connection.exec('printf out', 'piped input'))
      .toEqual({ stdout: Buffer.from('piped input'), stderr: Buffer.from('fixture-stderr'), exitCode: 7, signal: null })
    expect((await connection.exec('printf bytes', Buffer.from('piped bytes'))).stdout).toEqual(Buffer.from('piped bytes'))
    // Only the master authenticates: its clients reuse the connection it established.
    expect(host.authentications).toEqual(['none', 'publickey', 'none', 'publickey'])
    expect(host.commands).toEqual(['uname -s', 'printf out', 'printf bytes'])
    await expect(connection.exec('', 'input')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(connection.exec('command', 5 as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  }, 30_000)

  it('refuses a host key other than the approved one and releases its master', async () => {
    const other = `SHA256:${Buffer.alloc(32, 1).toString('base64').replace(/=+$/, '')}`
    await expect(service.open({ ...target(), fingerprint: other }, key)).rejects.toMatchObject({ code: 'HOST_KEY_MISMATCH' })
    const closing = [...host.peers].map(peer => once(peer, 'close'))
    await Promise.all(closing)
    expect(await readdir(tmpdir())).not.toContain(expect.stringContaining('dsh-openssh-'))
  }, 30_000)

  it('answers a password with a configuration failure and decrypts a protected key through a pipe', async () => {
    await expect(service.open(target(), { kind: 'password', password: 'fixture-password' })).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
    await expect(service.open(target(), { kind: 'key', privateKey: encryptedKey, passphrase: 'wrong' })).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
    const connection = await service.open(target(), { kind: 'key', privateKey: encryptedKey, passphrase: 'fixture-passphrase' })
    expect((await connection.exec('echo unlocked')).exitCode).toBe(7)
  }, 30_000)

  it('signs with the agent on the given socket instead of any ambient identity', async () => {
    const socket = await agent()
    const connection = await service.open(target(), { kind: 'agent', socket })
    expect((await connection.exec('echo agent')).exitCode).toBe(7)
    expect(host.authentications).toContain('publickey')
  }, 30_000)

  it('transfers files through SFTP with private permissions and server-native paths', async () => {
    const connection = await service.open(target(), key)
    const directory = await mkdtemp(join(tmpdir(), 'remote-hosts-ssh-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const local = join(directory, 'payload with "quotes"')
    await writeFile(local, 'private data')
    await connection.upload(local, '/home/fixture/dir with space/payload')
    expect(host.files.get('/home/fixture/dir with space/payload')).toEqual({ data: Buffer.from('private data'), mode: 0o600 })
    await connection.mkdir('/home/fixture/private')
    expect(host.files.get('/home/fixture/private')?.mode).toBe(0o700)
    await expect(connection.mkdir('/home/fixture/private')).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
    expect(await connection.realpath('.')).toBe('/home/fixture')
    expect(await connection.readFile('/home/fixture/dir with space/payload')).toEqual(Buffer.from('private data'))
    await expect(connection.readFile('/missing')).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
    await expect(connection.upload(join(directory, 'missing'), '/payload')).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
    await expect(connection.upload(local, '')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(connection.readFile('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(connection.realpath('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(connection.mkdir('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  }, 60_000)
})
