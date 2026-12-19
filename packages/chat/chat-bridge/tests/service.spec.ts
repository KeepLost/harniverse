/** The `ctx.chatBridge` service: its shape and its lifetime. */

import { afterEach, describe, expect, it } from 'vitest'
import { boot, cleanup } from './helpers.ts'

afterEach(cleanup)

describe('service', () => {
  it('carries adapter state and bot defaults, and no owner management', async () => {
    const h = await boot()
    expect(Object.keys(h.ctx.chatBridge).sort()).toEqual(['adapterState', 'useBotSettings'])
  })

  it('is removed together with the bridge scope', async () => {
    const h = await boot()
    expect(h.ctx.get('chatBridge')).toBeDefined()
    await h.stopBridge()
    expect(h.ctx.get('chatBridge')).toBeUndefined()
  })
})
