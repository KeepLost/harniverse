/** Internal guards of the durable store: closing before mounting, adopting or advancing before it applies, and reading after closing. */
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { brandString } from '@deepseek-ai/dsh-brand'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostAccountId, NetworkId, NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import { networkAuthorityDomainSpec } from '../src/spec.ts'
import { AuthorityStore } from '../src/store.ts'
import { cleanup, temporary } from './harness.ts'

afterEach(cleanup)

const ID = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-8888-4777-8666-555544443333'

describe('the durable store', () => {
  it('closes before it was ever mounted, refuses a record before any network is registered, and fails loud once closed', async () => {
    const home = await temporary()
    const ctx = new Context()
    try {
      await ctx.plugin(Storage)
      await ctx.plugin(StorageJson, { root: join(home, 'storages') })
      await ctx.plugin(StorageDomain, { backend: 'json' })
      const store = new AuthorityStore(() => ctx.storageDomain.open(networkAuthorityDomainSpec), () => undefined)
      await store.close()
      expect(store.mounted).toBe(false)
      await store.mount()
      expect(() =>{  store.adopt({ decision: { revision: 1 } as never, signature: 'AAAA' }) }).toThrow(/no network is registered/)
      expect(store.recordAt(1)).toBeUndefined()
      await store.register({
        kind: 'root', networkId: brandString<NetworkId>(ID), rootId: brandString<NetworkNodeId>(ID), rootKey: 'AAAA', hostAccountId: brandString<HostAccountId>('uid:1'), createdAt: 0,
        hosts: [],
      })
      expect(store.recordAt(1)).toBeUndefined()
      await store.close()
      expect(() =>{  store.decisions() }).toThrow(/medium is not open/)
      expect(store.state).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('changes what a home is without touching its projection, and only for the network, root, and node already registered', async () => {
    const home = await temporary()
    const ctx = new Context()
    try {
      await ctx.plugin(Storage)
      await ctx.plugin(StorageJson, { root: join(home, 'storages') })
      await ctx.plugin(StorageDomain, { backend: 'json' })
      const store = new AuthorityStore(() => ctx.storageDomain.open(networkAuthorityDomainSpec), () => undefined)
      await store.mount()
      const node = { kind: 'node' as const, networkId: brandString<NetworkId>(ID), rootId: brandString<NetworkNodeId>(OTHER), rootKey: 'AAAA', hostAccountId: brandString<HostAccountId>('uid:1'), nodeId: brandString<NetworkNodeId>(ID), joinedAt: 3 }
      await expect(store.attach({ ...node, control: { origin: 'https://root.example' } })).rejects.toThrow(/another network, root, or node/)
      await store.register(node)
      await store.attach({ ...node, control: { origin: 'https://root.example', grantId: 'grant-1' } })
      expect(store.record).toEqual({ ...node, control: { origin: 'https://root.example', grantId: 'grant-1' } })
      expect(store.state?.decisions).toEqual([])
      await expect(store.attach({ ...node, rootKey: 'BBBB' })).rejects.toThrow(/another network, root, or node/)
      await expect(store.attach({ ...node, nodeId: brandString<NetworkNodeId>(OTHER) })).rejects.toThrow(/another network, root, or node/)
      expect(store.record).toEqual({ ...node, control: { origin: 'https://root.example', grantId: 'grant-1' } })
      await store.close()
      await store.mount()
      expect(store.record).toEqual({ ...node, control: { origin: 'https://root.example', grantId: 'grant-1' } })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('advances a cursor only for a node with a control channel, never backwards, and keeps it with that channel', async () => {
    const home = await temporary()
    const ctx = new Context()
    try {
      await ctx.plugin(Storage)
      await ctx.plugin(StorageJson, { root: join(home, 'storages') })
      await ctx.plugin(StorageDomain, { backend: 'json' })
      const store = new AuthorityStore(() => ctx.storageDomain.open(networkAuthorityDomainSpec), () => undefined)
      await store.mount()
      const guard = /only a node with a control channel advances a cursor/
      // No network registered, a root, and a node without a control channel hold no cursor to advance.
      await expect(store.advance(1)).rejects.toThrow(guard)
      await store.register({
        kind: 'root', networkId: brandString<NetworkId>(ID), rootId: brandString<NetworkNodeId>(ID), rootKey: 'AAAA', hostAccountId: brandString<HostAccountId>('uid:1'), createdAt: 0,
        hosts: [],
      })
      await expect(store.advance(1)).rejects.toThrow(guard)
      const node = { kind: 'node' as const, networkId: brandString<NetworkId>(ID), rootId: brandString<NetworkNodeId>(OTHER), rootKey: 'AAAA', hostAccountId: brandString<HostAccountId>('uid:1'), nodeId: brandString<NetworkNodeId>(ID), joinedAt: 3 }
      await store.register(node)
      await expect(store.advance(1)).rejects.toThrow(guard)
      expect(store.record).toEqual(node)
      // With a control channel the cursor is accounted for in memory and written beside that channel.
      const control = { origin: 'https://root.example' }
      await store.attach({ ...node, control })
      await store.advance(3)
      expect(store.state?.throughRevision).toBe(3)
      expect(store.record).toEqual({ ...node, control: { ...control, throughRevision: 3 } })
      // The cursor never moves back, and a refused one is written nowhere.
      await expect(store.advance(2)).rejects.toMatchObject({ reason: 'STATE_CORRUPT', detail: 'the cursor names a revision behind the ones held' })
      expect(store.state?.throughRevision).toBe(3)
      expect(store.record).toEqual({ ...node, control: { ...control, throughRevision: 3 } })
      // The reopened store restores the cursor from the node's record.
      await store.close()
      await store.mount()
      expect(store.state?.throughRevision).toBe(3)
      expect(store.record).toEqual({ ...node, control: { ...control, throughRevision: 3 } })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
