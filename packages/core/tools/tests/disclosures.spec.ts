import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { CallId, createAssistantMessage, createToolResultMessage, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { Disclosures } from '../src/disclosures.ts'
import { navigation, type NavigationEntry } from '../src/navigation.ts'
import { defineTool } from '../src/index.ts'

function member(name: string, resident: boolean, providerId = 'builtin'): NavigationEntry {
  const tool = defineTool({ name, description: 'test', parameters: {}, execute: async () => 'ok',
    output: { schema: { type: 'string' }, render: () => [] } })
  return { module: 'demo', resident, confined: true, definition: { ...tool, providerId } }
}

async function setup() {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId('seen'))
  const state = new Disclosures(session)
  const send = async (request: Partial<GenerateOptions>, success = true) => {
    const options = { provider: 'test', model: 'test', messages: [], ...request }
    async function *response(): AsyncIterable<StreamChunk> {
      if (success) yield { type: 'finish', reason: { kind: 'stop' } }
    }
    await Array.fromAsync(state.deliver(options, response()))
  }
  return { session, state, send }
}

describe('session SDK declaration receipts', () => {
  it('commits only delivered residents, persists across removal and restores the same version once', async () => {
    const { session, state, send } = await setup()
    const local = member('read', true), remote = member('wire', true, 'mcp:demo')
    const entries = [local, { ...remote, module: 'remote' }]
    const sdk = navigation(entries)
    const system = state.project('system', entries, sdk)
    const context = state.project('context', entries, sdk)
    const snapshot = (plugin: string) => createUserMessage({ source: { kind: 'plugin', plugin, form: 'instructions' }, content: [{ type: 'text', text: context }] })
    await send({ system }, false)
    expect(state.knows(local)).toBe(false)
    await send({ system, messages: [snapshot('other')] })
    expect(state.knows(local)).toBe(true)
    expect(state.knows(entries[1]!)).toBe(false)
    await send({ system, messages: [snapshot('@deepseek-ai/dsh-context-snapshot')] })
    const seq = session.seq
    await send({ system })
    await send({})
    expect(session.seq).toBe(seq)
    const restored = new Disclosures(session)
    expect(restored.knows({ ...local, resident: false })).toBe(true)
    expect(restored.knows(entries[1]!)).toBe(true)
    expect(restored.knows(member('read', false, 'mcp:other'))).toBe(false)
  })

  it('requires the matching complete tool result; ignores mimics, truncation and unavailable keys', async () => {
    const { state, send } = await setup()
    const entries = [member('read', false), member('write', false)]
    const sdk = navigation(entries)
    const render = (limit: number) => state.render('a', entries, sdk, new Set(['gone', 'read', 'write']), limit)
    const result = (value: string) => createToolResultMessage({ callId: CallId('a'), isError: false, content: [{ type: 'text', text: value }] })
    expect(render(10)).toBe('')
    expect(render(70)).toMatch(/did not fit/)
    const text = render(5000)
    const boundary = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [] })
    await send({ messages: [result(text), boundary] })
    expect(state.knows(entries[0]!)).toBe(false)
    render(5000)
    await send({ messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }), result(text.slice(0, -1))] })
    await send({ messages: [result(text)] })
    expect(state.knows(entries[0]!)).toBe(false)
    await send({ messages: [result(render(5000))] }, false)
    await send({ messages: [result(text)] })
    expect(entries.every(entry => state.knows(entry))).toBe(true)
  })
})
