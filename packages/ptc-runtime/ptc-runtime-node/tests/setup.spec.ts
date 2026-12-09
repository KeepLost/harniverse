import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { PtcBindingFunction, PtcBindingNamespace, PtcRunRequest } from '@deepseek-ai/dsh-ptc-runtime'
import { mountRuntime, programEntered } from './setup.ts'

function bindings(functions: Record<string, PtcBindingFunction>): PtcBindingNamespace[] {
  return [{ global: 'tools', functions, errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' } }]
}

async function setup() {
  const root = await mkdtemp(join(homedir(), '.dsh-node-runtime-entered-'))
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  const { runtime } = await mountRuntime(ctx, {}, { mode: 'danger-full-access', workspaceRoot: cwd })
  const run = (request: PtcRunRequest) => runtime.run(runtime.resolve(request))
  return { ctx, run }
}

describe('programEntered', () => {
  it('resolves once the program reaches its binding', async () => {
    const { run } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const active = run({ program: 'await tools.enter({}); return 1', bindings: bindings({ enter: async () => { entered.resolve(undefined); return null } }) })
    await programEntered(active, entered.promise)
    expect((await active).value).toBe(1)
  })

  it('reports a run that ended before its program called the binding', async () => {
    const { run } = await setup()
    const active = run({ program: 'return 1', bindings: bindings({ enter: async () => null }) })
    await expect(programEntered(active, new Promise(() => {}))).rejects.toThrow('the run ended before its program called the binding: {"output":[],"value":1')
  })

  it('reports a run that stays pending without reaching its binding', async () => {
    const { ctx, run } = await setup()
    const active = run({ timeoutMs: null, program: 'for (;;) {}', bindings: bindings({ enter: async () => null }) })
    await expect(programEntered(active, new Promise(() => {}), 300)).rejects.toThrow('the program did not reach its binding within 300ms while its run stayed pending')
    // The program never yields; disposal ends it.
    await ctx.fiber.dispose()
    expect((await active).error?.kind).toBe('abort')
  })
})
