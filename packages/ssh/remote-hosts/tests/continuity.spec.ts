import { randomUUID } from 'node:crypto'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { listAuthenticationGrants } from '@deepseek-ai/dsh-authentication-local'
import { fixture, hostInput } from './fixture.ts'
import { releaseState } from '../src/session.ts'

const statusRequest = (rpcId: string): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'client-request', rpcId, method: 'remoteRuntime/status', payload: { args: {} } }) })
const view = async (f: Awaited<ReturnType<typeof fixture>>) => (await f.ctx.remoteHosts.list())[0]!
const grants = async (home: string) => (await listAuthenticationGrants({ dshHome: home })).map(grant => grant.name)
const login = { kind: 'password' as const, password: 'one-use' }

it('reconnects a lost established connection with the stored login while proxied requests wait for it', async () => {
  const f = await fixture({ reconnectDelaysMs: [50] })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
      secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
    await f.ctx.remoteHosts.connect({ id: host.id })
    // Every forward carries the bridge for hosts whose sshd prohibits TCP forwarding.
    expect(f.observations.forwardOptions[0]?.bridge).toContain('net.connect({host:')
    f.controllers[0]!.abort()
    expect((await view(f)).state).toBe('reconnecting')
    expect(await f.ctx.remoteHosts.request(host.id, '/api/remoteRuntime/status', statusRequest('while-reconnecting'))
      .then(response => response.ok)).toBe(true)
    expect((await view(f)).state).toBe('connected')
    expect(f.observations.opens).toHaveLength(2)
    await f.ctx.remoteHosts.disconnect(host.id)
    expect((await view(f)).state).toBe('offline')
  } finally { await f.cleanup() }
}, 30_000)

it('retries a failed attempt with the stored login until the host answers again', async () => {
  const f = await fixture({ reconnectDelaysMs: [20, 20, 60_000] })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
      secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
    await f.ctx.remoteHosts.connect({ id: host.id })
    // The first retry dials once more and fails; the second succeeds with the pin back in place.
    f.observations.pinFailOnce = true
    f.controllers[0]!.abort()
    await expect.poll(async () => (await view(f)).state, { timeout: 8_000 }).toBe('connected')
    expect(f.observations.opens).toHaveLength(3)
    expect(await f.ctx.remoteHosts.request(host.id, '/api/remoteRuntime/status', statusRequest('after-retry')).then(response => response.ok)).toBe(true)
  } finally { await f.cleanup() }
}, 30_000)

it('keeps retrying a connection that is lost again as the reconnect loop resumes from an explicit connect', async () => {
  const f = await fixture({ reconnectDelaysMs: [20, 20] })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
      secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
    await f.ctx.remoteHosts.connect({ id: host.id })
    f.controllers[0]!.abort()
    // The explicit connect dials slowly: the loop's first delay ends while it is in flight, and the loop joins it.
    f.observations.holdOpen = true
    const explicit = f.ctx.remoteHosts.connect({ id: host.id })
    // The recovered connection is lost in the turn it answered, before the loop that joined it resumes.
    void explicit.then(() => { f.controllers[1]!.abort() })
    await new Promise(resolve => setTimeout(resolve, 100))
    f.observations.holdOpen = false
    f.observations.releaseOpen?.()
    await explicit
    expect((await view(f)).state).toBe('reconnecting')
    await expect.poll(async () => (await view(f)).state, { timeout: 8_000 }).toBe('connected')
    expect(f.observations.opens).toHaveLength(3)
  } finally { await f.cleanup() }
}, 30_000)

it('keeps management blocked while reconnecting and ends the reconnect on disconnect', async () => {
  const f = await fixture({ reconnectDelaysMs: [20, 60_000] })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
      secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
    await f.ctx.remoteHosts.connect({ id: host.id })
    f.observations.pinFail = true
    f.controllers[0]!.abort()
    await expect.poll(() => f.observations.opens.length, { timeout: 8_000 }).toBe(2)
    expect((await view(f)).state).toBe('reconnecting')
    await expect(f.ctx.remoteHosts.upsert({ ...hostInput, id: host.id })).rejects.toThrow('DISCONNECT_BEFORE_EDIT')
    await f.ctx.remoteHosts.disconnect(host.id)
    await new Promise(resolve => setTimeout(resolve, 150))
    // The attempt waiting in the long delay never dials.
    expect(f.observations.opens).toHaveLength(2)
    expect((await view(f)).state).toBe('offline')
    expect(await f.ctx.remoteHosts.upsert({ ...hostInput, id: host.id })).toMatchObject({ state: 'offline' })
  } finally { await f.cleanup() }
}, 30_000)

it('leaves the error state with the last diagnosis once the reconnect schedule is spent', async () => {
  const f = await fixture({ reconnectDelaysMs: [10, 10] })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
      secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
    await f.ctx.remoteHosts.connect({ id: host.id })
    f.observations.pinFail = true
    f.controllers[0]!.abort()
    await expect.poll(async () => (await view(f)).error, { timeout: 8_000 }).toBe('remote-hosts: CONNECTION_LOST')
    expect(await view(f)).toMatchObject({ state: 'error' })
    expect(f.observations.opens).toHaveLength(3)
    // A later proxied request fails at once instead of waiting for a reconnect that ended.
    await expect(f.ctx.remoteHosts.request(host.id, '/api/remoteRuntime/status', statusRequest('after-give-up')))
      .rejects.toThrow('NOT_CONNECTED')
    await expect(f.ctx.remoteHosts.openWebSocket(host.id, '/api/events')).rejects.toThrow('NOT_CONNECTED')
  } finally { await f.cleanup() }
}, 30_000)

it('trades an idle runtime on a superseded release when connecting and forgets superseded releases', async () => {
  const f = await fixture({ remoteRelease: 'a'.repeat(64) })
  try {
    const releases = join(f.remote, 'server/releases')
    await mkdir(join(releases, 'b'.repeat(64)), { recursive: true })
    await mkdir(join(releases, `.upload-${randomUUID()}`), { recursive: true })
    await writeFile(join(releases, 'unrelated'), '')
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote })
    expect(await f.ctx.remoteHosts.connect({ id: host.id, secrets: login })).toMatchObject({ state: 'connected', updateAvailable: true })
    expect(f.observations.shutdowns).toBe(1)
    expect(f.observations.starts).toBe(1)
    expect((await readdir(releases)).sort()).toEqual([f.artifactDigest, 'unrelated'])
    // The fixture runtime keeps running and still reports the other release, so an explicit upgrade repeats the trade.
    expect(await f.ctx.remoteHosts.upgrade(host.id)).toMatchObject({ state: 'connected', updateAvailable: true })
    expect(f.observations.shutdowns).toBe(2)
    expect(f.observations.starts).toBe(2)
    expect(f.observations.forwardOptions).toHaveLength(3)
    await f.ctx.remoteHosts.disconnect(host.id)
  } finally { await f.cleanup() }
}, 40_000)

it('leaves a current release alone and refuses to restart a busy runtime on request', async () => {
  const f = await fixture({ remoteRelease: 'artifact' })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote })
    const id = '44444444-4444-4444-8444-444444444444'
    const detach = f.remoteCtx.agents.enter({ id, session: { id }, status: 'running', inbox: { hasPending: false } } as never, undefined)
    // A busy runtime is attached as it runs; nothing restarts under running work.
    expect(await f.ctx.remoteHosts.connect({ id: host.id, secrets: login })).toMatchObject({ state: 'connected' })
    expect(f.observations.shutdowns).toBe(0)
    expect(await view(f)).not.toHaveProperty('updateAvailable')
    expect(await f.ctx.remoteHosts.upgrade(host.id)).toMatchObject({ state: 'connected' })
    detach()
    await f.ctx.remoteHosts.disconnect(host.id)
    await expect(f.ctx.remoteHosts.upgrade(host.id)).rejects.toThrow('NOT_CONNECTED')
  } finally { await f.cleanup() }
}, 30_000)

it('refuses an explicit upgrade of a busy stale runtime until the work ends', async () => {
  const f = await fixture({ remoteRelease: 'a'.repeat(64) })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote })
    const id = '55555555-5555-4555-8555-555555555555'
    const detach = f.remoteCtx.agents.enter({ id, session: { id }, status: 'idle', inbox: { hasPending: true } } as never, undefined)
    expect(await f.ctx.remoteHosts.connect({ id: host.id, secrets: login })).toMatchObject({ state: 'connected', updateAvailable: true })
    expect(f.observations.shutdowns).toBe(0)
    await expect(f.ctx.remoteHosts.upgrade(host.id)).rejects.toThrow('REMOTE_BUSY')
    expect((await view(f)).state).toBe('connected')
    detach()
    // The mounted defaults are optional: a restart without them takes the package's own budgets.
    const config = (f.ctx.remoteHosts as unknown as { config: { startupTimeoutMs?: number; requestTimeoutMs?: number } }).config
    delete config.startupTimeoutMs
    delete config.requestTimeoutMs
    expect(await f.ctx.remoteHosts.upgrade(host.id)).toMatchObject({ state: 'connected' })
    expect(f.observations.shutdowns).toBe(1)
  } finally { await f.cleanup() }
}, 40_000)

it('polls the restarted runtime until its endpoint answers and rejects an untrusted or foreign endpoint', async () => {
  const f = await fixture({ remoteRelease: 'a'.repeat(64), startupTimeoutMs: 5_000 })
  const state = async () => (await view(f)).state
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote })
    await f.ctx.remoteHosts.connect({ id: host.id, secrets: login })
    // The restarted endpoint publishes late, its process answers dead once, and only then comes up.
    f.observations.restartOnStart = true
    f.observations.discoveryMissesAfterStart = 1
    f.observations.deadProcessProbes = 1
    expect(await f.ctx.remoteHosts.upgrade(host.id)).toMatchObject({ state: 'connected' })
    f.observations.tlsOnStart = true
    await expect(f.ctx.remoteHosts.upgrade(host.id)).rejects.toThrow('UNSUPPORTED_ENDPOINT_TLS')
    expect(await state()).toBe('error')
    f.observations.tlsOnStart = false
    await writeFile(join(f.remote, 'server/endpoint.json'), JSON.stringify(f.endpoint))
    await f.ctx.remoteHosts.connect({ id: host.id, secrets: login })
    f.observations.endpointMismatchOnStart = true
    await expect(f.ctx.remoteHosts.upgrade(host.id)).rejects.toThrow('ENDPOINT_IDENTITY_MISMATCH')
    f.observations.endpointMismatchOnStart = false
    await writeFile(join(f.remote, 'server/endpoint.json'), JSON.stringify(f.endpoint))
    await f.ctx.remoteHosts.connect({ id: host.id, secrets: login })
    // A restarted runtime that cannot be reached through its forward fails the restart.
    f.observations.failedForwards = 1
    await expect(f.ctx.remoteHosts.upgrade(host.id)).rejects.toThrow()
    expect(await state()).toBe('error')
  } finally { await f.cleanup() }
}, 60_000)

it('forgets its remote grant on request, ends the session it authenticated, and bootstraps a fresh one later', async () => {
  const f = await fixture()
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
      secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
    const name = `remote-host-${host.id}`
    await f.ctx.remoteHosts.connect({ id: host.id })
    expect(await grants(f.remote)).toContain(name)
    await f.ctx.remoteHosts.revoke(host.id)
    expect(await view(f)).toMatchObject({ state: 'offline' })
    expect(await grants(f.remote)).not.toContain(name)
    await expect(f.ctx.remoteHosts.request(host.id, '/api/remoteRuntime/status', statusRequest('after-revoke'))).rejects.toThrow('NOT_CONNECTED')
    // A deployed but disconnected host is dialed with its stored login to reach its registry.
    await f.ctx.remoteHosts.connect({ id: host.id })
    await f.ctx.remoteHosts.disconnect(host.id)
    await f.ctx.remoteHosts.revoke(host.id)
    expect(await grants(f.remote)).not.toContain(name)
    await f.ctx.remoteHosts.connect({ id: host.id })
    expect(await grants(f.remote)).toContain(name)
  } finally { await f.cleanup() }
}, 40_000)

it('revokes nothing on a host that was never deployed and reports an unreachable one', async () => {
  const f = await fixture()
  try {
    // Without a stored login there is nothing to reach the remote registry with.
    const host = await f.ctx.remoteHosts.upsert(hostInput)
    await expect(f.ctx.remoteHosts.revoke(host.id)).rejects.toThrow('CREDENTIAL_REQUIRED')
    const stored = await f.ctx.remoteHosts.upsert({ ...hostInput, id: host.id,
      secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
    await f.ctx.remoteHosts.revoke(stored.id)
    expect(f.observations.starts).toBe(0)
    expect(f.observations.uploads).toBe(0)
    expect(await view(f)).toMatchObject({ state: 'offline' })
    f.observations.pinFail = true
    await expect(f.ctx.remoteHosts.revoke(stored.id)).rejects.toThrow('CONNECT_FAILED')
  } finally { await f.cleanup() }
}, 30_000)

it('classifies the relation between a runtime and the local artifact', () => {
  const digest = 'a'.repeat(64)
  const status = { locked: false, bootId: 'ecaf46e5-b82a-40af-9b56-0a119053d7c8', platform: 'linux', arch: 'x64' }
  expect(releaseState({ ...status, busy: false, release: digest }, digest)).toBe('current')
  expect(releaseState({ ...status, busy: false, release: 'b'.repeat(64) }, digest)).toBe('stale')
  // A legacy runtime answers without release or activity.
  expect(releaseState(status, digest)).toBe('unknown')
  expect(releaseState({ ...status, busy: true }, digest)).toBe('current')
})

it('names a missing system client instead of a failed dial', async () => {
  const f = await fixture()
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote, transport: 'openssh',
      authentication: { kind: 'agent', socket: '/run/ssh-agent' } })
    f.observations.transportUnavailable = true
    await expect(f.ctx.remoteHosts.connect({ id: host.id })).rejects.toThrow('TRANSPORT_UNAVAILABLE')
    expect(await view(f)).toMatchObject({ state: 'error', error: 'remote-hosts: TRANSPORT_UNAVAILABLE' })
  } finally { await f.cleanup() }
}, 30_000)

it('reports a connection lost during establishment with its own diagnosis instead of reconnecting', async () => {
  const f = await fixture({ reconnectDelaysMs: [60_000] })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote })
    f.observations.abortOnForward = true
    await expect(f.ctx.remoteHosts.connect({ id: host.id, secrets: login })).rejects.toThrow('CONNECT_FAILED')
    // Only an established session is worth retrying; a failed establishment keeps its diagnosis.
    expect(await view(f)).toMatchObject({ state: 'error', error: 'remote-hosts: CONNECT_FAILED' })
    f.observations.abortOnForward = false
  } finally { await f.cleanup() }
}, 30_000)

it('reuses a running reconnect loop when the recovered connection is lost again', async () => {
  const f = await fixture({ reconnectDelaysMs: [1_500, 1_500] })
  try {
    const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
      secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
    await f.ctx.remoteHosts.connect({ id: host.id })
    f.controllers[0]!.abort()
    // An explicit connect recovers first; the loop still waits in its first delay.
    await f.ctx.remoteHosts.connect({ id: host.id })
    f.controllers[1]!.abort()
    expect((await view(f)).state).toBe('reconnecting')
    // No second loop starts: the waiting one reconnects the second loss as well.
    await expect.poll(async () => (await view(f)).state, { timeout: 8_000 }).toBe('connected')
    expect(f.observations.opens).toHaveLength(3)
    expect((f.ctx.remoteHosts as unknown as { reconnects: Map<string, unknown> }).reconnects.size).toBe(0)
    // A proxied request during a reconnect without a configured request timeout waits for the default.
    const config = (f.ctx.remoteHosts as unknown as { config: { requestTimeoutMs?: number } }).config
    delete config.requestTimeoutMs
    f.controllers[2]!.abort()
    expect(await f.ctx.remoteHosts.request(host.id, '/api/remoteRuntime/status', statusRequest('no-request-timeout'))
      .then(response => response.ok)).toBe(true)
  } finally { await f.cleanup() }
}, 40_000)
