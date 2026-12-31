/**
 * Wire-protocol coverage over the isomorphic point: InProcessApiClient →
 * toFetchHandler(scripted impl) runs the real envelope wrap/unwrap, zod
 * two-level parse, rpcId discipline, and SSE framing with no network and no
 * browser. Each case scripts its own minimal ApiProxy.
 */

import { describe, expect, it, vi } from 'vitest'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ApiProxy, BrowserStreamFrame, GoalRef, HoldStreamFrame, HostFrame, MuxFrame, RpcMessage, RpcRequest, RpcResponse, StreamsFrame, TerminalStreamFrame, UsageStreamFrame, WorkspaceFileWatchFrame } from '@deepseek-ai/dsh-host-apiproxy'
import type { AuthenticationPrincipal } from '@deepseek-ai/dsh-host-apiproxy'
import { ALL_AUTHENTICATION_CAPABILITIES } from '@deepseek-ai/dsh-authentication'
import type { TerminalAttachmentId, WebTerminalId, WebTerminalInfo } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { BrowserAttachmentId, HostBrowserPageId } from '@deepseek-ai/dsh-api-browser-controller/types'
import { InProcessApiClient, RpcId, toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'
import { JobId } from '@deepseek-ai/dsh-jobs'

const sid = (id: string): SessionId => id as SessionId

function ok<T>(request: RpcRequest<unknown>, value: T): Promise<RpcResponse<T>> {
  return Promise.resolve({ rpcId: request.rpcId, result: { ok: true, value } })
}

/** Scripted impl: every method resolves an empty-ish OK unless a case overrides it. */
function scriptedApi(overrides: {
  sessions?: Partial<ApiProxy['sessions']>
  subagents?: Partial<ApiProxy['subagents']>
  host?: Partial<ApiProxy['host']>
  skills?: Partial<ApiProxy['skills']>
  agentPresets?: Partial<ApiProxy['agentPresets']>
  tools?: Partial<ApiProxy['tools']>
  events?: Partial<ApiProxy['events']>
  goals?: Partial<ApiProxy['goals']>
  settings?: Partial<ApiProxy['settings']>
  credentials?: Partial<ApiProxy['credentials']>
  llm?: Partial<ApiProxy['llm']>
  workspaceFiles?: Partial<NonNullable<ApiProxy['workspaceFiles']>>
  workspaceGit?: Partial<NonNullable<ApiProxy['workspaceGit']>>
  usage?: Partial<NonNullable<ApiProxy['usage']>>
  api?: Partial<NonNullable<ApiProxy['api']>>
  operations?: Partial<NonNullable<ApiProxy['operations']>>
  jobs?: Partial<NonNullable<ApiProxy['jobs']>>
  artifacts?: Partial<NonNullable<ApiProxy['artifacts']>>
  respond?: ApiProxy['respond']
} = {}): ApiProxy {
  async function *empty<F>(): AsyncGenerator<RpcRequest<F>> { /* no frames */ }
  const err = <T>(r: RpcRequest<unknown>): Promise<RpcResponse<T>> =>
    Promise.resolve({ rpcId: r.rpcId, result: { ok: false, error: { code: 'internal' as const, message: 'stub', details: {} } } })
  return {
    api: {
      describe: r => ok(r, { version: 1 as const, methods: [] }),
      ...overrides.api,
    },
    operations: {
      get: r => ok(r, {
        operationId: r.payload.operationId,
        kind: 'session.prompt' as const,
        status: 'running' as const,
        acceptedAt: 11,
      }),
      ...overrides.operations,
    },
    sessions: {
      list: r => ok(r, { items: [] }),
      search: r => ok(r, { items: [], hasMore: false }),
      create: r => ok(r, { sessionId: sid('s-new') }),
      history: r => ok(r, {
        events: [],
        hasMore: false,
        modelSelection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      }),
      status: r => ok(r, {
        sessionId: r.payload.sessionId,
        bootId: 'test-boot' as never,
        attached: false,
        running: false,
        closing: false,
        lastSeq: -1,
        queue: [],
        jobs: [],
        interactions: [],
      }),
      workStatus: r => ok(r, { messageId: r.payload.messageId, status: { state: 'unknown' as const } }),
      models: r => ok(r, {
        current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
        routable: true,
        groups: [],
        failures: [],
      }),
      selectModel: r => ok(r, {
        selected: { provider: r.payload.provider, model: r.payload.model },
      }),
      rename: r => ok(r, { title: 'renamed', seq: 0 }),
      fork: r => ok(r, { sessionId: sid('s-fork') }),
      prompt: r => ok(r, { accepted: true as const, messageId: MessageId('m-prompt'), operationId: 'operation:prompt' }),
      attachment: r => ok(r, {
        attachment: { attachmentId: 'a' as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
        data: 'AA==',
      }),
      updateQueue: r => ok(r, {
        accepted: true as const,
        messageId: r.payload.itemId,
        status: { state: 'queued' as const, delivery: 'queue' as const },
      }),
      cancel: r => ok(r, { accepted: true as const }),
      close: r => ok(r, { closed: true as const }),
      delete: r => ok(r, { deleted: true as const, attachmentsRetained: true as const }),
      ...overrides.sessions,
    },
    subagents: {
      list: r => ok(r, { entries: [], parentAvailable: false }),
      profiles: r => ok(r, { profiles: [] }),
      history: r => ok(r, { events: [], hasMore: false }),
      prompt: r => ok(r, { messageId: 'message-1' as never, operationId: 'operation:subagent' }),
      interrupt: r => ok(r, { accepted: true as const }),
      ...overrides.subagents,
    },
    host: {
      describe: r => ok(r, {
        bootId: 'test-boot' as never, version: '0-test', cwd: '/t', attachedSessions: 0, canOpenPath: true,
      }),
      pickDirectory: r => ok(r, { path: null }),
      listDirectory: r => ok(r, { path: '/t', home: '/t', crumbs: [], entries: [], truncated: false }),
      createDirectory: r => ok(r, { path: '/t/new' }),
      openPath: r => ok(r, { opened: true as const }),
      ...overrides.host,
    },
    workspace: {
      list: r => ok(r, { items: [], archivedSessionIds: [], pinnedSessionIds: [] }),
      create: r => ok(r, { workspace: { workspaceId: 'w1' as never, path: '/t', title: 't', sessionIds: [], createdAt: '0', updatedAt: '0' }, created: true }),
      rename: r => ok(r, { workspace: { workspaceId: 'w1' as never, path: '/t', title: 't', sessionIds: [], createdAt: '0', updatedAt: '0' } }),
      delete: r => ok(r, { deleted: true as const }),
      insertBefore: r => ok(r, { workspaceIds: [r.payload.workspaceId] }),
      insertSessionBefore: r => ok(r, { workspace: { workspaceId: 'w1' as never, path: '/t', title: 't', sessionIds: [], createdAt: '0', updatedAt: '0' } }),
      archiveSession: r => ok(r, { archivedSessionIds: [r.payload.sessionId] }),
      unarchiveSession: r => ok(r, { archivedSessionIds: [] }),
      archiveAllSessions: r => ok(r, { archivedSessionIds: [], newlyArchivedSessionIds: [] }),
      pinSession: r => ok(r, { pinnedSessionIds: [r.payload.sessionId] }),
      unpinSession: r => ok(r, { pinnedSessionIds: [] }),
    },
    workspaceFiles: {
      list: r => ok(r, { path: r.payload.path ?? '.', entries: [], truncated: false }),
      search: r => ok(r, { entries: [{ name: r.payload.query, path: r.payload.query, kind: 'file' as const }], truncated: false }),
      read: r => ok(r, { path: r.payload.path, content: 'stub', bytes: 4, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const }),
      readBinary: r => ok(r, { path: r.payload.path, dataBase64: 'AA==', mediaType: 'image/png', bytes: 1 }),
      stat: r => ok(r, { absolutePath: `/w/${r.payload.path}`, version: '1', bytes: 0 }),
      readBytes: r => ok(r, { path: r.payload.path, offset: 0, dataBase64: 'AA==', bytes: 1, eof: true }),
      watchFiles: () => empty<WorkspaceFileWatchFrame>(),
      ...overrides.workspaceFiles,
    },
    workspaceGit: {
      status: r => ok(r, { branch: 'main', upstream: null, ahead: null, behind: null, entries: [], truncated: false }),
      commits: r => ok(r, { commits: [], truncated: false }),
      diff: r => ok(r, { diff: '', truncated: false }),
      commitFiles: r => ok(r, { files: [], truncated: false }),
      commitDiff: r => ok(r, { diff: '', truncated: false }),
      ...overrides.workspaceGit,
    },
    skills: { list: r => ok(r, { skills: [] }), ...overrides.skills },
    agentPresets: {
      list: r => ok(r, { presets: [], authorable: false, hasDocument: false }),
      read: r => ok(r, { agentPreset: r.payload.agentPreset, trust: 'user' as const, content: '' }),
      copy: r => ok(r, { agentPreset: r.payload.agentPreset }),
      openDocument: r => ok(r, { opened: true as const }),
      remove: r => ok(r, {}),
      choices: r => ok(r, { agentPreset: r.payload.agentPreset, trust: 'user' as const, choices: [] }),
      ...overrides.agentPresets,
    },
    tools: {
      plan: r => ok(r, { sessionId: r.payload.sessionId, plan: null }),
      applyPlan: r => ok(r, { sessionId: r.payload.sessionId, plan: PLAN_STUB }),
      ...overrides.tools,
    },
    goals: {
      create: err,
      edit: err,
      pause: err,
      resume: err,
      complete: err,
      clear: err,
      ...overrides.goals,
    },
    settings: {
      describe: r => ok(r, { writable: true, hasDocument: false, namespaces: [] }),
      openDocument: r => ok(r, { opened: true as const }),
      update: err,
      replace: err,
      mutate: err,
      ...overrides.settings,
    },
    credentials: {
      describe: r => ok(r, { credentials: {} }),
      set: err,
      unset: err,
      ...overrides.credentials,
    },
    llm: {
      providers: r => ok(r, { providers: [] }),
      models: r => ok(r, { groups: [], failures: [] }),
      modelProfiles: r => ok(r, { defaultProfileId: 'unrestricted', profiles: [] }),
      discoverModels: err,
      ...overrides.llm,
    },
    events: {
      adopt: r => ok(r, {}),
      mux: () => empty<MuxFrame>(),
      host: () => empty<HostFrame>(),
      terminal: () => empty<TerminalStreamFrame>(),
      hold: () => empty<HoldStreamFrame>(),
      browser: () => empty<BrowserStreamFrame>(),
      streams: () => empty<StreamsFrame>(),
      streamsOpen: r => ok(r, { sub: 'sub-1' }),
      streamsClose: r => ok(r, {}),
      ...overrides.events,
    },
    ...overrides.usage === undefined ? {} : {
      usage: {
        read: r => err(r),
        summarize: r => err(r),
        stream: () => empty<UsageStreamFrame>(),
        ...(overrides.usage === undefined ? {} : overrides.usage),
      },
    },
    ...overrides.jobs === undefined ? {} : {
      jobs: {
        follow: r => err(r),
        kill: r => err(r),
        readOutput: r => err(r),
        ...overrides.jobs,
      },
    },
    ...overrides.artifacts === undefined ? {} : {
      artifacts: { read: r => err(r), ...overrides.artifacts },
    },
    respond: overrides.respond ?? (() => Promise.resolve({ accepted: false as const, reason: 'not-pending' as const })),
    downloads: {
      sessionLog: async () => new Response('stub', { status: 404 }),
      sessionMarkdown: async () => new Response('stub', { status: 404 }),
      pluginPackage: async () => new Response('stub', { status: 404 }),
    },
  }
}

function client(api: ApiProxy, timeoutMs?: number): InProcessApiClient {
  return new InProcessApiClient(toFetchHandler(api), timeoutMs)
}

/** Wrap one scripted method to record its invocation into `seen` before responding. */
function recorderInto(seen: { method: string; payload: unknown }[]) {
  return <P, V>(method: string, respond: (r: RpcRequest<P>) => Promise<RpcResponse<V>>) =>
    (r: RpcRequest<P>): Promise<RpcResponse<V>> => {
      seen.push({ method, payload: r.payload })
      return respond(r)
    }
}

/** One committed plan the fixture answers an apply with; its content is not this carrier's concern. */
const PLAN_STUB = {
  revision: 1, catalog: '', template: 'chat', templates: ['chat'], members: [], bytes: 0, headerChanged: false, running: false,
} as const
/** A draft the editor sends: the committed revision, the catalog it saw, and one member override. */
const DRAFT = { template: 'chat', revision: 1, catalog: '', changeId: 'c1', overrides: [{ id: 'bash', mode: 'resident', native: false }] } as const
describe('unary round trip', () => {
  it('carries payload out and value back through the full wire form', async () => {
    let seen: RpcRequest<{ cursor?: string }> | undefined
    const api = scriptedApi({
      sessions: {
        list: (r) => {
          seen = r
          return ok(r, { items: [{ sessionId: sid('s1'), updatedAt: 7, running: false, blank: false }] })
        },
      },
    })
    const response = await client(api).sessions.list({ cursor: 'c1' })
    // Impl received the narrow form with a minted id; client returned the same id and value.
    expect(seen?.payload).toEqual({ cursor: 'c1' })
    expect(seen?.rpcId).toBeTruthy()
    expect(response.rpcId).toBe(seen?.rpcId)
    expect(response.result).toEqual({ ok: true, value: { items: [{ sessionId: 's1', updatedAt: 7, running: false, blank: false }] } })
  })

  it('round-trips a usage read and summary through their handler rows and value schemas', async () => {
    const row = {
      family: 'llm' as const, sessionId: sid('s1'), seq: 4, time: 4000, turn: 1, step: 1, kind: 'step' as const,
      provider: 'deepseek', model: 'chat', inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      finish: 'tool-calls', attempts: 2, retries: 1, ttftMs: 300, decodeMs: 500, durationMs: 900, code: '', status: null, endpoint: 'https://api.deepseek.com',
      params: null, parentSessionId: null, origin: null, delegationDepth: null, agentProfile: null,
    }
    const attempt = {
      family: 'attempt' as const, sessionId: sid('s1'), seq: 2, time: 2000, turn: 1, step: 1,
      provider: 'deepseek', model: 'chat', api: 'openai-completions', endpoint: 'https://api.deepseek.com', attempt: 1, outcome: 'http-error' as const,
      status: 429, code: 'RATE_LIMIT', durationMs: 120, requestBytes: 420, retryAfterMs: 1500,
      parentSessionId: null, origin: null, delegationDepth: null, agentProfile: null,
    }
    const page = { rows: [attempt, row], deletions: [{ sessionId: sid('gone'), deletedAt: 9 }], pendingSessions: 1, nextCursor: 'next', restarted: true as const }
    const ttft = { count: 1, min: 300, p50: 300, p95: 300, p99: 300, max: 300, mean: 300 }
    const summary = {
      family: 'llm' as const,
      rows: [{
        model: 'chat', finish: 'tool-calls', requests: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
        firstTime: 4000, lastTime: 4000, stats: { ttftMs: ttft },
      }],
      totals: {
        requests: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
        firstTime: 4000, lastTime: 4000, stats: { ttftMs: ttft },
      },
      pendingSessions: 1,
    }
    const seen: { method: string; payload: unknown }[] = []
    const api = scriptedApi({
      usage: {
        read: recorderInto(seen)('usage.read', r => ok(r, page)),
        summarize: recorderInto(seen)('usage.summary', r => ok(r, summary)),
      },
    })
    const c = client(api)
    expect((await c.usage.read({ after: 'cursor', limit: 5, family: 'llm' })).result).toEqual({ ok: true, value: page })
    expect((await c.usage.summarize({ family: 'llm', by: ['model', 'finish'], stats: ['ttftMs'] })).result).toEqual({ ok: true, value: summary })
    expect(seen).toEqual([
      { method: 'usage.read', payload: { after: 'cursor', limit: 5, family: 'llm' } },
      { method: 'usage.summary', payload: { family: 'llm', by: ['model', 'finish'], stats: ['ttftMs'] } },
    ])
    // An unknown field is refused at the handler schema.
    expect((await c.usage.read({ sessionId: 's1' } as never)).result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })

  it('round-trips a trimmed session search query, its continuation, and bounded result metadata', async () => {
    let seen: RpcRequest<{ query: string; cursor?: string }> | undefined
    const api = scriptedApi({
      sessions: {
        search: (request) => {
          seen = request
          return ok(request, {
            items: [{ sessionId: sid('s1'), seq: 1, time: 2, type: 'user/message', surface: 'current', snippet: 'matching message text' }],
            hasMore: true,
            nextCursor: 'offset-20',
          })
        },
      },
    })
    const response = await client(api).sessions.search({ query: '  message text  ', cursor: 'offset-0' })
    expect(seen?.payload).toEqual({ query: 'message text', cursor: 'offset-0' })
    expect(response.result).toEqual({
      ok: true,
      value: {
        items: [{ sessionId: 's1', seq: 1, time: 2, type: 'user/message', surface: 'current', snippet: 'matching message text' }],
        hasMore: true,
        nextCursor: 'offset-20',
      },
    })
  })

  it('rejects an overlong session-search snippet at the client value boundary', async () => {
    const api = scriptedApi({
      sessions: {
        search: request => ok(request, {
          items: [{ sessionId: sid('s1'), seq: 1, time: 2, type: 'user/message', surface: 'current', snippet: '😀'.repeat(241) }],
          hasMore: false,
        }),
      },
    })

    await expect(client(api).sessions.search({ query: 'message' }))
      .rejects.toThrow(/240 Unicode code points/)
  })

  it('routes session fork with its optional cut anchor through the wire', async () => {
    let seen: RpcRequest<{ sessionId: SessionId; atSeq?: number }> | undefined
    const api = scriptedApi({
      sessions: {
        fork: (request) => {
          seen = request
          return ok(request, { sessionId: sid('s-child') })
        },
      },
    })
    const response = await client(api).sessions.fork({ sessionId: sid('s-parent'), atSeq: 7 })
    expect(seen?.payload).toEqual({ sessionId: 's-parent', atSeq: 7 })
    expect(response.result).toEqual({ ok: true, value: { sessionId: 's-child' } })
  })

  it('routes workspace rename, delete, and ordering through the wire', async () => {
    const api = scriptedApi()
    const c = client(api)
    const renamed = await c.workspace.rename({ workspaceId: 'w1' as never, title: 'next' })
    expect(renamed.result.ok).toBe(true)
    const blankTitle = await c.workspace.rename({ workspaceId: 'w1' as never, title: '   ' })
    expect(blankTitle.result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    const deleted = await c.workspace.delete({ workspaceId: 'w1' as never })
    expect(deleted.result).toEqual({ ok: true, value: { deleted: true } })
    const workspaceOrder = await c.workspace.insertBefore({
      workspaceId: 'w1' as never,
      beforeWorkspaceId: 'w2' as never,
    })
    expect(workspaceOrder.result).toEqual({ ok: true, value: { workspaceIds: ['w1'] } })
    const anchored = await c.workspace.insertSessionBefore({ workspaceId: 'w1' as never, sessionId: sid('s1'), beforeSessionId: sid('s2') })
    expect(anchored.result.ok).toBe(true)
    const appended = await c.workspace.insertSessionBefore({ workspaceId: 'w1' as never, sessionId: sid('s1') })
    expect(appended.result.ok).toBe(true)
  })

  it('routes the agent-preset roster and switch through the wire', async () => {
    const c = client(scriptedApi())

    const listed = await c.agentPresets.list({})
    expect(listed.result).toEqual({ ok: true, value: { presets: [], authorable: false, hasDocument: false } })
    // What one Profile asks before a session starts crosses the same wire,
    // with the Profile's trust so a picker knows whose copy to localize.
    const asked = await c.agentPresets.choices({ agentPreset: 'mine' })
    expect(asked.result).toEqual({ ok: true, value: { agentPreset: 'mine', trust: 'user', choices: [] } })

    // The switch carries the session it is about: the host refuses one whose
    // conversation has started, and it can only know which by id.
  })

  it('routes a tool plan read and change through the wire', async () => {
    const c = client(scriptedApi())
    // A read without a draft returns the committed state; the same route with
    // a draft previews, and the change route commits it under the same id.
    expect((await c.tools.plan({ sessionId: sid('s1') })).result).toEqual({ ok: true, value: { sessionId: 's1', plan: null } })
    expect((await c.tools.applyPlan({ sessionId: sid('s1'), draft: DRAFT })).result)
      .toEqual({ ok: true, value: { sessionId: 's1', plan: PLAN_STUB } })
  })

  it('reports every optional Host face as unavailable rather than crashing', async () => {
    // A legacy hand-built proxy may omit these faces entirely. Each route must
    // answer with its own stated unavailability, not a transport failure.
    const { api: _api, operations: _operations, workspaceFiles: _files, workspaceGit: _git, usage: _usage, ...bare } = scriptedApi()
    const c = client(bare)
    const reasonOf = (result: RpcResponse<unknown>['result']): string =>
      result.ok ? 'unexpectedly ok' : result.error.message

    expect(reasonOf((await c.api?.describe({}))?.result ?? { ok: true, value: 0 }))
      .toBe('API contract discovery is unavailable')
    expect(reasonOf((await c.operations?.get({ operationId: 'o1' }))?.result ?? { ok: true, value: 0 }))
      .toBe('operation lookup is unavailable')
    expect(reasonOf((await c.usage.read({}))?.result ?? { ok: true, value: 0 })).toBe('the usage ledger is unavailable')
    expect(reasonOf((await c.usage.summarize({ family: 'llm' }))?.result ?? { ok: true, value: 0 })).toBe('the usage ledger is unavailable')

    const workspaceId = 'w1' as never
    for (const result of [
      (await c.workspaceFiles.list({ workspaceId, path: '.' })).result,
      (await c.workspaceFiles.search({ workspaceId, query: 'x' })).result,
      (await c.workspaceFiles.read({ workspaceId, path: 'a.md' })).result,
      (await c.workspaceFiles.readBinary({ workspaceId, path: 'a.png' })).result,
      (await c.workspaceFiles.stat({ workspaceId, path: 'a.bin' })).result,
      (await c.workspaceFiles.readBytes({ workspaceId, path: 'a.bin', offset: 0, length: 4 })).result,
    ]) expect(reasonOf(result)).toBe('workspace file inspection is unavailable')

    const hash = 'a'.repeat(40)
    for (const result of [
      (await c.workspaceGit.status({ workspaceId })).result,
      (await c.workspaceGit.commits({ workspaceId })).result,
      (await c.workspaceGit.diff({ workspaceId, path: 'a.md' })).result,
      (await c.workspaceGit.commitFiles({ workspaceId, hash })).result,
      (await c.workspaceGit.commitDiff({ workspaceId, hash, path: 'a.md' })).result,
    ]) expect(reasonOf(result)).toBe('workspace Git inspection is unavailable')

    expect(reasonOf((await c.jobs.follow({ sessionId: sid('s1'), jobId: JobId('bash-1') })).result ?? { ok: true, value: 0 }))
      .toBe('job follow is unavailable')
    expect(reasonOf((await c.jobs.kill({ sessionId: sid('s1'), jobId: JobId('bash-1') })).result ?? { ok: true, value: 0 }))
      .toBe('job kill is unavailable')
    expect(reasonOf((await c.jobs.readOutput({ sessionId: sid('s1'), jobId: JobId('bash-1'), stream: 'stdout' })).result ?? { ok: true, value: 0 }))
      .toBe('job output paging is unavailable')
    expect(reasonOf((await c.artifacts.read({ sessionId: sid('s1'), locator: 'spill://grep-66' })).result ?? { ok: true, value: 0 }))
      .toBe('artifact reads are unavailable')
    expect(reasonOf((await c.speech.transcribe({ wavBase64: 'x'.repeat(44) })).result ?? { ok: true, value: 0 }))
      .toBe('speech transcription is unavailable')
    expect(reasonOf((await c.speech.prepare({})).result ?? { ok: true, value: 0 }))
      .toBe('speech preparation is unavailable')
    expect(reasonOf((await c.globalRules.read({})).result ?? { ok: true, value: 0 }))
      .toBe('the global rules editor is unavailable')
    expect(reasonOf((await c.globalRules.write({ content: 'x' })).result ?? { ok: true, value: 0 }))
      .toBe('the global rules editor is unavailable')
  })

  it('routes the jobs and speech faces through the wire', async () => {
    const seen: { method: string; payload: unknown }[] = []
    const record = recorderInto(seen)
    const api = scriptedApi()
    api.jobs = {
      follow: record('jobs.follow', r => ok(r, { text: 'hello', nextOffsetBytes: 5, truncated: false, totalBytes: 5, status: 'running' as const })),
      kill: record('jobs.kill', r => ok(r, { result: 'requested' as const })),
      readOutput: record('jobs.output.read', r => ok(r, { text: '', nextOffsetBytes: 0, totalBytes: 0 })),
    }
    api.speech = {
      transcribe: record('speech.transcribe', r => ok(r, { text: 'recognized' })),
      prepare: record('speech.prepare', r => ok(r, { status: 'ready' as const })),
    }
    api.globalRules = {
      read: record('globalRules.read', r => ok(r, { exists: true, content: 'rules', version: 'ab'.repeat(16), displayPath: '~/.dsh/AGENTS.md', maxBytes: 1_048_576 })),
      write: record('globalRules.write', r => ok(r, { version: 'cd'.repeat(16) })),
    }
    const c = client(api)
    expect((await c.jobs.follow({ sessionId: sid('s1'), jobId: JobId('bash-1'), offsetBytes: 3 })).result)
      .toEqual({ ok: true, value: { text: 'hello', nextOffsetBytes: 5, truncated: false, totalBytes: 5, status: 'running' } })
    expect((await c.jobs.kill({ sessionId: sid('s1'), jobId: JobId('bash-1') })).result)
      .toEqual({ ok: true, value: { result: 'requested' } })
    expect((await c.speech.transcribe({ wavBase64: 'x'.repeat(44), language: 'zh' })).result)
      .toEqual({ ok: true, value: { text: 'recognized' } })
    expect((await c.speech.prepare({})).result)
      .toEqual({ ok: true, value: { status: 'ready' } })
    expect((await c.globalRules.read({})).result)
      .toEqual({ ok: true, value: { exists: true, content: 'rules', version: 'ab'.repeat(16), displayPath: '~/.dsh/AGENTS.md', maxBytes: 1_048_576 } })
    expect((await c.globalRules.write({ content: 'next' })).result)
      .toEqual({ ok: true, value: { version: 'cd'.repeat(16) } })
    expect(seen.map(entry => entry.method)).toEqual(['jobs.follow', 'jobs.kill', 'speech.transcribe', 'speech.prepare', 'globalRules.read', 'globalRules.write'])
    expect(seen[0]!.payload).toEqual({ sessionId: 's1', jobId: JobId('bash-1'), offsetBytes: 3 })
  })

  it('routes contract discovery, operation reads, subagent history, and unarchive through the wire', async () => {
    const c = client(scriptedApi())

    // These four client faces had no spec of their own; each is one row in the
    // method map and must reach its handler like any other.
    expect((await c.api?.describe({}))?.result).toEqual({ ok: true, value: { version: 1, methods: [] } })
    expect((await c.operations?.get({ operationId: 'operation:one' }))?.result).toEqual({
      ok: true,
      value: { operationId: 'operation:one', kind: 'session.prompt', status: 'running', acceptedAt: 11 },
    })
    const history = await c.subagents.history({
      parentSessionId: sid('s1'), childSessionId: sid('s2'), mode: 'continuable',
    })
    expect(history.result).toEqual({ ok: true, value: { events: [], hasMore: false } })
    const profiles = await c.subagents.profiles({ parentSessionId: sid('s1') })
    expect(profiles.result).toEqual({ ok: true, value: { profiles: [] } })
    const unarchived = await c.workspace.unarchiveSession({ sessionId: sid('s1') })
    expect(unarchived.result).toEqual({ ok: true, value: { archivedSessionIds: [] } })
  })

  it('passes business errors through as 200 + err result, not a throw', async () => {
    const api = scriptedApi({
      sessions: {
        cancel: r => Promise.resolve({ rpcId: r.rpcId, result: { ok: false, error: { code: 'session-not-found', message: 'nope', details: { sessionId: sid('sx') } } } }),
      },
    })
    const response = await client(api).sessions.cancel({ sessionId: sid('sx') })
    expect(response.result).toEqual({ ok: false, error: { code: 'session-not-found', message: 'nope', details: { sessionId: 'sx' } } })
  })

  it('throws on rpcId echo mismatch', async () => {
    const api = scriptedApi({
      sessions: { list: () => Promise.resolve({ rpcId: RpcId('forged'), result: { ok: true, value: { items: [] } } }) },
    })
    await expect(client(api).sessions.list({})).rejects.toThrow(/rpcId mismatch/)
  })

  it('throws on requestId echo mismatch', async () => {
    // The handler echoes the client's requestId, so only a forging carrier can
    // disagree with it.
    const forging = new InProcessApiClient({
      fetch: async (_input, init) => {
        const sent = JSON.parse(typeof init?.body === 'string' ? init.body : JSON.stringify(init?.body)) as { rpcId: string }
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: sent.rpcId,
          requestId: 'forged-request',
          result: { ok: true, value: { items: [] } },
          authentication: { kind: 'bypass' },
        }), { headers: { 'content-type': 'application/json' } })
      },
    })
    await expect(forging.sessions.list({})).rejects.toThrow(/requestId mismatch/)
  })

  it.each([true, false])('omits an absent requestId while always carrying authentication (ok=%s)', async (ok) => {
    // requestId is optional on the wire; authentication is not, and an absent
    // one is refused before the result is assembled.
    const bare = new InProcessApiClient({
      fetch: async (_input, init) => {
        const sent = JSON.parse(typeof init?.body === 'string' ? init.body : JSON.stringify(init?.body)) as { rpcId: string }
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: sent.rpcId,
          result: ok
            ? { ok: true, value: { items: [] } }
            : { ok: false, error: { code: 'internal', message: 'no', details: {} } },
          authentication: { kind: 'bypass' },
        }), { headers: { 'content-type': 'application/json' } })
      },
    })
    const response = await bare.sessions.list({})
    expect('requestId' in response).toBe(false)
    expect(response.authentication).toEqual({ kind: 'bypass' })
    expect(response.result.ok).toBe(ok)
  })

  it('accepts an unauthenticated contract read whose launch identity never existed', async () => {
    // host.describe is the one method allowed without a principal, so both the
    // launch and the current identity are absent and still match.
    const anonymous = new InProcessApiClient(
      toFetchHandler(scriptedApi()), undefined, () => undefined,
    )
    const described = await anonymous.host.describe({})
    expect(described.result.ok).toBe(true)
  })

  it('rejects an invalid payload at the handler as 200 + bad-request with issues', async () => {
    const api = scriptedApi()
    const response = await client(api).sessions.history({ sessionId: 123 as unknown as SessionId })
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) {
      expect(response.result.error.code).toBe('bad-request')
      expect((response.result.error.details as { issues: unknown[] }).issues.length).toBeGreaterThan(0)
    }
  })

  it('round-trips subagent.interrupt and rejects a one-shot or incomplete address', async () => {
    const interrupt = vi.fn((r: RpcRequest<unknown>) => ok(r, { accepted: true as const }))
    const api = scriptedApi({ subagents: { interrupt } })
    const c = client(api)

    const accepted = await c.subagents.interrupt({
      parentSessionId: sid('parent'), childSessionId: sid('child'), mode: 'continuable',
    })
    expect(accepted.result).toEqual({ ok: true, value: { accepted: true } })
    expect(interrupt).toHaveBeenCalledTimes(1)

    // The wire schema owns the mode fence: a one-shot address never reaches the impl.
    const oneShot = await c.subagents.interrupt({
      parentSessionId: sid('parent'), childSessionId: sid('child'), mode: 'one-shot',
    } as never)
    expect(oneShot.result.ok).toBe(false)
    if (!oneShot.result.ok) expect(oneShot.result.error.code).toBe('bad-request')

    const incomplete = await c.subagents.interrupt({
      parentSessionId: sid('parent'), mode: 'continuable',
    } as never)
    expect(incomplete.result.ok).toBe(false)
    if (!incomplete.result.ok) expect(incomplete.result.error.code).toBe('bad-request')
    expect(interrupt).toHaveBeenCalledTimes(1)
  })

  it('answers terminal and hold SSE routes: 400 on invalid queries, frames with a principal', async () => {
    const frames = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close()
      },
    }), { status: 200 })
    const opened = vi.fn(() => frames)
    const principal: AuthenticationPrincipal = {
      kind: 'bypass',
      capabilities: ALL_AUTHENTICATION_CAPABILITIES,
    }
    const handler = toFetchHandler(scriptedApi({
      events: {
        async *terminal(): AsyncGenerator<RpcRequest<TerminalStreamFrame>> { /* no frames */ },
        async *hold(): AsyncGenerator<RpcRequest<HoldStreamFrame>> { yield { rpcId: RpcId('h-ok'), payload: { type: 'retained' } } },
        async *browser(): AsyncGenerator<RpcRequest<BrowserStreamFrame>> { /* no frames */ },
      },
    }), principal, undefined)
    void opened
    const badTerminal = await handler.fetch('http://dsh.internal/api/events.terminal?sessionId=&id=x&attachmentId=y', { method: 'GET' })
    expect(badTerminal.status).toBe(400)
    const badHold = await handler.fetch('http://dsh.internal/api/events.hold?sessionId=s', { method: 'GET' })
    expect(badHold.status).toBe(400)
    const badBrowser = await handler.fetch('http://dsh.internal/api/events.browser?sessionId=s1&id=b1', { method: 'GET' })
    expect(badBrowser.status).toBe(400)
    const goodTerminal = await handler.fetch('http://dsh.internal/api/events.terminal?sessionId=s1&id=t1&attachmentId=a1', { method: 'GET' })
    expect(goodTerminal.status).toBe(200)
    await goodTerminal.text()
    const good = await handler.fetch('http://dsh.internal/api/events.hold?sessionId=s1&id=t1', { method: 'GET' })
    expect(good.status).toBe(200)
    await good.text()
    const goodBrowser = await handler.fetch('http://dsh.internal/api/events.browser?sessionId=s1&id=b1&attachmentId=a1', { method: 'GET' })
    expect(goodBrowser.status).toBe(200)
    await goodBrowser.text()
    const pagedMux = await handler.fetch('http://dsh.internal/api/events.mux?page=page-1', { method: 'GET' })
    expect(pagedMux.status).toBe(200)
    await pagedMux.text()
    const duplicatePage = await handler.fetch('http://dsh.internal/api/events.mux?page=a&page=b', { method: 'GET' })
    expect(duplicatePage.status).toBe(400)
  })

  it('routes entity-stream control POSTs through the unary table', async () => {
    const seen: { method: string; payload: unknown }[] = []
    const api = scriptedApi({
      events: {
        streamsOpen: recorderInto(seen)('events.streams.open', r => ok(r, { sub: 'sub-open-1' })),
        streamsClose: recorderInto(seen)('events.streams.close', r => ok(r, {})),
      },
    })
    const handler = toFetchHandler(api)
    const post = async (path: string, method: string, payload: unknown): Promise<void> => {
      const body = JSON.stringify({ type: 'client-request', rpcId: 'r-ctrl', method, payload })
      const response = await handler.fetch(`http://dsh.internal/api/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      })
      expect(response.status).toBe(200)
      await response.json()
    }
    await post('events.streams.open', 'events.streams.open', {
      page: 'page-ctrl', family: 'hold', payload: { sessionId: sid('s1'), id: 't1' },
    })
    await post('events.streams.close', 'events.streams.close', { page: 'page-ctrl', sub: 'sub-open-1' })
    expect(seen).toEqual([
      { method: 'events.streams.open', payload: { page: 'page-ctrl', family: 'hold', payload: { sessionId: 's1', id: 't1' } } },
      { method: 'events.streams.close', payload: { page: 'page-ctrl', sub: 'sub-open-1' } },
    ])
  })

  it('rejects a method/path mismatch as bad-request', async () => {
    const handler = toFetchHandler(scriptedApi())
    const body = { type: 'client-request', rpcId: 'r1', method: 'session.create', payload: {} }
    const response = await handler.fetch('http://dsh.internal/api/session.list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect(response.status).toBe(200)
    const parsed = await response.json() as { result: { ok: boolean; error?: { code: string; message: string } } }
    expect(parsed.result.ok).toBe(false)
    expect(parsed.result.error?.code).toBe('bad-request')
    expect(parsed.result.error?.message).toMatch(/does not match path/)
  })

  it('rejects a malformed envelope as bad-request, salvaging the rpcId or falling back to the sentinel', async () => {
    const handler = toFetchHandler(scriptedApi())
    // No salvageable rpcId → the fixed invalid-request sentinel keeps the response a valid ServerResponse.
    const noId = await handler.fetch('http://dsh.internal/api/session.list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonsense: true }) })
    expect(noId.status).toBe(200)
    const noIdParsed = await noId.json() as { rpcId: string; result: { ok: boolean } }
    expect(noIdParsed.result.ok).toBe(false)
    expect(noIdParsed.rpcId).toBe('invalid-request')
    // A string rpcId in the otherwise-bad body is salvaged for correlation.
    const withId = await handler.fetch('http://dsh.internal/api/session.list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rpcId: 'salvage-me', nonsense: true }) })
    const withIdParsed = await withId.json() as { rpcId: string; result: { ok: boolean } }
    expect(withIdParsed.result.ok).toBe(false)
    expect(withIdParsed.rpcId).toBe('salvage-me')
  })

  it('maps carrier failures to HTTP statuses and the client throws transport failure', async () => {
    const handler = toFetchHandler(scriptedApi())
    // Unknown method → 404.
    const notFound = await handler.fetch('http://dsh.internal/api/no.such', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(notFound.status).toBe(404)
    // Non-JSON body → 400.
    const badBody = await handler.fetch('http://dsh.internal/api/session.list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' })
    expect(badBody.status).toBe(400)
    // Impl crash → 500, and through the client that is a throw, not an err result.
    const crashing = scriptedApi({ sessions: { list: () => { throw new Error('impl exploded') } } })
    await expect(client(crashing).sessions.list({})).rejects.toThrow(/transport failure .*500/)
  })

  it('rejects non-JSON media types before executing anything (cross-site simple-request fence)', async () => {
    const list = vi.fn((r: RpcRequest<{}>) => ok(r, { items: [] }))
    const handler = toFetchHandler(scriptedApi({ sessions: { list } }))
    const body = JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'session.list', payload: {} })
    // A "simple" browser POST (text/plain — sent with no CORS preflight) is
    // refused at the carrier before the impl runs.
    const plain = await handler.fetch('http://dsh.internal/api/session.list', { method: 'POST', headers: { 'content-type': 'text/plain' }, body })
    expect(plain.status).toBe(415)
    // A string body with no explicit header defaults to text/plain — same fence.
    const unlabelled = await handler.fetch('http://dsh.internal/api/session.list', { method: 'POST', body })
    expect(unlabelled.status).toBe(415)
    expect(list).not.toHaveBeenCalled()
    // Media-type parameters pass: the fence checks the type, not the exact string.
    const charset = await handler.fetch('http://dsh.internal/api/session.list', { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body })
    expect(charset.status).toBe(200)
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('rejects when the transport never resolves within timeoutMs', async () => {
    // AbortSignal.timeout is immune to fake timers; a short real timeout keeps this fast.
    const never = new InProcessApiClient({
      fetch: (_i: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { reject(new Error('aborted by timeout')) })
      }),
    }, 25)
    await expect(never.sessions.list({})).rejects.toThrow()
  })

  it('aborts a unary call through the caller-supplied external signal', async () => {
    // Real-fetch semantics: on abort the rejection is the signal's reason, and the abort
    // works even when the transport ignores the signal entirely (hung impl).
    const gate = new AbortController()
    const hung = new InProcessApiClient({ fetch: () => new Promise<Response>(() => {}) }, 60_000)
    const call = hung.sessions.list({}, gate.signal)
    gate.abort(new Error('externally aborted'))
    await expect(call).rejects.toThrow(/externally aborted/)
  })

  it('rejects an already-aborted signal before touching the transport, mapping a string reason to an Error', async () => {
    let touched = false
    const c = new InProcessApiClient({
      fetch: () => {
        touched = true
        return Promise.resolve(new Response('{}'))
      },
    }, 60_000)
    const gate = new AbortController()
    gate.abort('gone before start')
    await expect(c.sessions.list({}, gate.signal)).rejects.toThrow('gone before start')
    expect(touched).toBe(false)
  })

  it('maps a non-Error, non-string abort reason to the default AbortError message', async () => {
    const gate = new AbortController()
    const hung = new InProcessApiClient({ fetch: () => new Promise<Response>(() => {}) }, 60_000)
    const call = hung.sessions.list({}, gate.signal)
    gate.abort(42)
    await expect(call).rejects.toThrow('This operation was aborted')
  })

  it('passes a signal-less doFetch straight through to the handler', async () => {
    class Probe extends InProcessApiClient {
      direct(url: URL): Promise<Response> {
        return this.doFetch(url)
      }
    }
    const probe = new Probe({ fetch: () => Promise.resolve(new Response('raw')) })
    const response = await probe.direct(new URL('http://dsh.internal/probe'))
    expect(await response.text()).toBe('raw')
  })

  it('throws on an S→C ok value that fails the method value schema (second-level parse)', async () => {
    // Impl echoes rpcId but returns a wrong-shaped value: envelope parse passes, value parse must reject.
    const api = scriptedApi({
      sessions: { list: r => Promise.resolve({ rpcId: r.rpcId, result: { ok: true, value: { items: 'not-an-array' } } }) as never },
    })
    await expect(client(api).sessions.list({})).rejects.toThrow()
  })
})

describe('paged job-output and artifact reads', () => {
  const output = { text: 'line-1\n', nextOffsetBytes: 7, totalBytes: 7 }
  const page = { text: 'Found 9 of 42 matches', nextCursor: '4200' }
  const outputPayload = { sessionId: sid('s1'), jobId: JobId('bash-1'), stream: 'stdout' as const }
  const artifactPayload = { sessionId: sid('s1'), locator: 'spill://session-hash/grep-66.txt' }

  it('routes both reads through their handler rows and value schemas with the optional fields intact or absent', async () => {
    const seen: { method: string; payload: unknown }[] = []
    const record = recorderInto(seen)
    const api = scriptedApi({
      jobs: { readOutput: record('jobs.output.read', r => ok(r, output)) },
      artifacts: { read: record('artifacts.read', r => ok(r, page)) },
    })
    const c = client(api)

    const whole = await c.jobs.readOutput(outputPayload)
    expect(whole.result).toEqual({ ok: true, value: output })
    const windowed = await c.jobs.readOutput({ ...outputPayload, stream: 'stderr', offsetBytes: 3, maxBytes: 1024 })
    expect(windowed.result).toEqual({ ok: true, value: output })
    const first = await c.artifacts.read(artifactPayload)
    expect(first.result).toEqual({ ok: true, value: page })
    const continued = await c.artifacts.read({ ...artifactPayload, cursor: '2100', maxChars: 1_200 })
    expect(continued.result).toEqual({ ok: true, value: page })
    expect(seen).toEqual([
      { method: 'jobs.output.read', payload: outputPayload },
      { method: 'jobs.output.read', payload: { sessionId: 's1', jobId: JobId('bash-1'), stream: 'stderr', offsetBytes: 3, maxBytes: 1024 } },
      { method: 'artifacts.read', payload: artifactPayload },
      { method: 'artifacts.read', payload: { sessionId: 's1', locator: 'spill://session-hash/grep-66.txt', cursor: '2100', maxChars: 1_200 } },
    ])
  })

  it('hands the carrier request signal to both reads', async () => {
    const signals: (AbortSignal | undefined)[] = []
    const api = scriptedApi({
      jobs: { readOutput: (r, signal) => { signals.push(signal); return ok(r, output) } },
      artifacts: { read: (r, signal) => { signals.push(signal); return ok(r, page) } },
    })
    const handler = toFetchHandler(api)
    const gate = new AbortController()
    const post = async (method: string, payload: unknown): Promise<void> => {
      const response = await handler.fetch(`http://dsh.internal/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: gate.signal,
        body: JSON.stringify({ type: 'client-request', rpcId: `r-${method}`, method, payload }),
      })
      expect(response.status).toBe(200)
      await response.json()
    }

    await post('jobs.output.read', outputPayload)
    await post('artifacts.read', artifactPayload)
    expect(signals).toEqual([expect.any(AbortSignal), expect.any(AbortSignal)])
    gate.abort()
    for (const signal of signals) expect(signal?.aborted).toBe(true)
  })

  it('rejects a malformed read payload at the handler schema before either impl runs', async () => {
    const readOutput = vi.fn((r: RpcRequest<unknown>) => ok(r, output))
    const read = vi.fn((r: RpcRequest<unknown>) => ok(r, page))
    const c = client(scriptedApi({ jobs: { readOutput }, artifacts: { read } }))

    // The stream is a closed pair, the offset is never negative, a byte budget
    // is positive, and a job id is never empty.
    for (const payload of [
      { sessionId: sid('s1'), jobId: JobId('bash-1') },
      { sessionId: sid('s1'), jobId: JobId('bash-1'), stream: 'stdin' },
      { sessionId: sid('s1'), jobId: JobId('bash-1'), stream: 'stdout', offsetBytes: -1 },
      { sessionId: sid('s1'), jobId: JobId('bash-1'), stream: 'stdout', maxBytes: 0 },
      { sessionId: sid('s1'), jobId: JobId(''), stream: 'stdout' },
    ]) {
      const response = await c.jobs.readOutput(payload as never)
      expect(response.result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    }
    // A locator and a cursor are never empty, and a character budget is a
    // positive whole number.
    for (const payload of [
      { sessionId: sid('s1') },
      { sessionId: sid('s1'), locator: '' },
      { sessionId: sid('s1'), locator: 'spill://x', cursor: '' },
      { sessionId: sid('s1'), locator: 'spill://x', maxChars: 0 },
      { sessionId: sid('s1'), locator: 'spill://x', maxChars: 1.5 },
    ]) {
      const response = await c.artifacts.read(payload as never)
      expect(response.result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    }
    expect(readOutput).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('throws on an ok page that fails the method value schema (second-level parse)', async () => {
    const negative = scriptedApi({
      jobs: {
        readOutput: r => Promise.resolve({
          rpcId: r.rpcId, result: { ok: true, value: { text: 'x', nextOffsetBytes: -1, totalBytes: 1 } },
        }),
      },
    })
    await expect(client(negative).jobs.readOutput(outputPayload)).rejects.toThrow()

    const blankCursor = scriptedApi({
      artifacts: {
        read: r => Promise.resolve({ rpcId: r.rpcId, result: { ok: true, value: { text: 'x', nextCursor: '' } } }),
      },
    })
    await expect(client(blankCursor).artifacts.read(artifactPayload)).rejects.toThrow()
  })

  it('carries a refused page across the wire as 200 + its own err result, not a throw', async () => {
    // Both codes belong to the closed error set: the client's envelope parse
    // admits them, so the refusal reaches the caller as a result.
    const api = scriptedApi({
      jobs: {
        readOutput: r => Promise.resolve({
          rpcId: r.rpcId,
          result: { ok: false, error: { code: 'job-output-unavailable', message: 'job bash-1 has no paged output', details: {} } },
        }),
      },
      artifacts: {
        read: r => Promise.resolve({
          rpcId: r.rpcId,
          result: { ok: false, error: { code: 'artifact-unavailable', message: 'locator names no stored artifact', details: {} } },
        }),
      },
    })
    const c = client(api)

    const refused = await c.jobs.readOutput(outputPayload)
    expect(refused.result).toEqual({
      ok: false,
      error: { code: 'job-output-unavailable', message: 'job bash-1 has no paged output', details: {} },
    })
    const missing = await c.artifacts.read(artifactPayload)
    expect(missing.result).toEqual({
      ok: false,
      error: { code: 'artifact-unavailable', message: 'locator names no stored artifact', details: {} },
    })
  })
})

describe('workspace domain round trip', () => {
  it('routes both workspace methods through their handler rows and value schemas', async () => {
    const c = client(scriptedApi())
    const list = await c.workspace.list({})
    expect(list.result).toEqual({ ok: true, value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    const created = await c.workspace.create({ path: '/t' })
    expect(created.result.ok).toBe(true)
    if (created.result.ok) expect(created.result.value.created).toBe(true)
    const archivedResponse = await c.workspace.archiveSession({ sessionId: 's-arch' as never })
    expect(archivedResponse.result).toEqual({ ok: true, value: { archivedSessionIds: ['s-arch'] } })
    const archiveAllResponse = await c.workspace.archiveAllSessions({ workspaceId: 'w1' as never })
    expect(archiveAllResponse.result).toEqual({ ok: true, value: { archivedSessionIds: [], newlyArchivedSessionIds: [] } })
    const pinnedResponse = await c.workspace.pinSession({ sessionId: 's-pin' as never })
    expect(pinnedResponse.result).toEqual({ ok: true, value: { pinnedSessionIds: ['s-pin'] } })
    const unpinnedResponse = await c.workspace.unpinSession({ sessionId: 's-pin' as never })
    expect(unpinnedResponse.result).toEqual({ ok: true, value: { pinnedSessionIds: [] } })
  })

  it('routes read-only file and Git inspection through their workspace-scoped methods', async () => {
    const c = client(scriptedApi())

    expect((await c.workspaceFiles.list({ workspaceId: 'w1' as never, path: '.hidden' })).result)
      .toEqual({ ok: true, value: { path: '.hidden', entries: [], truncated: false } })
    expect((await c.workspaceFiles.read({ workspaceId: 'w1' as never, path: 'README.md' })).result)
      .toEqual({ ok: true, value: { path: 'README.md', content: 'stub', bytes: 4, truncated: false, encoding: 'utf-8', encodingSource: 'utf8', bom: false, eol: 'LF' } })
    expect((await c.workspaceFiles.search({ workspaceId: 'w1' as never, query: 'README' })).result)
      .toEqual({ ok: true, value: { entries: [{ name: 'README', path: 'README', kind: 'file' }], truncated: false } })
    expect((await c.workspaceFiles.readBinary({ workspaceId: 'w1' as never, path: 'pixel.png' })).result)
      .toEqual({ ok: true, value: { path: 'pixel.png', dataBase64: 'AA==', mediaType: 'image/png', bytes: 1 } })
    expect((await c.workspaceGit.status({ workspaceId: 'w1' as never })).result.ok).toBe(true)
    expect((await c.workspaceGit.commits({ workspaceId: 'w1' as never, limit: 10 })).result.ok).toBe(true)
    expect((await c.workspaceGit.diff({ workspaceId: 'w1' as never, staged: true })).result.ok).toBe(true)
    expect((await c.workspaceGit.commitFiles({ workspaceId: 'w1' as never, hash: 'a'.repeat(40) })).result.ok).toBe(true)
    expect((await c.workspaceGit.commitDiff({ workspaceId: 'w1' as never, hash: 'a'.repeat(40), path: 'a.md' })).result.ok).toBe(true)
  })

  it('rejects a pathless create payload at the handler schema', async () => {
    const response = await client(scriptedApi()).workspace.create({} as never)
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('bad-request')
  })

  it('rejects a malformed commit hash at the handler schema', async () => {
    const c = client(scriptedApi())
    const files = await c.workspaceGit.commitFiles({ workspaceId: 'w1' as never, hash: 'nope' })
    expect(files.result.ok).toBe(false)
    if (!files.result.ok) expect(files.result.error.code).toBe('bad-request')
    const patch = await c.workspaceGit.commitDiff({ workspaceId: 'w1' as never, hash: 'nope', path: 'a.md' })
    expect(patch.result.ok).toBe(false)
    if (!patch.result.ok) expect(patch.result.error.code).toBe('bad-request')
  })

  it('rejects an oversized Workspace search glob list at the handler schema', async () => {
    const response = await client(scriptedApi()).workspaceFiles.search({
      workspaceId: 'w1' as never,
      query: 'README',
      include: Array.from({ length: 21 }, (_, index) => `file-${String(index)}.ts`),
    })
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('bad-request')
  })
})

describe('SSE stream path', () => {
  it('yields frames in order and skips the comment preamble', async () => {
    const frames: MuxFrame[] = [
      { type: 'session/subscribed', sessionId: sid('s1'), lastSeq: 3 },
      { type: 'stream/error', error: { code: 'internal', message: 'x', details: {} } },
    ]
    const api = scriptedApi({
      events: {
        async *mux(request) {
          let n = 0
          for (const frame of frames) yield { rpcId: RpcId(`push-${n++}-${request.rpcId}`), payload: frame }
        },
      },
    })
    const seen: MuxFrame[] = []
    for await (const envelope of client(api).events.mux({}, new AbortController().signal)) {
      seen.push(envelope.payload)
    }
    expect(seen).toEqual(frames)
  })

  it('streams terminal attachment and window-hold frames through the dedicated SSE routes', async () => {
    const info: WebTerminalInfo = {
      id: 't1' as WebTerminalId, title: 'bash', shell: { path: '/bin/bash', args: [], name: 'bash' },
      cwd: '/remote/work', cols: 80, rows: 24, state: 'running', exitCode: null,
    }
    const frames: TerminalStreamFrame[] = [
      { type: 'snapshot', sequence: 0, screen: '$ ', info },
      { type: 'output', sequence: 1, data: 'hi' },
      { type: 'stream/error', error: { code: 'internal', message: 'x', details: {} } },
    ]
    const api = scriptedApi({
      events: {
        async *terminal(_request, _signal): AsyncGenerator<RpcRequest<TerminalStreamFrame>> {
          for (const frame of frames) yield { rpcId: RpcId('t-stream'), payload: frame }
        },
        async *hold(_request, _signal): AsyncGenerator<RpcRequest<HoldStreamFrame>> {
          yield { rpcId: RpcId('h-stream'), payload: { type: 'retained' } }
        },
        async *browser(_request, _signal): AsyncGenerator<RpcRequest<BrowserStreamFrame>> {
          yield { rpcId: RpcId('b-stream'), payload: { type: 'snapshot', info: {
            id: 'b1' as HostBrowserPageId, url: 'https://example.test/', title: 'Example', width: 800, height: 600,
            loading: false, state: 'ready', canGoBack: false, canGoForward: false,
          } } }
        },
      },
    })
    const seen: unknown[] = []
    for await (const envelope of client(api).events.terminal(
      { sessionId: sid('s1'), id: 't1' as WebTerminalId, attachmentId: 'a1' as TerminalAttachmentId },
      new AbortController().signal,
    )) {
      seen.push(envelope.payload)
    }
    expect(seen).toEqual(frames)
    const held: unknown[] = []
    for await (const envelope of client(api).events.hold(
      { sessionId: sid('s1'), id: 't1' as WebTerminalId },
      new AbortController().signal,
    )) {
      held.push(envelope.payload)
    }
    expect(held).toEqual([{ type: 'retained' }])
    const browsed: unknown[] = []
    for await (const envelope of client(api).events.browser(
      { sessionId: sid('s1'), id: 'b1' as HostBrowserPageId, attachmentId: 'a1' as BrowserAttachmentId },
      new AbortController().signal,
    )) {
      browsed.push(envelope.payload)
    }
    expect(browsed).toEqual([{ type: 'snapshot', info: {
      id: 'b1', url: 'https://example.test/', title: 'Example', width: 800, height: 600,
      loading: false, state: 'ready', canGoBack: false, canGoForward: false,
    } }])
  })

  it('reassembles frames across arbitrary chunk boundaries', async () => {
    // Two SSE frames split so one frame spans chunks and one chunk carries parts of both.
    const f1 = { type: 'server-request', rpcId: 'a', method: 'session/subscribed', payload: { type: 'session/subscribed', sessionId: 's1', lastSeq: 1 } }
    const f2 = { type: 'server-request', rpcId: 'b', method: 'session/subscribed', payload: { type: 'session/subscribed', sessionId: 's2', lastSeq: 2 } }
    const wire = `: connected\n\ndata: ${JSON.stringify(f1)}\n\ndata: ${JSON.stringify(f2)}\n\n`
    const cuts = [5, 40, wire.indexOf('data: ', 40) + 3]
    const encoder = new TextEncoder()
    const doFetch = (): Promise<Response> => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        let prev = 0
        for (const cut of [...cuts, wire.length]) {
          controller.enqueue(encoder.encode(wire.slice(prev, cut)))
          prev = cut
        }
        controller.close()
      },
    }), { status: 200 }))
    const chopped = new InProcessApiClient({ fetch: doFetch })
    const seen: string[] = []
    for await (const envelope of chopped.events.mux({}, new AbortController().signal)) {
      seen.push((envelope.payload as { sessionId: string }).sessionId)
      expect(envelope.rpcId).toBe(seen.length === 1 ? 'a' : 'b')
    }
    expect(seen).toEqual(['s1', 's2'])
  })

  it('emits a stream/error frame then closes when the impl throws mid-stream', async () => {
    const api = scriptedApi({
      events: {
        async *host(request): AsyncGenerator<RpcRequest<HostFrame>> {
          yield { rpcId: RpcId(`p-${request.rpcId}`), payload: { type: 'host/session-added', sessionId: sid('s1'), blank: true } }
          throw new Error('impl died mid-stream')
        },
      },
    })
    const seen: HostFrame[] = []
    for await (const envelope of client(api).events.host({}, new AbortController().signal)) {
      seen.push(envelope.payload)
    }
    expect(seen.map(f => f.type)).toEqual(['host/session-added', 'stream/error'])
    const last = seen.at(-1)
    if (last?.type === 'stream/error') expect(last.error.message).toBe('event stream failed')
  })

  it('drops a malformed SSE frame and keeps the stream alive (S→C two-level parse)', async () => {
    const good = { type: 'server-request', rpcId: 'g1', method: 'session/subscribed', payload: { type: 'session/subscribed', sessionId: 's1', lastSeq: 1 } }
    const badEnvelope = { type: 'server-response', rpcId: 'x' } // wrong quadrant for a stream
    const badFrame = { type: 'server-request', rpcId: 'b1', method: 'nope', payload: { type: 'no/such-frame' } }
    const wire = [
      'data: {oops', // not JSON
      `data: ${JSON.stringify(badEnvelope)}`,
      `data: ${JSON.stringify(badFrame)}`,
      `data: ${JSON.stringify(good)}`,
    ].map(l => `${l}\n\n`).join('')
    const doFetch = (): Promise<Response> => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(wire))
        controller.close()
      },
    }), { status: 200 }))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const seen: MuxFrame[] = []
      for await (const envelope of new InProcessApiClient({ fetch: doFetch }).events.mux({}, new AbortController().signal)) {
        seen.push(envelope.payload)
      }
      // The three corrupt frames are reported and skipped; the good one still arrives.
      expect(seen).toEqual([{ type: 'session/subscribed', sessionId: 's1', lastSeq: 1 }])
      expect(errorSpy.mock.calls.length).toBe(3)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('fires onOpen once headers are in, before the first frame, and not on transport failure', async () => {
    const api = scriptedApi({
      events: {
        async *mux(request): AsyncGenerator<RpcRequest<MuxFrame>> {
          yield { rpcId: RpcId(`p-${request.rpcId}`), payload: { type: 'session/subscribed', sessionId: sid('s1'), lastSeq: 0 } }
        },
      },
    })
    const order: string[] = []
    const iterator = client(api).events.mux({}, new AbortController().signal, () => order.push('open'))
    expect(order).toEqual([]) // lazy generator: no fetch (and no onOpen) before iteration
    for await (const _ of iterator) order.push('frame')
    expect(order).toEqual(['open', 'frame'])

    // Transport failure path: onOpen must not fire.
    const failing = new InProcessApiClient({ fetch: () => Promise.resolve(new Response('down', { status: 503 })) })
    const failOrder: string[] = []
    await expect((async () => {
      for await (const _ of failing.events.mux({}, new AbortController().signal, () => failOrder.push('open'))) { /* unreachable */ }
    })()).rejects.toThrow(/transport failure/)
    expect(failOrder).toEqual([])
  })

  it('stops consuming when the caller aborts', async () => {
    let implSawAbort = false
    const api = scriptedApi({
      events: {
        async *mux(_request, signal): AsyncGenerator<RpcRequest<MuxFrame>> {
          try {
            let n = 0
            while (true) {
              yield { rpcId: RpcId(`p${n}`), payload: { type: 'session/subscribed', sessionId: sid('s1'), lastSeq: n++ } }
              await new Promise(resolve => setTimeout(resolve, 5))
              if (signal.aborted) return
            }
          } finally {
            implSawAbort = true
          }
        },
      },
    })
    const abort = new AbortController()
    let count = 0
    // In-process abort ends the stream (impl returns on signal.aborted); over a real
    // network fetch the same abort surfaces as a rejection — both stop the loop.
    await (async () => {
      for await (const _ of client(api).events.mux({}, abort.signal)) {
        if (++count === 2) abort.abort()
      }
    })().catch(() => undefined)
    expect(count).toBe(2)
    // Generator teardown may lag the abort by a microtask; poll briefly.
    await vi.waitFor(() => { expect(implSawAbort).toBe(true) })
  })
})

describe('goals unary surface', () => {
  const ref: GoalRef = { id: 'goal-1' as GoalRef['id'], revision: 1 }
  /** The `{ ref }` acknowledgement every non-clear mutation answers (state travels on the projection). */
  const ack = { ref: { id: 'goal-1' as GoalRef['id'], revision: 2 } }

  it('round-trips every goal method with its own payload and value shape', async () => {
    const seen: { method: string; payload: unknown }[] = []
    const record = recorderInto(seen)
    const api = scriptedApi({
      goals: {
        create: record('goal.create', r => ok(r, ack)),
        edit: record('goal.edit', r => ok(r, { ref: { ...ack.ref, revision: 3 } })),
        pause: record('goal.pause', r => ok(r, ack)),
        resume: record('goal.resume', r => ok(r, ack)),
        complete: record('goal.complete', r => ok(r, ack)),
        clear: record('goal.clear', r => ok(r, { cleared: true as const })),
      },
    })
    const c = client(api)

    const created = await c.goals.create({ sessionId: sid('s1'), objective: 'ship it', maxGoalRounds: 4 })
    expect(created.result).toEqual({ ok: true, value: ack })
    const edited = await c.goals.edit({ sessionId: sid('s1'), ref, objective: 'ship v2' })
    expect(edited.result).toEqual({ ok: true, value: { ref: { ...ack.ref, revision: 3 } } })
    expect((await c.goals.pause({ sessionId: sid('s1'), ref })).result).toEqual({ ok: true, value: ack })
    expect((await c.goals.resume({ sessionId: sid('s1'), ref })).result).toEqual({ ok: true, value: ack })
    expect((await c.goals.complete({ sessionId: sid('s1'), ref })).result).toEqual({ ok: true, value: ack })
    const cleared = await c.goals.clear({ sessionId: sid('s1'), ref })
    expect(cleared.result).toEqual({ ok: true, value: { cleared: true } })

    // The handler dispatched each call through its own route row: payload parsed per method.
    expect(seen.map(s => s.method)).toEqual(['goal.create', 'goal.edit', 'goal.pause', 'goal.resume', 'goal.complete', 'goal.clear'])
    expect(seen[0]?.payload).toEqual({ sessionId: 's1', objective: 'ship it', maxGoalRounds: 4 })
    expect(seen[1]?.payload).toEqual({ sessionId: 's1', ref, objective: 'ship v2' })
  })

  it('passes business errors through as results, not throws', async () => {
    // Default scripted goals impl answers an err result: it must arrive as a result, not a throw.
    const failed = await client(scriptedApi()).goals.pause({ sessionId: sid('s1'), ref })
    expect(failed.result.ok).toBe(false)
    if (!failed.result.ok) expect(failed.result.error.code).toBe('internal')
  })

  it('rejects an invalid goal payload at the handler as bad-request', async () => {
    const response = await client(scriptedApi()).goals.create({ sessionId: sid('s1'), objective: '' })
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('bad-request')

    let editCalls = 0
    const api = scriptedApi({ goals: { edit: (r) => { editCalls++; return ok(r, ack) } } })
    const emptyEdit = await client(api).goals.edit({ sessionId: sid('s1'), ref })
    expect(emptyEdit.result.ok).toBe(false)
    if (!emptyEdit.result.ok) expect(emptyEdit.result.error.code).toBe('bad-request')
    expect(editCalls).toBe(0)
  })
})

describe('respond path', () => {
  it('round-trips a client-response to a receipt', async () => {
    const seen: unknown[] = []
    const api = scriptedApi({
      respond: (message) => {
        seen.push(message)
        return Promise.resolve({ accepted: true as const })
      },
    })
    const receipt = await client(api).respond({ type: 'client-response', rpcId: RpcId('req-1'), result: { ok: true, value: { behavior: 'allow' } } })
    expect(receipt).toEqual({ accepted: true, authentication: { kind: 'bypass' } })
    expect(seen).toEqual([{
      type: 'client-response',
      rpcId: 'req-1',
      result: { ok: true, value: { behavior: 'allow' } },
      expectedPrincipal: { kind: 'bypass' },
    }])
  })

  it('refuses to respond without an authenticated principal', async () => {
    const respond = vi.fn()
    const unauthenticated = new InProcessApiClient(
      toFetchHandler(scriptedApi({ respond })), undefined, () => undefined,
    )

    // respond always mutates, so it may never leave without an identity to bind.
    await expect(unauthenticated.respond({
      type: 'client-response', rpcId: RpcId('req-1'), result: { ok: true, value: { behavior: 'allow' } },
    })).rejects.toThrow(/cannot initiate mutating respond without an authenticated principal/)
    expect(respond).not.toHaveBeenCalled()
  })

  it('returns bad-response for a malformed client-response without reaching the impl', async () => {
    const respond = vi.fn()
    const handler = toFetchHandler(scriptedApi({ respond }))
    const response = await handler.fetch('http://dsh.internal/api/respond', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-response' }) })
    expect(await response.json()).toEqual({
      accepted: false, reason: 'bad-response', authentication: { kind: 'bypass' },
    })
    expect(respond).not.toHaveBeenCalled()
  })
})

describe('envelope tap', () => {
  it('delivers one microtask batch of full forms per unary call', async () => {
    const api = scriptedApi()
    const tapped = client(api)
    const batches: (readonly RpcMessage[])[] = []
    tapped.subscribeEnvelopes(batch => batches.push(batch))
    await tapped.sessions.list({})
    await vi.waitFor(() => { expect(batches.length).toBeGreaterThan(0) })
    const all = batches.flat()
    expect(all.map(m => m.type)).toEqual(['client-request', 'server-response'])
    expect(all[0]?.rpcId).toBe(all[1]?.rpcId)
  })

  it('isolates a throwing listener and keeps serving the call', async () => {
    const api = scriptedApi()
    const tapped = client(api)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const good: string[] = []
      tapped.subscribeEnvelopes(() => { throw new Error('listener bug') })
      tapped.subscribeEnvelopes(batch => good.push(...batch.map(m => m.type)))
      const response = await tapped.sessions.list({})
      expect(response.result.ok).toBe(true)
      await vi.waitFor(() => { expect(good).toContain('server-response') })
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('buffers nothing with zero subscribers and unsubscribes cleanly', async () => {
    const api = scriptedApi()
    const tapped = client(api)
    await tapped.sessions.list({}) // no subscribers: must not accumulate
    const batches: (readonly RpcMessage[])[] = []
    const unsubscribe = tapped.subscribeEnvelopes(batch => batches.push(batch))
    unsubscribe()
    await tapped.sessions.list({})
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(batches).toEqual([])
  })
})

describe('config unary surface', () => {
  it('round-trips every settings/credentials/llm method with its own payload and value shape', async () => {
    const seen: { method: string; payload: unknown }[] = []
    const record = recorderInto(seen)
    const view = {
      ns: 'llm-deepseek',
      schema: { uid: 1, refs: { 1: { type: 'object' } } },
      value: { baseURL: 'https://next' },
      user: { baseURL: 'https://next' },
      applies: 'live' as const,
      secrets: [{ path: ['apiKey'], set: true }],
      revision: 0,
    }
    const providerRow = {
      provider: 'openai',
      displayName: 'openai',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'openai'],
      active: false,
    }
    const group = { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-v4-flash', name: 'Flash' }] }
    const api = scriptedApi({
      settings: {
        describe: record('settings.describe', r => ok(r, { writable: true, hasDocument: false, namespaces: [view] })),
        openDocument: record('settings.openDocument', r => ok(r, { opened: true as const })),
        update: record('settings.update', r => ok(r, view)),
        replace: record('settings.replace', r => ok(r, view)),
        mutate: record('settings.mutate', r => ok(r, view)),
      },
      credentials: {
        describe: record('credentials.describe', r => ok(r, { credentials: { OPENAI_API_KEY: { configured: true, source: 'file', writable: true } } })),
        set: record('credentials.set', r => ok(r, {})),
        unset: record('credentials.unset', r => ok(r, {})),
      },
      llm: {
        providers: record('llm.providers', r => ok(r, { providers: [providerRow] })),
        models: record('llm.models', r => ok(r, { groups: [group], failures: [] })),
        discoverModels: record('llm.discoverModels', r => ok(r, { models: [{ id: 'acme-large', contextWindow: 65536 }] })),
        modelProfiles: record('llm.modelProfiles', r => ok(r, {
          defaultProfileId: 'unrestricted',
          profiles: [{ id: 'unrestricted', name: 'Unrestricted', unrestricted: true }],
        })),
      },
    })
    const c = client(api)

    const described = await c.settings.describe({})
    expect(described.result).toEqual({ ok: true, value: { writable: true, hasDocument: false, namespaces: [view] } })
    expect((await c.settings.openDocument({})).result).toEqual({ ok: true, value: { opened: true } })
    const updated = await c.settings.update({ ns: 'llm-deepseek', patch: { baseURL: 'https://next' } })
    expect(updated.result).toEqual({ ok: true, value: view })
    const replaced = await c.settings.replace({ ns: 'llm-deepseek', section: {} })
    expect(replaced.result).toEqual({ ok: true, value: view })
    const mutated = await c.settings.mutate({
      ns: 'llm-deepseek',
      ops: [{ op: 'unset', path: ['baseURL'] }],
      expectedRevision: 0,
    })
    expect(mutated.result).toEqual({ ok: true, value: view })
    const creds = await c.credentials.describe({ refs: ['OPENAI_API_KEY'] })
    expect(creds.result).toEqual({ ok: true, value: { credentials: { OPENAI_API_KEY: { configured: true, source: 'file', writable: true } } } })
    expect((await c.credentials.set({ ref: 'OPENAI_API_KEY', value: 'sk-x' })).result).toEqual({ ok: true, value: {} })
    expect((await c.credentials.unset({ ref: 'OPENAI_API_KEY' })).result).toEqual({ ok: true, value: {} })
    const providers = await c.llm.providers({})
    expect(providers.result).toEqual({ ok: true, value: { providers: [providerRow] } })
    const models = await c.llm.models({})
    expect(models.result).toEqual({ ok: true, value: { groups: [group], failures: [] } })
    const roster = await c.llm.modelProfiles({})
    expect(roster.result).toEqual({
      ok: true,
      value: {
        defaultProfileId: 'unrestricted',
        profiles: [{ id: 'unrestricted', name: 'Unrestricted', unrestricted: true }],
      },
    })
    const discovered = await c.llm.discoverModels({
      settingsNs: 'llm-pi-ai',
      baseURL: 'https://gateway.acme.example/v1',
      api: 'openai-completions',
      apiKey: 'probe-key',
    })
    expect(discovered.result).toEqual({ ok: true, value: { models: [{ id: 'acme-large', contextWindow: 65536 }] } })

    expect(seen.map(call => call.method)).toEqual([
      'settings.describe', 'settings.openDocument', 'settings.update', 'settings.replace', 'settings.mutate',
      'credentials.describe', 'credentials.set', 'credentials.unset',
      'llm.providers', 'llm.models', 'llm.modelProfiles', 'llm.discoverModels',
    ])
    expect(seen[2]?.payload).toEqual({ ns: 'llm-deepseek', patch: { baseURL: 'https://next' } })
    expect(seen[4]?.payload)
      .toEqual({ ns: 'llm-deepseek', ops: [{ op: 'unset', path: ['baseURL'] }], expectedRevision: 0 })
    expect(seen[6]?.payload).toEqual({ ref: 'OPENAI_API_KEY', value: 'sk-x' })
    // The draft crosses whole, credential included: the host needs it for this
    // one interrogation and stores none of it.
    expect(seen[11]?.payload).toEqual({
      settingsNs: 'llm-pi-ai',
      baseURL: 'https://gateway.acme.example/v1',
      api: 'openai-completions',
      apiKey: 'probe-key',
    })
  })

  it('rejects an invalid credential reference name at the carrier boundary', async () => {
    const api = scriptedApi()
    const response = await client(api).credentials.set({ ref: 'not a var', value: 'x' })
    expect(response.result.ok).toBe(false)
    if (response.result.ok) throw new Error('unreachable')
    expect(response.result.error.code).toBe('bad-request')
  })
})

describe('model target and profile selection', () => {
  it('round-trips selectModelTarget and selectModelProfile with their payloads and value shapes', async () => {
    const seen: { method: string; payload: unknown }[] = []
    const record = recorderInto(seen)
    const concrete = { kind: 'model' as const, selection: { provider: 'pi-ai', model: 'acme-large' } }
    const profile = {
      id: 'balanced',
      name: 'Balanced',
      description: 'middle of the road',
      unrestricted: false,
      defaultTarget: { kind: 'route' as const, route: 'safe' },
    }
    const api = scriptedApi({
      sessions: {
        selectModelTarget: record('session.selectModelTarget', r => ok(r, {
          target: r.payload.target,
          selected: { provider: 'pi-ai', model: 'acme-large' },
        })),
        selectModelProfile: record('session.selectModelProfile', r => ok(r, {
          profile,
          target: { kind: 'route' as const, route: 'safe' },
          selected: { provider: 'deepseek-official', model: 'deepseek-v4' },
        })),
      },
    })
    const c = client(api)
    if (c.sessions.selectModelTarget === undefined || c.sessions.selectModelProfile === undefined) throw new Error('client must expose the selection methods')

    const byModel = await c.sessions.selectModelTarget({ sessionId: sid('s-1'), target: concrete })
    expect(byModel.result).toEqual({
      ok: true,
      value: { target: concrete, selected: { provider: 'pi-ai', model: 'acme-large' } },
    })
    const byRoute = await c.sessions.selectModelTarget({ sessionId: sid('s-1'), target: { kind: 'route', route: 'safe' } })
    expect(byRoute.result).toEqual({
      ok: true,
      value: { target: { kind: 'route', route: 'safe' }, selected: { provider: 'pi-ai', model: 'acme-large' } },
    })
    const switched = await c.sessions.selectModelProfile({ sessionId: sid('s-1'), profileId: 'balanced' })
    expect(switched.result).toEqual({
      ok: true,
      value: {
        profile,
        target: { kind: 'route', route: 'safe' },
        selected: { provider: 'deepseek-official', model: 'deepseek-v4' },
      },
    })

    expect(seen.map(call => call.method)).toEqual(['session.selectModelTarget', 'session.selectModelTarget', 'session.selectModelProfile'])
    expect(seen[0]?.payload).toEqual({ sessionId: 's-1', target: concrete })
    expect(seen[1]?.payload).toEqual({ sessionId: 's-1', target: { kind: 'route', route: 'safe' } })
    expect(seen[2]?.payload).toEqual({ sessionId: 's-1', profileId: 'balanced' })
  })

  it('reports unavailable selection when the host session omits the optional methods', async () => {
    const c = client(scriptedApi())
    if (c.sessions.selectModelTarget === undefined || c.sessions.selectModelProfile === undefined) throw new Error('client must expose the selection methods')
    const target = await c.sessions.selectModelTarget({ sessionId: sid('s-1'), target: { kind: 'route', route: 'safe' } })
    expect(target.result).toEqual({
      ok: false,
      error: { code: 'internal', message: 'model target selection is unavailable', details: {} },
    })
    const profile = await c.sessions.selectModelProfile({ sessionId: sid('s-1'), profileId: 'balanced' })
    expect(profile.result).toEqual({
      ok: false,
      error: { code: 'internal', message: 'model profile selection is unavailable', details: {} },
    })
  })

  it('round-trips shell and switchShell with their payloads and value shapes', async () => {
    const seen: { method: string; payload: unknown }[] = []
    const record = recorderInto(seen)
    const api = scriptedApi({
      sessions: {
        shell: record('session.shell', r => ok(r, {
          current: r.payload.sessionId === 's-1'
            ? { entry: 'posix', label: 'bash', stack: 'bash' as const, executablePath: '/usr/bin/bash' }
            : { entry: 'pwsh', label: 'pwsh', stack: 'pwsh' as const, executablePath: '/usr/bin/pwsh' },
          switchable: true,
          entries: [
            { id: 'posix', label: 'bash', stack: 'bash' as const, available: true, resolvedPath: '/usr/bin/bash' },
            { id: 'pwsh', label: 'pwsh', stack: 'pwsh' as const, available: true, resolvedPath: '/usr/bin/pwsh' },
          ],
        })),
        switchShell: record('session.switchShell', r => ok(r, { current: r.payload.entry })),
      },
    })
    const c = client(api)
    if (c.sessions.shell === undefined || c.sessions.switchShell === undefined) throw new Error('client must expose the shell methods')

    const shell = await c.sessions.shell({ sessionId: sid('s-1') })
    expect(shell.result).toEqual({
      ok: true,
      value: {
        current: { entry: 'posix', label: 'bash', stack: 'bash', executablePath: '/usr/bin/bash' },
        switchable: true,
        entries: [
          { id: 'posix', label: 'bash', stack: 'bash', available: true, resolvedPath: '/usr/bin/bash' },
          { id: 'pwsh', label: 'pwsh', stack: 'pwsh', available: true, resolvedPath: '/usr/bin/pwsh' },
        ],
      },
    })
    const switched = await c.sessions.switchShell({ sessionId: sid('s-1'), entry: 'pwsh' })
    expect(switched.result).toEqual({ ok: true, value: { current: 'pwsh' } })

    expect(seen.map(call => call.method)).toEqual(['session.shell', 'session.switchShell'])
    expect(seen[0]?.payload).toEqual({ sessionId: 's-1' })
    expect(seen[1]?.payload).toEqual({ sessionId: 's-1', entry: 'pwsh' })
  })

  it('reports shell faces as shell-unavailable when the host session omits the optional methods', async () => {
    const c = client(scriptedApi())
    if (c.sessions.shell === undefined || c.sessions.switchShell === undefined) throw new Error('client must expose the shell methods')
    const shell = await c.sessions.shell({ sessionId: sid('s-1') })
    expect(shell.result).toEqual({
      ok: false,
      error: { code: 'shell-unavailable', message: 'session shell is unavailable', details: {} },
    })
    const switched = await c.sessions.switchShell({ sessionId: sid('s-1'), entry: 'pwsh' })
    expect(switched.result).toEqual({
      ok: false,
      error: { code: 'shell-unavailable', message: 'session shell switching is unavailable', details: {} },
    })
  })
})

describe('archive continuation carriage', () => {
  it('round-trips continueArchive with its payload and value shape', async () => {
    const seen: { method: string; payload: unknown }[] = []
    const record = recorderInto(seen)
    const api = scriptedApi({
      sessions: {
        continueArchive: record('session.continueArchive', r => ok(r, { sessionId: sid('session-child'), agentProfile: 'default' })),
      },
    })
    const continued = await client(api).sessions.continueArchive({
      sessionId: sid('session-imported-a-b'), workspaceId: 'workspace-1' as never, agentProfile: 'default', modelProfile: 'balanced',
    })
    expect(continued.result).toEqual({ ok: true, value: { sessionId: 'session-child', agentProfile: 'default' } })
    expect(seen).toEqual([{
      method: 'session.continueArchive',
      payload: { sessionId: 'session-imported-a-b', workspaceId: 'workspace-1', agentProfile: 'default', modelProfile: 'balanced' },
    }])
  })

  it('reports unavailable continuation when the host session omits it', async () => {
    const continued = await client(scriptedApi()).sessions.continueArchive({ sessionId: sid('session-imported-a-b') })
    expect(continued.result).toEqual({
      ok: false,
      error: { code: 'internal', message: 'archive continuation is unavailable', details: {} },
    })
  })
})
