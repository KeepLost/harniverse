/**
 * Keyless wire regressions for reasoning-chain drops on the pi-ai adapter:
 * what the provider receives when earlier reasoning is replayed or degraded,
 * and what the adapter reports when the provider says it removed reasoning.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { BlockAssembler, createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { FinishReason, LlmReasoningDrop, Message } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveProfiles } from '../src/config.ts'
import { anthropicTextEvents, closeMockServers, mockServer } from './mock-server.ts'

afterEach(async () => { await closeMockServers() })

/** A direct adapter over one hand-declared OpenAI Responses route serving two models. */
function responsesAdapter(baseURL: string): PiAiAdapter {
  const providers: Record<string, PiAiProviderProfile> = {
    openai: { api: 'openai-responses', baseURL, models: [{ id: 'gpt-a' }, { id: 'gpt-b' }] },
  }
  return new PiAiAdapter({
    profiles: () => resolveProfiles(providers),
    resolveApiKey: () => Promise.resolve('test-key'),
  })
}

function user(text: string): Message {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** An OpenAI Responses reply: one encrypted reasoning item, then `text`. */
function responsesReasoningEvents(text: string, response: Record<string, unknown> = {}): string[] {
  const said = JSON.stringify(text)
  return [
    '{"type":"response.created","response":{"id":"resp_1"}}',
    '{"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_1","summary":[]}}',
    '{"type":"response.reasoning_summary_text.delta","item_id":"rs_1","output_index":0,"summary_index":0,"delta":"weighing"}',
    '{"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"weighing"}],"encrypted_content":"cipher-rs-1","status":"completed"}}',
    '{"type":"response.output_item.added","output_index":1,"item":{"type":"message","id":"msg_1"}}',
    '{"type":"response.content_part.added","item_id":"msg_1","output_index":1,"content_index":0,"part":{"type":"output_text","text":""}}',
    `{"type":"response.output_text.delta","item_id":"msg_1","output_index":1,"content_index":0,"delta":${said}}`,
    `{"type":"response.output_text.done","item_id":"msg_1","output_index":1,"content_index":0,"text":${said}}`,
    `{"type":"response.content_part.done","item_id":"msg_1","output_index":1,"content_index":0,"part":{"type":"output_text","text":${said}}}`,
    '{"type":"response.output_item.done","output_index":1,"item":{"type":"message","id":"msg_1","status":"completed","content":[{"type":"output_text","text":' + said + '}]}}',
    `{"type":"response.completed","response":${JSON.stringify({
      id: 'resp_1',
      status: 'completed',
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
      ...response,
    })}}`,
  ]
}

/**
 * Drive one request through the adapter, assembling its reply the way the
 * loop does, and collect the drops the adapter reports.
 */
async function reply(
  adapter: PiAiAdapter,
  model: string,
  messages: Message[],
  finished: FinishReason['kind'] = 'stop',
): Promise<{ message: Message; drops: LlmReasoningDrop[] }> {
  const assembler = new BlockAssembler()
  const drops: LlmReasoningDrop[] = []
  for await (const chunk of adapter.stream({
    provider: 'openai',
    model,
    messages,
    onReasoningDrop: (drop) => { drops.push(drop) },
  })) assembler.push(chunk)
  expect(assembler.finish.kind).toBe(finished)
  return {
    message: createAssistantMessage({
      content: assembler.blocks(),
      source: {
        provider: 'openai',
        model,
        ...assembler.replayState === undefined ? {} : { replayState: assembler.replayState },
      },
    }),
    drops,
  }
}

/**
 * An OpenAI Responses reply cut off at the output cap, still reporting the
 * reasoning items the provider removed.
 */
function responsesIncompleteEvents(): string[] {
  const completed = responsesReasoningEvents('cut sho', {
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    input_transformations: [{ id: 'rs_old_1', type: 'reasoning', reason: 'turn_boundary' }],
  })
  return [...completed.slice(0, -1), completed.at(-1)!.replace('"type":"response.completed"', '"type":"response.incomplete"')]
}

/** The `input` items of one captured OpenAI Responses request body. */
function inputItems(body: unknown): Record<string, unknown>[] {
  return (body as { input: Record<string, unknown>[] }).input
}

function itemText(item: Record<string, unknown>): string {
  return (item['content'] as { text: string }[]).map(part => part.text).join('')
}

describe('OpenAI Responses reasoning replay', () => {
  it('carries the reasoning item with its encrypted content on the next same-model request', async () => {
    const server = await mockServer([
      { events: responsesReasoningEvents('first answer') },
      { events: responsesReasoningEvents('second answer') },
    ])
    const adapter = responsesAdapter(server.url)
    const first = await reply(adapter, 'gpt-a', [user('first')])
    const second = await reply(adapter, 'gpt-a', [user('first'), first.message, user('second')])

    expect(first.message.content).toEqual([
      { type: 'reasoning', text: 'weighing', summary: true, itemId: 'rs_1', encrypted: 'cipher-rs-1' },
      { type: 'text', text: 'first answer' },
    ])
    const input = inputItems(server.requests[1])
    expect(server.requests[1]).toMatchObject({ store: false })
    expect(input.filter(item => item['type'] === 'reasoning')).toEqual([
      expect.objectContaining({ type: 'reasoning', id: 'rs_1', encrypted_content: 'cipher-rs-1' }),
    ])
    expect([...first.drops, ...second.drops]).toEqual([])
  })

  it('sends no reasoning item, appends the degrade notice, and reports one route drop after a model switch', async () => {
    const server = await mockServer([
      { events: responsesReasoningEvents('first answer') },
      { events: responsesReasoningEvents('second answer') },
    ])
    const adapter = responsesAdapter(server.url)
    const first = await reply(adapter, 'gpt-a', [user('first')])
    const second = await reply(adapter, 'gpt-b', [user('first'), first.message, user('second')])

    const input = inputItems(server.requests[1])
    expect(input.some(item => item['type'] === 'reasoning')).toBe(false)
    expect(itemText(input.at(-1)!)).toContain('reasoning chain cannot be replayed')
    expect(second.drops).toEqual([{ origin: 'route', count: 1, api: 'openai-responses' }])
  })
})

describe('provider-reported reasoning removals', () => {
  it('reports the blocks Anthropic says it dropped, with their reasons, and not the ones it kept', async () => {
    const transformations = [
      { type: 'thinking_dropped', path: 'messages.0.content.0', reason: 'model_binding_mismatch' },
      { type: 'thinking_mismatch_allowed', path: 'messages.0.content.2', reason: 'prefix_binding_mismatch' },
      { type: 'thinking_dropped', path: 'messages.0.content.3', reason: 'prefix_binding_mismatch' },
    ]
    const server = await mockServer([{
      events: [
        'event: message_start\ndata: ' + JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_1',
            usage: { input_tokens: 3, output_tokens: 0 },
            input_transformations: transformations,
          },
        }),
        ...anthropicTextEvents.slice(1),
      ],
    }])
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        anthropic: { api: 'anthropic-messages', baseURL: server.url, models: [{ id: 'claude-x' }] },
      }),
      resolveApiKey: () => Promise.resolve('test-key'),
    })
    const drops: LlmReasoningDrop[] = []

    const assembler = new BlockAssembler()
    for await (const chunk of adapter.stream({
      provider: 'anthropic',
      model: 'claude-x',
      messages: [user('hello')],
      onReasoningDrop: drop => drops.push(drop),
    })) assembler.push(chunk)

    expect(assembler.finish).toEqual({ kind: 'stop' })
    expect(drops).toEqual([{
      origin: 'provider',
      count: 2,
      reasons: ['model_binding_mismatch', 'prefix_binding_mismatch'],
      api: 'anthropic-messages',
    }])
  })

  it('reports the reasoning items OpenAI says it removed, proving the pi-ai patch', async () => {
    const server = await mockServer([{
      events: responsesReasoningEvents('hello', {
        input_transformations: [
          { id: 'rs_old_1', type: 'reasoning', reason: 'model_mismatch' },
          { id: 'rs_old_2', type: 'reasoning', reason: 'turn_boundary' },
        ],
      }),
    }])
    const adapter = responsesAdapter(server.url)
    const { drops } = await reply(adapter, 'gpt-a', [user('hello')])

    expect(drops).toEqual([{
      origin: 'provider',
      count: 2,
      reasons: ['model_mismatch', 'turn_boundary'],
      api: 'openai-responses',
    }])
  })

  it('reports the removals of a reply the output cap cut off', async () => {
    const server = await mockServer([{ events: responsesIncompleteEvents() }])
    const adapter = responsesAdapter(server.url)

    const { drops } = await reply(adapter, 'gpt-a', [user('hello')], 'max-tokens')

    expect(drops).toEqual([{ origin: 'provider', count: 1, reasons: ['turn_boundary'], api: 'openai-responses' }])
  })

  it('reports no provider drop when the provider removed nothing', async () => {
    const server = await mockServer([
      { events: responsesReasoningEvents('kept', { input_transformations: [] }) },
    ])
    const adapter = responsesAdapter(server.url)
    const { drops } = await reply(adapter, 'gpt-a', [user('hello')])

    expect(drops).toEqual([])
  })

  it('streams without reporting when no drop observer is installed', async () => {
    const server = await mockServer([{
      events: responsesReasoningEvents('hello', {
        input_transformations: [{ id: 'rs_old_1', type: 'reasoning', reason: 'model_mismatch' }],
      }),
    }])
    const adapter = responsesAdapter(server.url)

    // `reply` always installs a drop observer, so drive this request by hand.
    const assembler = new BlockAssembler()
    for await (const chunk of adapter.stream({ provider: 'openai', model: 'gpt-a', messages: [user('hello')] })) {
      assembler.push(chunk)
    }

    expect(assembler.finish).toEqual({ kind: 'stop' })
    expect(assembler.blocks().at(-1)).toEqual({ type: 'text', text: 'hello' })
  })
})
