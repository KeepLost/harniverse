// Web e2e gate: an ultra-long session stays serviceable. A cold session of
// thousands of turns with dense tool traffic and one history compaction
// opens, and a message sent from the composer reaches the Host's turn loop
// within a fixed budget — cold, warm, and while large file searches run on
// the same Host — while the Host's heap stays bounded. The budget excludes model time: it ends at the `turn/start` the
// Host appends for the sent message.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { CallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SESSION_FORMAT_VERSION, type SessionEvent } from '@deepseek-ai/dsh-session'
// Carries the session/title event declaration into the fixture builder.
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-compaction/types'
import { launchWebScaffold, seedSession, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/long-session-send', import.meta.url))
const SESSION_ID = 'long-session-send-web-e2e'
const TITLE = 'ULTRA_LONG_SENTINEL session'
/** Turns in the seeded log; an environment override reproduces a larger incident shape. */
const TURNS = Number(process.env.DSH_LONG_SESSION_TURNS ?? 2_000)
/** Every Nth turn carries a tool step. */
const TOOL_TURN_INTERVAL = 5
const TOOLS_PER_TOOL_TURN = 10
/** Characters in each synthetic tool result. */
const TOOL_RESULT_CHARS = 2_000
/** Turns left visible after the seeded history compaction, as a long real session carries. */
const VISIBLE_TURNS = 50
const PROMPT = 'ULTRA_LONG_SEND_PROMPT'
const PROMPT_TWO = 'ULTRA_LONG_SEND_PROMPT_TWO'
const PROMPT_THREE = 'ULTRA_LONG_SEND_PROMPT_UNDER_SEARCH'
/** The repository's `packages/` tree: a real broad `glob` root for the concurrent-search send. */
const PACKAGES_DIR = fileURLToPath(new URL('../../../packages', import.meta.url))
/** Matching lines in the synthetic file of the concurrent-search send. */
const CONCURRENT_GREP_MATCHES = 100_000
/** Click-to-turn-start budget for one sent message, model time excluded. */
const SEND_BUDGET_MS = 3_000
/** Heap the Host may retain after opening the session and running both turns. */
const HEAP_GROWTH_BUDGET_BYTES = 768 * 1024 * 1024

function text(value: string): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: value }]
}

function appendAssistant(session: Session, turn: number, step: number, body: string): void {
  const usage = { inputTokens: 4_000 + turn, outputTokens: 200 + step * 20, cacheReadTokens: 0 }
  session.append('assistant/message', {
    turn,
    step,
    message: createAssistantMessage({
      content: text(body),
      source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }),
    usage,
  }, { surfaceOp: 'append' })
}

function appendToolStep(session: Session, turn: number, step: number): void {
  const calls = Array.from({ length: TOOLS_PER_TOOL_TURN }, (_, index) => ({
    callId: CallId(`long-call-${String(turn)}-${String(index)}`),
    index,
    args: JSON.stringify({ turn, index, payload: 'x'.repeat(120) }),
  }))
  session.append('assistant/message', {
    turn,
    step,
    message: createAssistantMessage({
      content: calls.map(({ callId, args }) => ({ type: 'tool-call' as const, id: callId, name: 'synthetic_tool', arguments: args })),
      source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }),
    usage: { inputTokens: 6_000 + turn, outputTokens: 500, cacheReadTokens: 3_000, reasoningTokens: 50 },
  }, { surfaceOp: 'append' })
  const sources = calls.map(({ callId, args }) =>
    session.append('tool/call', { turn, step, callId, name: 'synthetic_tool', arguments: args }))
  for (const [index, call] of calls.entries()) {
    session.append('tool/result', {
      turn,
      step,
      message: createToolResultMessage({
        callId: call.callId,
        content: text(`synthetic result turn=${String(turn)} index=${String(call.index)} ${'r'.repeat(TOOL_RESULT_CHARS)}`),
        isError: false,
      }),
    }, { surfaceOp: 'append', sourceEventSeqs: [sources[index]!.seq] })
  }
}

/**
 * Compact everything logged so far, the way a long real session carries one
 * summary plus a short visible tail while its log keeps growing.
 */
function appendHistoryCompaction(session: Session): void {
  const shadowedSeqs = [...session.surface.nodes]
  const start = shadowedSeqs[0]
  const end = shadowedSeqs.at(-1)
  if (start === undefined || end === undefined) throw new Error('compaction requires a non-empty surface')
  const compactionId = CompactionId('long-session-compaction')
  const started = session.append('compaction/start', { compactionId, turn: null })
  const summary = session.append('compaction/summary', {
    compactionId,
    summary: [{ type: 'text', text: `The first ${String(TURNS - VISIBLE_TURNS)} turns were compacted for the model context.` }],
    shadowedRange: { start, end },
    shadowedSeqs,
    shadowedTokenCount: 100_000,
    provider: 'deepseek-official',
    model: 'deepseek-v4-flash',
  })
  session.append('user/message', createUserMessage({
    content: text('<context_checkpoint>Compacted long-session history.</context_checkpoint>'),
    source: { kind: 'plugin', plugin: 'compact', compactionId },
  }), { surfaceOp: { op: 'replace', start, end }, sourceEventSeqs: [started.seq, summary.seq, ...shadowedSeqs] })
  session.append('compaction/end', { compactionId, turn: null })
}

/** One closed log whose surface ends with a recognizable last turn behind one compaction. */
function longSessionLog(): string {
  const session = Session.create(SessionId('long-session-fixture'))
  for (let turn = 1; turn <= TURNS; turn += 1) {
    session.append('turn/start', { turn })
    const user = session.append('user/message', createUserMessage({
      content: text(`ULTRA_LONG turn ${String(turn)}: analyze payload ${'u'.repeat(200)}`),
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    if (turn === 1) {
      session.append('session/title', { title: TITLE, messageSeqs: [user.seq], source: { kind: 'fallback' } })
    }
    session.append('step/start', { turn, step: 1 })
    if (turn % TOOL_TURN_INTERVAL === 0) {
      appendToolStep(session, turn, 1)
      session.append('step/end', { turn, step: 1 })
      session.append('step/start', { turn, step: 2 })
      appendAssistant(session, turn, 2, `ULTRA_LONG answer ${String(turn)}: all tools completed. ${'z'.repeat(600)}`)
      session.append('step/end', { turn, step: 2 })
    } else {
      appendAssistant(session, turn, 1, `ULTRA_LONG answer ${String(turn)}: synthetic response. ${'a'.repeat(600)}`)
      session.append('step/end', { turn, step: 1 })
    }
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    if (turn === TURNS - VISIBLE_TURNS) appendHistoryCompaction(session)
  }
  const header = { type: 'session', version: SESSION_FORMAT_VERSION, id: '{{sessionId}}', createdAt: Date.now() - 60_000, cwd: '{{cwd}}' }
  return [JSON.stringify(header), ...session.events.map(event => JSON.stringify(event)), ''].join('\n')
}

function heapUsedMb(): number {
  return Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
}

describe('web e2e: ultra-long session send latency', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const report: Record<string, unknown> = {}
  const sendStages: { toRequestMs: number; requestToTurnMs: number }[] = []
  /** When the page issued each `session.prompt`, as the browser-side half of the send budget. */
  const promptSent: number[] = []

  beforeAll(async () => {
    const log = longSessionLog()
    const toolCalls = Math.floor(TURNS / TOOL_TURN_INTERVAL) * TOOLS_PER_TOOL_TURN
    report.seed = { turns: TURNS, toolCalls, logMb: Math.round(log.length / 1024 / 1024 * 10) / 10 }
    scaffold = await launchWebScaffold({
      replayFixture: join(SNAPSHOT_DIR, 'session.jsonl'),
      // The synthetic window keeps the seeded compaction the only one, so the turn replays as recorded.
      replayContextWindow: 1_000_000_000,
    })
    await seedSession(scaffold, log, SESSION_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/session.prompt') promptSent.push(performance.now())
    })
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 600_000)

  afterAll(async () => {
    process.stdout.write(`WEB_LONG_SESSION_RESULT ${JSON.stringify(report, null, 2)}\n`)
    await browser?.close()
    await scaffold?.close()
  })

  /** Resolve when the Host appends the first `turn/start` past the seeded history. */
  function nextTurnStarted(): { promise: Promise<number>; dispose: () => void } {
    let dispose: () => void = () => {}
    const promise = new Promise<number>((resolve) => {
      dispose = scaffold.ctx.on('session/event', (session, event: SessionEvent) => {
        if (session.id !== SESSION_ID || event.type !== 'turn/start' || event.data.turn <= TURNS) return
        resolve(performance.now())
        dispose()
      })
    })
    return { promise, dispose }
  }

  /** Send from the composer; both Host waiters are armed before the key press. */
  async function send(prompt: string): Promise<{ sendMs: number; turnMs: Promise<number> }> {
    const input = page.locator('textarea').first()
    await input.fill(prompt)
    const settled = scaffold.whenTurnSettled(120_000)
    const started = nextTurnStarted()
    const sentBefore = promptSent.length
    const clickedAt = performance.now()
    await input.press('Enter')
    const sendMs = Math.round(await started.promise - clickedAt)
    // The browser's dispatch lag and the Host's acceptance lag, split at the request.
    const sentAt = promptSent.slice(sentBefore)[0] ?? clickedAt
    sendStages.push({ toRequestMs: Math.round(sentAt - clickedAt), requestToTurnMs: Math.round(sendMs - (sentAt - clickedAt)) })
    return { sendMs, turnMs: settled.then(() => Math.round(performance.now() - clickedAt)) }
  }

  it('accepts a message into the turn loop within budget, cold and warm', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-long-session-send'))
    const heapBeforeOpen = heapUsedMb()
    await page.getByRole('button', { name: 'Search sessions', exact: true }).click()
    await page.getByRole('textbox', { name: 'Search sessions...', exact: true }).fill('ULTRA_LONG_SENTINEL')
    const result = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
    await expect.poll(() => result.count(), { timeout: 60_000 }).toBeGreaterThan(0)
    const openedAt = performance.now()
    await result.first().click()
    await page.getByText(new RegExp(`^ULTRA_LONG answer ${String(TURNS)}:`)).waitFor({ timeout: 60_000 })
    report.openToRenderedMs = Math.round(performance.now() - openedAt)
    const heapAfterOpen = heapUsedMb()

    const cold = await send(PROMPT)
    report.coldSendMs = cold.sendMs
    report.coldTurnMs = await cold.turnMs
    const heapAfterCold = heapUsedMb()
    const warm = await send(PROMPT_TWO)
    report.warmSendMs = warm.sendMs
    report.warmTurnMs = await warm.turnMs
    const heapAfterWarm = heapUsedMb()
    report.sendStages = { cold: sendStages[0], warm: sendStages[1] }
    report.heapMb = { beforeOpen: heapBeforeOpen, afterOpen: heapAfterOpen, afterColdTurn: heapAfterCold, afterWarmTurn: heapAfterWarm }

    expect(report.coldSendMs).toBeLessThanOrEqual(SEND_BUDGET_MS)
    expect(report.warmSendMs).toBeLessThanOrEqual(SEND_BUDGET_MS)
    expect((heapAfterWarm - heapBeforeOpen) * 1024 * 1024).toBeLessThanOrEqual(HEAP_GROWTH_BUDGET_BYTES)
    expect(tripwire.warnings).toEqual([])
    expect(tripwire.pageErrors).toEqual([])
  }, 300_000)

  it('accepts a message into the turn loop within budget while large file searches run on the same Host', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-long-session-send-search'))
    // The heaviest Host-side search work — one grep whose 100,000 matches are
    // snapshotted, validated, and frozen in the registry — plus four broad
    // globs over the real package tree, all started on the real search tools
    // right before the composer sends.
    const scratch = await mkdtemp(join(tmpdir(), 'dsh-long-session-search-'))
    try {
      await writeFile(join(scratch, 'many.txt'), 'let word = "matched data";\n'.repeat(CONCURRENT_GREP_MATCHES))
      // The search tools belong to an agent's preset, so the searches run under
      // their own short-lived agent rather than the long session's.
      const searcher = await scaffold.ctx.agents.create({
        sessionId: SessionId('long-session-search'),
        setup: async (agentCtx) => {
          await scaffold.ctx.agentPresets.mount(agentCtx)
        },
      })
      try {
        const signal = new AbortController().signal
        const searchesStarted = performance.now()
        const searches = [
          scaffold.ctx.tools.execute({ signal, agent: searcher.agent, callId: CallId('long-session-search-grep'), name: 'grep', arguments: { pattern: 'word', path: join(scratch, 'many.txt') } }),
          ...Array.from({ length: 4 }, (_, index) =>
            scaffold.ctx.tools.execute({ signal, agent: searcher.agent, callId: CallId(`long-session-search-glob-${String(index)}`), name: 'glob', arguments: { pattern: '**/*.ts', path: PACKAGES_DIR } })),
        ]
        const underSearch = await send(PROMPT_THREE)
        report.underSearchSendMs = underSearch.sendMs
        report.sendStages.underSearch = sendStages[2]
        const results = await Promise.all(searches)
        report.concurrentSearchMs = Math.round(performance.now() - searchesStarted)
        report.concurrentSearchErrors = results.filter(result => result.isError).length
        const failed = results.find(result => result.isError)
        report.concurrentSearchErrorText = failed?.isError === true ? failed.error.message : undefined
        await underSearch.turnMs
      } finally {
        await searcher.dispose()
      }

      expect(report.concurrentSearchErrors).toBe(0)
      expect(report.underSearchSendMs).toBeLessThanOrEqual(SEND_BUDGET_MS)
      expect(tripwire.warnings).toEqual([])
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }, 300_000)
})
