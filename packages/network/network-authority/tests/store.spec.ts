/** Internal guards of the durable store: closing before mounting, adopting before registering, and reading after closing. */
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
      expect(() => store.decisions()).toThrow(/medium is not open/)
      expect(store.state).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
