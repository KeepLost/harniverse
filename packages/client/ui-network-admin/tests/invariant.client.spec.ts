// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as NetworkAdminInvariant from '../src/invariant.ts'
import { apply as applyHost } from '../src/index.ts'

afterEach(cleanup)

describe('host companion', () => {
  it('keeps the host half as an intentional no-op', () => {
    applyHost()
  })
})

describe('invariant companion', () => {
  it('registers under the package name with an empty installer', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    await expect(ctx.plugin(NetworkAdminInvariant).await()).resolves.toBeDefined()
    expect(NetworkAdminInvariant.name).toBe('client-ui-network-admin-invariant')
    // Emitting an unrelated event proves the companion installed no audit.
    expect(() => { (ctx.emit as (event: string) => void)('network/decision') }).not.toThrow()
  })
})
