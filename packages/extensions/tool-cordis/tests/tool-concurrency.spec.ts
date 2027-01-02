/** Concurrency declarations of the Cordis Inspect tools over the real registry. */

import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolRuntime as ToolRuntimeService } from '@deepseek-ai/dsh-tools'
import { apply, inject, name } from '../src/index.ts'

const testToolSignal = new AbortController().signal

async function setup(runner: object = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  ctx.provide('cordisInspect', { share: () => () => undefined, list: () => [] } as never)
  ctx.provide('dynamicCordisRunner', runner as never)
  await ctx.plugin({ name, inject, apply })
  return ctx
}

describe('Cordis tool concurrency declarations', () => {
  it('requires explicit Host approval for planned runs and leaves Client activation pending', async () => {
    const code: { host?: string; client?: string } = { host: 'fixture' }
    const run = vi.fn(async () => ({ ok: true, status: 'awaiting-approval', mode: 'run', nextPackageId: 'pkg', pluginRunId: 'run' }))
    const ctx = await setup({ inspectPackage: () => ({ code }), run })
    vi.spyOn(ctx.tools, 'selection').mockReturnValue({ revision: 1, template: 'test', members: [] })
    const invoke = () => ctx.tools.execute({ agent: { id: 'owner' } as Agent, callId: CallId('plugin'), name: 'cordis_run',
      arguments: { pluginId: 'plugin', packageId: 'pkg', mode: 'run' }, signal: testToolSignal })
    expect((await invoke()).isError).toBe(true)
    const request = vi.fn().mockResolvedValueOnce('rejected').mockResolvedValueOnce('allowed-once')
    ctx.provide('approval', { request } as never)
    code.client = 'fixture'
    expect((await invoke()).isError).toBe(true)
    expect(run).not.toHaveBeenCalled()
    expect((await invoke()).value).toMatchObject({ status: 'awaiting-approval' })
    delete code.host
    expect((await invoke()).value).toMatchObject({ status: 'awaiting-approval' })
    expect(request).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })
  it('declares the read-only inspect tools concurrency-safe', async () => {
    const ctx = await setup()
    const tools: ToolRuntimeService = ctx.tools
    expect(tools.executionMode({ signal: testToolSignal, callId: CallId('list-safe'), name: 'cordis_inspect_list', arguments: {} }))
      .toEqual({ kind: 'parallel' })
    expect(tools.executionMode({
      signal: testToolSignal, callId: CallId('query-safe'), name: 'cordis_inspect_query',
      arguments: { platform: 'host', provider: 'p', method: 'm' },
    })).toEqual({ kind: 'parallel' })
    await ctx.fiber.dispose()
  })
})
