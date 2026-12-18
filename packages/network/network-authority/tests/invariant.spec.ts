/** The invariant companion: every announced decision and acknowledgement is already durable state of the authority. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it } from 'vitest'
import { birth, identity } from '../../network-governance/tests/harness.ts'
import { ensureIdentityKey } from '../src/keys.ts'
import * as Invariant from '../src/invariant.ts'
import Authority from '../src/index.ts'
import { accepted, cleanup, envelope, register, temporary } from './harness.ts'

afterEach(cleanup)

describe('invariant companion', () => {
  it('registers under the package name and asserts that each announced fact is already durable state', async () => {
    const home = await temporary()
    const ctx = new Context()
    try {
      await ctx.plugin(InvariantRegistry, { enabled: true })
      await expect(ctx.plugin(Invariant).await()).resolves.toBeDefined()
      // Without an authority nothing can be durable state, so every announced cursor is past the committed revision.
      const stranger = brandString<NetworkNodeId>('11111111-2222-4333-8444-555555555555')
      expect(() => { ctx.emit('network/ack', { nodeId: stranger, throughRevision: 1, at: 0 }) }).toThrow(/past revision/)
      await ctx.plugin(Storage)
      await ctx.plugin(StorageJson, { root: join(home, 'storages') })
      await ctx.plugin(StorageDomain, { backend: 'json' })
      await ctx.plugin(Authority, { dshHome: home, hostAccountId: 'uid:1000' })
      const status = await register(home, ctx)
      if (status.rootId === undefined || status.networkId === undefined) throw new Error('no root was registered')
      const key = await ensureIdentityKey(home)
      const root = { nodeId: status.rootId, publicKey: key.publicKey, privateKeyPem: readFileSync(join(home, 'peers', 'identity.pem'), 'utf8') }
      accepted(await ctx.networkAuthority.apply({ envelope: envelope(status.networkId, 0, root, birth(root.nodeId, identity())) }))
      const held = ctx.networkAuthority.recordAt(1)
      if (held === undefined) throw new Error('revision one is not held')
      expect(() =>{  ctx.emit('network/decision', held) }).not.toThrow()
      expect(() =>{  ctx.emit('network/decision', { ...held, signature: 'AAAA' }) }).toThrow(/does not hold/)
      expect(() =>{  ctx.emit('network/ack', { nodeId: root.nodeId, throughRevision: 1, at: 0 }) }).not.toThrow()
      expect(() =>{  ctx.emit('network/ack', { nodeId: root.nodeId, throughRevision: 2, at: 0 }) }).toThrow(/past revision/)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
