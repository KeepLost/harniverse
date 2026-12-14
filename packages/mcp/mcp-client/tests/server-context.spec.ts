import { Context } from '@deepseek-ai/cordis'
import { CallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import McpResources from '@deepseek-ai/dsh-mcp-resources'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import SystemPrompt, { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { exposeScopedServer } from '../src/exposure.ts'
import type { ScopedServerInventory } from '../src/exposure.ts'
import { registerServerContext } from '../src/server-context.ts'

const SNAPSHOT_SOURCE = '@deepseek-ai/dsh-context-snapshot'

it('publishes unrestricted literal instructions and resources until the owner unloads', async () => {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(McpResources)
  const fiber = ctx.plugin((inner) => {
    registerServerContext(inner, 'docs', 'default-owner', {
      instructions: () => 'Literal {{server instruction}}',
      resources: { request: async () => ({ resources: [{ uri: 'docs://guide', name: 'Guide' }] }) },
    })
  })
  try {
    await fiber
    expect(renderPrompt(await ctx.systemPrompt.assemble())).not.toContain('Literal {{server instruction}}')
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble())).toContain('Literal {{server instruction}}')
    const request = {
      name: 'list_mcp_resources', arguments: { server: 'docs' },
      callId: CallId('default-visibility'), signal: new AbortController().signal,
    }
    const result = await ctx.tools.execute(request)
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.content)).toContain('docs://guide')
    await fiber.dispose()
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble())).not.toContain('Literal {{server instruction}}')
    expect((await ctx.tools.execute(request)).isError).toBe(true)
  } finally {
    await ctx.fiber.dispose()
  }
})

/** Minimal always-connected inventory carrying literal instructions. */
function inventory(instructions: string): ScopedServerInventory {
  return {
    toolNames: () => [],
    connected: () => true,
    resourceUris: () => [],
    resourceTemplates: () => [],
    instructions: () => instructions,
    resources: { request: async () => ({}) },
  }
}

it('keeps one instruction context per server under a shared reservation owner', async () => {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(McpResources)
  const docs = ctx.plugin(inner => exposeScopedServer(inner, 'docs', 'shared-owner', inventory('Docs instructions.')))
  const notes = ctx.plugin(inner => exposeScopedServer(inner, 'notes', 'shared-owner', inventory('Notes instructions.')))
  try {
    await Promise.all([docs, notes])
    const prompt = renderContextSnapshot(await ctx.systemPrompt.assemble())
    expect(prompt).toContain('Docs instructions.')
    expect(prompt).toContain('Notes instructions.')
    await notes.dispose()
    const afterDispose = renderContextSnapshot(await ctx.systemPrompt.assemble())
    expect(afterDispose).toContain('Docs instructions.')
    expect(afterDispose).not.toContain('Notes instructions.')
  } finally {
    await ctx.fiber.dispose()
  }
})

/** Wait for the agent's next transition to idle after a waking send. */
function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

function send(agent: Agent, text: string): Promise<void> {
  const idle = waitForIdle(agent.ctx, agent)
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  return idle
}

/** Runtime-context snapshot messages of one session, in log order. */
function snapshots(agent: Agent): SessionEvent<'user/message'>[] {
  return agent.session.events.flatMap(event => event.type === 'user/message'
    && event.data.source.kind === 'plugin'
    && event.data.source.plugin === SNAPSHOT_SOURCE
    ? [event]
    : [])
}

function textOf(event: SessionEvent<'user/message'>): string {
  return event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

it('publishes instructions that arrive mid-session as the next step\'s runtime-context update', async () => {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(McpResources)
  let instructions = ''
  await ctx.plugin((inner) => {
    registerServerContext(inner, 'docs', 'owner', {
      instructions: () => instructions,
      resources: { request: async () => ({}) },
    })
  })
  const adapter = new MockAdapter([textResponse('first'), textResponse('second'), textResponse('third')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = ctx.agentLoop.create(SessionId('a-late-instructions'), { provider: 'mock', model: 'mock' })

  await send(agent, 'go')
  let owned = snapshots(agent)
  expect(owned).toHaveLength(1)
  // The server is registered but has not delivered instructions yet.
  expect(textOf(owned[0]!)).toBe('Current runtime context. This snapshot supersedes earlier runtime-context snapshots.'
    + '\n\n## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource '
    + 'with one of these names as the server argument: ["docs"].')

  const serverList = '## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource '
    + 'with one of these names as the server argument: ["docs"].'
  instructions = 'Use add for math. Braces {{stay}}.'
  await send(agent, 'again')
  owned = snapshots(agent)
  expect(owned).toHaveLength(2)
  // An instruction context that starts to contribute changes the section name set, so the whole snapshot is republished.
  expect(owned[1]!.data.source).toEqual({
    kind: 'plugin',
    plugin: SNAPSHOT_SOURCE,
    form: 'snapshot',
    sections: [
      { name: 'mcp-resource-servers', text: serverList },
      { name: 'mcp:owner', text: 'Use add for math. Braces {{stay}}.' },
    ],
  })
  expect(textOf(owned[1]!)).toBe('Current runtime context. This snapshot supersedes earlier runtime-context snapshots.'
    + `\n\n${serverList}\n\nUse add for math. Braces {{stay}}.`)

  instructions = 'Use subtract for math.'
  await send(agent, 'once more')
  owned = snapshots(agent)
  expect(owned).toHaveLength(3)
  expect(owned[2]!.data.source).toEqual({
    kind: 'plugin',
    plugin: SNAPSHOT_SOURCE,
    form: 'snapshot',
    partial: true,
    sections: [{ name: 'mcp:owner', text: 'Use subtract for math.' }],
  })
  expect(textOf(owned[2]!)).toBe('Current runtime context has some updates.\n\nUse subtract for math.')
  // The system prompt stays byte-identical across both changes.
  expect(new Set(adapter.requests.map(request => request.system)).size).toBe(1)
  await ctx.fiber.dispose()
})
