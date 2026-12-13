/**
 * The default profile grant of a parent configured with `childPreset`: the
 * child preset's composition, not the parent's own.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentPresets from '@deepseek-ai/dsh-agent-presets'
import type { PresetRoot } from '@deepseek-ai/dsh-agent-presets'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as tool from '../src/index.ts'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../subagent/tests/fixtures')
const SHIPPED: readonly PresetRoot[] = [{ path: join(FIXTURES, 'presets'), trust: 'system' }]

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

/** Boot the profile tools with the fixture preset roster and the named child preset. */
async function setup(childPreset: string | undefined) {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(FIXTURES).href + '/'
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await ctx.plugin(AgentPresets, { default: 'coordinator', roots: [...SHIPPED], includeUserRoot: false })
  await ctx.plugin(tool, {
    provider: 'mock',
    enableChildProfileDefine: true,
    enableChildProfileList: true,
    ...childPreset === undefined ? {} : { childPreset },
  })
  const parent = {
    id: SessionId('coordinator-parent'),
    options: { provider: 'mock', model: 'mock' },
    session: { header: { version: 0, id: SessionId('coordinator-parent'), createdAt: 1 } },
  } as unknown as Agent
  return { ctx, parent }
}

function grantTools(result: { content: { type: string; text?: string }[] }): string[] {
  return (JSON.parse(text(result)) as { grant: { tools: string[] } }).grant.tools
}

let calls = 0
function callTool(ctx: Context, name: string, args: unknown, agent: Agent) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`grant-${++calls}`),
    name,
    arguments: args,
    agent,
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

describe('the default profile grant under a child preset', () => {
  it('grants what the child preset offers, so a profile may name tools the parent lacks', async () => {
    const { ctx, parent } = await setup('worker')

    const listed = await callTool(ctx, 'subagent_profile_list', {}, parent)

    expect(listed.isError, text(listed)).toBe(false)
    // The parent itself never sees the child preset's tool; the grant does.
    expect(ctx.tools.schemas(parent).map(schema => schema.name)).not.toContain('worker_only')
    expect(grantTools(listed)).toContain('worker_only')
    const defined = await callTool(ctx, 'subagent_profile_define', {
      subagent_profile_id: 'builder', harness_id: 'mock', tools: ['worker_only'],
    }, parent)
    expect(defined.isError, text(defined)).toBe(false)
  })

  it('still grants what the parent sees when no child preset is configured', async () => {
    const { ctx, parent } = await setup(undefined)

    const listed = await callTool(ctx, 'subagent_profile_list', {}, parent)

    expect(listed.isError, text(listed)).toBe(false)
    // A bare parent sees only the globally registered profile tools.
    expect(grantTools(listed)).toEqual(['subagent_profile_define', 'subagent_profile_list'])
  })
})
