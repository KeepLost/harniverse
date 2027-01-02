/**
 * The `future` presentation through a real composition: a preset that
 * extends nothing, mounts fixture tools plus this row, and is joined by
 * agents the way the agent factory joins them — through the Loader, the
 * roster, and `agent/session-start`.
 */

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentPresets from '@deepseek-ai/dsh-agent-presets'
import { CallId } from '@deepseek-ai/dsh-llm'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcRunRequest, PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'
import { describe, expect, it } from 'vitest'
import * as presentation from '../src/index.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, 'fixtures', 'contribute.js')

/** A runtime that never runs anything: presentation never dispatches. */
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

/** A preset root whose `future` preset mounts `read`, `write`, and `later` plus this row in `future` mode. */
async function root(mode = 'future'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-presentation-future-'))
  await mkdir(join(dir, 'future'))
  const row = (tool: string): string => `- id: tool-${tool}\n  name: ${JSON.stringify(PLUGIN)}\n  config:\n    tool: ${tool}\n`
  await writeFile(join(dir, 'future', 'agent.cordis.yml'), [
    row('read'), row('write'), row('later'), row('context_compact'),
    `- id: tool-presentation\n  name: cordis:presentation\n  config:\n    mode: ${mode}\n`,
  ].join(''))
  await writeFile(join(dir, 'future', 'preset.yml'), 'name: Future\n')
  // A legacy preset beside it: the same rows without the presentation row.
  await mkdir(join(dir, 'plain'))
  await writeFile(join(dir, 'plain', 'agent.cordis.yml'), [row('read'), row('write'), row('later')].join(''))
  return dir
}

async function harness(dir: string, runtime = true): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(HERE + '/').href
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.builtins.presentation = presentation
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(SessionProjection)
  if (runtime) await ctx.plugin(StubRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresets, { default: 'future', roots: [{ path: dir, trust: 'user' }], includeUserRoot: false })
  return ctx
}

async function agentOn(ctx: Context, id: string, choices: Record<string, string> = {}, preset = 'future'): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SessionId(id),
    setup: async (agentCtx: Context) => {
      await ctx.agentPresets.mount(agentCtx, preset)
      if (Object.keys(choices).length > 0) await ctx.agentPresets.applyChoices(agentCtx, choices)
    },
  })
  return handle.agent
}

const names = (ctx: Context, agent?: Agent): string[] => ctx.tools.schemas(agent).map(schema => schema.name).sort()

async function call(ctx: Context, agent: Agent, name: string): Promise<string> {
  const result = await ctx.tools.execute({ signal: new AbortController().signal, callId: CallId('c'), name, arguments: {}, agent })
  const first = result.content[0]
  return `${result.isError ? 'error' : 'ok'}:${first?.type === 'text' ? first.text : ''}`
}

describe('the future presentation', () => {
  it('starts a session on the default plan, declares the plan as a choice, and projects the selection', async () => {
    const ctx = await harness(await root())

    const agent = await agentOn(ctx, 'sess-default')
    const choice = (await ctx.agentPresets.choices('future')).find(candidate => candidate.id === 'toolPlan')
    expect(choice?.default).toBe('development')
    // Development is the only shipped template; a session changes its own copy instead of picking another.
    expect(choice?.values.map(value => value.id)).toEqual(['development'])
    // `read` and `write` are resident members of the template; `later` is a
    // tool the template never named, so the session did not inherit it.
    expect(ctx.tools.selection(agent)).toMatchObject({ revision: 1, template: 'development' })
    expect(names(ctx, agent)).toEqual(['context_compact', 'read', RUN_CODE_NAME, 'write'])
    // The header reads the plan's identity from the log, so it stays right for a cold session too.
    expect(ctx.sessionProjections.snapshot(agent.session).values.toolPlan).toEqual({ template: 'development', revision: 1 })
    const { revision, catalog } = ctx.tools.toolPlan(agent)!
    ctx.tools.applyToolPlan(agent, { template: '', revision, catalog, changeId: 'c1', overrides: [{ id: 'later', mode: 'demand', native: false }] })
    expect(ctx.sessionProjections.snapshot(agent.session).values.toolPlan).toEqual({ template: 'development', revision: 2 })
    const members = ctx.tools.toolPlan(agent)!.members
    expect(members.filter(member => ['read', 'write', 'later'].includes(member.id)).map(member => [member.id, member.mode])).toEqual([
      ['read', 'resident'], ['write', 'resident'], ['later', 'demand'],
    ])
    // A registered tool the selection never named is listed as disabled, not hidden.
    expect(members).toHaveLength(ctx.tools.selection(agent)!.members.length)
    // Every other event leaves the projection alone.
    ctx.emit('session/event', agent.session, { seq: 99, time: 0, type: 'turn/start', data: { turn: 1 } })
    expect(ctx.sessionProjections.snapshot(agent.session).values.toolPlan).toEqual({ template: 'development', revision: 2 })
    const assembly = await ctx.systemPrompt.assemble({ scope: agent })
    expect(assembly.tools.map(tool => tool.name)).toEqual(['context_compact', RUN_CODE_NAME])
    expect(ctx.tools.entries(agent).map(entry => entry.definition.name)).not.toContain('context_compact')
    expect(await call(ctx, agent, 'context_compact')).toBe('ok:context_compact')
    expect(assembly.sections.find(section => section.name === 'tools:sdk')?.text).toContain('`tools.files.read(')
    expect(assembly.sections.find(section => section.name === 'tools:sdk')?.text).toContain('- tools.files')
    expect(assembly.contexts.find(context => context.name === 'tools:sdk-navigation')?.text).toBe('')
    expect(await call(ctx, agent, 'later')).toMatch(/^error:Error: unknown tool "later"/)
    // The plan reaches `read` through the SDK only: a direct call names the route.
    expect(await call(ctx, agent, 'read')).toMatch(/^error:.*inside a `run_code` program/)

    // The roster's creation choice reaches the registry through its apply hook.
    const chosen = await agentOn(ctx, 'sess-chosen', { toolPlan: 'development' })
    expect(ctx.tools.selection(chosen)).toMatchObject({ revision: 1, template: 'development' })
  })

  it('leaves a legacy preset beside it untouched and fails loud without a runtime', async () => {
    const dir = await root()
    const ctx = await harness(dir)
    await agentOn(ctx, 'sess-a')
    const plain = await agentOn(ctx, 'sess-legacy', {}, 'plain')
    expect(ctx.tools.selection(plain)).toBeUndefined()
    expect(JSON.stringify(names(ctx, plain))).toBe(JSON.stringify(['later', 'read', 'write']))
    expect(await call(ctx, plain, 'read')).toBe('ok:read')
    // A session that records no plan shows none, however many other events it holds.
    expect(ctx.sessionProjections.snapshot(plain.session).values.toolPlan).toBeUndefined()

    const bare = await harness(dir, false)
    // The templates are declared without a runtime, so the scope is planned
    // from the start; a template that enables tools then refuses the session.
    await expect(agentOn(bare, 'sess-bare')).rejects.toThrow(/restricted evaluation unit/)
    expect(bare.agents.get(SessionId('sess-bare'))).toBeUndefined()
    // The one shipped template enables tools, so it is offered as unavailable there.
    expect(JSON.stringify((await bare.agentPresets.choices('future')).find(candidate => candidate.id === 'toolPlan')?.values.map(value => [value.id, value.available])))
      .toBe(JSON.stringify([['development', false]]))
  })
})
