import { fileURLToPath } from 'node:url'
import { LlmAdapter, createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'

const overlayPath = process.argv[2]
if (overlayPath === undefined) throw new Error('output-cap continuation snapshot requires an overlay path')
const NOTICE_SOURCE = '@deepseek-ai/dsh-agent-loop'
const OUTPUT_CAP = 64
const WARM_UP_TURNS = 3
const EARLY_REPLY = 'earlier section '.repeat(150)
const CUT_OFF_REPLY = 'report section '.repeat(800)

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
  ]
}

/** The compaction summarizer marks its call by the instruction in the trailing user message. */
function isSummarization(options: GenerateOptions): boolean {
  return (options.messages.at(-1)?.content.map(block => (block.type === 'text' ? block.text : '')).join('') ?? '')
    .includes('acting as a compaction engine')
}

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
    this.requests.push(options.messages.map(message => message.role))
    yield* textChunks(cutOff ? 'first half' : 'second half')
    yield { type: 'usage', usage: { inputTokens: 40, outputTokens: 10 } }
    yield { type: 'finish', reason: cutOff ? { kind: 'max-tokens' } : { kind: 'stop' } }
  }
}

/**
 * A route with room for three warm-up turns and then a window that only the
 * continuation request, holding the whole kept reply, fills to the shipped
 * compaction threshold.
 */
class PressuredAdapter extends LlmAdapter {
  contextWindow = 1_000_000
  /** Conversation requests only; auxiliary calls such as the session title carry their own cap. */
  readonly requests: string[][] = []
  private conversationRequests = 0

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: this.contextWindow } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (isSummarization(options)) {
      yield* textChunks('SNAPSHOT CHECKPOINT')
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (options.maxTokens !== OUTPUT_CAP) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    this.conversationRequests += 1
    const cutOff = this.conversationRequests === WARM_UP_TURNS + 1
    this.requests.push(options.messages.map(message => message.role))
    yield* textChunks(cutOff ? CUT_OFF_REPLY : this.conversationRequests <= WARM_UP_TURNS ? EARLY_REPLY : 'second half')
    if (cutOff) yield { type: 'usage', usage: { inputTokens: 40, outputTokens: 10 } }
    yield { type: 'finish', reason: cutOff ? { kind: 'max-tokens' } : { kind: 'stop' } }
  }
}

const rootConfigPath = fileURLToPath(new URL('../../../../../packages/bundle/base/tests/fixtures/root.cordis.yml', import.meta.url))
const basePatchPath = fileURLToPath(new URL('../../../../../packages/bundle/base/cordis.patch.yml', import.meta.url))
const ctx = await boot('output-cap-snapshot', rootConfigPath, [
  ...loadOverlayPatches('output-cap-snapshot', basePatchPath),
  ...loadOverlayPatches('output-cap-snapshot', overlayPath),
])

/** The continuation notices the loop entered, as the model reads them. */
function notices(events: readonly SessionEvent[]) {
  return events
    .flatMap(event => event.type === 'user/message' ? [event.data] : [])
    .flatMap((message) => {
      const { source } = message
      return source.kind === 'plugin' && source.plugin === NOTICE_SOURCE
        ? [{ form: source.form, text: message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') }]
        : []
    })
}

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

  const pressured = new PressuredAdapter()
  ctx.llm.registerAdapter(['snapshot-cap-pressured'], pressured)
  const tight = ctx.agentLoop.create(SessionId('output-cap-snapshot-pressured'), {
    provider: 'snapshot-cap-pressured',
    model: 'snapshot-model',
    maxTokens: OUTPUT_CAP,
  })
  for (let turn = 1; turn <= WARM_UP_TURNS; turn += 1) {
    tight.followup(createUserMessage({ content: [{ type: 'text', text: `draft ${turn}` }], source: { kind: 'user' } }))
    await tight.whenIdle()
  }
  const probe = Session.create(SessionId('output-cap-snapshot-probe'))
  probe.append('turn/start', { turn: 1 })
  probe.append('step/start', { turn: 1, step: 1 })
  probe.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: CUT_OFF_REPLY }],
      source: { kind: 'model', provider: 'snapshot-cap-pressured', model: 'snapshot-model' },
    }),
  }, { surfaceOp: 'append' })
  // The shipped default policy compacts at 0.8 of the window: with the
  // window at (history + kept reply) / 0.8, the cut-off request stays below
  // the threshold and the continuation request crosses it.
  const history = ctx.tokenMeter.measure(tight.session).totalTokens
  pressured.contextWindow = Math.floor((history + ctx.tokenMeter.measure(probe).totalTokens) / 0.8)
  tight.followup(createUserMessage({ content: [{ type: 'text', text: 'write the report' }], source: { kind: 'user' } }))
  await tight.whenIdle()

  process.stdout.write(`${JSON.stringify({
    plain: {
      turnEnd: agent.session.events.findLast(event => event.type === 'turn/end')?.data.reason,
      notices: notices(agent.session.events),
      requests: adapter.requests,
    },
    pressured: {
      turnEnd: tight.session.events.findLast(event => event.type === 'turn/end')?.data.reason,
      notices: notices(tight.session.events),
      compactions: tight.session.events.filter(event => event.type.startsWith('compaction/')).map(event => event.type),
      requests: pressured.requests,
    },
  })}\n`)
} finally {
  await ctx.fiber.dispose()
}
