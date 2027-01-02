// Test-local programmable IApiClient fake (NOT the fixture: fixture is a demo
// data source on a real clock; behavior tests need per-case responses and
// deferred-controlled timing). Streams are hand pumps: pushMux/pushHost.
import type {
  BrowserStreamFrame, ClientResponse, HoldStreamFrame, HostFrame, IApiClient, MessageId, ModelSelection, MuxFrame,
  RpcError, RpcReceipt, RpcRequest, RpcResponse, SessionId, SessionModels, SessionSearchItem, SkillEntry,
  WorkspaceFileWatchFrame,
  TerminalStreamFrame, WorkspaceId, WorkspaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import { RpcId } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionRemotes } from '../src/client/sessions/remotes.ts'

/** Programmable-default workspace row (branded id, ISO-ish times). */
function fakeWorkspace(id: string, over: Partial<WorkspaceView> = {}): WorkspaceView {
  return {
    workspaceId: id as WorkspaceId,
    path: '/f/ws',
    title: 'ws',
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

/** Test-held settlement: the case decides when an RPC lands (history-pending injections etc.). */
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let nextRpc = 0

export function ok<T>(value: T): RpcResponse<T> {
  return { rpcId: RpcId(`fake-${nextRpc++}`), result: { ok: true, value } }
}

export function err<T>(error: RpcError): RpcResponse<T> {
  return { rpcId: RpcId(`fake-${nextRpc++}`), result: { ok: false, error } }
}

type StreamItem<F> = { kind: 'frame'; envelope: RpcRequest<F> } | { kind: 'end' } | { kind: 'fail'; error: unknown }

interface StreamConn<F> {
  feed(item: StreamItem<F>): void
}

/**
 * Commands Remote double: the generated face delivers the carrier's outcome, so
 * a test that programs nothing sees an empty catalog and an unmatched line.
 * @returns the Remote namespaces the session cluster calls.
 */
export function fakeRemote(): SessionRemotes {
  return {
    commands: {
      list: () => Promise.resolve({ ok: true, value: [] }),
      execute: () => Promise.resolve({ ok: true, value: undefined }),
    },
  }
}


/** Immediately-ending watch stream: the fake host observes no filesystem. */
function emptyWatchStream(signal: AbortSignal): AsyncIterable<RpcRequest<WorkspaceFileWatchFrame>> {
  void signal
  return (async function* watchStream() {})()
}

export class FakeApiClient implements IApiClient {
  /** Chronological call record: [method, payload]. */
  readonly calls: { method: string; payload: unknown }[] = []

  // Programmable slots (defaults answer OK-empty); reassign per case.
  onList: (payload: unknown) => Promise<RpcResponse<{ items: never[] }>> = () => Promise.resolve(ok({ items: [], pinnedSessionIds: [] }))
  onSearch: (payload: unknown) => Promise<RpcResponse<{ items: SessionSearchItem[]; hasMore: boolean; nextCursor?: string }>> =
    () => Promise.resolve(ok({ items: [], hasMore: false }))
  onCreate: (payload: unknown) => Promise<RpcResponse<{ sessionId: SessionId }>> = () => Promise.resolve(ok({ sessionId: 'fk-new' as SessionId }))
  readonly defaultModel: ModelSelection = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
  onRename: (payload: unknown) => Promise<RpcResponse<{ title: string; seq: number }>> = () => Promise.resolve(ok({ title: 'fk-renamed', seq: 0 }))
  onFork: (payload: unknown) => Promise<RpcResponse<{ sessionId: SessionId }>> = () => Promise.resolve(ok({ sessionId: 'fk-fork' as SessionId }))
  onContinueArchive: (payload: unknown) => Promise<RpcResponse<{ sessionId: SessionId; agentProfile?: string }>> = () => Promise.resolve(ok({ sessionId: 'fk-continuation' as SessionId }))
  onHistory: (
    payload: { sessionId: SessionId; beforeSeq?: number; maxMessages?: number; afterSeq?: number; maxEvents?: number },
    signal?: AbortSignal,
  )
  => Promise<RpcResponse<{ events: never[]; hasMore: boolean }>> =
    () => Promise.resolve(ok({ events: [], hasMore: false }))

  onModels: (payload: unknown) => Promise<RpcResponse<SessionModels>> = () => Promise.resolve(ok({
    current: this.defaultModel,
    routable: true,
    groups: [{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
    }],
    failures: [],
  }))
  onSelectModel: (payload: { provider: string; model: string }) =>
  Promise<RpcResponse<{ selected: ModelSelection }>> =
    payload => Promise.resolve(ok({ selected: { provider: payload.provider, model: payload.model } }))
  onPrompt: (payload: unknown) => Promise<RpcResponse<{ accepted: true; messageId: never; operationId: string }>>
    = () => Promise.resolve(ok({ accepted: true as const, messageId: 'fake-message' as never, operationId: 'operation:fake' }))
  onAttachment: (payload: unknown) => Promise<RpcResponse<{ attachment: { attachmentId: never; mediaType: 'image/png'; bytes: number; width: number; height: number }; data: string; projected?: boolean }>> =
    () => Promise.resolve(ok({ attachment: { attachmentId: 'a' as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1 }, data: 'AA==' }))
  onUpdateQueue: (payload: unknown) => Promise<RpcResponse<{
    accepted: true
    messageId: never
    status: { state: 'queued'; delivery: 'queue' }
  }>> = () => Promise.resolve(ok({
    accepted: true as const,
    messageId: 'fake-queue-item' as never,
    status: { state: 'queued' as const, delivery: 'queue' as const },
  }))
  onCancel: (payload: unknown) => Promise<RpcResponse<{ accepted: true }>> = () => Promise.resolve(ok({ accepted: true as const }))

  onDescribe: (payload: unknown) => Promise<RpcResponse<{
    bootId: never
    version: string
    cwd: string
    attachedSessions: number
    canOpenPath: boolean
  }>> =
    () => Promise.resolve(ok({
      bootId: 'fake-boot' as never, version: '0-fake', cwd: '/f', attachedSessions: 0, canOpenPath: true,
    }))
  onPickDirectory: (payload: unknown) => Promise<RpcResponse<{ path: string | null }>> =
    () => Promise.resolve(ok({ path: null }))
  onOpenPath: (payload: unknown) => Promise<RpcResponse<{ opened: true }>> =
    () => Promise.resolve(ok({ opened: true as const }))
  readonly workspaceFiles: IApiClient['workspaceFiles'] = {
    list: payload => this.record('workspace.files.list', payload, Promise.resolve(ok({ path: '', entries: [], truncated: false }))),
    search: payload => this.record('workspace.files.search', payload, Promise.resolve(ok({ entries: [], truncated: false }))),
    read: payload => this.record('workspace.files.read', payload, Promise.resolve(ok({ path: '', content: '', bytes: 0, truncated: false, encoding: 'utf-8', encodingSource: 'utf8' as const, bom: false, eol: 'LF' as const }))),
    readBinary: payload => this.record('workspace.files.readBinary', payload, Promise.resolve(ok({ path: '', dataBase64: '', mediaType: 'image/png', bytes: 0 }))),
    stat: payload => this.record('workspace.files.stat', payload, Promise.resolve(ok({ absolutePath: '/w/f.txt', version: '1', bytes: 0 }))),
    readBytes: payload => this.record('workspace.files.readBytes', payload, Promise.resolve(ok({ path: '', offset: 0, dataBase64: '', bytes: 0, eof: true }))),
    watchFiles: (payload, signal) => {
      void this.record('workspace.files.watch', payload, Promise.resolve())
      return emptyWatchStream(signal)
    },
  }
  readonly workspaceGit: IApiClient['workspaceGit'] = {
    status: payload => this.record('workspace.git.status', payload, Promise.resolve(ok({ branch: null, upstream: null, ahead: null, behind: null, entries: [], truncated: false }))),
    commits: payload => this.record('workspace.git.commits', payload, Promise.resolve(ok({ commits: [], truncated: false }))),
    diff: payload => this.record('workspace.git.diff', payload, Promise.resolve(ok({ diff: '', truncated: false }))),
    commitFiles: payload => this.record('workspace.git.commitFiles', payload, Promise.resolve(ok({ files: [], truncated: false }))),
    commitDiff: payload => this.record('workspace.git.commitDiff', payload, Promise.resolve(ok({ diff: '', truncated: false }))),
  }

  onListDirectory: (payload: unknown) => Promise<RpcResponse<{
    path: string
    home: string
    crumbs: { name: string; path: string; hidden: boolean }[]
    entries: { name: string; path: string; hidden: boolean }[]
    truncated: boolean
  }>> =
    () => Promise.resolve(ok({ path: '/home/fake', home: '/home/fake', crumbs: [{ name: '/', path: '/', hidden: false }], entries: [], truncated: false }))

  onCreateDirectory: (payload: unknown) => Promise<RpcResponse<{ path: string }>> =
    () => Promise.resolve(ok({ path: '/home/fake/new' }))

  private readonly muxConns: StreamConn<MuxFrame>[] = []
  private readonly hostConns: StreamConn<HostFrame>[] = []
  private readonly terminalConns: StreamConn<TerminalStreamFrame>[] = []
  private readonly holdConns: StreamConn<HoldStreamFrame>[] = []
  private readonly browserConns: StreamConn<BrowserStreamFrame>[] = []
  lastSearchSignal: AbortSignal | undefined
  lastHistorySignal: AbortSignal | undefined

  // Parameters carry local structural annotations: the CI lint lane runs
  // without built lib/, so IApiClient's indexed-access types collapse to any
  // and inferred parameters would trip no-unsafe-argument.
  readonly sessions: IApiClient['sessions'] = {
    list: (payload: unknown) => this.record('session.list', payload, this.onList(payload)),
    search: (payload: unknown, signal?: AbortSignal) => {
      this.lastSearchSignal = signal
      return this.record('session.search', payload, this.onSearch(payload))
    },
    create: (payload: unknown) => this.record('session.create', payload, this.onCreate(payload)),
    history: (
      payload: { sessionId: SessionId; beforeSeq?: number; maxMessages?: number; afterSeq?: number; maxEvents?: number },
      signal?: AbortSignal,
    ) => {
      this.lastHistorySignal = signal
      return this.record('session.history', payload, this.onHistory(payload, signal))
    },
    status: (payload: { sessionId: SessionId }) => this.record('session.status', payload, Promise.resolve(ok({
      sessionId: payload.sessionId,
      bootId: 'fake-boot' as never,
      attached: false,
      running: false,
      closing: false,
      lastSeq: -1,
      queue: [],
      jobs: [],
      interactions: [],
    }))),
    workStatus: (payload: { sessionId: SessionId; messageId: MessageId }) => this.record('session.workStatus', payload, Promise.resolve(ok({
      messageId: payload.messageId,
      status: { state: 'unknown' as const },
    }))),
    models: (payload: unknown) => this.record('session.models', payload, this.onModels(payload)),
    selectModel: (payload: { provider: string; model: string }) =>
      this.record('session.selectModel', payload, this.onSelectModel(payload)),
    rename: (payload: unknown) => this.record('session.rename', payload, this.onRename(payload)),
    fork: (payload: unknown) => this.record('session.fork', payload, this.onFork(payload)),
    continueArchive: (payload: unknown) => this.record('session.continueArchive', payload, this.onContinueArchive(payload)),
    prompt: (payload: unknown) => this.record('session.prompt', payload, this.onPrompt(payload)),
    attachment: (payload: unknown) => this.record('session.attachment', payload, this.onAttachment(payload)),
    updateQueue: (payload: unknown) => this.record('session.updateQueue', payload, this.onUpdateQueue(payload)),
    cancel: (payload: unknown) => this.record('session.cancel', payload, this.onCancel(payload)),
    close: (payload: unknown) => this.record('session.close', payload, Promise.resolve(ok({ closed: true as const }))),
    delete: (payload: unknown) => this.record('session.delete', payload, Promise.resolve(ok({
      deleted: true as const,
      attachmentsRetained: true as const,
    }))),
    shell: (payload: unknown) => this.record('session.shell', payload, Promise.resolve(ok({
      current: {
        entry: process.platform === 'win32' ? 'pwsh' : 'posix',
        label: process.platform === 'win32' ? 'pwsh' : 'bash',
        stack: process.platform === 'win32' ? ('pwsh' as const) : ('bash' as const),
        executablePath: process.platform === 'win32' ? 'pwsh' : 'bash',
      },
      switchable: false,
      entries: [
        {
          id: 'posix',
          label: 'bash',
          stack: 'bash' as const,
          available: process.platform !== 'win32',
          ...(process.platform !== 'win32' ? { resolvedPath: 'bash' } : { reason: 'not found' }),
        },
        {
          id: 'pwsh',
          label: 'pwsh',
          stack: 'pwsh' as const,
          available: process.platform === 'win32',
          ...(process.platform === 'win32' ? { resolvedPath: 'pwsh' } : { reason: 'not found' }),
        },
      ],
    }))),
    switchShell: (payload: unknown) => this.record('session.switchShell', payload, Promise.resolve(ok({
      current: (payload as { entry: string }).entry === 'pwsh' ? 'pwsh' : 'posix',
    }))),
  }

  readonly api: NonNullable<IApiClient['api']> = {
    describe: () => Promise.resolve(ok({ version: 1 as const, methods: [] })),
  }

  readonly operations: NonNullable<IApiClient['operations']> = {
    get: () => Promise.resolve(ok({ operationId: 'operation:fake', kind: 'session.prompt' as const, status: 'accepted' as const, acceptedAt: 0 })),
  }

  readonly jobs: IApiClient['jobs'] = {
    follow: payload => this.record('jobs.follow', payload, Promise.resolve(ok({
      text: '', nextOffsetBytes: 0, truncated: false, totalBytes: 0, status: 'running' as const,
    }))),
    kill: payload => this.record('jobs.kill', payload, Promise.resolve(ok({ result: 'requested' as const }))),
    readOutput: payload => this.record('jobs.output.read', payload, Promise.resolve(ok({
      text: '', nextOffsetBytes: 0, totalBytes: 0,
    }))),
  }

  readonly artifacts: IApiClient['artifacts'] = {
    read: payload => this.record('artifacts.read', payload, Promise.resolve(ok({ text: '' }))),
  }

  readonly speech: IApiClient['speech'] = {
    transcribe: payload => this.record('speech.transcribe', payload, Promise.resolve(ok({ text: '' }))),
    prepare: payload => this.record('speech.prepare', payload, Promise.resolve(ok({ status: 'ready' as const }))),
  }

  readonly globalRules: IApiClient['globalRules'] = {
    read: payload => this.record('globalRules.read', payload, Promise.resolve(ok({ exists: false, content: '', displayPath: '~/.dsh/AGENTS.md', maxBytes: 1_048_576 }))),
    write: payload => this.record('globalRules.write', payload, Promise.resolve(ok({ version: '0'.repeat(32) }))),
  }

  onSubagentList: (payload: unknown) => Promise<RpcResponse<{ entries: never[]; parentAvailable: boolean }>>
    = () => Promise.resolve(ok({ entries: [], parentAvailable: true }))
  onSubagentProfiles: (payload: unknown) => Promise<RpcResponse<{ profiles: never[] }>>
    = () => Promise.resolve(ok({ profiles: [] }))
  onSubagentHistory: (payload: unknown) => Promise<RpcResponse<{ events: never[]; hasMore: boolean }>>
    = () => Promise.resolve(ok({ events: [], hasMore: false }))
  onSubagentPrompt: (payload: unknown) => Promise<RpcResponse<{ messageId: never; operationId: string }>>
    = () => Promise.resolve(ok({ messageId: 'fake-message' as never, operationId: 'operation:fake' }))

  onSubagentInterrupt: (payload: unknown) => Promise<RpcResponse<{ accepted: true }>>
    = () => Promise.resolve(ok({ accepted: true as const }))

  readonly subagents: IApiClient['subagents'] = {
    list: (payload: unknown) => this.record('subagent.list', payload, this.onSubagentList(payload)),
    profiles: (payload: unknown) => this.record('subagent.profiles', payload, this.onSubagentProfiles(payload)),
    history: (payload: unknown) => this.record('subagent.history', payload, this.onSubagentHistory(payload)),
    prompt: (payload: unknown) => this.record('subagent.prompt', payload, this.onSubagentPrompt(payload)),
    interrupt: (payload: unknown) => this.record('subagent.interrupt', payload, this.onSubagentInterrupt(payload)),
  }

  readonly host: IApiClient['host'] = {
    describe: (payload: unknown) => this.record('host.describe', payload, this.onDescribe(payload)),
    pickDirectory: (payload: unknown) => this.record('host.pickDirectory', payload, this.onPickDirectory(payload)),
    listDirectory: (payload: unknown) => this.record('host.listDirectory', payload, this.onListDirectory(payload)),
    createDirectory: (payload: unknown) => this.record('host.createDirectory', payload, this.onCreateDirectory(payload)),
    openPath: (payload: unknown) => this.record('host.openPath', payload, this.onOpenPath(payload)),
  }

  // The archive-set field defaults at the binding below so list stubs keep
  // the pre-archive `{ items }` shape; a stub carrying the field wins.
  onWorkspaceList: (payload: unknown) =>
  Promise<RpcResponse<{ items: never[]; archivedSessionIds?: never[]; pinnedSessionIds: never[] }>> =
    () => Promise.resolve(ok({ items: [], pinnedSessionIds: [] }))
  onWorkspaceCreate: (payload: unknown) => Promise<RpcResponse<{ workspace: WorkspaceView; created: boolean }>> =
    () => Promise.resolve(ok({ workspace: fakeWorkspace('fk-ws'), created: true }))

  onWorkspaceRename: (payload: unknown) => Promise<RpcResponse<{ workspace: WorkspaceView }>> =
    () => Promise.resolve(ok({ workspace: fakeWorkspace('fk-ws') }))

  onWorkspaceDelete: (payload: unknown) => Promise<RpcResponse<{ deleted: true }>> =
    () => Promise.resolve(ok({ deleted: true }))

  onWorkspaceInsertBefore: (payload: unknown) => Promise<RpcResponse<{ workspaceIds: WorkspaceId[] }>> =
    () => Promise.resolve(ok({ workspaceIds: [] }))

  onWorkspaceInsertSessionBefore: (payload: unknown) => Promise<RpcResponse<{ workspace: WorkspaceView }>> =
    () => Promise.resolve(ok({ workspace: fakeWorkspace('fk-ws') }))

  onWorkspaceArchiveSession: (payload: unknown) => Promise<RpcResponse<{ archivedSessionIds: SessionId[] }>> =
    payload => Promise.resolve(ok({ archivedSessionIds: [(payload as { sessionId: SessionId }).sessionId] }))
  onWorkspaceUnarchiveSession: (payload: unknown) => Promise<RpcResponse<{ archivedSessionIds: SessionId[] }>> =
    () => Promise.resolve(ok({ archivedSessionIds: [] }))
  onWorkspaceArchiveAllSessions: (
    payload: unknown,
  ) => Promise<RpcResponse<{ archivedSessionIds: SessionId[]; newlyArchivedSessionIds: SessionId[] }>> =
    () => Promise.resolve(ok({ archivedSessionIds: [], newlyArchivedSessionIds: [] }))

  readonly workspace: IApiClient['workspace'] = {
    list: (payload: unknown) => this.record('workspace.list', payload, this.onWorkspaceList(payload).then(response => (
      response.result.ok
        ? { ...response, result: { ok: true as const, value: { archivedSessionIds: [] as never[], ...response.result.value } } }
        : response
    )) as ReturnType<IApiClient['workspace']['list']>),
    create: (payload: unknown) => this.record('workspace.create', payload, this.onWorkspaceCreate(payload)),
    rename: (payload: unknown) => this.record('workspace.rename', payload, this.onWorkspaceRename(payload)),
    delete: (payload: unknown) => this.record('workspace.delete', payload, this.onWorkspaceDelete(payload)),
    insertBefore: (payload: unknown) =>
      this.record('workspace.insertBefore', payload, this.onWorkspaceInsertBefore(payload)),
    insertSessionBefore: (payload: unknown) =>
      this.record('workspace.insertSessionBefore', payload, this.onWorkspaceInsertSessionBefore(payload)),
    archiveSession: (payload: unknown) =>
      this.record('workspace.archiveSession', payload, this.onWorkspaceArchiveSession(payload)),
    unarchiveSession: (payload: unknown) =>
      this.record('workspace.unarchiveSession', payload, this.onWorkspaceUnarchiveSession(payload)),
    archiveAllSessions: (payload: unknown) =>
      this.record('workspace.archiveAllSessions', payload, this.onWorkspaceArchiveAllSessions(payload)),
    pinSession: (payload: unknown) =>
      this.record('workspace.pinSession', payload,
        Promise.resolve(ok({ pinnedSessionIds: [(payload as { sessionId: SessionId }).sessionId] }))),
    unpinSession: (payload: unknown) =>
      this.record('workspace.unpinSession', payload, Promise.resolve(ok({ pinnedSessionIds: [] }))),
  }

  // Payloads stay `unknown` (lint-lane note above); response rows are the real
  // wire shapes so cases can program requires-bearing catalogs and dual-address
  // skill lists without casts.
  onSkillList: (payload: unknown) => Promise<RpcResponse<{ skills: SkillEntry[] }>>
    = () => Promise.resolve(ok({ skills: [] }))


  readonly agentPresets: IApiClient['agentPresets'] = {
    list: (payload: unknown) => this.record('agentPreset.list', payload, Promise.resolve(ok({ presets: [], authorable: false, hasDocument: false }))),
    read: (payload: { agentPreset: string }) =>
      this.record('agentPreset.read', payload, Promise.resolve(ok({
        agentPreset: payload.agentPreset, trust: 'user' as const, content: '',
      }))),
    copy: (payload: { agentPreset: string }) =>
      this.record('agentPreset.copy', payload, Promise.resolve(ok({ agentPreset: payload.agentPreset }))),
    openDocument: (payload: { agentPreset: string }) =>
      this.record('agentPreset.openDocument', payload, Promise.resolve(ok({ opened: true as const }))),
    remove: (payload: { agentPreset: string }) =>
      this.record('agentPreset.remove', payload, Promise.resolve(ok({}))),
    choices: (payload: { agentPreset: string }) =>
      this.record('agentPreset.choices', payload, Promise.resolve(ok({ agentPreset: payload.agentPreset, trust: 'user' as const, choices: [] }))),
  }

  readonly skills: IApiClient['skills'] = {
    list: (payload: unknown) => this.record('skill.list', payload, this.onSkillList(payload)),
  }

  readonly tools: IApiClient['tools'] = {
    plan: (payload: unknown) => this.record('tools.plan', payload, Promise.resolve(ok({ sessionId: (payload as { sessionId: never }).sessionId, plan: null }))),
    applyPlan: (payload: unknown) => this.record('tools.applyPlan', payload, Promise.resolve(ok({
      sessionId: (payload as { sessionId: never }).sessionId,
      plan: { revision: 1, catalog: '', template: 'chat', templates: ['chat'], members: [], bytes: 0, headerChanged: false, running: false },
    }))),
  }

  readonly goals: IApiClient['goals'] = {
    create: payload => this.record('goal.create', payload, Promise.resolve(ok({ ref: { id: 'fake-goal' as never, revision: 1 } }))),
    edit: payload => this.record('goal.edit', payload, Promise.resolve(ok({ ref: { id: 'fake-goal' as never, revision: 1 } }))),
    pause: payload => this.record('goal.pause', payload, Promise.resolve(ok({ ref: { id: 'fake-goal' as never, revision: 1 } }))),
    resume: payload => this.record('goal.resume', payload, Promise.resolve(ok({ ref: { id: 'fake-goal' as never, revision: 1 } }))),
    complete: payload => this.record('goal.complete', payload, Promise.resolve(ok({ ref: { id: 'fake-goal' as never, revision: 1 } }))),
    clear: payload => this.record('goal.clear', payload, Promise.resolve(ok({ cleared: true as const }))),
  }

  readonly settings: IApiClient['settings'] = {
    describe: payload => this.record('settings.describe', payload, Promise.resolve(ok({ writable: true, hasDocument: false, namespaces: [] }))),
    openDocument: payload => this.record('settings.openDocument', payload, Promise.resolve(ok({ opened: true as const }))),
    update: payload => this.record('settings.update', payload, Promise.resolve(ok({ ns: 'fake', schema: {}, value: {}, applies: 'live' as const, secrets: [], revision: 0 }))),
    replace: payload => this.record('settings.replace', payload, Promise.resolve(ok({ ns: 'fake', schema: {}, value: {}, applies: 'live' as const, secrets: [], revision: 0 }))),
    mutate: payload => this.record('settings.mutate', payload, Promise.resolve(ok({ ns: 'fake', schema: {}, value: {}, applies: 'live' as const, secrets: [], revision: 0 }))),
  }

  readonly credentials: IApiClient['credentials'] = {
    describe: payload => this.record('credentials.describe', payload, Promise.resolve(ok({ credentials: {} }))),
    set: payload => this.record('credentials.set', payload, Promise.resolve(ok({}))),
    unset: payload => this.record('credentials.unset', payload, Promise.resolve(ok({}))),
  }

  readonly llm: IApiClient['llm'] = {
    providers: payload => this.record('llm.providers', payload, Promise.resolve(ok({ providers: [] }))),
    models: payload => this.record('llm.models', payload, Promise.resolve(ok({ groups: [], failures: [] }))),
    modelProfiles: payload => this.record('llm.modelProfiles', payload, Promise.resolve(ok({
      defaultProfileId: 'unrestricted',
      profiles: [{ id: 'unrestricted', name: 'Unrestricted', unrestricted: true }],
    }))),
    discoverModels: payload => this.record('llm.discoverModels', payload, Promise.resolve(ok({ models: [] }))),
  }

  /** When true, streams never fire onOpen (misbehaving-carrier material for the handshake timeout guard). */
  suppressStreamOpen = false

  /** When true, onOpen callbacks are parked instead of fired; releaseStreamOpens() fires them.
   *  Lets a case hold the readiness handshake open (describe done, streams not yet "established"). */
  holdStreamOpen = false
  private heldOpens: (() => void)[] = []

  releaseStreamOpens(): void {
    const held = this.heldOpens
    this.heldOpens = []
    for (const fire of held) fire()
  }

  readonly usage: IApiClient['usage'] = {
    read: (payload: unknown) => this.record('usage.read', payload, Promise.resolve(ok({ rows: [], deletions: [], pendingSessions: 0 }))),
    summarize: (payload: { family: 'llm' | 'attempt' | 'vendor' }) => this.record('usage.summary', payload, Promise.resolve(ok(
      payload.family === 'llm'
        ? { family: 'llm' as const, rows: [], pendingSessions: 0, totals: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: null, lastTime: null } }
        : { family: payload.family, rows: [], pendingSessions: 0, totals: { requests: 0, firstTime: null, lastTime: null } },
    ))),
  }

  readonly events: IApiClient['events'] = {
    adopt: (payload: { page: string; sessionIds: import('@deepseek-ai/dsh-session/types').SessionId[] }) => {
      this.calls.push({ method: 'events.adopt', payload })
      return Promise.resolve({ rpcId: undefined as never, result: { ok: true as const, value: {} } })
    },
    mux: (_payload: unknown, signal: AbortSignal, onOpen?: () => void) => this.openStream(this.muxConns, signal, onOpen),
    host: (_payload: unknown, signal: AbortSignal, onOpen?: () => void) => this.openStream(this.hostConns, signal, onOpen),
    terminal: (_payload: unknown, signal: AbortSignal, onOpen?: () => void) => this.openStream(this.terminalConns, signal, onOpen),
    hold: (_payload: unknown, signal: AbortSignal, onOpen?: () => void) => this.openStream(this.holdConns, signal, onOpen),
    browser: (_payload: unknown, signal: AbortSignal, onOpen?: () => void) => this.openStream(this.browserConns, signal, onOpen),
  }

  onRespond: (message: ClientResponse) => Promise<RpcReceipt> = () => Promise.resolve({ accepted: true })

  respond(message: ClientResponse): Promise<RpcReceipt> {
    return this.record('respond', message, this.onRespond(message))
  }

  /** Push one mux frame to every open mux stream (rpcId minted unless pinned by the case). */
  pushMux(frame: MuxFrame, rpcId?: string): void {
    for (const conn of [...this.muxConns]) conn.feed({ kind: 'frame', envelope: { rpcId: RpcId(rpcId ?? `push-${nextRpc++}`), payload: frame } })
  }

  pushHost(frame: HostFrame, rpcId?: string): void {
    for (const conn of [...this.hostConns]) conn.feed({ kind: 'frame', envelope: { rpcId: RpcId(rpcId ?? `push-${nextRpc++}`), payload: frame } })
  }

  /** End (clean close) or fail (throw) every open stream — reconnect-path material. */
  endStreams(): void {
    for (const conn of [...this.muxConns, ...this.hostConns]) conn.feed({ kind: 'end' })
  }

  failStreams(error: unknown): void {
    for (const conn of [...this.muxConns, ...this.hostConns]) conn.feed({ kind: 'fail', error })
  }

  get openMuxCount(): number {
    return this.muxConns.length
  }

  callsOf(method: string): unknown[] {
    return this.calls.filter(c => c.method === method).map(c => c.payload)
  }

  private record<T>(method: string, payload: unknown, response: Promise<T>): Promise<T> {
    this.calls.push({ method, payload })
    return response
  }

  private async *openStream<F>(registry: StreamConn<F>[], signal: AbortSignal, onOpen?: () => void): AsyncGenerator<RpcRequest<F>> {
    const inbox: StreamItem<F>[] = []
    let wake: (() => void) | null = null
    const conn: StreamConn<F> = {
      feed: (item) => {
        inbox.push(item)
        wake?.()
      },
    }
    registry.push(conn)
    if (this.holdStreamOpen && onOpen !== undefined) this.heldOpens.push(onOpen)
    else if (!this.suppressStreamOpen) onOpen?.()
    try {
      while (!signal.aborted) {
        while (inbox.length > 0) {
          const item = inbox.shift() as StreamItem<F>
          if (item.kind === 'end') return
          if (item.kind === 'fail') throw item.error
          yield item.envelope
        }
        await new Promise<void>((resolve) => {
          wake = resolve
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
        wake = null
      }
    } finally {
      registry.splice(registry.indexOf(conn), 1)
    }
  }
}
