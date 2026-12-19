/** Pairing service behavior: on-demand connect, Grant bootstrap, hello, adoption, and the closed-link refusal. */

import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { rm } from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import { FiberState as ServiceState } from '@deepseek-ai/cordis'
import { authenticationGrantId } from '@deepseek-ai/dsh-authentication'
import { revokeAuthenticationGrant } from '@deepseek-ai/dsh-authentication-local'
import { PEER_LINK_CONSENT_TTL_MS, acceptPeerLink, closePeerLink, ensureInstanceIdentity, peerGrantName, peerLinkMessage } from '@deepseek-ai/dsh-peer-protocol'
import type { IdentityKey, PeerLink, PeerLinkConsent } from '@deepseek-ai/dsh-peer-protocol'
import { readPeerTargets } from '@deepseek-ai/dsh-peer-client'
import { RemoteHostsError } from '@deepseek-ai/dsh-remote-hosts'
import type { SshConfigHost } from '@deepseek-ai/dsh-remote-hosts'
import RemotePeers, { RemotePeersError } from '../src/index.ts'
import {
  call, contexts, coordinator, directories, earlierTarget, HOST, hostView, KEPT, OTHER, recordsOf, rig, serving, STALE, temporary, THIRD,
} from './harness.ts'

afterEach(async () => {
  while (contexts.length) await contexts.pop()!.fiber.dispose()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

it('lists configured hosts with the identity of each active pairing and the coordinator state unchanged', async () => {
  const { service } = await rig({
    views: [
      hostView({ error: 'remote-hosts: CONNECT_FAILED' }), hostView({ id: OTHER, name: 'Lab box', state: 'connected' }),
      hostView({ id: THIRD, name: 'Deploying box', state: 'deploying', progress: { phase: 'uploading', current: 1, total: 2 } }),
    ],
    records: [earlierTarget(STALE)],
  })
  expect(await service.list()).toEqual([
    { id: HOST, name: 'Build workstation', platform: 'linux', architecture: 'x64', state: 'offline',
      error: 'remote-hosts: CONNECT_FAILED', instanceId: STALE },
    { id: OTHER, name: 'Lab box', platform: 'linux', architecture: 'x64', state: 'connected' },
    { id: THIRD, name: 'Deploying box', platform: 'linux', architecture: 'x64', state: 'deploying',
      progress: { phase: 'uploading', current: 1, total: 2 } },
  ])
})

it('connects an offline host on demand, bootstraps one Grant, and pairs as a coordinator-admitted target', async () => {
  const { service, home, targetHome, scripted } = await rig()
  const identity = await ensureInstanceIdentity(home)
  const target = await service.resolve('Build workstation')
  expect(target).toEqual({
    targetInstanceId: (await ensureInstanceIdentity(targetHome)).instanceId, displayName: 'Build workstation',
    transport: { kind: 'remote-host', host: HOST }, grantName: peerGrantName(identity.instanceId),
    grantId: target.grantId, status: 'active', addedAt: target.addedAt,
  })
  expect(target.grantId).toEqual(expect.any(String))
  expect(target.addedAt).toEqual(expect.any(String))
  expect(await readPeerTargets(home)).toEqual([target])
  expect(await recordsOf(targetHome)).toEqual([expect.objectContaining({ instanceId: identity.instanceId, pairedVia: 'coordinator', status: 'active' })])
  expect(scripted.calls.grants).toHaveLength(1)
  expect(scripted.calls.grants[0]?.id).toBe(HOST)
  expect(scripted.calls.grants[0]?.input.name).toBe(peerGrantName(identity.instanceId))
  expect(scripted.calls.grants[0]?.input.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/)
  expect(scripted.calls.grants[0]?.input.capabilities).toEqual(['harniverse.peer'])
  // The same session needs no second connect or Grant; the pairing is still confirmed on every resolution.
  expect(await service.resolve(HOST)).toEqual(target)
  expect(scripted.calls.connects).toEqual([HOST])
  expect(scripted.calls.grants).toHaveLength(1)
})

it('reports the paired identity of a host it connects through the view API', async () => {
  const { service, targetHome, scripted } = await rig({ views: [hostView({ state: 'connected' })] })
  const view = await service.connect('Build workstation')
  expect(view).toEqual({
    id: HOST, name: 'Build workstation', platform: 'linux', architecture: 'x64', state: 'connected',
    instanceId: (await ensureInstanceIdentity(targetHome)).instanceId,
  })
  expect(scripted.calls.connects).toEqual([])
})

it('names companions an earlier process created, skips unusable records with a warning, and survives an unreadable store', async () => {
  const { home, scripted } = await rig({ records: [
    earlierTarget(STALE),
    { ...earlierTarget(KEPT), grantName: 'not a grant name!' },
    { ...earlierTarget('11111111-2222-4333-8444-555555555555'), status: 'revoked' },
  ] })
  await expect.poll(async () => scripted.calls.companions).toEqual([{ id: HOST, names: [`peer-${STALE}`] }])
  await writeFile(join(home, 'peer-targets.json'), 'not json')
  const second = new Context()
  contexts.push(second)
  second.provide('remoteHosts', scripted.provider)
  await second.plugin(RemotePeers, { dshHome: home })
  expect(await second.remotePeers.list()).toEqual([{ id: HOST, name: 'Build workstation', platform: 'linux', architecture: 'x64', state: 'offline' }])
})

it('is available before the coordinator, names companions once one arrives, and reports a missing coordinator', async () => {
  const home = await temporary('remote-peers-home-')
  const target = await serving()
  const scripted = coordinator(target, [hostView()], [])
  await writeFile(join(home, 'peer-targets.json'), JSON.stringify({ version: 1, targets: [earlierTarget(STALE)] }))
  const ctx = new Context()
  contexts.push(ctx)
  // The service declares no injection, so a tool needing it mounts without waiting for the coordinator.
  const fiber = await ctx.plugin(RemotePeers, { dshHome: home, pairTimeoutMs: 10_000 })
  expect(fiber.state).toBe(ServiceState.ACTIVE)
  await expect(ctx.remotePeers.list()).rejects.toMatchObject({ reason: 'COORDINATOR_UNAVAILABLE' })
  await expect(ctx.remotePeers.resolve(HOST)).rejects.toMatchObject({ reason: 'COORDINATOR_UNAVAILABLE' })
  await expect(ctx.remotePeers.disconnect(HOST)).rejects.toMatchObject({ reason: 'COORDINATOR_UNAVAILABLE' })
  await expect(ctx.remotePeers.aliases()).rejects.toMatchObject({ reason: 'COORDINATOR_UNAVAILABLE' })
  ctx.provide('remoteHosts', scripted.provider)
  await expect.poll(async () => scripted.calls.companions).toEqual([{ id: HOST, names: [`peer-${STALE}`] }])
  expect(await ctx.remotePeers.list()).toEqual([
    { id: HOST, name: 'Build workstation', platform: 'linux', architecture: 'x64', state: 'offline', instanceId: STALE },
  ])
})

it('registers the tool at host scope only when the composition asks for it', async () => {
  const plain = await rig({ tools: true, views: [] })
  expect(plain.ctx.tools.get('remote_host')).toBeUndefined()
  const registering = await rig({ tools: true, registerTool: true, views: [], config: { toolName: 'host' } })
  expect(registering.ctx.tools.get('host')).toBeDefined()
  expect((await registering.ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:host')).toBe(true)
  expect((await call(registering.ctx, { action: 'list' }, 'host')).text).toBe('No remote hosts are configured.')
  await registering.fiber.dispose()
  expect(registering.ctx.tools.get('host')).toBeUndefined()
})

it('shares one connect and one bootstrap between concurrent resolutions of the same host', async () => {
  const { service, scripted } = await rig()
  const [first, second] = await Promise.all([service.resolve(HOST), service.resolve('Build workstation')])
  expect(second).toEqual(first)
  expect(scripted.calls.connects).toEqual([HOST])
  expect(scripted.calls.grants).toHaveLength(1)
})

it('bootstraps per session origin, never trusts a Grant that failed again, and never reconnects a live host', async () => {
  const { service, origin, scripted } = await rig({ views: [hostView({ state: 'connected' })] })
  await service.resolve(HOST)
  // A reconnected forward reaches the runtime through another origin: that session bootstraps its own Grant.
  scripted.reorigin('http://127.0.0.1:1')
  await expect(service.resolve(HOST)).rejects.toThrow(/TRANSPORT_FAILED/)
  // The Grant of the failed session is not trusted again.
  await expect(service.resolve(HOST)).rejects.toThrow(/TRANSPORT_FAILED/)
  expect(scripted.calls.grants).toHaveLength(3)
  // The first session's own Grant still serves it.
  scripted.reorigin(origin)
  await service.resolve(HOST)
  expect(scripted.calls.grants).toHaveLength(3)
  expect(scripted.calls.connects).toEqual([])
  expect(await service.disconnect('Build workstation')).toMatchObject({ id: HOST, state: 'offline' })
  expect(scripted.calls.disconnects).toEqual([HOST])
})

it('drops a pairing whose runtime identity changed and records the reset runtime under the same host', async () => {
  const { service, home, targetHome, scripted } = await rig({ records: [earlierTarget(STALE), earlierTarget(KEPT)] })
  const target = await service.resolve(HOST)
  expect(target.targetInstanceId).toBe((await ensureInstanceIdentity(targetHome)).instanceId)
  expect(await readPeerTargets(home)).toEqual([target])
  // A reset runtime lost its Grant registry with its home: the retry bootstraps a fresh Grant beside the fresh identity.
  expect(scripted.calls.grants).toHaveLength(2)
})

it('forgets only the stale pairings of a host whose pinned runtime answered the hello', async () => {
  const target = await serving()
  const live = (await ensureInstanceIdentity(target.home)).instanceId
  const scripted = coordinator(target, [hostView({ state: 'connected' })], [])
  const home = await temporary('remote-peers-home-')
  await writeFile(join(home, 'peer-targets.json'), JSON.stringify({ version: 1, targets: [earlierTarget(live), earlierTarget(STALE)] }))
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('remoteHosts', scripted.provider)
  await ctx.plugin(RemotePeers, { dshHome: home, pairTimeoutMs: 10_000 })
  const paired = await ctx.remotePeers.resolve(HOST)
  expect(paired.targetInstanceId).toBe(live)
  expect(paired.addedAt).toBe('2026-12-01T00:00:00.000Z')
  expect(await readPeerTargets(home)).toEqual([paired])
  expect(scripted.calls.grants).toHaveLength(1)
})

it('bootstraps a fresh Grant once when the runtime forgot the cached one', async () => {
  const { service, targetHome, scripted } = await rig()
  const first = await service.resolve(HOST)
  await revokeAuthenticationGrant(authenticationGrantId(first.grantId), { dshHome: targetHome })
  const second = await service.resolve(HOST)
  expect(second.grantId).not.toBe(first.grantId)
  expect(second.targetInstanceId).toBe(first.targetInstanceId)
  expect(scripted.calls.grants).toHaveLength(2)
})

it('surfaces the failure when the one retry fails the same way again', async () => {
  const { service, targetHome, scripted } = await rig()
  const first = await service.resolve(HOST)
  await revokeAuthenticationGrant(authenticationGrantId(first.grantId), { dshHome: targetHome })
  // The retry bootstraps a replacement Grant the runtime's registry never held, so its hello fails like the first.
  scripted.state.bogusGrant = true
  await expect(service.resolve(HOST)).rejects.toThrow(/EXCHANGE_FAILED/)
  expect(scripted.calls.grants).toHaveLength(2)
})

it('names the host in coordinator failures and keeps the closed selector failures its own', async () => {
  const { service, scripted } = await rig({
    views: [hostView(), hostView({ id: OTHER, name: 'Twin' }), hostView({ id: THIRD, name: 'Twin' })],
  })
  await expect(service.resolve('nobody')).rejects.toMatchObject({ reason: 'HOST_NOT_FOUND', subject: 'nobody' })
  await expect(service.resolve('Twin')).rejects.toMatchObject({ reason: 'AMBIGUOUS_HOST', subject: 'Twin' })
  scripted.state.fail = { op: 'connect', error: new RemoteHostsError('CONNECT_FAILED') }
  await expect(service.resolve('Build workstation')).rejects.toThrow('remote host "Build workstation": remote-hosts: CONNECT_FAILED')
  scripted.state.fail = { op: 'origin', error: new Error('transport lost') }
  await expect(service.resolve(HOST)).rejects.toThrow('transport lost')
  scripted.state.fail = undefined
  expect(await service.disconnect('Build workstation')).toMatchObject({ state: 'offline' })
  scripted.state.fail = { op: 'disconnect', error: new RemoteHostsError('OPERATION_FAILED') }
  await expect(service.disconnect(HOST)).rejects.toThrow('remote host "Build workstation": remote-hosts: OPERATION_FAILED')
  await expect(service.disconnect('nobody')).rejects.toBeInstanceOf(RemotePeersError)
  scripted.state.fail = { op: 'grant', error: new RemoteHostsError('OPERATION_FAILED') }
  scripted.state.views = [hostView({ state: 'connected' })]
  await expect(service.resolve(HOST)).rejects.toThrow('remote host "Build workstation": remote-hosts: OPERATION_FAILED')
})

it('adopts an OpenSSH alias only when enabled, from an identity file, pinning what the connectivity test observed', async () => {
  const alias: SshConfigHost = { alias: 'build', host: 'build.example.org', port: 2222, username: 'runner', identityFiles: ['/home/me/.ssh/build'] }
  const jump: SshConfigHost = { ...alias, alias: 'lab', proxyJump: 'bastion' }
  const agentOnly: SshConfigHost = { ...alias, alias: 'agentbox', identityFiles: [] }
  const disabled = await rig({ aliases: [alias] })
  await expect(disabled.service.adopt('build')).rejects.toMatchObject({ reason: 'ADOPTION_DISABLED', subject: 'build' })
  expect(await disabled.service.aliases()).toEqual([alias])
  const enabled = await rig({ aliases: [alias, jump, agentOnly], allowAdopt: true })
  await expect(enabled.service.adopt('missing')).rejects.toMatchObject({ reason: 'ALIAS_NOT_FOUND', subject: 'missing' })
  await expect(enabled.service.adopt('agentbox')).rejects.toMatchObject({ reason: 'ALIAS_NEEDS_IDENTITY_FILE', subject: 'agentbox' })
  expect(enabled.scripted.calls.verifies).toEqual([])
  expect(await enabled.service.adopt('build')).toMatchObject({ name: 'build', platform: 'darwin', architecture: 'arm64', state: 'offline' })
  expect(await enabled.service.adopt('lab', 'Laboratory')).toMatchObject({ name: 'Laboratory', state: 'offline' })
  expect(enabled.scripted.calls.verifies.map(input => input.secrets)).toEqual([
    { kind: 'key', privateKeyPath: '/home/me/.ssh/build' }, { kind: 'key', privateKeyPath: '/home/me/.ssh/build' },
  ])
  expect(enabled.scripted.calls.upserts[0]).toMatchObject({
    name: 'build', host: 'build.example.org', port: 2222, username: 'runner', platform: 'darwin', architecture: 'arm64',
    fingerprint: hostView().fingerprint, authentication: { kind: 'key', keyPath: '/home/me/.ssh/build' },
  })
  expect(enabled.scripted.calls.upserts[0]).not.toHaveProperty('transport')
  expect(enabled.scripted.calls.upserts[1]).toMatchObject({ name: 'Laboratory', transport: 'openssh', proxyJump: 'bastion' })
})

it('leaves pairings of other hosts and of other transports alone when it records a host', async () => {
  const direct = {
    targetInstanceId: KEPT, displayName: 'Paired laptop', endpoint: { origin: 'https://laptop.example.org' },
    transport: { kind: 'direct' }, grantName: `peer-${KEPT}`, grantId: 'g', status: 'active', addedAt: '2026-12-01T00:00:00.000Z',
  }
  const { service, home } = await rig({ records: [direct, earlierTarget(STALE, OTHER)] })
  const target = await service.resolve(HOST)
  expect((await readPeerTargets(home)).map(entry => entry.targetInstanceId)).toEqual([KEPT, STALE, target.targetInstanceId])
})

/** One link between this home's earlier identity and a runtime, signed by both endpoints over the one canonical message. */
async function linkWith(right: string, closed: boolean): Promise<PeerLink> {
  const left = KEPT
  const linkId = '44444444-4444-4444-8444-444444444444'
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const key: IdentityKey = {
    publicKey: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: async message => sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  }
  const consent = async (instanceId: string): Promise<PeerLinkConsent> => {
    const expiresAt = Date.now() + PEER_LINK_CONSENT_TTL_MS
    return { instanceId, publicKey: key.publicKey, expiresAt, signature: await key.sign(peerLinkMessage(linkId, left, right, expiresAt)) }
  }
  const link = acceptPeerLink(linkId,
    { instanceId: left, consent: await consent(left) }, { instanceId: right, consent: await consent(right) }, new Date())
  return closed ? closePeerLink(link, right, new Date('2026-12-10T00:00:00.000Z')) : link
}

it('refuses a host whose stored pairing holds a closed link before it dials, bootstraps a Grant, or says hello', async () => {
  // No runtime is reached anywhere in this test: the scripted coordinator stands alone.
  const scripted = coordinator({ home: await temporary('remote-peers-target-'), origin: 'http://127.0.0.1:1' }, [hostView()], [])
  const home = await temporary('remote-peers-home-')
  const store = join(home, 'peer-targets.json')
  await writeFile(store, JSON.stringify({ version: 1, targets: [{ ...earlierTarget(STALE), link: await linkWith(STALE, true) }] }))
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('remoteHosts', scripted.provider)
  await ctx.plugin(RemotePeers, { dshHome: home, pairTimeoutMs: 10_000 })
  await expect(ctx.remotePeers.resolve(HOST)).rejects.toMatchObject({ reason: 'PEER_LINK_CLOSED' })
  await expect(ctx.remotePeers.connect('Build workstation')).rejects.toMatchObject({ reason: 'PEER_LINK_CLOSED' })
  expect(scripted.calls.connects).toEqual([])
  expect(scripted.calls.grants).toEqual([])
  // Closing this home's coordinator session is no dial toward the runtime, so it stays allowed.
  expect(await ctx.remotePeers.disconnect(HOST)).toMatchObject({ id: HOST, state: 'offline' })
  // An open link is no refusal: the connect goes on to the carrier.
  await writeFile(store, JSON.stringify({ version: 1, targets: [{ ...earlierTarget(STALE), link: await linkWith(STALE, false) }] }))
  scripted.state.fail = { op: 'connect', error: new RemoteHostsError('CONNECT_FAILED') }
  await expect(ctx.remotePeers.resolve(HOST)).rejects.toThrow(/remote host "Build workstation": remote-hosts: CONNECT_FAILED/)
  expect(scripted.calls.connects).toEqual([HOST])
  // A closed link on another host's pairing, or on a record that is no longer active, refuses nothing here.
  await writeFile(store, JSON.stringify({ version: 1, targets: [
    { ...earlierTarget(STALE, OTHER), link: await linkWith(STALE, true) },
    { ...earlierTarget(KEPT), status: 'revoked', link: await linkWith(KEPT, true) },
  ] }))
  await expect(ctx.remotePeers.resolve(HOST)).rejects.toThrow(/remote host "Build workstation": remote-hosts: CONNECT_FAILED/)
  expect(scripted.calls.connects).toEqual([HOST, HOST])
})
