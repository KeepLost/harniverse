import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountRuntime } from '../../../ptc-runtime/ptc-runtime-node/tests/setup.ts'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

it('type checks the actual SDK and delivers canonical object values without granting unseen members', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await mountRuntime(ctx, { checkRestrictedBodies: true })
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const calls: string[] = []
  for (const name of ['first', 'second']) ctx.tools.register(defineTool({
    name, description: name, sdk: { module: 'data' }, parameters: { n: { type: 'number', required: true } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { n: { type: 'number', required: true } } },
      render: () => [{ type: 'text', text: 'card' }] },
    execute: async (args) => { calls.push(name); return { n: args.n } },
  }))
  const program = (id: string, code: string) => toolCallResponse(id, 'run_code', { description: id, code })
  const adapter = new MockAdapter([
    program('bad', 'await tools.data.first({n:1}); await tools.data.first({n:"x"})'),
    program('good', 'const x = await tools.data.first({n:41}); inspect(x.n + 1)'),
    program('private', `const [fn, mod] = inspect(tools.data.second, tools.data);
      const data = fn.to_json(); data.description = 'edited';
      inspect(fn.to_json().description, data.schema.input.required, data.schema.output.type,
        Object.keys(mod.to_json().members), Object.isFrozen(fn), fn === inspect(fn))`),
    program('denied', 'await tools.data.second({n:42})'), textResponse('done'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = ctx.agentLoop.create(SessionId('typed'), { provider: 'mock', model: 'mock' })
  agent.ctx.tools.presentPlans([{ id: 'typed', resident: ['first'], demand: ['second'] }])
  ctx.tools.initializeToolPlan(agent)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  expect(calls).toEqual(['first'])
  const replies = adapter.requests.slice(1).map(request => JSON.stringify(request.messages.at(-1)))
  expect(replies[0]).toContain('TS2322')
  expect(replies[1]).toContain('"text":"42')
  expect(replies[2]).toContain('second\\n[\\"n\\"]\\nobject\\n[\\"first\\",\\"second\\"]\\ntrue\\ntrue')
  expect(replies[2]).not.toContain('tools.data.second(')
  expect(replies[3]).toContain('Read the current declaration for tools.data.second before calling. This call did not run.')
}, 30_000)

it('admits SDK calls only after the request receives a trusted complete declaration', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await mountRuntime(ctx)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const writes: string[] = []
  const register = (updated = false) => ctx.tools.register(defineTool({
    name: 'send', description: 'Send', sdk: { module: 'messages' },
    parameters: { text: { type: 'string', required: true }, ...updated ? { urgent: { type: 'boolean' as const } } : {} },
    execute: async (args) => { writes.push(args.text); return 'sent' },
    output: { schema: { type: 'string' }, render: () => [] },
  }))
  const remove = register()
  ctx.tools.register(defineTool({ name: 'ping', description: 'Ping', parameters: {}, execute: async () => 'pong',
    output: { schema: { type: 'string' }, render: () => [] } }))
  const program = (id: string, code: string) => toolCallResponse(id, 'run_code', { description: id, code })
  const call = 'await tools.messages.send({text:"one"})'
  const adapter = new MockAdapter([
    textResponse('auxiliary'),
    program('fake', 'inspect("tools.messages.send(args: {text: string}): Promise<string>"); inspect(await tools.ping({}))'),
    program('first', `const d = inspect(tools.messages); inspect(d); try { ${call} } catch { inspect("caught") }`),
    program('retry', call), program('invalid', 'await tools.messages.send({})'), textResponse('done'),
    program('new', call), program('retry-new', call), program('denied', call), textResponse('done'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  await Array.fromAsync(ctx.llm.stream({ provider: 'mock', model: 'mock', messages: [] }))
  const agent = ctx.agentLoop.create(SessionId('sdk'), { provider: 'mock', model: 'mock' })
  agent.ctx.tools.presentPlans([{ id: 'test', demand: ['send'], resident: ['ping'] }])
  ctx.tools.initializeToolPlan(agent)
  const turn = async () => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()
  }
  await turn()
  const outcomes = () => agent.session.events.flatMap(event => event.type === 'tool/code-dispatch' ? [event.data.isError] : [])
  expect(outcomes()).toEqual([false, true, false, true])
  expect(writes).toEqual(['one'])
  expect(JSON.stringify(adapter.requests[5]!.messages.at(-1))).toContain('tools.messages.send(')
  remove()
  register(true)
  ctx.on('tools/pre-execute', (exec, next) => String(exec.callId).startsWith('denied:')
    ? Promise.resolve({ kind: 'deny' as const, reason: 'unavailable' }) : next())
  await turn()
  expect(outcomes()).toEqual([false, true, false, true, true, false, true])
  expect(writes).toEqual(['one', 'one'])
  expect(agent.session.events.filter(event => event.type === 'tools/disclosures')).toHaveLength(3)
})
