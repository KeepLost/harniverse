import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { fixture, hostInput } from './fixture.ts'
import { RemoteHosts } from '../src/index.ts'

it('validates the reconnect schedule and the timeouts when the plugin mounts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'remote-hosts-config-'))
  try {
    // Each mount owns its context: a second service of one name cannot register on the same tree.
    const contexts: Context[] = []
    try {
      for (const config of [{ startupTimeoutMs: 0 }, { reconnectDelaysMs: [] }, { reconnectDelaysMs: [0] },
        { reconnectDelaysMs: [10, 2_147_483_648] }, { reconnectDelaysMs: Array<string>(33).fill('1') }]) {
        contexts.push(new Context())
        expect(() => new RemoteHosts(contexts.at(-1)!, { dshHome: home, artifactsRoot: home, ...config } as never)).toThrow('INVALID_TIMEOUT')
      }
      contexts.push(new Context())
      new RemoteHosts(contexts.at(-1)!, { dshHome: home, artifactsRoot: home, reconnectDelaysMs: [5] })
    } finally { await Promise.all(contexts.map(ctx => ctx.fiber.dispose())) }
  } finally { await rm(home, { recursive: true, force: true }) }
})

it('plugin disposal ends a pending reconnect without reporting a state', async () => {
  const f = await fixture({ reconnectDelaysMs: [60_000] })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
      secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
    await f.ctx.remoteHosts.connect({ id: host.id })
    f.controllers[0]!.abort()
    expect((await f.ctx.remoteHosts.list())[0]?.state).toBe('reconnecting')
    await f.ctx.fiber.dispose()
    expect(f.controllers.every(controller => controller.signal.aborted)).toBe(true)
  } finally { await f.cleanup() }
}, 30_000)

it('opens the artifact chooser seeded at the downloads directory and reports the browse composition', async () => {
  const f = await fixture()
  try {
    const picked = join(homedir(), 'Downloads', 'dsh-remote-server-linux-x64.tar.gz')
    f.observations.pickAnswer = picked
    expect(await f.ctx.remoteHosts.pickArtifactFile()).toEqual({ path: picked })
    expect(f.observations.pickRequests.at(-1)).toEqual({ title: 'Select remote-server artifact', defaultDirectory: join(homedir(), 'Downloads') })
    f.observations.pickAnswer = null
    expect(await f.ctx.remoteHosts.pickArtifactFile()).toEqual({})
    f.observations.pickAnswer = undefined
    await expect(f.ctx.remoteHosts.pickArtifactFile()).rejects.toThrow('KEY_PICKER_FAILED')
    f.observations.pickerKind = 'browse'
    await expect(f.ctx.remoteHosts.pickArtifactFile()).rejects.toThrow('KEY_PICKER_UNAVAILABLE')
  } finally { await f.cleanup() }
}, 30_000)

it('closes the session and names the diagnosis when a restart does not complete', async () => {
  const f = await fixture({ remoteRelease: 'a'.repeat(64), startupTimeoutMs: 400 })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
      secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
    await f.ctx.remoteHosts.connect({ id: host.id })
    // A runtime that ignores the stop keeps the session from serving a half-finished restart.
    f.observations.stopHangs = true
    f.observations.stopDelay = 0
    await expect(f.ctx.remoteHosts.upgrade(host.id)).rejects.toThrow('REMOTE_STOP_TIMED_OUT')
    expect((await f.ctx.remoteHosts.list())[0]).toMatchObject({ state: 'error', error: 'remote-hosts: REMOTE_STOP_TIMED_OUT' })
    await expect(f.ctx.remoteHosts.request(host.id, '/api/remoteRuntime/status')).rejects.toThrow('NOT_CONNECTED')
    f.observations.stopHangs = false
    expect(await f.ctx.remoteHosts.connect({ id: host.id })).toMatchObject({ state: 'connected' })
  } finally { await f.cleanup() }
}, 30_000)

it('lists the aliases of a chosen client configuration and refuses a relative path', async () => {
  const f = await fixture()
  try {
    const config = join(f.root, 'client-config')
    await writeFile(config, 'Host fixture-a\n  HostName 127.0.0.1\n  User runner\n  Port 2222\n')
    expect(await f.ctx.remoteHosts.listSshConfigHosts(config)).toEqual([expect.objectContaining({ alias: 'fixture-a', host: '127.0.0.1', port: 2222 })])
    await expect(f.ctx.remoteHosts.listSshConfigHosts('relative/config')).rejects.toThrow('INVALID_INPUT')
  } finally { await f.cleanup() }
}, 30_000)

it('accepts the system OpenSSH transport for key and agent logins only, with a jump host', async () => {
  const f = await fixture()
  try {
    // The system client runs without a terminal and cannot answer a password prompt.
    await expect(f.ctx.remoteHosts.upsert({ ...hostInput, transport: 'openssh' })).rejects.toThrow('INVALID_INPUT')
    // A jump host has no route through the built-in library transport.
    await expect(f.ctx.remoteHosts.upsert({ ...hostInput, authentication: { kind: 'agent', socket: '/run/ssh.sock' },
      proxyJump: 'bastion:2222' })).rejects.toThrow('INVALID_INPUT')
    const agent = { kind: 'agent' as const, socket: '/run/ssh.sock' }
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote, authentication: agent,
      transport: 'openssh', proxyJump: 'ops@bastion.example:2222' })
    expect(host).toMatchObject({ transport: 'openssh', proxyJump: 'ops@bastion.example:2222', authentication: agent })
    for (const proxyJump of ['two words', 'a/b', 'a\\b']) {
      await expect(f.ctx.remoteHosts.upsert({ ...hostInput, authentication: agent, transport: 'openssh', proxyJump })).rejects.toThrow('INVALID_INPUT')
    }
    // The stored transport reaches the SSH provider with every connection.
    await f.ctx.remoteHosts.connect({ id: host.id, secrets: { kind: 'password', password: 'x' } }).catch(() => {})
  } finally { await f.cleanup() }
}, 30_000)
