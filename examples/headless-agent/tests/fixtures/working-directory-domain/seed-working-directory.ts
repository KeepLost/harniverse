/** Test-only Loader plugin: cd into a nested directory and back to the root. */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-working-directory'

export const name = 'seed-working-directory'
export const inject = ['workingDirectory']

export function apply(ctx: Context): void {
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const started = agent.session.events.some(event => event.type === 'working-directory/change')
    if (!started) {
      const root = agent.session.header.cwd ?? process.cwd()
      const nested = join(root, 'nested')
      await mkdir(nested, { recursive: true })
      await ctx.workingDirectory.set(agent, nested, signal)
      await ctx.workingDirectory.set(agent, root, signal)
    }
    return next()
  })
}
