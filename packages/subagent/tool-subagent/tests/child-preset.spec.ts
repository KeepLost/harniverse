/**
 * `childPreset`: every child the tool starts runs on the agent preset the
 * instance names. The roster below supplies that preset as an empty
 * composition, which is all the test needs to read the durable facts the real
 * continuation path writes: the child's profile and its descriptor.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-presets'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as tool from '../src/index.ts'
import { mountScriptedProvider } from './scripted-provider.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A directory the roster scans, holding one preset with an empty composition. */
function presetRoot(id: string): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-tool-subagent-child-preset-'))
  roots.push(root)
  mkdirSync(join(root, id))
  writeFileSync(join(root, id, 'agent.cordis.yml'), '[]\n')
  return root
}

/** Boot the real continuable stack, optionally behind a preset roster. */
async function stack(options: { roster?: boolean; provider?: 'spawn' | 'fork-like' } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const store = mkdtempSync(join(tmpdir(), 'dsh-tool-subagent-child-preset-store-'))
  roots.push(store)
  await ctx.plugin(JsonlSessionPersistence, { root: store })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  if (options.provider === 'fork-like') await mountScriptedProvider(ctx, { name: 'fork-like', inheritsParentContext: true })
  if (options.roster !== false) {
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    await ctx.plugin(AgentPresets, {
      default: 'standard',
      roots: [{ path: presetRoot('standard'), trust: 'system' }],
      includeUserRoot: false,
    })
  }
  const adapter = new MockAdapter([textResponse('worker answer')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' })
  // Every child settlement wakes its parent; keep the scripted corpus for the child.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (agent !== parent) return next()
    return { kind: 'reject' as const }
  })
  return { ctx, parent }
}

function delegate(ctx: Context, parent: Agent) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId('child-preset-call'),
    name: 'subagent',
    arguments: { description: 'worker task', prompt: 'do the work' },
    agent: parent,
  })
}

describe('dsh-tool-subagent childPreset', () => {
  it('starts every child on the configured preset', async () => {
    const { ctx, parent } = await stack()
    await ctx.plugin(tool, { provider: 'spawn', childPreset: 'standard' })

    const started = await delegate(ctx, parent)

    expect(started.isError).toBe(false)
    const receipt = started.isError ? undefined : started.value
    expect(receipt).toMatchObject({ mode: 'async' })
    if (typeof receipt !== 'object' || receipt === null || Array.isArray(receipt)) {
      throw new Error('expected an async invocation receipt')
    }
    const childId = receipt.sessionId
    if (typeof childId !== 'string') throw new Error('expected a durable child session id')
    await vi.waitFor(() => {
      expect(ctx.agents.get(SessionId(childId))).toBeUndefined()
    }, { timeout: 5_000 })
    const child = await ctx.sessionPersistence.load(SessionId(childId))
    expect(child.meta.agentProfile).toBe('standard')
    expect(child.events.find(event => event.type === 'subagent/descriptor')?.data).toMatchObject({ preset: 'standard' })
  })

  it('adds no parameter to the model-facing schema', async () => {
    const { ctx } = await stack()
    await ctx.plugin(tool, { provider: 'spawn', childPreset: 'standard' })

    const schema = ctx.tools.schemas().find(candidate => candidate.name === 'subagent')
    // The profile-capable spawn provider advertises the direct delegation
    // parameters; the preset itself adds none.
    expect(Object.keys((schema?.parameters as { properties: Record<string, unknown> }).properties).sort()).toEqual([
      'description', 'max_depth', 'max_tokens', 'mcp_server_ids', 'mode', 'prompt',
      'sandbox_mode', 'skills', 'supervision_mode', 'tools', 'workspace_cwd',
    ])
  })

  it('refuses childPreset beside the deprecated one-shot lifecycle at load', async () => {
    const { ctx } = await stack()

    await expect(ctx.plugin(tool, { provider: 'spawn', childPreset: 'standard', backgroundMode: 'one-shot' }))
      .rejects.toThrow('tool-subagent: `childPreset` requires the continuable lifecycle; remove `backgroundMode: \'one-shot\'`')
  })

  it('refuses childPreset when the host composes no preset roster', async () => {
    const { ctx } = await stack({ roster: false })

    await expect(ctx.plugin(tool, { provider: 'spawn', childPreset: 'standard' }))
      .rejects.toThrow('tool-subagent: `childPreset` requires the agent-presets roster, which this host does not compose')
  })

  it('refuses childPreset on a provider whose children inherit the parent\'s context', async () => {
    const { ctx } = await stack({ provider: 'fork-like' })

    await expect(ctx.plugin(tool, { provider: 'fork-like', childPreset: 'standard' }))
      .rejects.toThrow('tool-subagent: provider "fork-like" seeds children with the parent\'s history and cannot run them on childPreset "standard"')
  })
})
