/**
 * Direct delegation parameters on the `subagent` tool: the schema a
 * profile-capable provider advertises, the per-call Profile the tool resolves
 * from them, and the admission the service enforces against the parent's
 * standing sandbox policy.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { ResolvedChildProfile, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as mock from './scripted-provider.ts'
import * as tool from '../src/index.ts'

const testToolSignal = new AbortController().signal
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `dsh-delegation-params-${label}-`))
  roots.push(root)
  return root
}

async function setup(
  over: {
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
    provider?: Partial<mock.Config>
    tool?: Partial<tool.Config>
    skills?: boolean
  } = {},
) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(SubagentRuntime)
  if (over.skills === true) await ctx.plugin(SkillRegistry)
  if (over.sandboxMode !== undefined) await ctx.plugin(SandboxPolicyService, { mode: over.sandboxMode })
  const started: SubagentStartRequest[] = []
  await mock.mountScriptedProvider(ctx, {
    name: 'mock',
    ...over.provider,
    onStart: (request) => { started.push(request) },
  })
  // The legacy one-shot route hands the resolved Profile straight to the
  // scripted provider, where the test reads it.
  await ctx.plugin(tool, { provider: 'mock', backgroundMode: 'one-shot', ...over.tool })
  return { ctx, started }
}

function parent(ctx: Context, cwd: string, id = 'parent'): Agent {
  return {
    id: SessionId(id),
    options: { provider: 'mock', model: 'parent-model' },
    // A real Session: the sandbox policy reads the session's own mode events.
    session: Session.create(SessionId(id), [], { version: 0, id: SessionId(id), createdAt: 1, cwd }),
    ctx,
  } as unknown as Agent
}

let callCounter = 0
function callSubagent(ctx: Context, agent: Agent, args: Record<string, unknown>) {
  return ctx.tools.execute({
    signal: testToolSignal,
    callId: CallId(`delegation-${++callCounter}`),
    name: 'subagent',
    arguments: args,
    agent,
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

function schemaProperties(ctx: Context): Record<string, unknown> {
  return (ctx.tools.get('subagent')!.parameters as { properties: Record<string, unknown> }).properties
}

describe('subagent delegation parameters', () => {
  it('advertise every Profile-suited field beside the prompt for a profile-capable provider, and nothing extra otherwise', async () => {
    const capable = await setup()
    expect(Object.keys(schemaProperties(capable.ctx)).sort()).toEqual([
      'description', 'max_depth', 'max_tokens', 'mcp_server_ids', 'mode', 'prompt',
      'sandbox_mode', 'skills', 'supervision_mode', 'tools', 'workspace_cwd',
    ])
    const plain = await setup({ provider: { supportsChildProfile: false } })
    expect(Object.keys(schemaProperties(plain.ctx)).sort()).toEqual(['description', 'mode', 'prompt'])
  })

  it('resolve a per-call Profile from direct parameters and hand it to the provider', async () => {
    const root = tempRoot('adhoc')
    mkdirSync(join(root, 'sub'))
    const { ctx, started } = await setup()
    const result = await callSubagent(ctx, parent(ctx, root), {
      description: 'd', prompt: 'p', workspace_cwd: 'sub', sandbox_mode: 'read-only', max_tokens: 999,
    })
    expect(result.isError, text(result)).toBe(false)
    expect(started).toHaveLength(1)
    expect(started[0]!.childProfile).toMatchObject({
      profileId: 'adhoc', harnessId: 'mock', modelRouteId: 'parent:mock:parent-model',
      workspaceCwd: join(root, 'sub'), sandboxMode: 'read-only', maxTokens: 999,
    })
    expect((started[0]!.childProfile as ResolvedChildProfile).maxDepth).toBe(3)
    expect(started[0]!.maxDepth).toBe(3)
    expect(started[0]!.agentOptions).toMatchObject({ provider: 'mock', model: 'parent-model' })
  })

  it('leave the request Profile-free when the call passed neither a Profile nor a parameter', async () => {
    const { ctx, started } = await setup()
    const result = await callSubagent(ctx, parent(ctx, tempRoot('plain')), { description: 'd', prompt: 'p' })
    expect(result.isError, text(result)).toBe(false)
    expect(started[0]!.childProfile).toBeUndefined()
  })

  it('take each field from the call over the named Profile', async () => {
    const root = tempRoot('named')
    const { ctx, started } = await setup({ tool: { enableChildProfileDefine: true } })
    const agent = parent(ctx, root)
    const defined = await ctx.tools.execute({
      signal: testToolSignal, callId: CallId('define-reviewer'), name: 'subagent_profile_define', agent,
      arguments: { subagent_profile_id: 'reviewer', tools: ['subagent'], max_tokens: 100, supervision_mode: 'unsupervised' },
    })
    expect(defined.isError, text(defined)).toBe(false)
    const result = await callSubagent(ctx, agent, {
      description: 'd', prompt: 'p', subagent_profile_id: 'reviewer', max_tokens: 50, sandbox_mode: 'read-only',
      tools: ['subagent'], skills: [], mcp_server_ids: [], supervision_mode: 'supervised', max_depth: 2,
    })
    expect(result.isError, text(result)).toBe(false)
    const profile = started[0]!.childProfile as ResolvedChildProfile
    expect(profile).toMatchObject({
      profileId: 'reviewer', revision: 1, tools: ['subagent'], maxTokens: 50, maxDepth: 2,
      supervisionMode: 'supervised', sandboxMode: 'read-only', workspaceCwd: root, skills: [], mcpServerIds: [],
    })
  })

  it('admit the resolved delegation against the parent\'s standing sandbox policy', async () => {
    const root = tempRoot('admission')
    const readOnly = await setup({ sandboxMode: 'read-only' })
    const denied = await callSubagent(readOnly.ctx, parent(readOnly.ctx, root), {
      description: 'd', prompt: 'p', sandbox_mode: 'workspace-write',
    })
    expect(denied.isError).toBe(true)
    expect(text(denied)).toContain('a read-only parent may only delegate read-only children')
    expect(readOnly.started).toHaveLength(0)
    // An omitted mode inherits the read-only parent's, so any directory admits.
    const inherited = await callSubagent(readOnly.ctx, parent(readOnly.ctx, root), {
      description: 'd', prompt: 'p', workspace_cwd: tmpdir(),
    })
    expect(inherited.isError, text(inherited)).toBe(false)
    expect(readOnly.started[0]!.childProfile).toMatchObject({ workspaceCwd: tmpdir() })

    const writer = await setup({ sandboxMode: 'workspace-write' })
    const outside = await callSubagent(writer.ctx, parent(writer.ctx, root), { description: 'd', prompt: 'p', workspace_cwd: tmpdir() })
    expect(outside.isError).toBe(true)
    expect(text(outside)).toContain('a workspace-write child must work inside the parent workspace')
    expect(writer.started).toHaveLength(0)

    const full = await setup({ sandboxMode: 'danger-full-access' })
    const anywhere = await callSubagent(full.ctx, parent(full.ctx, root), {
      description: 'd', prompt: 'p', workspace_cwd: tmpdir(), sandbox_mode: 'workspace-write',
    })
    expect(anywhere.isError, text(anywhere)).toBe(false)
    expect(full.started[0]!.childProfile).toMatchObject({ workspaceCwd: tmpdir(), sandboxMode: 'workspace-write' })
  })

  it('mirror the parent\'s Skills and MCP servers in the default grant, so an omitted field inherits them', async () => {
    const { ctx } = await setup({ skills: true })
    for (const name of ['mcp__docs__search', 'mcp__bare', 'read']) {
      ctx.tools.register(defineTool({
        name, description: 'fixture', parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: false, properties: {} },
          render: () => [{ type: 'text', text: name }],
        },
        execute: async () => ({}),
      }))
    }
    ctx.skills.register({ name: 'review', description: 'Review', source: 'runtime', content: 'body' })
    const agent = parent(ctx, tempRoot('grant'))
    const result = await callSubagent(ctx, agent, { description: 'd', prompt: 'p', workspace_cwd: '.' })
    expect(result.isError, text(result)).toBe(false)
    expect(ctx.subagents.getChildProfileGrant(agent)).toMatchObject({ skills: ['review'], mcpServerIds: ['docs', 'bare'] })
    // A parent the Host never bound a grant for cannot resolve a delegation.
    expect(() => ctx.subagents.resolveChildDelegation(parent(ctx, tempRoot('nogrant'), 'stranger'), undefined, {}))
      .toThrow('no child profile grant is bound')
  })

  it('refuse a working directory that does not exist', async () => {
    const root = tempRoot('missing')
    const { ctx, started } = await setup()
    const result = await callSubagent(ctx, parent(ctx, root), { description: 'd', prompt: 'p', workspace_cwd: 'nowhere' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('is not an accessible directory')
    expect(started).toHaveLength(0)
  })

  it('reject a parameter outside the vocabulary before execution', async () => {
    const { ctx } = await setup()
    const result = await callSubagent(ctx, parent(ctx, tempRoot('invalid')), {
      description: 'd', prompt: 'p', sandbox_mode: 'yolo',
    })
    expect(result.isError).toBe(true)
    expect(result.error?.info?.code).toBe('INVALID_ARGS')
  })
})
