import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { HookExecutor } from '@deepseek-ai/dsh-hook-protocol/src/executor.ts'

describe('HookExecutor', () => {
  it('publishes the executor dialect under ctx.hookExecutor until it is disposed', async () => {
    const ctx = new Context()
    expect(ctx.hookExecutor).toBeUndefined()
    const fiber = ctx.plugin(HookExecutor, 'claude-code')
    await fiber
    expect(ctx.hookExecutor.dialect).toBe('claude-code')
    await ctx.fiber.dispose()
    expect(ctx.hookExecutor).toBeUndefined()
  })
})
