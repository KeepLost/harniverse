/**
 * Client side of the fetch carrier. AbstractApiClient holds every protocol invariant: rpcId minting,
 * four-quadrant envelope wrap/unwrap, zod parsing, in-process SSE frame decoding, and the payload-direct
 * IApiClient domain methods (business code never mints). Platform differences ride two aspects:
 * abstract doFetch (transport) + overridable onEnvelope (tap). ApiProxy (the impl face) is untouched.
 */

import type { z } from 'zod'
import type { AuthenticationPrincipalIdentity } from '@deepseek-ai/dsh-authentication'
import type { ApiProxy, BrowserStreamFrame, HoldStreamFrame, HostFrame, MuxFrame, TerminalStreamFrame, WorkspaceFileWatchFrame } from '../api/index.ts'
import type { WorkspaceId } from '../api/workspace.ts'
import { isMutatingRpcMethod, type RequestPayload, type ResponseValue, type RpcMethodMap } from '../api/rpc-map.ts'
import type { ClientRequest, ClientResponse, RpcMessage, RpcReceipt, RpcRequest, RpcResponse, ServerRequest } from '../api/rpc.ts'
import { CONNECTION_AUTHENTICATED_METHOD, RequestId, RpcId, sameAuthenticationPrincipalIdentity } from '../api/rpc.ts'
import type { Wire } from '../api/rpc.schema.ts'
import {
  authenticationPrincipalIdentitySchema, rpcReceiptSchema, serverRequestSchema, serverResponseSchema,
} from '../api/rpc.schema.ts'
import {
  browserStreamFrameSchema, holdStreamFrameSchema, hostFrameSchema, muxFrameSchema, terminalStreamFrameSchema,
} from '../api/events.schema.ts'
import {
  hostCreateDirectoryValueSchema, hostDescribeValueSchema,
  hostListDirectoryValueSchema, hostOpenPathValueSchema, hostPickDirectoryValueSchema,
} from '../api/host.schema.ts'
import {
  sessionCancelValueSchema,
  sessionAttachmentValueSchema,
  sessionCloseValueSchema,
  sessionDeleteValueSchema,
  sessionCreateValueSchema,
  sessionForkValueSchema,
  sessionContinueArchiveValueSchema,
  sessionHistoryValueSchema,
  sessionListValueSchema,
  sessionModelsValueSchema,
  sessionPromptValueSchema,
  sessionRenameValueSchema,
  sessionSearchValueSchema,
  sessionSelectModelValueSchema,
  sessionSelectModelTargetValueSchema,
  sessionSelectModelProfileValueSchema,
  sessionShellValueSchema,
  sessionSwitchShellValueSchema,
  sessionUpdateQueueValueSchema,
  sessionWorkStatusValueSchema,
} from '../api/sessions.schema.ts'
import { sessionStatusValueSchema } from '../api/session-status.schema.ts'
import {
  workspaceArchiveAllSessionsValueSchema,
  workspaceArchiveSessionValueSchema,
  workspaceCreateValueSchema,
  workspaceDeleteValueSchema,
  workspaceInsertBeforeValueSchema,
  workspaceInsertSessionBeforeValueSchema,
  workspaceListValueSchema,
  workspaceRenameValueSchema,
  workspaceUnarchiveSessionValueSchema,
  workspacePinSessionValueSchema,
  workspaceUnpinSessionValueSchema,
} from '../api/workspace.schema.ts'
import { skillListValueSchema } from '../api/skills.schema.ts'
import { usageReadValueSchema, usageSummaryValueSchema } from '../api/usage.schema.ts'
import {
  agentPresetCopyValueSchema, agentPresetListValueSchema, agentPresetOpenDocumentValueSchema,
  agentPresetChoicesValueSchema, agentPresetReadValueSchema, agentPresetRemoveValueSchema,
} from '../api/agent-presets.schema.ts'
import { toolsApplyPlanValueSchema, toolsPlanValueSchema } from '../api/tools.schema.ts'
import {
  goalCreateValueSchema,
  goalEditValueSchema,
  goalPauseValueSchema,
  goalResumeValueSchema,
  goalCompleteValueSchema,
  goalClearValueSchema,
} from '../api/goals.schema.ts'
import {
  settingsDescribeValueSchema, settingsMutateValueSchema, settingsOpenDocumentValueSchema,
  settingsReplaceValueSchema, settingsUpdateValueSchema,
} from '../api/settings.schema.ts'
import {
  credentialsDescribeValueSchema, credentialsSetValueSchema, credentialsUnsetValueSchema,
} from '../api/credentials.schema.ts'
import {
  llmDiscoverModelsValueSchema, llmModelProfilesValueSchema, llmModelsValueSchema, llmProvidersValueSchema,
} from '../api/llm.schema.ts'
import {
  subagentHistoryValueSchema,
  subagentInterruptValueSchema,
  subagentListValueSchema,
  subagentProfilesValueSchema,
  subagentPromptValueSchema,
} from '../api/subagents.schema.ts'
import { apiDescribeValueSchema } from '../api/contract.schema.ts'
import { operationGetValueSchema } from '../api/operations.schema.ts'
import { jobsFollowValueSchema, jobsKillValueSchema, jobsOutputPageValueSchema } from '../api/jobs.schema.ts'
import { artifactsReadValueSchema } from '../api/artifacts.schema.ts'
import { speechPrepareValueSchema, speechTranscribeValueSchema } from '../api/speech.schema.ts'
import { globalRulesReadValueSchema, globalRulesWriteValueSchema } from '../api/global-rules.schema.ts'
import {
  eventsAdoptValueSchema, eventsStreamsCloseValueSchema, eventsStreamsOpenValueSchema,
} from '../api/events.schema.ts'
import {
  workspaceFilesListValueSchema, workspaceFilesReadBinaryValueSchema, workspaceFilesReadBytesValueSchema,
  workspaceFilesReadValueSchema, workspaceFilesSearchValueSchema, workspaceFilesStatValueSchema,
  workspaceFilesWatchFrameSchema,
} from '../api/workspace-files.schema.ts'
import {
  workspaceGitCommitDiffValueSchema, workspaceGitCommitFilesValueSchema,
  workspaceGitCommitsValueSchema, workspaceGitDiffValueSchema, workspaceGitStatusValueSchema,
} from '../api/workspace-git.schema.ts'

/**
 * Client consumption face of the contract (shape a): same domain tree as ApiProxy, but unary
 * methods take the business payload directly — the carrier mints the rpcId and wraps the
 * envelope. Business code needing the call's rpcId reads it from the RpcResponse echo.
 * Unary methods and respond accept an optional external AbortSignal as the last parameter.
 * Bounded calls merge it with the instance timeout via AbortSignal.any; user-paced calls
 * carry only that external signal. In both cases the signal rides beside the request, never
 * on the wire, like the stream signatures.
 * Stream methods accept an optional onOpen callback: it fires once the physical transport is
 * readable (before any frame) — the "stream established" signal
 * connection controllers need for the readiness handshake. Generators are lazy, so the
 * underlying fetch (and therefore onOpen) only happens once iteration starts.
 * Relationship: ApiProxy is the narrow-form signature contract the impl side implements;
 * IApiClient is the payload-direct view clients consume; AbstractApiClient bridges the two.
 * Derived per method key from RpcMethodMap so a map row addition updates this mechanically.
 */
export interface IApiClient {
  api: {
    describe(payload: RequestPayload<'api.describe'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'api.describe'>>>
  }
  operations: {
    get(payload: RequestPayload<'operation.get'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'operation.get'>>>
  }
  jobs: {
    follow(payload: RequestPayload<'jobs.follow'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'jobs.follow'>>>
    kill(payload: RequestPayload<'jobs.kill'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'jobs.kill'>>>
    readOutput(payload: RequestPayload<'jobs.output.read'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'jobs.output.read'>>>
  }
  artifacts: {
    read(payload: RequestPayload<'artifacts.read'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'artifacts.read'>>>
  }
  speech: {
    transcribe(payload: RequestPayload<'speech.transcribe'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'speech.transcribe'>>>
    prepare(payload: RequestPayload<'speech.prepare'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'speech.prepare'>>>
  }
  globalRules: {
    read(payload: RequestPayload<'globalRules.read'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'globalRules.read'>>>
    write(payload: RequestPayload<'globalRules.write'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'globalRules.write'>>>
  }
  sessions: {
    list(payload: RequestPayload<'session.list'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.list'>>>
    search(payload: RequestPayload<'session.search'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.search'>>>
    create(payload: RequestPayload<'session.create'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.create'>>>
    history(payload: RequestPayload<'session.history'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.history'>>>
    status(payload: RequestPayload<'session.status'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.status'>>>
    workStatus(payload: RequestPayload<'session.workStatus'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.workStatus'>>>
    models(payload: RequestPayload<'session.models'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.models'>>>
    selectModel(payload: RequestPayload<'session.selectModel'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.selectModel'>>>
    selectModelTarget?(payload: RequestPayload<'session.selectModelTarget'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.selectModelTarget'>>>
    selectModelProfile?(payload: RequestPayload<'session.selectModelProfile'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.selectModelProfile'>>>
    shell(payload: RequestPayload<'session.shell'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.shell'>>>
    switchShell(payload: RequestPayload<'session.switchShell'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.switchShell'>>>
    rename(payload: RequestPayload<'session.rename'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.rename'>>>
    fork(payload: RequestPayload<'session.fork'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.fork'>>>
    continueArchive(payload: RequestPayload<'session.continueArchive'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.continueArchive'>>>
    prompt(payload: RequestPayload<'session.prompt'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.prompt'>>>
    attachment(payload: RequestPayload<'session.attachment'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.attachment'>>>
    updateQueue(payload: RequestPayload<'session.updateQueue'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.updateQueue'>>>
    cancel(payload: RequestPayload<'session.cancel'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.cancel'>>>
    close(payload: RequestPayload<'session.close'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.close'>>>
    delete(payload: RequestPayload<'session.delete'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.delete'>>>
  }
  subagents: {
    list(payload: RequestPayload<'subagent.list'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'subagent.list'>>>
    profiles(payload: RequestPayload<'subagent.profiles'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'subagent.profiles'>>>
    history(payload: RequestPayload<'subagent.history'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'subagent.history'>>>
    prompt(payload: RequestPayload<'subagent.prompt'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'subagent.prompt'>>>
    interrupt(payload: RequestPayload<'subagent.interrupt'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'subagent.interrupt'>>>
  }
  host: {
    describe(payload: RequestPayload<'host.describe'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'host.describe'>>>
    pickDirectory(payload: RequestPayload<'host.pickDirectory'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'host.pickDirectory'>>>
    listDirectory(payload: RequestPayload<'host.listDirectory'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'host.listDirectory'>>>
    createDirectory(payload: RequestPayload<'host.createDirectory'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'host.createDirectory'>>>
    openPath(payload: RequestPayload<'host.openPath'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'host.openPath'>>>
  }
  workspace: {
    list(payload: RequestPayload<'workspace.list'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.list'>>>
    create(payload: RequestPayload<'workspace.create'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.create'>>>
    rename(payload: RequestPayload<'workspace.rename'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.rename'>>>
    delete(payload: RequestPayload<'workspace.delete'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.delete'>>>
    insertBefore(payload: RequestPayload<'workspace.insertBefore'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.insertBefore'>>>
    insertSessionBefore(payload: RequestPayload<'workspace.insertSessionBefore'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.insertSessionBefore'>>>
    archiveSession(payload: RequestPayload<'workspace.archiveSession'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.archiveSession'>>>
    unarchiveSession(payload: RequestPayload<'workspace.unarchiveSession'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.unarchiveSession'>>>
    archiveAllSessions(payload: RequestPayload<'workspace.archiveAllSessions'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.archiveAllSessions'>>>
    pinSession(payload: RequestPayload<'workspace.pinSession'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.pinSession'>>>
    unpinSession(payload: RequestPayload<'workspace.unpinSession'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.unpinSession'>>>
  }
  workspaceFiles: {
    list(payload: RequestPayload<'workspace.files.list'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.files.list'>>>
    search(payload: RequestPayload<'workspace.files.search'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.files.search'>>>
    read(payload: RequestPayload<'workspace.files.read'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.files.read'>>>
    readBinary(payload: RequestPayload<'workspace.files.readBinary'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.files.readBinary'>>>
    stat(payload: RequestPayload<'workspace.files.stat'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.files.stat'>>>
    readBytes(payload: RequestPayload<'workspace.files.readBytes'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.files.readBytes'>>>
    watchFiles(
      payload: { workspaceId: WorkspaceId; path?: string }, signal: AbortSignal, onOpen?: () => void,
      onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void,
    ): AsyncIterable<RpcRequest<WorkspaceFileWatchFrame>>
  }
  workspaceGit: {
    status(payload: RequestPayload<'workspace.git.status'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.git.status'>>>
    commits(payload: RequestPayload<'workspace.git.commits'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.git.commits'>>>
    diff(payload: RequestPayload<'workspace.git.diff'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.git.diff'>>>
    commitFiles(payload: RequestPayload<'workspace.git.commitFiles'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.git.commitFiles'>>>
    commitDiff(payload: RequestPayload<'workspace.git.commitDiff'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'workspace.git.commitDiff'>>>
  }
  skills: {
    list(payload: RequestPayload<'skill.list'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'skill.list'>>>
  }
  agentPresets: {
    list(payload: RequestPayload<'agentPreset.list'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'agentPreset.list'>>>
    read(payload: RequestPayload<'agentPreset.read'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'agentPreset.read'>>>
    copy(payload: RequestPayload<'agentPreset.copy'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'agentPreset.copy'>>>
    openDocument(payload: RequestPayload<'agentPreset.openDocument'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'agentPreset.openDocument'>>>
    remove(payload: RequestPayload<'agentPreset.remove'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'agentPreset.remove'>>>
    choices(payload: RequestPayload<'agentPreset.choices'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'agentPreset.choices'>>>
  }
  tools: {
    plan(payload: RequestPayload<'tools.plan'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'tools.plan'>>>
    applyPlan(payload: RequestPayload<'tools.applyPlan'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'tools.applyPlan'>>>
  }
  events: {
    mux(payload: Parameters<ApiProxy['events']['mux']>[0]['payload'], signal: AbortSignal, onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void): AsyncIterable<RpcRequest<MuxFrame>>
    host(payload: Parameters<ApiProxy['events']['host']>[0]['payload'], signal: AbortSignal, onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void): AsyncIterable<RpcRequest<HostFrame>>
    terminal(payload: Parameters<ApiProxy['events']['terminal']>[0]['payload'], signal: AbortSignal, onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void): AsyncIterable<RpcRequest<TerminalStreamFrame>>
    hold(payload: Parameters<ApiProxy['events']['hold']>[0]['payload'], signal: AbortSignal, onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void): AsyncIterable<RpcRequest<HoldStreamFrame>>
    browser(payload: Parameters<ApiProxy['events']['browser']>[0]['payload'], signal: AbortSignal, onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void): AsyncIterable<RpcRequest<BrowserStreamFrame>>
    adopt(payload: RequestPayload<'events.adopt'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'events.adopt'>>>
  }
  usage: {
    read(payload: RequestPayload<'usage.read'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'usage.read'>>>
    summarize(payload: RequestPayload<'usage.summary'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'usage.summary'>>>
  }
  goals: {
    create(payload: RequestPayload<'goal.create'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'goal.create'>>>
    edit(payload: RequestPayload<'goal.edit'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'goal.edit'>>>
    pause(payload: RequestPayload<'goal.pause'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'goal.pause'>>>
    resume(payload: RequestPayload<'goal.resume'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'goal.resume'>>>
    complete(payload: RequestPayload<'goal.complete'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'goal.complete'>>>
    clear(payload: RequestPayload<'goal.clear'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'goal.clear'>>>
  }
  settings: {
    describe(payload: RequestPayload<'settings.describe'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'settings.describe'>>>
    openDocument(payload: RequestPayload<'settings.openDocument'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'settings.openDocument'>>>
    update(payload: RequestPayload<'settings.update'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'settings.update'>>>
    replace(payload: RequestPayload<'settings.replace'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'settings.replace'>>>
    mutate(payload: RequestPayload<'settings.mutate'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'settings.mutate'>>>
  }
  credentials: {
    describe(payload: RequestPayload<'credentials.describe'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'credentials.describe'>>>
    set(payload: RequestPayload<'credentials.set'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'credentials.set'>>>
    unset(payload: RequestPayload<'credentials.unset'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'credentials.unset'>>>
  }
  llm: {
    providers(payload: RequestPayload<'llm.providers'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'llm.providers'>>>
    models(payload: RequestPayload<'llm.models'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'llm.models'>>>
    modelProfiles(payload: RequestPayload<'llm.modelProfiles'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'llm.modelProfiles'>>>
    discoverModels(payload: RequestPayload<'llm.discoverModels'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'llm.discoverModels'>>>
  }
  /** client-response passthrough (rpcId is a backfill of the server-request's id — never minted here). */
  respond(message: ClientResponse, signal?: AbortSignal): Promise<RpcReceipt>
}

/**
 * S→C second-level parse table: value schema by method (the response-path
 * mirror of the handler's request table; key coverage compiler-enforced against RpcMethodMap).
 */
const UNARY_VALUE_SCHEMAS: { [K in keyof RpcMethodMap]: z.ZodType<Wire<ResponseValue<K>>> } = {
  'api.describe': apiDescribeValueSchema,
  'operation.get': operationGetValueSchema,
  'jobs.follow': jobsFollowValueSchema,
  'jobs.kill': jobsKillValueSchema,
  'jobs.output.read': jobsOutputPageValueSchema,
  'artifacts.read': artifactsReadValueSchema,
  'speech.transcribe': speechTranscribeValueSchema,
  'speech.prepare': speechPrepareValueSchema,
  'globalRules.read': globalRulesReadValueSchema,
  'globalRules.write': globalRulesWriteValueSchema,
  'session.list': sessionListValueSchema,
  'session.search': sessionSearchValueSchema,
  'session.create': sessionCreateValueSchema,
  'session.history': sessionHistoryValueSchema,
  'session.status': sessionStatusValueSchema,
  'session.workStatus': sessionWorkStatusValueSchema,
  'session.models': sessionModelsValueSchema,
  'session.selectModel': sessionSelectModelValueSchema,
  'session.selectModelTarget': sessionSelectModelTargetValueSchema,
  'session.selectModelProfile': sessionSelectModelProfileValueSchema,
  'session.shell': sessionShellValueSchema,
  'session.switchShell': sessionSwitchShellValueSchema,
  'session.rename': sessionRenameValueSchema,
  'session.fork': sessionForkValueSchema,
  'session.continueArchive': sessionContinueArchiveValueSchema,
  'session.prompt': sessionPromptValueSchema,
  'session.attachment': sessionAttachmentValueSchema,
  'session.updateQueue': sessionUpdateQueueValueSchema,
  'session.cancel': sessionCancelValueSchema,
  'session.close': sessionCloseValueSchema,
  'session.delete': sessionDeleteValueSchema,
  'subagent.list': subagentListValueSchema,
  'subagent.profiles': subagentProfilesValueSchema,
  'subagent.history': subagentHistoryValueSchema,
  'subagent.prompt': subagentPromptValueSchema,
  'subagent.interrupt': subagentInterruptValueSchema,
  'host.describe': hostDescribeValueSchema,
  'host.pickDirectory': hostPickDirectoryValueSchema,
  'host.listDirectory': hostListDirectoryValueSchema,
  'host.createDirectory': hostCreateDirectoryValueSchema,
  'host.openPath': hostOpenPathValueSchema,
  'workspace.list': workspaceListValueSchema,
  'workspace.create': workspaceCreateValueSchema,
  'workspace.rename': workspaceRenameValueSchema,
  'workspace.delete': workspaceDeleteValueSchema,
  'workspace.insertBefore': workspaceInsertBeforeValueSchema,
  'workspace.insertSessionBefore': workspaceInsertSessionBeforeValueSchema,
  'workspace.archiveSession': workspaceArchiveSessionValueSchema,
  'workspace.unarchiveSession': workspaceUnarchiveSessionValueSchema,
  'workspace.archiveAllSessions': workspaceArchiveAllSessionsValueSchema,
  'workspace.pinSession': workspacePinSessionValueSchema,
  'workspace.unpinSession': workspaceUnpinSessionValueSchema,
  'workspace.files.list': workspaceFilesListValueSchema,
  'workspace.files.search': workspaceFilesSearchValueSchema,
  'workspace.files.read': workspaceFilesReadValueSchema,
  'workspace.files.readBinary': workspaceFilesReadBinaryValueSchema,
  'workspace.files.stat': workspaceFilesStatValueSchema,
  'workspace.files.readBytes': workspaceFilesReadBytesValueSchema,
  'workspace.git.status': workspaceGitStatusValueSchema,
  'workspace.git.commits': workspaceGitCommitsValueSchema,
  'workspace.git.diff': workspaceGitDiffValueSchema,
  'workspace.git.commitFiles': workspaceGitCommitFilesValueSchema,
  'workspace.git.commitDiff': workspaceGitCommitDiffValueSchema,
  'skill.list': skillListValueSchema,
  'agentPreset.list': agentPresetListValueSchema,
  'agentPreset.read': agentPresetReadValueSchema,
  'agentPreset.copy': agentPresetCopyValueSchema,
  'agentPreset.openDocument': agentPresetOpenDocumentValueSchema,
  'agentPreset.remove': agentPresetRemoveValueSchema,
  'agentPreset.choices': agentPresetChoicesValueSchema,
  'tools.plan': toolsPlanValueSchema,
  'tools.applyPlan': toolsApplyPlanValueSchema,
  'goal.create': goalCreateValueSchema,
  'goal.edit': goalEditValueSchema,
  'goal.pause': goalPauseValueSchema,
  'goal.resume': goalResumeValueSchema,
  'goal.complete': goalCompleteValueSchema,
  'goal.clear': goalClearValueSchema,
  'settings.describe': settingsDescribeValueSchema,
  'settings.openDocument': settingsOpenDocumentValueSchema,
  'settings.update': settingsUpdateValueSchema,
  'settings.replace': settingsReplaceValueSchema,
  'settings.mutate': settingsMutateValueSchema,
  'credentials.describe': credentialsDescribeValueSchema,
  'credentials.set': credentialsSetValueSchema,
  'credentials.unset': credentialsUnsetValueSchema,
  'llm.providers': llmProvidersValueSchema,
  'llm.models': llmModelsValueSchema,
  'llm.modelProfiles': llmModelProfilesValueSchema,
  'llm.discoverModels': llmDiscoverModelsValueSchema,
  'events.adopt': eventsAdoptValueSchema,
  'events.streams.open': eventsStreamsOpenValueSchema,
  'events.streams.close': eventsStreamsCloseValueSchema,
  'usage.read': usageReadValueSchema,
  'usage.summary': usageSummaryValueSchema,
}

/** Default timeout for bounded unary calls (rpc-compare 2026-07-19: a hung host must not leave callers pending forever). */
const DEFAULT_TIMEOUT_MS = 30_000

/** Whether a unary call uses the transport health deadline or only caller/connection cancellation. */
type UnaryTimeoutPolicy = 'default' | 'caller-signal-only'

/** URL base for in-process handler injection (fake authority, opencode precedent). */
const INTERNAL_BASE = 'http://dsh.internal'

/**
 * Abstract fetch-carrier client. Subclasses supply the transport (doFetch) and may refine the
 * per-message tap (onEnvelope) — platform aspects stay in subclasses, protocol invariants stay
 * here. Envelope observation is a first-class aspect of this data middle layer: the instance
 * owns a microtask-batched buffer (frame storms must not cost one consumer update per frame),
 * and observers subscribe via subscribeEnvelopes. The isomorphic point survives: an in-process
 * subclass whose doFetch is toFetchHandler(api).fetch never touches the network.
 */
export abstract class AbstractApiClient implements IApiClient {
  /** Instance-owned observation buffer (module-level state would leak across instances/tests). */
  private envelopeBatch: RpcMessage[] = []
  private flushScheduled = false
  private readonly envelopeListeners = new Set<(batch: readonly RpcMessage[]) => void>()

  /**
   * @param timeoutMs - timeout for bounded unary calls; user-paced calls and streams do not use it.
   * @param initiatingPrincipal - active matched identity captured when a unary request is launched.
   * @param authenticationMismatch - synchronous active-generation retraction on invalid settlement identity.
   */
  constructor(
    protected readonly timeoutMs: number = DEFAULT_TIMEOUT_MS,
    private readonly initiatingPrincipal: () => AuthenticationPrincipalIdentity | undefined = () => ({ kind: 'bypass' }),
    private readonly authenticationMismatch: () => void = () => {},
  ) {}

  /** Transport aspect: browser fetch, injected handler.fetch, IPC bridge, ... */
  protected abstract doFetch(input: URL, init?: RequestInit): Promise<Response>

  /**
   * Subscribe to batched envelope observation (diagnostics/logging consumers).
   * Batches follow microtask boundaries; a listener throw is isolated (observation
   * must never break the carrier).
   * @param listener - receives each flushed batch in arrival order.
   * @returns unsubscribe function.
   */
  subscribeEnvelopes(listener: (batch: readonly RpcMessage[]) => void): () => void {
    this.envelopeListeners.add(listener)
    return () => {
      this.envelopeListeners.delete(listener)
    }
  }

  /** Per-message tap: feeds the instance buffer. Subclasses may override to observe unbatched (call super to keep batching). */
  protected onEnvelope(message: RpcMessage): void {
    if (this.envelopeListeners.size === 0) return
    this.envelopeBatch.push(message)
    if (this.flushScheduled) return
    this.flushScheduled = true
    queueMicrotask(() => {
      this.flushScheduled = false
      // Never empty here: a flush is only ever scheduled by the push above,
      // and this callback is the sole drain point.
      const batch = this.envelopeBatch
      this.envelopeBatch = []
      for (const notify of this.envelopeListeners) {
        try {
          notify(batch)
        } catch (error) {
          console.error('[apiproxy] envelope listener threw:', error)
        }
      }
    })
  }

  /** Browser = same-origin (a fake authority would fail DNS on real requests); no-location env (Node) = fake authority. */
  protected resolveBase(): string {
    const loc = (globalThis as { location?: { origin?: string } }).location
    return loc?.origin !== undefined && loc.origin !== 'null' ? loc.origin : INTERNAL_BASE
  }

  protected mintRpcId(): RpcId {
    // crypto.randomUUID is a Web API (browser + Node ≥19): keeps this base platform-neutral.
    return RpcId(crypto.randomUUID())
  }

  protected mintRequestId(): RequestId {
    return RequestId(crypto.randomUUID())
  }

  /**
   * Shared POST leg of both C→S carriers (callUnary/respond): JSON body,
   * optional default timeout merged with the caller's external signal, non-2xx → transport throw.
   */
  private async postJson(
    path: string,
    body: ClientRequest | ClientResponse,
    signal: AbortSignal | undefined,
    timeoutPolicy: UnaryTimeoutPolicy = 'default',
  ): Promise<Response> {
    const requestSignal = timeoutPolicy === 'default'
      ? signal === undefined
        ? AbortSignal.timeout(this.timeoutMs)
        : AbortSignal.any([AbortSignal.timeout(this.timeoutMs), signal])
      : signal
    const response = await this.doFetch(new URL(path, this.resolveBase()), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...requestSignal === undefined ? {} : { signal: requestSignal },
    })
    if (!response.ok) throw new Error(`transport failure for ${path}: HTTP ${response.status}`)
    return response
  }

  /**
   * Unary protocol path: mint → tap → POST full form → envelope parse → verify
   * echo → value parse → tap → narrow. Virtual so a fake carrier (fixture) can
   * override transport at this layer.
   */
  protected async callUnary<K extends keyof RpcMethodMap>(
    method: K,
    payload: RequestPayload<K>,
    signal?: AbortSignal,
    timeoutPolicy: UnaryTimeoutPolicy = 'default',
  ): Promise<RpcResponse<ResponseValue<K>>> {
    const initiatingPrincipal = this.initiatingPrincipal()
    if (initiatingPrincipal === undefined && method !== 'host.describe') {
      throw new Error(`cannot initiate unary ${method} without an authenticated principal`)
    }
    // Only `host.describe` may run unauthenticated and it is a read, so a
    // mutating method always carries the principal the guard above required.
    const expectedPrincipal = isMutatingRpcMethod(method) ? initiatingPrincipal : undefined
    const message: ClientRequest = {
      type: 'client-request', rpcId: this.mintRpcId(), requestId: this.mintRequestId(), method, payload,
      ...(expectedPrincipal === undefined ? {} : { expectedPrincipal }),
    }
    this.onEnvelope(message)
    const response = await this.postJson(`/api/${method}`, message, signal, timeoutPolicy)
    const raw: unknown = await response.json()
    if (typeof raw !== 'object' || raw === null || !('authentication' in raw)) {
      this.validateUnaryAuthentication(method, initiatingPrincipal, undefined)
    }
    const full = serverResponseSchema.parse(raw)
    if (full.rpcId !== message.rpcId) throw new Error(`rpcId mismatch for ${method}: sent ${message.rpcId}, got ${full.rpcId}`)
    if (full.requestId !== undefined && full.requestId !== message.requestId) throw new Error(`requestId mismatch for ${method}: sent ${message.requestId}, got ${full.requestId}`)
    this.validateUnaryAuthentication(method, initiatingPrincipal, full.authentication)
    this.onEnvelope(full)
    // The wire schema requires `authentication` and the check above refuses an
    // absent one, so every settled response carries it from here on.
    const settled = {
      authentication: full.authentication as AuthenticationPrincipalIdentity,
      ...(full.requestId === undefined ? {} : { requestId: full.requestId }),
    }
    if (!full.result.ok) return { rpcId: full.rpcId, result: full.result, ...settled }
    // Second-level S→C parse: the ok value must match the method's Value schema (mirror of the
    // handler's request-payload parse). The cast collapses the Wire<> widening, same as the handler side.
    const value = UNARY_VALUE_SCHEMAS[method].parse(full.result.value) as ResponseValue<K>
    return { rpcId: full.rpcId, result: { ok: true, value }, ...settled }
  }

  /** Mux stream opener; virtual for the same override reason as callUnary. */
  protected openMux(payload: Parameters<ApiProxy['events']['mux']>[0]['payload'], signal: AbortSignal, onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void): AsyncIterable<RpcRequest<MuxFrame>> {
    const since = payload.since
    const path = since === undefined || Object.keys(since).length === 0
      ? payload.page === undefined ? '/api/events.mux' : `/api/events.mux?${new URLSearchParams({ page: payload.page }).toString()}`
      : `/api/events.mux?${new URLSearchParams({ ...(payload.page === undefined ? {} : { page: payload.page }), since: JSON.stringify(since) }).toString()}`
    return this.readSse(path, signal, muxFrameSchema, onOpen, onAuthenticated)
  }

  /** Host stream opener; virtual. */
  protected openHost(_payload: Parameters<ApiProxy['events']['host']>[0]['payload'], signal: AbortSignal, onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void): AsyncIterable<RpcRequest<HostFrame>> {
    return this.readSse('/api/events.host', signal, hostFrameSchema, onOpen, onAuthenticated)
  }

  /** Terminal attachment stream opener; virtual. */
  protected openTerminal(payload: Parameters<ApiProxy['events']['terminal']>[0]['payload'], signal: AbortSignal, onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void): AsyncIterable<RpcRequest<TerminalStreamFrame>> {
    const path = `/api/events.terminal?${new URLSearchParams({ sessionId: payload.sessionId, id: payload.id, attachmentId: payload.attachmentId }).toString()}`
    return this.readSse(path, signal, terminalStreamFrameSchema, onOpen, onAuthenticated)
  }

  /** Terminal window-hold stream opener; virtual. */
  protected openHold(payload: Parameters<ApiProxy['events']['hold']>[0]['payload'], signal: AbortSignal, onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void): AsyncIterable<RpcRequest<HoldStreamFrame>> {
    const path = `/api/events.hold?${new URLSearchParams({ sessionId: payload.sessionId, id: payload.id }).toString()}`
    return this.readSse(path, signal, holdStreamFrameSchema, onOpen, onAuthenticated)
  }

  /** Host browser page stream opener; virtual. */
  protected openBrowser(payload: Parameters<ApiProxy['events']['browser']>[0]['payload'], signal: AbortSignal, onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void): AsyncIterable<RpcRequest<BrowserStreamFrame>> {
    const path = `/api/events.browser?${new URLSearchParams({ sessionId: payload.sessionId, id: payload.id, attachmentId: payload.attachmentId }).toString()}`
    return this.readSse(path, signal, browserStreamFrameSchema, onOpen, onAuthenticated)
  }

  /** Workspace file-watch stream opener; virtual for the same override reason as openMux. */
  protected openWorkspaceFilesWatch(
    payload: Parameters<IApiClient['workspaceFiles']['watchFiles']>[0], signal: AbortSignal,
    onOpen?: () => void, onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void,
  ): AsyncIterable<RpcRequest<WorkspaceFileWatchFrame>> {
    const query = new URLSearchParams({ workspaceId: payload.workspaceId })
    if (payload.path !== undefined && payload.path !== '') query.set('path', payload.path)
    return this.readSse(`/api/workspace.files.watch?${query.toString()}`, signal, workspaceFilesWatchFrameSchema, onOpen, onAuthenticated)
  }

  /**
   * SSE protocol path: streaming fetch (not EventSource), '\n\n' framing, ServerRequest envelope +
   * frame-schema parse, tap, narrow yield. onOpen fires once the response headers are in and the
   * body is readable — the stream-established signal, before any frame arrives. A frame that fails
   * either parse level is reported and skipped (one corrupt frame must not kill the stream; the
   * client's gap detection covers whatever the frame carried).
   */
  protected async *readSse<
    F extends MuxFrame | HostFrame | TerminalStreamFrame | HoldStreamFrame | BrowserStreamFrame | WorkspaceFileWatchFrame,
  >(
    path: string,
    signal: AbortSignal,
    frameSchema: z.ZodType<F>,
    onOpen?: () => void,
    onAuthenticated?: (identity: AuthenticationPrincipalIdentity) => void,
  ): AsyncGenerator<RpcRequest<F>> {
    const response = await this.doFetch(new URL(path, this.resolveBase()), { signal })
    if (!response.ok || response.body === null) throw new Error(`transport failure for ${path}: HTTP ${response.status}`)
    this.onLongLivedStreamOpen(path)
    onOpen?.()
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        let boundary: number
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const chunk = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          const data = chunk.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('')
          if (data === '') continue
          let full: ServerRequest
          let frame: F
          try {
            full = serverRequestSchema.parse(JSON.parse(data))
            if (full.method === CONNECTION_AUTHENTICATED_METHOD) {
              onAuthenticated?.(authenticationPrincipalIdentitySchema.parse(full.payload))
              continue
            }
            frame = frameSchema.parse(full.payload)
          } catch (error) {
            console.error(`[apiproxy] dropping malformed SSE frame on ${path}:`, error)
            continue
          }
          this.onEnvelope(full)
          yield { rpcId: full.rpcId, payload: frame }
        }
      }
    } finally {
      this.onLongLivedStreamEnd(path)
      await reader.cancel().catch(() => undefined)
    }
  }

  /** Carrier hook: one long-lived SSE stream opened (subclass connection-budget instrumentation). */
  protected onLongLivedStreamOpen(_path: string): void {}

  /** Carrier hook: one long-lived SSE stream ended. */
  protected onLongLivedStreamEnd(_path: string): void {}

  // ---- IApiClient API (arrow properties so destructured/passed references stay bound) ----

  readonly api: NonNullable<IApiClient['api']> = {
    describe: (payload, signal) => this.callUnary('api.describe', payload, signal),
  }

  readonly operations: NonNullable<IApiClient['operations']> = {
    get: (payload, signal) => this.callUnary('operation.get', payload, signal),
  }

  readonly jobs: IApiClient['jobs'] = {
    follow: (payload, signal) => this.callUnary('jobs.follow', payload, signal),
    kill: (payload, signal) => this.callUnary('jobs.kill', payload, signal),
    readOutput: (payload, signal) => this.callUnary('jobs.output.read', payload, signal),
  }

  readonly artifacts: IApiClient['artifacts'] = {
    read: (payload, signal) => this.callUnary('artifacts.read', payload, signal),
  }

  readonly speech: IApiClient['speech'] = {
    transcribe: (payload, signal) => this.callUnary('speech.transcribe', payload, signal),
    prepare: (payload, signal) => this.callUnary('speech.prepare', payload, signal),
  }

  readonly globalRules: IApiClient['globalRules'] = {
    read: (payload, signal) => this.callUnary('globalRules.read', payload, signal),
    write: (payload, signal) => this.callUnary('globalRules.write', payload, signal),
  }

  readonly sessions: IApiClient['sessions'] = {
    list: (payload, signal) => this.callUnary('session.list', payload, signal),
    search: (payload, signal) => this.callUnary('session.search', payload, signal),
    create: (payload, signal) => this.callUnary('session.create', payload, signal),
    history: (payload, signal) => this.callUnary('session.history', payload, signal),
    status: (payload, signal) => this.callUnary('session.status', payload, signal),
    workStatus: (payload, signal) => this.callUnary('session.workStatus', payload, signal),
    models: (payload, signal) => this.callUnary('session.models', payload, signal),
    selectModel: (payload, signal) => this.callUnary('session.selectModel', payload, signal),
    selectModelTarget: (payload, signal) => this.callUnary('session.selectModelTarget', payload, signal),
    selectModelProfile: (payload, signal) => this.callUnary('session.selectModelProfile', payload, signal),
    shell: (payload, signal) => this.callUnary('session.shell', payload, signal),
    switchShell: (payload, signal) => this.callUnary('session.switchShell', payload, signal),
    rename: (payload, signal) => this.callUnary('session.rename', payload, signal),
    fork: (payload, signal) => this.callUnary('session.fork', payload, signal),
    continueArchive: (payload, signal) => this.callUnary('session.continueArchive', payload, signal),
    prompt: (payload, signal) => this.callUnary('session.prompt', payload, signal),
    attachment: (payload, signal) => this.callUnary('session.attachment', payload, signal),
    updateQueue: (payload, signal) => this.callUnary('session.updateQueue', payload, signal),
    cancel: (payload, signal) => this.callUnary('session.cancel', payload, signal),
    close: (payload, signal) => this.callUnary('session.close', payload, signal),
    delete: (payload, signal) => this.callUnary('session.delete', payload, signal),
  }

  readonly subagents: IApiClient['subagents'] = {
    list: (payload, signal) => this.callUnary('subagent.list', payload, signal),
    profiles: (payload, signal) => this.callUnary('subagent.profiles', payload, signal),
    history: (payload, signal) => this.callUnary('subagent.history', payload, signal),
    prompt: (payload, signal) => this.callUnary('subagent.prompt', payload, signal),
    interrupt: (payload, signal) => this.callUnary('subagent.interrupt', payload, signal),
  }

  readonly host: IApiClient['host'] = {
    describe: (payload, signal) => this.callUnary('host.describe', payload, signal),
    // A native system dialog is user-paced and may legitimately stay open
    // longer than the normal unary deadline. Caller/connection aborts remain.
    pickDirectory: (payload, signal) => this.callUnary(
      'host.pickDirectory', payload, signal, 'caller-signal-only',
    ),
    listDirectory: (payload, signal) => this.callUnary('host.listDirectory', payload, signal),
    createDirectory: (payload, signal) => this.callUnary('host.createDirectory', payload, signal),
    openPath: (payload, signal) => this.callUnary('host.openPath', payload, signal),
  }

  readonly workspace: IApiClient['workspace'] = {
    list: (payload, signal) => this.callUnary('workspace.list', payload, signal),
    create: (payload, signal) => this.callUnary('workspace.create', payload, signal),
    rename: (payload, signal) => this.callUnary('workspace.rename', payload, signal),
    delete: (payload, signal) => this.callUnary('workspace.delete', payload, signal),
    insertBefore: (payload, signal) => this.callUnary('workspace.insertBefore', payload, signal),
    insertSessionBefore: (payload, signal) => this.callUnary('workspace.insertSessionBefore', payload, signal),
    archiveSession: (payload, signal) => this.callUnary('workspace.archiveSession', payload, signal),
    unarchiveSession: (payload, signal) => this.callUnary('workspace.unarchiveSession', payload, signal),
    archiveAllSessions: (payload, signal) => this.callUnary('workspace.archiveAllSessions', payload, signal),
    pinSession: (payload, signal) => this.callUnary('workspace.pinSession', payload, signal),
    unpinSession: (payload, signal) => this.callUnary('workspace.unpinSession', payload, signal),
  }

  readonly workspaceFiles: IApiClient['workspaceFiles'] = {
    list: (payload, signal) => this.callUnary('workspace.files.list', payload, signal),
    search: (payload, signal) => this.callUnary('workspace.files.search', payload, signal),
    read: (payload, signal) => this.callUnary('workspace.files.read', payload, signal),
    readBinary: (payload, signal) => this.callUnary('workspace.files.readBinary', payload, signal),
    stat: (payload, signal) => this.callUnary('workspace.files.stat', payload, signal),
    readBytes: (payload, signal) => this.callUnary('workspace.files.readBytes', payload, signal),
    watchFiles: (payload, signal, onOpen, onAuthenticated) =>
      this.openWorkspaceFilesWatch(payload, signal, onOpen, onAuthenticated),
  }

  readonly workspaceGit: IApiClient['workspaceGit'] = {
    status: (payload, signal) => this.callUnary('workspace.git.status', payload, signal),
    commits: (payload, signal) => this.callUnary('workspace.git.commits', payload, signal),
    diff: (payload, signal) => this.callUnary('workspace.git.diff', payload, signal),
    commitFiles: (payload, signal) => this.callUnary('workspace.git.commitFiles', payload, signal),
    commitDiff: (payload, signal) => this.callUnary('workspace.git.commitDiff', payload, signal),
  }

  readonly skills: IApiClient['skills'] = {
    list: (payload, signal) => this.callUnary('skill.list', payload, signal),
  }

  // Annotated like every sibling, and load-bearing rather than cosmetic:
  // inferring this member inlines `AgentPresetEntry` into the emitted
  // declaration by the specifier TS picks — the host `index.ts` — which drags
  // the whole gateway, and with it the host `Context` merges, into every
  // Client program that imports this carrier.
  readonly agentPresets: IApiClient['agentPresets'] = {
    list: (payload, signal) => this.callUnary('agentPreset.list', payload, signal),
    read: (payload, signal) => this.callUnary('agentPreset.read', payload, signal),
    copy: (payload, signal) => this.callUnary('agentPreset.copy', payload, signal),
    openDocument: (payload, signal) => this.callUnary('agentPreset.openDocument', payload, signal),
    remove: (payload, signal) => this.callUnary('agentPreset.remove', payload, signal),
    choices: (payload, signal) => this.callUnary('agentPreset.choices', payload, signal),
  }

  readonly tools: IApiClient['tools'] = {
    plan: (payload, signal) => this.callUnary('tools.plan', payload, signal),
    applyPlan: (payload, signal) => this.callUnary('tools.applyPlan', payload, signal),
  }

  readonly goals: IApiClient['goals'] = {
    create: (payload, signal) => this.callUnary('goal.create', payload, signal),
    edit: (payload, signal) => this.callUnary('goal.edit', payload, signal),
    pause: (payload, signal) => this.callUnary('goal.pause', payload, signal),
    resume: (payload, signal) => this.callUnary('goal.resume', payload, signal),
    complete: (payload, signal) => this.callUnary('goal.complete', payload, signal),
    clear: (payload, signal) => this.callUnary('goal.clear', payload, signal),
  }

  readonly settings: IApiClient['settings'] = {
    describe: (payload, signal) => this.callUnary('settings.describe', payload, signal),
    openDocument: (payload, signal) => this.callUnary('settings.openDocument', payload, signal),
    update: (payload, signal) => this.callUnary('settings.update', payload, signal),
    replace: (payload, signal) => this.callUnary('settings.replace', payload, signal),
    mutate: (payload, signal) => this.callUnary('settings.mutate', payload, signal),
  }

  readonly credentials: IApiClient['credentials'] = {
    describe: (payload, signal) => this.callUnary('credentials.describe', payload, signal),
    set: (payload, signal) => this.callUnary('credentials.set', payload, signal),
    unset: (payload, signal) => this.callUnary('credentials.unset', payload, signal),
  }

  readonly llm: IApiClient['llm'] = {
    providers: (payload, signal) => this.callUnary('llm.providers', payload, signal),
    models: (payload, signal) => this.callUnary('llm.models', payload, signal),
    modelProfiles: (payload, signal) => this.callUnary('llm.modelProfiles', payload, signal),
    discoverModels: (payload, signal) => this.callUnary('llm.discoverModels', payload, signal),
  }

  readonly usage: IApiClient['usage'] = {
    read: (payload, signal) => this.callUnary('usage.read', payload, signal),
    summarize: (payload, signal) => this.callUnary('usage.summary', payload, signal),
  }

  readonly events: IApiClient['events'] = {
    mux: (payload, signal, onOpen, onAuthenticated) => this.openMux(payload, signal, onOpen, onAuthenticated),
    host: (payload, signal, onOpen, onAuthenticated) => this.openHost(payload, signal, onOpen, onAuthenticated),
    terminal: (payload, signal, onOpen, onAuthenticated) => this.openTerminal(payload, signal, onOpen, onAuthenticated),
    hold: (payload, signal, onOpen, onAuthenticated) => this.openHold(payload, signal, onOpen, onAuthenticated),
    browser: (payload, signal, onOpen, onAuthenticated) => this.openBrowser(payload, signal, onOpen, onAuthenticated),
    adopt: (payload, signal) => this.callUnary('events.adopt', payload, signal),
  }

  async respond(message: ClientResponse, signal?: AbortSignal): Promise<RpcReceipt> {
    const expectedPrincipal = this.initiatingPrincipal()
    if (expectedPrincipal === undefined) {
      throw new Error('cannot initiate mutating respond without an authenticated principal')
    }
    const request: ClientResponse = { ...message, expectedPrincipal }
    this.onEnvelope(request)
    const response = await this.postJson('/api/respond', request, signal)
    const raw: unknown = await response.json()
    if (typeof raw !== 'object' || raw === null || !('authentication' in raw)) {
      this.validateUnaryAuthentication('respond', expectedPrincipal, undefined)
    }
    const receipt = rpcReceiptSchema.parse(raw) as RpcReceipt
    this.validateUnaryAuthentication('respond', expectedPrincipal, receipt.authentication)
    return receipt
  }

  /** Reject stale launches without retracting a newer principal; retract invalid current settlements. */
  private validateUnaryAuthentication(
    method: keyof RpcMethodMap | 'respond',
    initiating: AuthenticationPrincipalIdentity | undefined,
    settled: AuthenticationPrincipalIdentity | undefined,
  ): void {
    const current = this.initiatingPrincipal()
    const launchIsCurrent = current === undefined || initiating === undefined
      ? current === initiating
      : sameAuthenticationPrincipalIdentity(current, initiating)
    if (!launchIsCurrent) {
      throw new Error(`unary ${method} initiating authentication identity changed`)
    }
    if (settled === undefined) {
      this.authenticationMismatch()
      throw new Error(`unary ${method} response is missing authentication identity`)
    }
    if (initiating === undefined || sameAuthenticationPrincipalIdentity(initiating, settled)) return
    this.authenticationMismatch()
    throw new Error(`unary ${method} authentication identity mismatch`)
  }
}

/**
 * In-process client over an injected fetch-shaped handler (the isomorphic point:
 * `new InProcessApiClient(toFetchHandler(api))` never touches the network). Lives here because
 * in-process injection is this package's own capability (handler and client are both local).
 */
export class InProcessApiClient extends AbstractApiClient {
  /**
   * @param handler - injected fetch-shaped Host carrier.
   * @param timeoutMs - bounded unary timeout.
   * @param initiatingPrincipal - active identity captured for mutating requests.
   */
  constructor(
    private readonly handler: { fetch: typeof fetch },
    timeoutMs?: number,
    initiatingPrincipal?: () => AuthenticationPrincipalIdentity | undefined,
    authenticationMismatch?: () => void,
  ) {
    super(timeoutMs, initiatingPrincipal, authenticationMismatch)
  }

  /**
   * Faithful to real fetch: reject on signal abort even when the in-process
   * handler ignores the signal (a hung impl must not defeat timeout/cancel).
   */
  protected doFetch(input: URL, init?: RequestInit): Promise<Response> {
    const signal = init?.signal ?? undefined
    if (signal === undefined) return this.handler.fetch(input, init)
    if (signal.aborted) return Promise.reject(abortError(signal))
    return new Promise((resolve, reject) => {
      const onAbort = (): void => { reject(abortError(signal)) }
      signal.addEventListener('abort', onAbort, { once: true })
      this.handler.fetch(input, init)
        .then(resolve, reject)
        .finally(() => { signal.removeEventListener('abort', onAbort) })
    })
  }
}

/** Mirror fetch's abort rejection: the signal's reason when present, else a DOMException-style AbortError. */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  if (typeof reason === 'string') return new Error(reason)
  return new Error('This operation was aborted')
}
