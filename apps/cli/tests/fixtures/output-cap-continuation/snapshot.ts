import { fileURLToPath } from 'node:url'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'

const overlayPath = process.argv[2]
if (overlayPath === undefined) throw new Error('output-cap continuation snapshot requires an overlay path')
const NOTICE_SOURCE = '@deepseek-ai/dsh-agent-loop'
const OUTPUT_CAP = 64

/** A route whose first conversation reply stops at its output cap and whose second completes. */
class CutOffAdapter extends LlmAdapter {
  /** Conversation requests only; auxiliary calls such as the session title carry their own cap. */
  readonly requests: string[][] = []
  private conversationRequests = 0

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 1_000_000 } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.maxTokens !== OUTPUT_CAP) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const cutOff = this.conversationRequests === 0
    this.conversationRequests += 1
    const text = cutOff ? 'first half' : 'second half'
    this.requests.push(options.messages.map(message => message.role))
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 40, outputTokens: 10 } }
    yield { type: 'finish', reason: cutOff ? { kind: 'max-tokens' } : { kind: 'stop' } }
  }
}

const rootConfigPath = fileURLToPath(new URL('../../../../../packages/bundle/base/tests/fixtures/root.cordis.yml', import.meta.url))
const basePatchPath = fileURLToPath(new URL('../../../../../packages/bundle/base/cordis.patch.yml', import.meta.url))
const ctx = await boot('output-cap-snapshot', rootConfigPath, [
  ...loadOverlayPatches('output-cap-snapshot', basePatchPath),
  ...loadOverlayPatches('output-cap-snapshot', overlayPath),
])

try {
  const adapter = new CutOffAdapter()
  ctx.llm.registerAdapter(['snapshot-cap'], adapter)
  const agent = ctx.agentLoop.create(SessionId('output-cap-snapshot'), {
    provider: 'snapshot-cap',
    model: 'snapshot-model',
    maxTokens: OUTPUT_CAP,
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'write the report' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const events = agent.session.events
  const notices = events
    .flatMap(event => event.type === 'user/message' ? [event.data] : [])
    .flatMap((message) => {
      const { source } = message
      return source.kind === 'plugin' && source.plugin === NOTICE_SOURCE
        ? [{ form: source.form, text: message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') }]
        : []
    })
  process.stdout.write(`${JSON.stringify({
    turnEnd: events.findLast(event => event.type === 'turn/end')?.data.reason,
    notices,
    requests: adapter.requests,
  })}\n`)
} finally {
  await ctx.fiber.dispose()
}
