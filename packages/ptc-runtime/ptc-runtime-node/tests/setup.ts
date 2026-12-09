import { Context } from '@deepseek-ai/cordis'
import { onTestFinished } from 'vitest'
import SessionStore from '@deepseek-ai/dsh-session'
import FileSystem from '@deepseek-ai/dsh-fs-local'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'
import NodeRuntime from '../src/index.ts'
import type { Config } from '../src/index.ts'

export async function mountRuntime(ctx: Context, config: Config = {}, policy: { mode?: SandboxMode; workspaceRoot?: string } = {}) {
  onTestFinished(async () => { await ctx.fiber.dispose() })
  if (!ctx.get('sessions')) await ctx.plugin(SessionStore)
  if (!ctx.get('fs')) await ctx.plugin(FileSystem)
  if (!ctx.get('subprocess')) await ctx.plugin(Subprocess)
  if (!ctx.get('sandbox')) await ctx.plugin(Sandbox, {})
  if (!ctx.get('sessionProjections')) await ctx.plugin(SessionProjections)
  if (!ctx.get('sandboxPolicy')) await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access', ...policy })
  const fiber = await ctx.plugin(NodeRuntime, config)
  return { runtime: ctx.ptcRuntime as NodeRuntime, fiber }
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/**
 * Wait until a program reaches its binding, or report how its run ended first.
 * @param active - The run whose program must still call its binding.
 * @param entered - Resolved when the binding is called.
 * @param budgetMs - Longest wait for a run that stays pending without reaching the binding.
 * @throws When the run settles first, or stays pending past the budget.
 */
export async function programEntered(active: Promise<PtcRunResult>, entered: Promise<unknown>, budgetMs = 15_000): Promise<void> {
  const ended = active.then(
    (result) => { throw new Error(`the run ended before its program called the binding: ${JSON.stringify(result)}`) },
    (error: unknown) => { throw new Error(`the run failed before its program called the binding: ${messageOf(error)}`) },
  )
  // Once the binding is entered the caller owns the run and its real result.
  void ended.catch(() => { /* the rejection is reported only when it wins the race */ })
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error(`the program did not reach its binding within ${budgetMs}ms while its run stayed pending`)) }, budgetMs)
  })
  try { await Promise.race([entered, ended, expired]) } finally { clearTimeout(timer) }
}
