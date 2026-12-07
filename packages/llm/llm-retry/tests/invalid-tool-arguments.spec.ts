/** Invalid completed tool arguments from the DeepSeek Messages adapter are retried under the default retry codes. */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as LlmDeepSeek from '@deepseek-ai/dsh-llm-deepseek'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import * as Retry from '../src/index.ts'

let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  vi.unstubAllEnvs()
})

const start = { type: 'message_start', message: { id: 'msg', model: 'mock-model', usage: { input_tokens: 3, output_tokens: 0 } } }
const stop = (reason: string) => [
  { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
]
const toolUse = (partialJson: string) => [start,
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_count', name: 'count', input: {} } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: partialJson } },
  { type: 'content_block_stop', index: 0 },
  ...stop('tool_use')]
const text = (value: string) => [start,
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } },
  { type: 'content_block_stop', index: 0 },
  ...stop('end_turn')]

/** Serve one scripted Messages SSE response per request, in order. */
async function messagesServer(responses: object[][]): Promise<{ url: string; requests: unknown[]; close: () => Promise<void> }> {
  const requests: unknown[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      const events = responses[requests.length - 1] ?? text('unexpected extra request')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(events.map(event => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve() }) }),
  }
}

it('retries invalid DeepSeek tool arguments under the default retry codes and completes the turn', async () => {
  const server = await messagesServer([toolUse('{"tasks": [{"id": "probe"'), toolUse('{}'), text('counted once')])
  vi.stubEnv('DEEPSEEK_API_KEY', 'mock-key')
  const ctx = new Context()
  context = ctx
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(LlmDeepSeek, {
    baseURL: server.url,
    protocol: 'messages',
    retryPolicy: { mode: 'normal', backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } },
  })
  await ctx.plugin(Retry)
  await ctx.plugin(AgentLoop, { agents: [] })
  let executions = 0
  ctx.tools.register(defineContentToolFixture({
    name: 'count', description: 'Count executions', parameters: {},
    async execute() { executions += 1; return [{ type: 'text', text: 'counted' }] },
  }))
  const agent = ctx.agentLoop.create(SessionId('invalid-tool-arguments'), { provider: 'deepseek-official', model: 'mock-model' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'count once' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  await server.close()

  const events = agent.session.events
  expect(server.requests).toHaveLength(3)
  expect(executions).toBe(1)
  const failures = events.filter(event => event.type === 'llm/retry').map(event => event.data.failure)
  expect(failures.map(failure => failure.code)).toEqual(['INVALID_TOOL_ARGUMENTS'])
  expect(failures[0]?.message).toMatch(/^Tool call "count": .*JSON.*\n\nReceived arguments:\n\{"tasks": \[\{"id": "probe"$/s)
  expect(events.filter(event => event.type === 'tool/result')).toHaveLength(1)
  expect(events.find(event => event.type === 'turn/end')).toMatchObject({ data: { reason: { kind: 'completed' } } })
})
