import { fileURLToPath } from 'node:url'
import { CallId, CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, Message, StreamChunk } from '@deepseek-ai/dsh-llm'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'

// Assembled compaction-notice snapshot: the shipped base composition, a
// keyless scripted route, and one session per way a compaction can start.
// Each scenario pins where the notice lands on the surface, which request
// first carries it, and the shape of its text.
const overlayPath = process.argv[2]
if (overlayPath === undefined) throw new Error('compaction-notice snapshot requires an overlay path')
const NOTICE_SOURCE = '@deepseek-ai/dsh-compaction-notice'
const SNAPSHOT_SOURCE = '@deepseek-ai/dsh-context-snapshot'
const LONG_REPLY = 'earlier section '.repeat(1500)
const STOP: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }

/** What one scripted conversation reply does. */
type Reply = 'long' | 'done' | 'tool-call' | 'outline-call' | 'overflow'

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

/** One message as a short tag: its role, or the plugin contribution it carries. */
function tag(message: Message): string {
  if (message.role !== 'user') return message.role
  const { source } = message
  if (source.kind === 'plugin') {
    if (source.plugin === NOTICE_SOURCE) return 'notice'
    if (source.plugin === SNAPSHOT_SOURCE) return 'snapshot'
    return `plugin:${source.plugin}`
  }
  return source.kind === 'tool' ? 'tool' : source.kind
}

/** A route whose conversation replies follow a script; summarization always yields a checkpoint. */
class ScriptedAdapter extends LlmAdapter {
  contextWindow: number
  /** The messages of every conversation request, as tags in request order. */
  readonly requests: string[][] = []
  private readonly replies: Reply[]

  constructor(replies: readonly Reply[], contextWindow: number) {
    super()
    this.replies = [...replies]
    this.contextWindow = contextWindow
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: this.contextWindow } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (isSummarization(options)) {
      yield* textChunks('SNAPSHOT CHECKPOINT')
      yield STOP
      return
    }
    // A conversation request carries no output cap; the session title sets its own.
    if (options.maxTokens !== undefined) {
      yield STOP
      return
    }
    this.requests.push(options.messages.map(tag))
    const reply = this.replies.shift() ?? 'done'
    if (reply === 'tool-call') {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: CallId('compact-1'), name: 'context_compact', arguments: '{"reason":"the older drafts are no longer needed"}' } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (reply === 'outline-call') {
      yield* textChunks(LONG_REPLY)
      yield { type: 'block-start', index: 1, blockType: 'tool-call' }
      yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: CallId('outline-1'), name: 'context_compact', arguments: '{"outline":true}' } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (reply === 'overflow') {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: 'the request exceeds the context window', code: CONTEXT_WINDOW_EXCEEDED_CODE } },
      }
      return
    }
    yield* textChunks(reply === 'long' ? LONG_REPLY : 'done')
    yield STOP
  }
}

const rootConfigPath = fileURLToPath(new URL('../../../../../packages/bundle/base/tests/fixtures/root.cordis.yml', import.meta.url))
const basePatchPath = fileURLToPath(new URL('../../../../../packages/bundle/base/cordis.patch.yml', import.meta.url))
const ctx = await boot('compaction-notice-snapshot', rootConfigPath, [
  ...loadOverlayPatches('compaction-notice-snapshot', basePatchPath),
  ...loadOverlayPatches('compaction-notice-snapshot', overlayPath),
])

/** Send one human prompt and wait for the turn to end. */
async function prompt(agent: ReturnType<typeof ctx.agentLoop.create>, text: string): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

/** What a session's log says about its compactions and the notices that followed. */
function trace(events: readonly SessionEvent[], requests: readonly (readonly string[])[]) {
  const lastEnd = events.findLastIndex(event => event.type === 'compaction/end')
  return {
    compactions: events.flatMap(event => event.type.startsWith('compaction/') ? [event.type] : []),
    // The surface as the next request derives it, from the compaction close on.
    afterCompaction: events.slice(lastEnd + 1)
      .filter(event => event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result')
      .map(event => event.type === 'tool/result' ? tag(event.data.message) : event.type === 'user/message' ? tag(event.data) : event.type),
    requests,
    notices: events.flatMap((event) => {
      if (event.type !== 'user/message') return []
      const { source, content } = event.data
      if (source.kind !== 'plugin' || source.plugin !== NOTICE_SOURCE) return []
      const text = content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
      const usedTokens = (source as { usedTokens?: unknown }).usedTokens
      const contextWindow = (source as { contextWindow?: unknown }).contextWindow
      return [{
        text: text.replace(/\d[\d,]*/g, '#'),
        statedShare: typeof contextWindow === 'number' && typeof usedTokens === 'number'
          && text.includes(`${((usedTokens / contextWindow) * 100).toFixed(1)}% used`),
        belowWindow: typeof contextWindow !== 'number' || (usedTokens as number) < contextWindow,
      }]
    }),
  }
}

try {
  // Pressure: the shipped 0.8 threshold is met by the request a new prompt
  // opens, so the compaction lands inside that step, before the request.
  const pressured = new ScriptedAdapter(['long', 'long', 'long', 'done'], 1_000_000)
  ctx.llm.registerAdapter(['snapshot-pressured'], pressured)
  const tight = ctx.agentLoop.create(SessionId('compaction-notice-pressure'), { provider: 'snapshot-pressured', model: 'snapshot-model' })
  for (let turn = 1; turn <= 3; turn += 1) await prompt(tight, `draft ${turn}`)
  pressured.contextWindow = Math.floor(ctx.tokenMeter.measure(tight.session).totalTokens / 0.8)
  await prompt(tight, 'write the report')

  // Model request: the model itself calls context_compact from inside a step
  // that owes that call its result.
  const tooling = new ScriptedAdapter(['long', 'long', 'tool-call', 'done'], 32_000)
  ctx.llm.registerAdapter(['snapshot-tool'], tooling)
  const toolingAgent = ctx.agentLoop.create(SessionId('compaction-notice-tool'), { provider: 'snapshot-tool', model: 'snapshot-model' })
  await prompt(toolingAgent, 'first draft')
  await prompt(toolingAgent, 'second draft')
  await prompt(toolingAgent, 'compact the older history')

  // Step pressure: a turn's own reply grows the conversation past the
  // threshold, so the compaction lands at the next step boundary, before
  // that step opens and after the inbox was claimed.
  const stepping = new ScriptedAdapter(['long', 'long', 'outline-call', 'done'], 1_000_000)
  ctx.llm.registerAdapter(['snapshot-step'], stepping)
  const steppingAgent = ctx.agentLoop.create(SessionId('compaction-notice-step'), { provider: 'snapshot-step', model: 'snapshot-model' })
  await prompt(steppingAgent, 'first draft')
  await prompt(steppingAgent, 'second draft')
  stepping.contextWindow = Math.floor((ctx.tokenMeter.measure(steppingAgent.session).totalTokens + 3_000) / 0.8)
  await prompt(steppingAgent, 'list the compactable history')

  // Manual: the human `/compact` command on an idle agent.
  const manual = new ScriptedAdapter(['long', 'long'], 32_000)
  ctx.llm.registerAdapter(['snapshot-manual'], manual)
  const manualAgent = ctx.agentLoop.create(SessionId('compaction-notice-manual'), { provider: 'snapshot-manual', model: 'snapshot-model' })
  await prompt(manualAgent, 'first draft')
  await prompt(manualAgent, 'second draft')
  const command = await ctx.commands.execute(manualAgent, '/compact', [], new AbortController().signal)

  // Overflow: the provider rejects a request that stayed below the pressure
  // threshold; the recovery compacts and retries inside the same step.
  const overflow = new ScriptedAdapter(['long', 'long', 'overflow', 'done'], 1_000_000)
  ctx.llm.registerAdapter(['snapshot-overflow'], overflow)
  const overflowAgent = ctx.agentLoop.create(SessionId('compaction-notice-overflow'), { provider: 'snapshot-overflow', model: 'snapshot-model' })
  await prompt(overflowAgent, 'first draft')
  await prompt(overflowAgent, 'second draft')
  await prompt(overflowAgent, 'write the report')

  process.stdout.write(`${JSON.stringify({
    pressure: trace(tight.session.events, pressured.requests),
    step: trace(steppingAgent.session.events, stepping.requests),
    tool: trace(toolingAgent.session.events, tooling.requests),
    manual: {
      ...trace(manualAgent.session.events, manual.requests),
      command: command?.result.kind,
      status: manualAgent.status,
    },
    overflow: trace(overflowAgent.session.events, overflow.requests),
  })}\n`)
} finally {
  await ctx.fiber.dispose()
}
