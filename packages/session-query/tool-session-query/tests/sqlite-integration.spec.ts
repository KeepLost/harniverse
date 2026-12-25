import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage, CallId } from '@deepseek-ai/dsh-llm'
import SessionStore, {
  SESSION_FORMAT_VERSION,
  SessionId,
  type Session,
} from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as ToolSessionQuery from '@deepseek-ai/dsh-tool-session-query'

const temporaryDirectories: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

function fakeAgent(session: Session): Agent {
  return { id: session.id, session } as unknown as Agent
}

describe('tool-session-query with the real SQLite provider', () => {
  it('searches live prior-step history and a persisted same-workspace log', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-session-query-'))
    temporaryDirectories.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await ctx.plugin(SqliteSessionQueryEngine, { path: join(root, 'session-query.db') })
    await ctx.plugin(ToolSessionQuery)

    const persisted = SessionId('persisted')
    await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: persisted,
      createdAt: 1,
      cwd: '/work',
    })
    await ctx.sessionPersistence.append(persisted, [{
      type: 'user/message',
      seq: 0,
      time: 2,
      data: createUserMessage({
        content: [{ type: 'text', text: 'persisted integration needle' }],
        source: { kind: 'user' },
      }),
      surfaceOp: 'append',
    }, {
      type: 'session/title',
      seq: 1,
      time: 3,
      data: {
        title: 'Earlier integration title',
        messageSeqs: [],
        source: { kind: 'fallback' },
      },
    }, {
      type: 'session/title',
      seq: 2,
      time: 4,
      data: {
        title: 'Current persisted discovery title',
        messageSeqs: [],
        source: { kind: 'user' },
      },
    }, {
      type: 'turn/start',
      seq: 3,
      time: 50,
      data: { turn: 2 },
    }])

    const caller = ctx.sessions.create(SessionId('caller'), {
      meta: { createdAt: 10, cwd: '/work' },
    })
    caller.append('turn/start', { turn: 1 })
    caller.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'live integration needle' }], source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
    caller.append('step/start', { turn: 1, step: 1 })

    let call = 0
    const execute = (name: string, args: unknown) => ctx.tools.execute({
      name,
      arguments: args,
      callId: CallId(`integration-${++call}`),
      signal: new AbortController().signal,
      agent: fakeAgent(caller),
    })

    const sessions = await execute('session_search', { query: 'persisted integration needle' })
    expect(sessions.isError).toBe(false)
    expect(sessions.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
      .toContain('Session persisted')
    expect(sessions.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
      .toContain('Best match: seq 0')

    const byTitle = await execute('session_search', {
      title: 'Current persisted discovery title',
    })
    expect(byTitle.isError).toBe(false)
    const byTitleText = byTitle.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(byTitleText).toContain('Session persisted')
    expect(byTitleText).toContain('Current title: Current persisted discovery title')
    expect(byTitleText).not.toContain('Best match:')
    expect(byTitleText).not.toContain('Snippet:')

    const staleTitle = await execute('session_search', { title: 'Earlier integration title' })
    expect(staleTitle.isError).toBe(false)
    expect(staleTitle.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
      .toBe('No sessions found for the requested discovery filters.')

    const byCreation = await execute('session_search', {
      created_at_from: '1970-01-01T00:00:00.001Z',
      created_at_to: '1970-01-01T00:00:00.001Z',
    })
    expect(byCreation.isError).toBe(false)
    expect(byCreation.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
      .toContain('Session persisted')

    const byRawActivity = await execute('session_search', {
      active_at_from: '1970-01-01T00:00:00.050Z',
      active_at_to: '1970-01-01T00:00:00.050Z',
    })
    expect(byRawActivity.isError).toBe(false)
    const byRawActivityText = byRawActivity.content
      .map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(byRawActivityText).toContain('Session persisted')
    expect(byRawActivityText).toContain('Matched activity: 1970-01-01T00:00:00.050Z')

    const rawTail = await execute('session_inspect', { view: 'history', session_id: persisted, limit: 3 })
    expect(rawTail.isError).toBe(false)
    const rawTailText = rawTail.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(rawTailText).toContain('Raw log tail (3)')
    expect(rawTailText).toContain('"type": "session/title"')
    expect(rawTailText).toContain('"type": "turn/start"')

    const rawWindow = await execute('session_inspect', {
      view: 'event',
      session_id: persisted,
      seq: 2,
      before: 1,
      after: 1,
    })
    expect(rawWindow.isError).toBe(false)
    const rawWindowText = rawWindow.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(rawWindowText).toContain('Raw log window (3)')
    expect(rawWindowText).toContain('Earlier integration title')
    expect(rawWindowText).toContain('Current persisted discovery title')
    expect(rawWindowText).toContain('"type": "turn/start"')
    const persistedEvents = await execute('session_search', {
      session_ids: [persisted],
      query: 'persisted integration needle',
    })
    expect(persistedEvents.isError).toBe(false)
    expect(persistedEvents.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
      .toContain('seq 0')
    const persistedStatus = await execute('session_inspect', { view: 'summary', session_id: persisted })
    expect(persistedStatus.isError).toBe(false)
    const statusText = persistedStatus.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(statusText).toContain('Availability: persisted')
    expect(statusText).toContain('Loaded: no')
    expect(statusText).toContain('Running: no')
    const liveEvents = await execute('session_search', { session_ids: [caller.id], query: 'live integration needle' })
    expect(liveEvents.isError).toBe(false)
    expect(liveEvents.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
      .toContain('seq 1')
  })

  it('passes finite fractional epoch-millisecond bounds through SQLite comparisons', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-session-query-fractional-'))
    temporaryDirectories.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await ctx.plugin(SqliteSessionQueryEngine, { path: join(root, 'session-query.db') })
    await ctx.plugin(ToolSessionQuery)

    const base = Date.parse('2026-07-24T00:00:00.000Z')
    const persisted = SessionId('fractional-persisted')
    await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: persisted,
      createdAt: base,
      cwd: '/work',
    })
    await ctx.sessionPersistence.append(persisted, [
      {
        type: 'user/message',
        seq: 0,
        time: base + 123,
        data: createUserMessage({
          content: [{ type: 'text', text: 'fractional integration needle' }],
          source: { kind: 'user' },
        }),
        surfaceOp: 'append',
      },
      {
        type: 'user/message',
        seq: 1,
        time: base + 124,
        data: createUserMessage({
          content: [{ type: 'text', text: 'fractional integration needle' }],
          source: { kind: 'user' },
        }),
        surfaceOp: 'append',
      },
      {
        type: 'user/message',
        seq: 2,
        time: -124,
        data: createUserMessage({
          content: [{ type: 'text', text: 'pre-epoch fractional needle' }],
          source: { kind: 'user' },
        }),
        surfaceOp: 'append',
      },
      {
        type: 'user/message',
        seq: 3,
        time: -123,
        data: createUserMessage({
          content: [{ type: 'text', text: 'pre-epoch fractional needle' }],
          source: { kind: 'user' },
        }),
        surfaceOp: 'append',
      },
    ])

    const caller = ctx.sessions.create(SessionId('fractional-caller'), {
      meta: { createdAt: base + 1_000, cwd: '/work' },
    })
    let call = 0
    const execute = (args: unknown) => ctx.tools.execute({
      name: 'session_search',
      arguments: args,
      callId: CallId(`fractional-integration-${++call}`),
      signal: new AbortController().signal,
      agent: fakeAgent(caller),
    })

    const lowerBound = await execute({
      session_ids: [persisted],
      query: 'fractional integration needle',
      event_time_from: '2026-07-24T00:00:00.12300001Z',
    })
    expect(lowerBound.isError).toBe(false)
    const lowerText = lowerBound.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(lowerText).toContain('seq 1')
    expect(lowerText).not.toContain('seq 0')

    const upperBound = await execute({
      session_ids: [persisted],
      query: 'fractional integration needle',
      event_time_to: '2026-07-24T08:00:00.1239999+08:00',
    })
    expect(upperBound.isError).toBe(false)
    const upperText = upperBound.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(upperText).toContain('seq 0')
    expect(upperText).not.toContain('seq 1')

    const emptySameMillisecond = await execute({
      session_ids: [persisted],
      query: 'fractional integration needle',
      event_time_from: '2026-07-24T00:00:00.12300001Z',
      event_time_to: '2026-07-24T08:00:00.1239999+08:00',
    })
    expect(emptySameMillisecond.isError).toBe(false)
    expect(emptySameMillisecond.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
      .toContain('No prior event matches found.')

    const preEpochLower = await execute({
      session_ids: [persisted],
      query: 'pre-epoch fractional needle',
      event_time_from: '1969-12-31T23:59:59.87600001Z',
    })
    expect(preEpochLower.isError).toBe(false)
    const preEpochLowerText = preEpochLower.content
      .map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(preEpochLowerText).toContain('seq 3')
    expect(preEpochLowerText).not.toContain('seq 2')

    const preEpochUpper = await execute({
      session_ids: [persisted],
      query: 'pre-epoch fractional needle',
      event_time_to: '1969-12-31T19:59:59.8769999-04:00',
    })
    expect(preEpochUpper.isError).toBe(false)
    const preEpochUpperText = preEpochUpper.content
      .map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(preEpochUpperText).toContain('seq 2')
    expect(preEpochUpperText).not.toContain('seq 3')
  })

  it('matches CJK sub-word queries across live and persisted documents', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-session-query-'))
    temporaryDirectories.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await ctx.plugin(SqliteSessionQueryEngine, { path: join(root, 'session-query.db') })
    await ctx.plugin(ToolSessionQuery)

    const persisted = SessionId('cjk-persisted')
    await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: persisted,
      createdAt: 1,
      cwd: '/work',
    })
    await ctx.sessionPersistence.append(persisted, [{
      type: 'user/message',
      seq: 0,
      time: 2,
      data: createUserMessage({
        content: [{ type: 'text', text: '我们昨天讨论了压缩历史的问题' }],
        source: { kind: 'user' },
      }),
      surfaceOp: 'append',
    }])

    const caller = ctx.sessions.create(SessionId('cjk-caller'), {
      meta: { createdAt: 10, cwd: '/work' },
    })
    caller.append('turn/start', { turn: 1 })
    caller.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: '回放日志里记录了压缩配置' }], source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
    caller.append('step/start', { turn: 1, step: 1 })

    let call = 0
    const execute = (name: string, args: unknown) => ctx.tools.execute({
      name,
      arguments: args,
      callId: CallId(`cjk-integration-${++call}`),
      signal: new AbortController().signal,
      agent: fakeAgent(caller),
    })

    const doubleCharacter = await execute('session_search', { query: '压缩' })
    expect(doubleCharacter.isError).toBe(false)
    const doubleText = doubleCharacter.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(doubleText).toContain('Session cjk-persisted')
    expect(doubleText).not.toContain('Session cjk-caller')

    const phrase = await execute('session_search', { query: '压缩历史' })
    expect(phrase.isError).toBe(false)
    const phraseText = phrase.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(phraseText).toContain('Session cjk-persisted')
    expect(phraseText).not.toContain('Session cjk-caller')

    // A sentence no event holds still recalls the session that shares one of
    // its two-character windows; a sentence sharing none matches nothing.
    const shared = await execute('session_search', { query: '解压缩包' })
    expect(shared.isError).toBe(false)
    expect(shared.content.map(block => block.type === 'text' ? block.text : '').join('\n')).toContain('Session cjk-persisted')
    const absent = await execute('session_search', { query: '解压安装' })
    expect(absent.isError).toBe(false)
    expect(absent.content.map(block => block.type === 'text' ? block.text : '').join('\n')).toContain('No prior session matches found.')

    const mixedScript = await execute('session_search', { query: '压缩 问题' })
    expect(mixedScript.isError).toBe(false)
    expect(mixedScript.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
      .toContain('Session cjk-persisted')
    expect(mixedScript.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
      .not.toContain('Session cjk-caller')
  })

  it('presents CJK snippets as the original prose', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-session-query-'))
    temporaryDirectories.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await ctx.plugin(SqliteSessionQueryEngine, { path: join(root, 'session-query.db') })
    await ctx.plugin(ToolSessionQuery)

    const prose = '我们昨天讨论了压缩历史的问题 归档 会话'
    const persisted = SessionId('snippet-persisted')
    await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: persisted,
      createdAt: 1,
      cwd: '/work',
    })
    await ctx.sessionPersistence.append(persisted, [{
      type: 'user/message',
      seq: 0,
      time: 2,
      data: createUserMessage({ content: [{ type: 'text', text: prose }], source: { kind: 'user' } }),
      surfaceOp: 'append',
    }])

    const caller = ctx.sessions.create(SessionId('snippet-caller'), {
      meta: { createdAt: 10, cwd: '/work' },
    })
    caller.append('turn/start', { turn: 1 })
    caller.append('step/start', { turn: 1, step: 1 })

    const search = await ctx.tools.execute({
      name: 'session_search',
      arguments: { query: '压缩' },
      callId: CallId('snippet-integration-1'),
      signal: new AbortController().signal,
      agent: fakeAgent(caller),
    })
    expect(search.isError).toBe(false)
    const text = search.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    // Bigram folding is an index-side encoding for CJK sub-word recall. It must
    // never reach the model: no duplicated characters, no eaten author spaces.
    expect(text).toContain(`Snippet: ${prose}`)
  })
  it('folds identifier humps, lists rounds, ranks split terms, and names the calling session', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-session-query-merged-'))
    temporaryDirectories.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await ctx.plugin(SqliteSessionQueryEngine, { path: join(root, 'session-query.db') })
    await ctx.plugin(ToolSessionQuery)

    const caller = ctx.sessions.create(SessionId('merged'), { meta: { createdAt: 10, cwd: '/work' } })
    caller.append('turn/start', { turn: 1 })
    const needle = caller.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'needle only' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    const reply = caller.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'Fixed in renderLoginPage' }],
        source: { provider: 'p', model: 'm' },
      }),
    }, { surfaceOp: 'append' })
    // One committed round replaces both messages.
    const compactionId = 'merged-round' as never
    caller.append('compaction/start', { compactionId, turn: 1 })
    const summary = caller.append('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text: 'integration summary' }],
      shadowedRange: { start: needle.seq, end: reply.seq },
      shadowedSeqs: [needle.seq, reply.seq],
      shadowedTokenCount: 12,
      provider: 'p',
      model: 'm',
    } as never)
    caller.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'integration summary' }],
        source: { kind: 'plugin', plugin: 'compact', compactionId } as never,
      }),
      { surfaceOp: { op: 'replace', start: needle.seq, end: reply.seq }, sourceEventSeqs: [needle.seq, summary.seq, reply.seq] },
    )
    caller.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    caller.append('turn/start', { turn: 2 })
    const thread = caller.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'thread only' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    caller.append('step/start', { turn: 2, step: 1 })

    let call = 0
    const text = async (name: string, args: unknown): Promise<string> => {
      const result = await ctx.tools.execute({
        name,
        arguments: args,
        callId: CallId(`merged-${++call}`),
        signal: new AbortController().signal,
        agent: fakeAgent(caller),
      })
      expect(result.isError).toBe(false)
      return result.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    }

    // One hump of the identifier reaches it through the real index.
    expect(await text('session_search', { session_ids: ['current'], query: 'LoginPage' })).toContain(`1. seq ${reply.seq}`)
    expect(await text('session_search', { session_ids: ['current'], query: 'renderloginpage' }))
      .toContain('No prior event matches found.')

    // The calling session lists its round through the literal `current`.
    const rounds = await text('session_search', { session_ids: ['current'], event_types: ['compaction/summary'] })
    expect(rounds).toContain(`1. seq ${summary.seq} | compaction/summary | log-only | `)
    expect(rounds).toContain(`Compaction round: covers seq ${needle.seq}–${reply.seq} (~12 tokens)`)
    expect(await text('session_inspect', { view: 'event', seq: summary.seq })).toContain(
      `It covers seq ${needle.seq}–${reply.seq}: 2 events, ~12 tokens. It folds in no earlier round.`,
    )

    // No event holds both terms: the events that hold one of them follow the
    // strongest first, and ties fall back to the newest event first.
    const split = await text('session_search', { session_ids: ['current'], query: 'needle thread' })
    expect(split).not.toContain('partial')
    expect(split).toContain(`1. seq ${thread.seq} | `)
    expect(split).toContain(`2. seq ${needle.seq} | `)

    // Across sessions the caller is omitted, so its exclusive matches are named.
    expect(await text('session_search', { query: 'needle thread' }))
      .toContain('Matches were found only in the current session. Pass session_ids: ["current"] to list its matching events.')
  })

})
