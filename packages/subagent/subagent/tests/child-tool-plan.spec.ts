import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcRunRequest, PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { applyChildComposition } from '../src/child-agent.ts'

class Runtime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fixture'
  override get supportsRestricted(): boolean { return true }
  resolve(request: PtcRunRequest) { return { ...request, cwd: '/test', timeoutMs: null } }
  async run(_request: PtcRunRequest): Promise<PtcRunResult> { return { output: [] } }
}

describe('a child composed under tool plan templates', () => {
  it('copies the parent\'s selection when it inherits the parent\'s composition, and only then', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(Runtime)
    const parent = { id: SessionId('parent'), session: ctx.sessions.create(SessionId('parent')) } as Agent
    let standing!: Context
    await ctx.plugin(Object.assign((inner: Context) => {
      standing = createScope(inner, parent).ctx
      standing.tools.presentPlans([{ id: 'chat', requiresRuntime: false }, { id: 'development', default: true, native: ['read'] }])
    }, { inject: ['tools', 'systemPrompt'] }))
    ctx.tools.initializeToolPlan(parent)
    const before = parent.session.seq

    const inherits = { id: SessionId('inherits'), session: ctx.sessions.create(SessionId('inherits')) } as Agent
    const scopeOfAgent = (agent: Agent, parentKey: object) => new Promise<ReturnType<typeof createScope>>((resolve) => {
      void ctx.plugin(Object.assign((inner: Context) => { resolve(createScope(inner, agent, { parent: parentKey })) }, { inject: ['tools', 'systemPrompt'] }))
    })
    const inheritsScope = await scopeOfAgent(inherits, parent)
    applyChildComposition(inheritsScope.ctx, parent, {})
    expect(ctx.tools.selection(inherits)?.template).toBe('development')
    expect(inherits.session.events.at(-1)).toMatchObject({ type: 'tools/plan', data: { changeId: 'inherit:development' } })

    // The parent's own plan is untouched by the copy.
    expect(parent.session.seq).toBe(before)

    const bare = { id: SessionId('bare'), session: ctx.sessions.create(SessionId('bare')) } as Agent
    const bareScope = await scopeOfAgent(bare, { id: SessionId('not-planned') })
    applyChildComposition(bareScope.ctx, bare, {})
    expect(ctx.tools.selection(bare)).toBeUndefined()
    await Promise.all([inheritsScope.dispose(), bareScope.dispose()])
  })
})
