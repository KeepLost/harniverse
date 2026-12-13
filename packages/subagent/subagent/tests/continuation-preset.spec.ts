/**
 * A delegation may name the agent preset its child runs on. The continuation
 * manager composes continuable children itself, so the named preset is ensured
 * before the child's synchronous creation window and joined inside it. These
 * assert the model-visible result — the schemas in the child's own request —
 * and the durable facts a cold resume reconstructs it from.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-presets'
import type { PresetRoot } from '@deepseek-ai/dsh-agent-presets'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import SubagentRuntime, { applyChildComposition, resolveChildProfile } from '../src/index.ts'
import type { ChildProfileGrant, ResolvedChildProfile } from '../src/index.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const SHIPPED: readonly PresetRoot[] = [{ path: join(FIXTURES, 'presets'), trust: 'system' }]
const PLUGIN = join(FIXTURES, 'plugins', 'preset-tool.js')

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/**
 * Boot the continuable stack on a host whose only model-facing rows are the
 * two fixture presets, and create the coordinator on `coordinator`.
 * @param script - responses for the child turns; a parked parent spends none.
 * @param options - `roster: false` leaves the preset roster out; `park: false`
 *   lets the parent run its own turns.
 * @returns the context, the parent agent, and the recording adapter.
 */
interface SetupOptions {
  roster?: boolean
  park?: boolean
  presetRoots?: readonly PresetRoot[]
}

async function setup(script: ReturnType<typeof textResponse>[], options: SetupOptions = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(FIXTURES).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await mountAgentLoopTestDependencies(ctx)
  const store = mkdtempSync(join(tmpdir(), 'dsh-subagent-preset-'))
  roots.push(store)
  await ctx.plugin(JsonlSessionPersistence, { root: store })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  const roster = options.roster !== false
  if (roster) {
    await ctx.plugin(AgentPresets, { default: 'coordinator', roots: [...options.presetRoots ?? SHIPPED], includeUserRoot: false })
  }
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const parentHandle = await ctx.agents.create({
    sessionId: SessionId('parent'),
    agentOptions: { provider: 'mock', model: 'mock' },
    ...roster ? { setup: async (agentCtx: Context) => void await ctx.agentPresets.mount(agentCtx, 'coordinator') } : {},
  })
  const parent = parentHandle.agent
  if (options.park !== false) {
    // Every child settlement wakes its parent; keep the scripted corpus for the children.
    ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
      if (subject !== parent) return next()
      return { kind: 'reject' as const }
    })
  }
  return { ctx, parent, adapter }
}

/** One continuable start: the fixture child task plus whatever the test adds to the request. */
function startSpec(
  parent: Agent,
  request: { preset?: string; childProfile?: ResolvedChildProfile } = {},
  provider = 'spawn',
) {
  return {
    provider,
    label: 'child task',
    request: { prompt: [{ type: 'text' as const, text: 'child task' }], parent, ...request },
    signal: new AbortController().signal,
  }
}

/** Wait until a child's Activation is gone, i.e. its handle finished disposal. */
async function waitNoActivation(ctx: Context, childId: SessionId): Promise<void> {
  await vi.waitFor(() => {
    expect(ctx.agents.get(childId)).toBeUndefined()
  }, { timeout: 5_000 })
}

/** The preset each published agent runs on, read at the moment of its publication. */
function composedProfiles(ctx: Context): Map<SessionId, string | undefined> {
  const composed = new Map<SessionId, string | undefined>()
  ctx.on('agent/created', ({ agent }) => { composed.set(agent.id, ctx.agentPresets.composedPreset(agent.ctx)) })
  return composed
}

describe('a continuable child whose delegation names a preset', () => {
  it('runs on that preset rather than on its parent\'s', async () => {
    const { ctx, parent, adapter } = await setup([textResponse('worker done')])
    const composed = composedProfiles(ctx)

    const started = await ctx.subagents.startContinuable(startSpec(parent, { preset: 'worker' }))
    expect((await started.result).stopReason).toBe('completed')

    expect(adapter.requests.at(-1)?.tools?.map(tool => tool.name)).toEqual(['worker_only'])
    expect(composed.get(started.childId)).toBe('worker')
    expect((await ctx.sessionPersistence.load(started.childId)).meta.agentProfile).toBe('worker')
    await waitNoActivation(ctx, started.childId)
  })

  it('keeps joining its parent\'s composition when the delegation names none', async () => {
    const { ctx, parent, adapter } = await setup([textResponse('coordinator child done')])
    const composed = composedProfiles(ctx)

    const started = await ctx.subagents.startContinuable(startSpec(parent))
    expect((await started.result).stopReason).toBe('completed')

    expect(adapter.requests.at(-1)?.tools?.map(tool => tool.name)).toEqual(['coordinator_only'])
    expect(composed.get(started.childId)).toBe('coordinator')
    await waitNoActivation(ctx, started.childId)
  })

  it('records the preset in the durable descriptor and cold-resumes on it', async () => {
    const { ctx, parent, adapter } = await setup([textResponse('worker done'), textResponse('worker again')])
    const started = await ctx.subagents.startContinuable(startSpec(parent, { preset: 'worker' }))
    await started.result
    await waitNoActivation(ctx, started.childId)
    const stored = await ctx.sessionPersistence.inspect(started.childId)
    expect(stored.events.find(event => event.type === 'subagent/descriptor')?.data).toMatchObject({
      mode: 'continuable', preset: 'worker',
    })

    await ctx.subagents.followup(parent, started.childId, [{ type: 'text', text: 'once more' }], {
      source: { kind: 'user' },
      signal: new AbortController().signal,
    })

    expect(adapter.requests.at(-1)?.tools?.map(tool => tool.name)).toEqual(['worker_only'])
    await waitNoActivation(ctx, started.childId)
  })

  it('cannot resume once the roster no longer supplies its preset', async () => {
    const presetRoot = mkdtempSync(join(tmpdir(), 'dsh-subagent-presets-'))
    roots.push(presetRoot)
    for (const [id, tool] of [['coordinator', 'coordinator_only'], ['worker', 'worker_only']] as const) {
      mkdirSync(join(presetRoot, id))
      writeFileSync(join(presetRoot, id, 'agent.cordis.yml'),
        `- id: only\n  name: ${JSON.stringify(PLUGIN)}\n  config:\n    tool: ${tool}\n`)
    }
    const { ctx, parent } = await setup([textResponse('worker done')], { presetRoots: [{ path: presetRoot, trust: 'system' }] })
    const started = await ctx.subagents.startContinuable(startSpec(parent, { preset: 'worker' }))
    await started.result
    await waitNoActivation(ctx, started.childId)
    rmSync(join(presetRoot, 'worker'), { recursive: true, force: true })

    await expect(ctx.subagents.followup(parent, started.childId, [{ type: 'text', text: 'once more' }], {
      source: { kind: 'user' },
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'PRESET_UNAVAILABLE' })
    expect(ctx.agents.get(started.childId)).toBeUndefined()
  })

  it('refuses a preset the roster does not supply, before any child exists', async () => {
    const { ctx, parent, adapter } = await setup([])

    const started = ctx.subagents.startContinuable(startSpec(parent, { preset: 'reviewer' }))

    await expect(started).rejects.toMatchObject({ code: 'PRESET_UNAVAILABLE' })
    await expect(started).rejects.toThrow(/available: coordinator, worker/)

    expect(ctx.agents.list().map(agent => agent.id)).toEqual([SessionId('parent')])
    expect(adapter.requests).toEqual([])
  })

  it('refuses a preset when the host composes no roster at all', async () => {
    const { ctx, parent, adapter } = await setup([], { roster: false })

    await expect(ctx.subagents.startContinuable(startSpec(parent, { preset: 'worker' })))
      .rejects.toMatchObject({ code: 'PRESET_UNAVAILABLE' })

    expect(adapter.requests).toEqual([])
  })

  it('narrows the named preset with the Child Profile instead of refusing the pair', async () => {
    const { ctx, parent, adapter } = await setup([textResponse('reviewer done')])
    const composed = composedProfiles(ctx)
    const grant: ChildProfileGrant = {
      harnessIds: ['spawn'], modelRouteIds: ['parent:mock:mock'], tools: ['worker_only'], skills: [], mcpServerIds: [], childProfileIds: [],
      workspaceRoot: process.cwd(), parentWorkspaceCwd: process.cwd(),
    }
    const childProfile = resolveChildProfile(
      { profileId: 'reviewer', harnessId: 'spawn', modelRouteId: 'parent:mock:mock', tools: [] }, grant, 1,
    )

    const started = await ctx.subagents.startContinuable(startSpec(parent, { preset: 'worker', childProfile }))
    expect((await started.result).stopReason).toBe('completed')

    // The child runs on the preset and sees only what the profile grants of it.
    expect(composed.get(started.childId)).toBe('worker')
    expect(adapter.requests.at(-1)?.tools ?? []).toEqual([])
    const stored = await ctx.sessionPersistence.inspect(started.childId)
    expect(stored.events.find(event => event.type === 'subagent/descriptor')?.data).toMatchObject({
      mode: 'continuable', preset: 'worker',
    })
    await waitNoActivation(ctx, started.childId)
  })

  it('refuses a preset for a child seeded with its parent\'s history', async () => {
    const { ctx, parent, adapter } = await setup([textResponse('parent done')], { park: false })
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'parent turn' }], source: { kind: 'user' } }))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    await parent.whenIdle()

    await expect(ctx.subagents.startContinuable(startSpec(parent, { preset: 'worker' }, 'fork')))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })

    expect(ctx.agents.list().map(agent => agent.id)).toEqual([SessionId('parent')])
  })

  it('refuses to join a named preset once the roster that resolved it is gone', async () => {
    const { ctx, parent } = await setup([], { roster: false })

    await expect(ctx.agents.create({
      sessionId: SessionId('orphan-child'),
      setup: (childCtx: Context) => { applyChildComposition(childCtx, parent, { standing: {} }) },
    })).rejects.toThrow('subagent: the delegation named a preset, which the agent-presets roster resolved; that roster is no longer composed')
    expect(ctx.agents.get(SessionId('orphan-child'))).toBeUndefined()
  })

  it('refuses a preset on the deprecated one-shot start', async () => {
    const { ctx, parent, adapter } = await setup([])

    await expect(ctx.subagents.start('spawn', {
      prompt: [{ type: 'text', text: 'child task' }], parent, preset: 'worker', signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })

    expect(adapter.requests).toEqual([])
  })
})
