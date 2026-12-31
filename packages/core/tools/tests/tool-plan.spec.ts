import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, TOOL_RUNTIME_SCHEDULER } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionToken, ToolPlanDraft } from '@deepseek-ai/dsh-tools'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'

class Runtime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fixture'
  override get supportsRestricted(): boolean { return true }
  resolve(request: PtcRunRequest) { return { ...request, cwd: '/test', timeoutMs: null } }
  async run(_request: PtcRunRequest): Promise<PtcRunResult> { return { output: [] } }
}

async function mount(runtime = true) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  if (runtime) await ctx.plugin(Runtime)
  const id = SessionId('test')
  const agent = { id, session: ctx.sessions.create(id), status: 'idle' } as Agent
  let scope!: Context
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, agent).ctx }, { inject: ['tools', 'systemPrompt', 'sessions'] }))
  const templates = [
    { id: 'development', demand: ['read'], native: ['write'] },
    { id: 'chat' },
  ]
  const dispose = scope.tools.presentPlans(templates)
  const execute = vi.fn(async () => 'success')
  const register = (name: string, providerId = 'tool-files') => ctx.tools.register({
    ...defineTool({ name, description: name, parameters: {}, output: {
      schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }],
    }, execute }), providerId,
  })
  register('read')
  const remove = register('write')
  const input = (name: string) => ({ name, agent, callId: CallId('call'), arguments: {}, signal: new AbortController().signal })
  const draft = (template: string, overrides: ToolPlanDraft['overrides'] = []): ToolPlanDraft => {
    const { revision, catalog } = ctx.tools.toolPlan(agent)!
    return { template, revision, catalog, overrides, changeId: `edit-${revision}` }
  }
  return { ctx, agent, scope, templates, dispose, input, execute, remove, register, draft }
}

describe('session-owned tool plans', () => {
  it('denies uninitialized and disabled entries before approval, including forged nested calls', async () => {
    const { ctx, agent, execute, input } = await mount()
    const gate = vi.fn(async () => ({ kind: 'allow' as const }))
    ctx.on('tools/pre-execute', gate)
    expect((await ctx.tools.execute(input('write'))).isError).toBe(true)
    ctx.tools.initializeToolPlan(agent, 'chat')
    expect((await ctx.systemPrompt.assemble({ scope: agent })).tools).toEqual([])
    for (const name of ['read', 'write', 'run_code']) {
      expect((await ctx.tools.execute(input(name))).isError).toBe(true)
      expect((await ctx.tools.execute({ ...input(name), parent: Symbol() as ToolExecutionToken })).isError).toBe(true)
    }
    expect(gate).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('copies the template, exposes only explicit Native entries and refuses stale approvals', async () => {
    const { ctx, agent, templates, execute, input, draft, register, remove } = await mount()
    ctx.tools.initializeToolPlan(agent)
    templates.splice(0)
    expect((await ctx.systemPrompt.assemble({ scope: agent })).tools.map(t => t.name)).toEqual(['run_code', 'write'])
    expect((await ctx.tools.execute(input('read'))).isError).toBe(true)
    expect((await ctx.tools.execute({ ...input('read'), parent: Symbol() as ToolExecutionToken })).isError).toBe(true)
    expect((await ctx.tools.execute(input('write'))).isError).toBe(false)
    const scheduler = ctx.tools[TOOL_RUNTIME_SCHEDULER]
    const prepared = await scheduler.prepare(input('write'))
    const stale = draft('')
    remove()
    register('write')
    expect((await scheduler.dispatch(prepared.exec)).result.isError).toBe(true)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(() => ctx.tools.applyToolPlan(agent, stale)).toThrow(/conflict/)
    register('later')
    expect(ctx.tools.get('later', agent)).toBeUndefined()
  })

  it('previews without publishing, commits once and restores the selection from a fork', async () => {
    const { ctx, agent, scope, input, draft, dispose } = await mount()
    ctx.tools.initializeToolPlan(agent)
    const edit = draft('chat')
    expect(ctx.tools.toolPlan(agent, edit)).toMatchObject({ headerChanged: true, bytes: 0 })
    expect(ctx.tools.get('read', agent)).toBeDefined()
    const prepared = await ctx.tools[TOOL_RUNTIME_SCHEDULER].prepare(input('write'))
    const committed = ctx.tools.applyToolPlan(agent, edit)
    expect((await ctx.tools[TOOL_RUNTIME_SCHEDULER].dispatch(prepared.exec)).result.isError).toBe(true)
    expect(ctx.tools.applyToolPlan(agent, edit)).toEqual(committed)
    expect(() => ctx.tools.applyToolPlan(agent, { ...edit, changeId: 'another' })).toThrow(/conflict/)
    expect(agent.session.seq).toBe(2)
    const child = { session: ctx.sessions.fork(agent.session, undefined, SessionId('fork')) } as Agent
    const childScope = createScope(scope, child, { parent: agent })
    ctx.tools.initializeToolPlan(child)
    expect(ctx.tools.selection(child)?.template).toBe('chat')
    await childScope.dispose()
    dispose()
    expect(ctx.tools.get('write', agent)).toBeUndefined()
  })
})
