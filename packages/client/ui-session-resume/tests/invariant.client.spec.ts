import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as SessionResumeUiInvariant from '../src/invariant.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-client-ui-session-resume'

describe('ui-session-resume invariant companion', () => {
  it('reserves the package name and releases it when the companion fiber is disposed', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const companion = ctx.plugin(SessionResumeUiInvariant)
    await expect(companion.await()).resolves.toBeDefined()
    expect(() => { ctx.invariants.register(PACKAGE_NAME, () => {}) }).toThrow(/already registered/)
    await companion.dispose()
    await expect(ctx.plugin(SessionResumeUiInvariant).await()).resolves.toBeDefined()
    await ctx.fiber.dispose()
  })
})
