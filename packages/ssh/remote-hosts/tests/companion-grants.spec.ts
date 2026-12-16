import { generateKeyPairSync } from 'node:crypto'
import { expect, it } from 'vitest'
import { createAuthenticationClientGrant, listAuthenticationGrants } from '@deepseek-ai/dsh-authentication-local'
import { remoteHostId } from '../src/validation.ts'
import { fixture, hostInput } from './fixture.ts'

/** One P-256 public key in the base64url SPKI form a Grant bootstrap records. */
function publicKey(): string {
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
}

const COMPANION = 'peer-3f2a8f9e-1111-4222-8333-444455556666'
const EARLIER = 'peer-99999999-1111-4222-8333-444455556666'
const view = async (f: Awaited<ReturnType<typeof fixture>>) => (await f.ctx.remoteHosts.list())[0]!
const grants = async (home: string) => (await listAuthenticationGrants({ dshHome: home }))

/** One fixture whose first host is connected with a stored login. */
async function connected() {
  const f = await fixture()
  const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
    secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
  await f.ctx.remoteHosts.connect({ id: host.id })
  return { f, host }
}

it('hands trusted consumers the loopback origin of the live session and nothing when offline', async () => {
  const { f, host } = await connected()
  try {
    const origin = await f.ctx.remoteHosts.origin(host.id)
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    // The forward reaches the attached runtime: its authentication status answers through the same origin.
    expect((await fetch(`${origin}/auth/status`)).status).toBe(200)
    await f.ctx.remoteHosts.disconnect(host.id)
    await expect(f.ctx.remoteHosts.origin(host.id)).rejects.toThrow('NOT_CONNECTED')
    await expect(f.ctx.remoteHosts.origin('not-an-id' as never)).rejects.toThrow('INVALID_INPUT')
  } finally { await f.cleanup() }
}, 30_000)

it('bootstraps one companion Grant per name and key and reuses its identity on later calls', async () => {
  const { f, host } = await connected()
  try {
    const input = { name: COMPANION, publicKey: publicKey(), capabilities: ['harniverse.peer'] }
    const grantId = await f.ctx.remoteHosts.grant(host.id, input)
    expect(await f.ctx.remoteHosts.grant(host.id, input)).toBe(grantId)
    const stored = (await grants(f.remote)).find(grant => grant.name === COMPANION)
    expect(stored).toMatchObject({ id: grantId, kind: 'api-client', publicKey: input.publicKey, capabilities: ['harniverse.peer'] })
    // A same-named Grant bound to another key is an identity conflict, never a silent replacement.
    await expect(f.ctx.remoteHosts.grant(host.id, { ...input, publicKey: publicKey() })).rejects.toThrow('OPERATION_FAILED')
    // A capability the remote registry does not know refuses the script.
    await expect(f.ctx.remoteHosts.grant(host.id, { ...input, name: EARLIER, capabilities: ['harniverse.unknown'] })).rejects.toThrow()
    expect((await grants(f.remote)).map(grant => grant.name)).not.toContain(EARLIER)
    for (const bad of [
      { ...input, name: '' }, { ...input, name: ' padded ' }, { ...input, publicKey: 'not base64url!' },
      { ...input, capabilities: [] }, { ...input, capabilities: ['other.peer'] }, { ...input, extra: true },
    ]) {
      await expect(f.ctx.remoteHosts.grant(host.id, bad as never)).rejects.toThrow('INVALID_INPUT')
    }
    await expect(f.ctx.remoteHosts.grant('not-an-id' as never, input)).rejects.toThrow('INVALID_INPUT')
    await f.ctx.remoteHosts.disconnect(host.id)
    await expect(f.ctx.remoteHosts.grant(host.id, input)).rejects.toThrow('NOT_CONNECTED')
  } finally { await f.cleanup() }
}, 30_000)

it('forgets the companion Grants beside the coordinator Grant on revoke and bootstraps only its own afterwards', async () => {
  const { f, host } = await connected()
  try {
    const coordinator = `remote-host-${host.id}`
    await f.ctx.remoteHosts.grant(host.id, { name: COMPANION, publicKey: publicKey(), capabilities: ['harniverse.peer'] })
    // A companion created by an earlier process is named again before the revocation that must forget it.
    await createAuthenticationClientGrant({ name: EARLIER, publicKey: publicKey(), capabilities: ['harniverse.peer'] }, { dshHome: f.remote })
    f.ctx.remoteHosts.companions(host.id, [EARLIER])
    await f.ctx.remoteHosts.revoke(host.id)
    expect(await view(f)).toMatchObject({ state: 'offline' })
    expect((await grants(f.remote)).map(grant => grant.name)).toEqual(expect.not.arrayContaining([coordinator, COMPANION, EARLIER]))
    // Reconnecting bootstraps the coordinator Grant alone; a forgotten host keeps no companion names.
    await f.ctx.remoteHosts.connect({ id: host.id })
    const names = (await grants(f.remote)).map(grant => grant.name)
    expect(names).toContain(coordinator)
    expect(names).toEqual(expect.not.arrayContaining([COMPANION, EARLIER]))
  } finally { await f.cleanup() }
}, 60_000)

it('validates companion names and host identities', async () => {
  const { f, host } = await connected()
  try {
    for (const bad of [[], [''], [' padded '], ['x'.repeat(65)]]) {
      expect(() => { f.ctx.remoteHosts.companions(host.id, bad) }).toThrow('INVALID_INPUT')
    }
    expect(() => { f.ctx.remoteHosts.companions('not-an-id' as never, [COMPANION]) }).toThrow('INVALID_INPUT')
    // A host record that left the registry keeps no names to revoke.
    expect(() => { f.ctx.remoteHosts.companions(remoteHostId('84fbdabb-7814-4d13-a19a-5afeb7b1eb50'), [COMPANION]) }).not.toThrow()
  } finally { await f.cleanup() }
}, 30_000)
