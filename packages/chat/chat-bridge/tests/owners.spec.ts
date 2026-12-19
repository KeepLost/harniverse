/** Owner bindings: the cache of the Host's `chatBots/snapshot` answer, its TTL, shared reads, and failed reads. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { OWNER_TTL_MS, OwnerBindings, type OwnerBinding } from '../src/owners.ts'

afterEach(() => { vi.useRealTimers() })

const ADA: OwnerBinding = { key: 'telegram:1', platform: 'telegram', userId: '1', displayName: 'Ada', pairedAt: 5 }
const GRACE: OwnerBinding = { key: 'feishu:ou_2', platform: 'feishu', userId: 'ou_2', pairedAt: 6 }

function rig(answer: () => Promise<readonly OwnerBinding[]> = () => Promise.resolve([ADA])) {
  const warnings: string[] = []
  const fetch = vi.fn(answer)
  const bindings = new OwnerBindings({ fetch, warn: message => warnings.push(message) })
  return { bindings, fetch, warnings }
}

describe('OwnerBindings', () => {
  it('holds nobody and is stale before the first read', async () => {
    const { bindings } = rig()
    expect(bindings.all).toEqual([])
    expect(bindings.fresh).toBe(false)
    expect(bindings.get('telegram', '1')).toBeUndefined()
    expect(await bindings.latest()).toEqual([ADA])
    expect(bindings.fresh).toBe(true)
  })

  it('finds a binding by platform and user id only', async () => {
    const { bindings } = rig(() => Promise.resolve([ADA, GRACE]))
    await bindings.latest()
    expect(bindings.get('telegram', '1')).toEqual(ADA)
    expect(bindings.get('feishu', 'ou_2')).toEqual(GRACE)
    expect(bindings.get('telegram', 'Ada')).toBeUndefined()
    expect(bindings.get('feishu', '1')).toBeUndefined()
    expect(bindings.all).toEqual([ADA, GRACE])
  })

  it('lets the TTL pass, so the next read asks the Host again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { bindings, fetch } = rig()
    await bindings.latest()
    expect(bindings.fresh).toBe(true)
    vi.setSystemTime(Date.now() + OWNER_TTL_MS - 1)
    expect(bindings.fresh).toBe(true)
    vi.setSystemTime(Date.now() + 1)
    expect(bindings.fresh).toBe(false)
    await bindings.latest()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('shares one read between concurrent callers and replaces the bindings it holds', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { bindings, fetch } = rig(async () => {
      await gate
      return [GRACE]
    })
    const reads = [bindings.latest(), bindings.latest(), bindings.latest()]
    expect(fetch).toHaveBeenCalledTimes(1)
    release()
    expect(await Promise.all(reads)).toEqual([[GRACE], [GRACE], [GRACE]])
    expect(bindings.get('telegram', '1')).toBeUndefined()
    expect(bindings.get('feishu', 'ou_2')).toEqual(GRACE)
    await bindings.latest()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('keeps the bindings it read and reports a failed read, which leaves the cache stale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let fail = false
    const { bindings, warnings } = rig(async () => {
      if (fail) throw new Error('host down')
      return [ADA]
    })
    await bindings.latest()
    fail = true
    vi.setSystemTime(Date.now() + OWNER_TTL_MS)
    expect(await bindings.latest()).toEqual([ADA])
    expect(warnings).toEqual(['reading the owner bindings from Harniverse failed; keeping those already read'])
    expect(bindings.fresh).toBe(false)
  })

  it('holds nobody when the very first read fails', async () => {
    const { bindings, warnings } = rig(() => Promise.reject(new Error('host down')))
    expect(await bindings.latest()).toEqual([])
    expect(warnings).toHaveLength(1)
    expect(bindings.fresh).toBe(false)
  })
})
