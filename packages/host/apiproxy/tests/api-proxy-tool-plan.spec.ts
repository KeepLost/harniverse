/** The tool plan RPCs carry the registry's view and refusals for one attached session. */

import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { PLAN_TEMPLATES } from '@deepseek-ai/dsh-agent-tool-presentation/plans'
import { defineTool, ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { ToolPlanDraft } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcRunRequest, PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { RpcId, type RpcRequest } from '../src/api/rpc.ts'
import { createApiProxy } from '../src/api-proxy.ts'
import { describe, expect, it } from 'vitest'

/** A runtime that never runs anything: these RPCs only read and record plans. */
class StubRuntime extends PtcRuntime {
  override resolve(request: PtcRunRequest) {
    return { ...request, cwd: '/fake', timeoutMs: null }
  }
  readonly language = 'typescript'
  readonly isolation = 'stub'
  override get supportsRestricted(): boolean { return true }
  run(_request: PtcRunRequest): Promise<PtcRunResult> {
    return Promise.resolve({ output: [] })
  }
}

let nextRpc = 0
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`plan-${String(nextRpc++)}`), payload }
}

async function harness(withTools = true) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-plan-')))
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  const agents: Record<string, Agent> = {}
  ctx.agents.setFactory({
    async createAgent(_ownerCtx, options) {
      const session = ctx.sessions.create(options.sessionId, options.meta === undefined ? {} : { meta: options.meta })
      const agent = { id: session.id, session, status: 'idle' } as unknown as Agent
      ;(agent as { ctx?: Context }).ctx = ctx.extend({ agent })
      await options.setup?.(agent.ctx)
      agents[String(session.id)] = agent
      ctx.agents.register(agent)
      return { agent, dispose: () => Promise.resolve() }
    },
    resume: () => Promise.reject(new Error('no persisted sessions in this harness')),
  })
  if (withTools) {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(StubRuntime)
    ctx.tools.register(defineTool({
      name: 'read', description: 'read', parameters: {}, output: { schema: { type: 'string' }, render: () => [] }, execute: async () => 'ok',
    }))
    ctx.tools.register({
      ...defineTool({
        name: 'spare', description: 'spare', parameters: {}, output: { schema: { type: 'string' }, render: () => [] }, execute: async () => 'ok',
      }),
      providerId: 'tool-spare',
    })
  }
  const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }), cwd })
  const plan = async (id: string, template?: string): Promise<Agent> => {
    const handle = await ctx.agents.create({
      sessionId: SessionId(id),
      // A preset's row declares the plans from a scope with the registry in its
      // dependency API; the fixture row stands in for that row.
      setup: async (agentCtx: Context) => {
        if (template === undefined) return
        const holder = ctx.plugin({ name: 'plan-row', inject: ['tools'], apply: () => {} })
        const scope = createScope(holder.ctx, agentCtx.agent!).ctx
        scope.tools.presentPlans(PLAN_TEMPLATES)
        scope.tools.initializeToolPlan(agentCtx.agent!, template)
      },
    })
    return handle.agent
  }
  const draft = (agent: Agent, overrides: ToolPlanDraft['overrides'], template = ''): ToolPlanDraft => {
    const view = ctx.tools.toolPlan(agent)!
    return { template, revision: view.revision, catalog: view.catalog, changeId: `c${view.revision}-${overrides.length}-${template}`, overrides }
  }
  return { api, ctx, agents, plan, draft }
}

describe('tools.plan', () => {
  it('answers the committed plan with every registered tool, and null for a session without one', async () => {
    const { api, plan } = await harness()
    const planned = await plan('planned', 'development')
    const bare = await plan('bare')
    const response = await api.tools.plan(request({ sessionId: planned.session.id }))
    expect(response.result).toMatchObject({
      ok: true,
      value: {
        sessionId: planned.session.id,
        plan: {
          revision: 1, template: 'development', templates: ['development'],
          headerChanged: false, running: false,
        },
      },
    })
    if (!response.result.ok) throw new Error('unreachable')
    const members = response.result.value.plan?.members ?? []
    expect(members.find(member => member.id === 'read')).toMatchObject({ mode: 'resident', available: true, external: false })
    expect(members.find(member => member.id === 'spare')).toMatchObject({ mode: 'disabled', available: true })
    expect((await api.tools.plan(request({ sessionId: bare.session.id }))).result).toEqual({
      ok: true, value: { sessionId: bare.session.id, plan: null },
    })
  })

  it('previews a draft one revision ahead without recording it, and refuses a draft naming no template', async () => {
    const { api, plan, draft, ctx } = await harness()
    const agent = await plan('preview', 'development')
    // `read` is the harness's only tool: disabling it drops the transport from the request header.
    const proposed = draft(agent, [{ id: 'read', mode: 'disabled', native: false }])
    const response = await api.tools.plan(request({ sessionId: agent.session.id, draft: proposed }))
    expect(response.result).toMatchObject({ ok: true, value: { plan: { revision: 2, template: 'development', headerChanged: true } } })
    expect(ctx.tools.selection(agent)).toMatchObject({ revision: 1, template: 'development' })
    const unknown = await api.tools.plan(request({ sessionId: agent.session.id, draft: { ...proposed, template: 'nowhere' } }))
    expect(unknown.result.ok).toBe(false)
    expect(unknown.result).toMatchObject({ ok: false, error: { code: 'tools-plan-invalid' } })
    if (unknown.result.ok) throw new Error('unreachable')
    expect(unknown.result.error.message).toContain('no tool plan template "nowhere"')
  })

  it('names a session it holds no agent for, and a deployment without a tool registry', async () => {
    const { api } = await harness()
    expect((await api.tools.plan(request({ sessionId: SessionId('elsewhere') }))).result).toMatchObject({
      ok: false, error: { code: 'session-not-found', details: { sessionId: 'elsewhere' } },
    })
    const bare = await harness(false)
    expect((await bare.api.tools.plan(request({ sessionId: SessionId('any') }))).result).toMatchObject({
      ok: false, error: { code: 'tools-unavailable' },
    })
  })
})

describe('tools.applyPlan', () => {
  it('commits a previewed draft, answers a stale one as a conflict, and returns the committed state for a retry', async () => {
    const { api, plan, draft, ctx } = await harness()
    const agent = await plan('commit', 'development')
    const first = draft(agent, [{ id: 'spare', mode: 'resident', native: true }])
    const committed = await api.tools.applyPlan(request({ sessionId: agent.session.id, draft: first }))
    expect(committed.result).toMatchObject({ ok: true, value: { plan: { revision: 2, template: 'development' } } })
    if (!committed.result.ok) throw new Error('unreachable')
    expect(committed.result.value.plan.members.find(member => member.id === 'spare')).toMatchObject({ mode: 'resident', native: true })
    expect(ctx.tools.selection(agent)).toMatchObject({ revision: 2 })
    const retry = await api.tools.applyPlan(request({ sessionId: agent.session.id, draft: first }))
    expect(retry.result.ok && retry.result.value).toEqual(committed.result.value)
    const stale = await api.tools.applyPlan(request({ sessionId: agent.session.id, draft: { ...first, changeId: 'stale' } }))
    expect(stale.result).toMatchObject({ ok: false, error: { code: 'tools-plan-conflict' } })
    if (stale.result.ok) throw new Error('unreachable')
    expect(stale.result.error.message).toContain('conflicts: revision 1 was previewed, 2 is committed')
    expect(ctx.tools.selection(agent)?.revision).toBe(2)
    expect(agent.session.events.filter(event => event.type === 'tools/plan')).toHaveLength(2)
  })

  it('refuses a draft for a session without a plan as invalid', async () => {
    const { api, plan } = await harness()
    const bare = await plan('bare')
    const response = await api.tools.applyPlan(request({
      sessionId: bare.session.id, draft: { template: '', revision: 1, catalog: '', changeId: 'c', overrides: [] },
    }))
    expect(response.result).toMatchObject({ ok: false, error: { code: 'tools-plan-invalid' } })
    if (response.result.ok) throw new Error('unreachable')
    expect(response.result.error.message).toContain('runs without a tool plan')
  })
})
