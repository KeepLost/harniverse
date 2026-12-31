/**
 * Host-side ApiProxy implementation. Signature discipline: unary takes the
 * narrow RpcRequest<P> and echoes request.rpcId on the RpcResponse<T>.
 */

import { NotifyDetector, type NotifyOccurrence } from './notify-detector.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { authenticationPrincipalIdentity } from '@deepseek-ai/dsh-authentication'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type SessionShellService from '@deepseek-ai/dsh-session-shell'
import type { Agent, ModelSelection, ModelSelectionRef, AgentOptions, AgentStatus } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-presets/types'
// The forwarded-Events allowlist handler registers `ctx.on(name, ...)` for
// every allowlisted event; this merge pulls the web registry, the MCP fleet,
// the peer store, the scheduler, and the network authority event shapes into
// this compilation face.
import type {} from '@deepseek-ai/dsh-mcp-user-config/types'
import type {} from '@deepseek-ai/dsh-web/types'
import type {} from '@deepseek-ai/dsh-peer-host/types'
import type {} from '@deepseek-ai/dsh-scheduler/types'
import type {} from '@deepseek-ai/dsh-network-authority/types'
import {
  effectiveModelProfile, effectiveModelTarget, ModelTargetNotAllowedError, MODEL_POLICY_SETTINGS_NAMESPACE,
  UNRESTRICTED_MODEL_PROFILE_ID,
} from '@deepseek-ai/dsh-model-policy'
import type {
  ModelProfileDescriptor, ModelProfileSnapshot, ModelRouteDescriptor, ModelTarget,
} from '@deepseek-ai/dsh-model-policy/types'
import type {} from '@deepseek-ai/dsh-model-policy'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-permission-presets'
import { setSupervisionMode } from '@deepseek-ai/dsh-supervision'
import type {} from '@deepseek-ai/dsh-supervision'
import { continuationSeedOf, isArchivalSession } from '@deepseek-ai/dsh-session-import'
import { AttachmentError, AttachmentId, fileHandleText } from '@deepseek-ai/dsh-attachment'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createUserMessage, freezeMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { errorChain } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, LlmCallConfig, MessageSource, PromptOriginRequest } from '@deepseek-ai/dsh-llm'
import type { DurablePromptOrigin } from '@deepseek-ai/dsh-llm/message'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { isJsonValue } from '@deepseek-ai/dsh-session'
import type { JsonValue, Session, SessionEvent, SessionEventMap, SessionHeader, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import { paginateSessionHistory, type SessionHistoryPageRequest, type SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import {
  SessionQueryError,
  SessionUsageCursor,
  type SessionQueryEngine,
  type SessionSearchCursor,
} from '@deepseek-ai/dsh-session-query'
import { SubagentError } from '@deepseek-ai/dsh-subagent'
import type { SubagentListEntry as CatalogSubagentListEntry } from '@deepseek-ai/dsh-subagent'
import type { SessionActivity, Workspace, WorkspaceRecord } from '@deepseek-ai/dsh-workspace'
import {
  workspaceDomainState, workspaceRecord, WorkspaceId as brandWorkspaceId,
  WorkspaceActiveSessionError, WorkspaceActiveSessionsError, WorkspaceArchivedSessionPinError, WorkspaceMoveInvalidError,
  WorkspaceOrderInvalidError, WorkspaceUnknownSessionError,
} from '@deepseek-ai/dsh-workspace'

declare module '@deepseek-ai/dsh-workspace' {
  interface SessionActivityKindMap {
    /** The API proxy's family: the running turn, queued prompts, and pending approvals. */
    turn: 'turn'
  }
}
// Type-only: brings the `ctx.tools` Context merge into this program (viewFor reads presenters).
import {
  InvalidPresetIdError, PresetChoiceValueError, PresetExistsError, PresetMountError,
  PresetNotWritableError, resolveSessionProfile,
  SETTINGS_NAMESPACE as AGENT_PRESET_SETTINGS_NAMESPACE, UnknownPresetChoiceError, UnknownPresetError,
} from '@deepseek-ai/dsh-agent-presets'
import type { AgentPresetChoices } from '@deepseek-ai/dsh-agent-presets'
import type { ToolPlanView } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-api-terminal-controller'
import type {} from '@deepseek-ai/dsh-api-browser-controller'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type {
  UsageReadValue, UsageSummaryValue,
  ApiProxy, BrowserStreamFrame, ConfigurableProviderView, CredentialView, EventsApi, GoalRef,
  HistoryEntry, HostFrame,
  ModelCatalogFailure, ModelProviderGroup,
  ModelReasoning, MuxFrame, HoldStreamFrame, PromptContentPart, PromptReceipt, QuestionResponsePayload,
  SessionListMetadata, SessionProjectionsBlock, SessionSearchItem,
  QueuedInboxItem, SessionSummary, SettingsNamespaceView, SubagentAddress, JobView, SpeechPrepareView, ToolEventView,
  SessionPendingInteraction, SessionStatusSnapshot, SessionWorkDelivery, SessionWorkStatus, StreamsFrame,
  TerminalStreamFrame,
  WorkspaceFileWatchFrame, WorkspaceId, WorkspaceView,
  ApiContractDescription, OperationView, OperationStatus,
} from './api/index.ts'
import { HostBootId } from './api/host.ts'
import {
  DEFAULT_SESSION_LOG_COMPRESSION_LEVEL,
  flushLiveSessionLog,
  sessionLogExportDeps,
  sessionLogZipFilename,
  streamSessionLogZip,
  type SessionLogExportReady,
  type SessionLogCompressionLevel,
} from './session-export.ts'
import { DEFAULT_PLUGIN_EXPORT_MAX_BYTES, pluginExportResponse } from './plugin-export.ts'
import { formatSessionMarkdown, sessionMarkdownFilename } from './session-markdown.ts'
import type { PluginPackSpawn } from '@deepseek-ai/dsh-app-boot'
import type { SessionRawArtifact } from '@deepseek-ai/dsh-session-persistence'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_TYPES,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
  truncateUnicodeCodePoints,
} from './api/session-search.ts'
import {
  decodeSessionSearchCursor,
  encodeSessionSearchCursor,
  type SessionSearchContinuation,
  type SessionSearchCursorRequest,
} from './session-search-cursor.ts'
// Type-only: resolves `ctx.get('sessionProjections')` to the projection registry.
import type {} from '@deepseek-ai/dsh-session-projection'
// Type-only: resolves `ctx.get('tasks')` to the background job registry.
import type {} from '@deepseek-ai/dsh-jobs'
import type { JobSnapshot } from '@deepseek-ai/dsh-jobs'
import { JobId } from '@deepseek-ai/dsh-jobs/brand'
import { SpillLocator } from '@deepseek-ai/dsh-spill'
// Type-only: resolves `ctx.get('sessionProjectionCache')` (the cold listing column).
import type {} from '@deepseek-ai/dsh-session-projection-cache'
// The speech seam: the resolver reads the settings-selected recognizer; the
// value import carries canonical WAV intake validation to this wire boundary.
import type {} from '@deepseek-ai/dsh-speech'
import { validateWav } from '@deepseek-ai/dsh-speech'
// Type-only: resolves `ctx.get('globalRules')` (the user-global rules editor
// seam); a composition without the provider still serves every other domain.
import type {} from '@deepseek-ai/dsh-global-rules'
// GoalError narrows domain rejections to their stable codes at the wire boundary.
import { GoalError } from '@deepseek-ai/dsh-goal'
import type { GoalRef as CoreGoalRef } from '@deepseek-ai/dsh-goal'
// Type-only edges: resolve the command-change stream and `ctx.get('skills')`.
import type {} from '@deepseek-ai/dsh-commands'
// Type-only: the dynamic-package runner's forwarded-event declarations. Its
// client-safe `./types` subpath deliberately, not the package root — the root
// merges `ctx.dynamicCordisRunner`, and a dependency on that package would
// rebuild the api-remotes cycle this direction exists to avoid.
import type {} from '@deepseek-ai/dsh-cordis-host-runner/types'
import type {} from '@deepseek-ai/dsh-client-session-reading/types'
import type {} from '@deepseek-ai/dsh-skill'
// The settings/credentials seams: brand guards run at this wire boundary; the
// service reads stay optional (`ctx.get`) so a composition without either
// provider still serves every other domain.
import { SettingsConflictError, settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { SettingsDescriptor, SettingsNamespace, SettingsPathOp } from '@deepseek-ai/dsh-settings'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { CREDENTIALS_DESCRIBE_MAX_REFS } from './api/index.ts'
// Value edge: the rename impl narrows the title service's validation failure; the import also resolves `ctx.get('sessionTitle')`.
import { SessionTitleInvalidError } from '@deepseek-ai/dsh-session-title'
import type { CallId, MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type { ApprovalChoice, ApprovalDecision, ApprovalRequestId } from '@deepseek-ai/dsh-user-approval'
// Side-effect type import: resolves the `approval/request` waterfall and
// `ctx.get('approval')` without a value dependency on the seam (optional composition).
import type {} from '@deepseek-ai/dsh-user-approval'
import { approvalResponsePayloadSchema } from './api/approvals.schema.ts'
import { imageLimitsProjectionSchema, promptOriginSchema, sessionListMetadataProjectionSchema } from './api/sessions.schema.ts'
import { answerableOptionLabels } from './api/questions.ts'
import { questionResponsePayloadSchema } from './api/questions.schema.ts'
import type { ClientResponse, RpcError, RpcReceipt, RpcRequest, RpcResponse } from './api/rpc.ts'
import { RpcId } from './api/rpc.ts'
import { RPC_METHOD_METADATA } from './api/rpc-map.ts'
import type {
  AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionRequest,
} from '@deepseek-ai/dsh-user-questions'
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import { DirectoryPickerError } from '@deepseek-ai/dsh-host-directory-picker'
import {
  ApiRemoteSessionNotFound as SessionNotFound,
  ApiRemoteSubagentSessionOwnership as SubagentSessionOwnership,
  API_REMOTE_FORWARDED_EVENTS,
  apiRemoteSubagentOwnershipError,
  createApiRemoteAgentResolver,
  hasApiRemoteSubagentOwner,
  inspectApiRemoteSession,
  readApiRemoteSessionHistoryPage,
} from '@deepseek-ai/dsh-api-remotes'
import { canOpenNativePath, openNativePath, openNativeTextFile } from './native-path-opener.ts'
import {
  listWorkspaceFiles,
  readWorkspaceBinary,
  readWorkspaceFile,
  readWorkspaceFileBytes,
  statWorkspaceFile,
  searchWorkspaceFiles,
  WorkspaceInspectorError,
  workspaceGitCommitDiff,
  workspaceGitCommitFiles,
  workspaceGitCommits,
  workspaceGitDiff,
  workspaceGitStatus,
} from './workspace-inspector.ts'
import {
  DEFAULT_FILE_WATCH_DEBOUNCE_MS,
  DEFAULT_FILE_WATCH_MAX_PER_WORKSPACE,
  watchWorkspaceFiles,
  WorkspaceWatchError,
  type WatchOpener,
} from './workspace-watcher.ts'

/** Page size when history is called without maxMessages. */
const DEFAULT_MAX_MESSAGES = 50

/** Map the durable inbox target to the public delivery vocabulary. */
function deliveryOfTarget(target: 'next-turn' | 'next-step'): SessionWorkDelivery {
  return target === 'next-turn' ? 'queue' : 'steer'
}

/** Fold one message identity through a materialised durable inbox and turn log. */
function workStatusOf(events: readonly SessionEvent[], messageId: MessageId): SessionWorkStatus {
  const fold = workStatusFold(messageId)
  for (const event of events) fold.apply(event)
  return fold.status
}

/**
 * One message's progress through the durable inbox and turn log, folded in
 * log order. Each lane records only where the message sits, and that position
 * comes from the insertion event itself, so the fold stays exact when it
 * starts at the turn that queued the message rather than at the log's start.
 * @param messageId - identity of the message being classified.
 * @returns the fold: apply events in log order, then read `status`.
 */
function workStatusFold(messageId: MessageId): { apply: (event: SessionEvent) => void; readonly status: SessionWorkStatus } {
  const lane: Record<'next-turn' | 'next-step', number | undefined> = { 'next-turn': undefined, 'next-step': undefined }
  let status: SessionWorkStatus = { state: 'unknown' }
  let openTurn: number | undefined
  const apply = (event: SessionEvent): void => {
    if (status.state === 'settled') return
    if (event.type === 'turn/start') {
      openTurn = event.data.turn
      return
    }
    if (event.type === 'turn/end') {
      if (status.state === 'claimed' && status.turn === event.data.turn) {
        status = { state: 'settled', turn: event.data.turn, delivery: status.delivery, reason: event.data.reason }
      } else if (openTurn === event.data.turn) {
        openTurn = undefined
      }
      return
    }
    if (event.type !== 'agent/inbox/spliced') return
    const { target, start, inserted } = event.data
    const removedCount = event.data.removedCount ?? 0
    const held = lane[target]
    const insertedAt = inserted.findIndex(message => message.id === messageId)
    if (insertedAt !== -1) {
      lane[target] = start + insertedAt
      status = { state: 'queued', delivery: deliveryOfTarget(target) }
      return
    }
    if (held !== undefined && held >= start && held < start + removedCount) {
      lane[target] = undefined
      const delivery = deliveryOfTarget(target)
      status = event.data.outcome === 'canceled' || openTurn === undefined
        ? { state: 'discarded', delivery }
        : { state: 'claimed', turn: openTurn, delivery }
      return
    }
    if (held !== undefined && start <= held) lane[target] = held - removedCount + inserted.length
  }
  return { apply, get status() { return status } }
}

/**
 * Classify one message of an attached session by folding only the turn that
 * queued it. The fold starts at the latest turn boundary logged before the
 * insertion — at the insertion itself when none is resident, since a window
 * opens at a completed turn and no turn is open there — so nothing before
 * that boundary is read. An insertion that predates the window is the
 * exception: the whole log then streams through the fold, unretained.
 * @param session - the attached session.
 * @param messageId - identity of the message being classified.
 * @returns the message's work status.
 */
function workStatusIn(session: Session, messageId: MessageId): SessionWorkStatus {
  const resident = session.eventsFrom(session.firstResidentSeq)
  const insertion = resident.findLastIndex(event =>
    event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.id === messageId))
  const boundary = resident.findLastIndex((event, index) =>
    index < insertion && (event.type === 'turn/start' || event.type === 'turn/end'))
  const start = insertion === -1 ? undefined : resident[boundary === -1 ? insertion : boundary]
  const fold = workStatusFold(messageId)
  session.readEvents(start?.seq ?? 0, session.seq, fold.apply)
  return fold.status
}

/** Convert durable message progress into the smaller operation lifecycle. */
function operationStatusOf(status: SessionWorkStatus): OperationStatus {
  if (status.state === 'queued') return 'accepted'
  if (status.state === 'claimed') return 'running'
  if (status.state === 'discarded') return 'cancelled'
  if (status.state === 'settled') {
    if (status.reason.kind === 'aborted' || status.reason.kind === 'interrupted') return 'cancelled'
    if (status.reason.kind === 'error') return 'failed'
    return 'succeeded'
  }
  return 'accepted'
}

/**
 * Non-model settings namespaces intentionally served to the Web client. The
 * plugin-owned entries (`agent-loop`, `compaction`, `bash`, the Web selector, and one entry
 * per Web provider) are the host-plane sections the plugin configuration page
 * edits; a namespace absent here answers `settings-not-exposed` even when its
 * owner registered it, so adding a section to that page — including a new Web
 * provider's own section — is a decision made here rather than by the
 * registering plugin. Moving that declaration to `settings.register()`, so a
 * plugin can expose its own configuration without a change in this package,
 * is deferred work.
 */
const WEB_SETTINGS_NAMESPACES = [
  'agent-loop', 'compaction', 'governor', 'shell', 'shell-registry', 'exec-world', 'locale', 'permission', 'mcp', 'speech', 'ui-conversation', 'ui-skin', 'ui-sound', 'ui-theme',
  'web', 'web-deepseek-api', 'web-search-exa', 'web-search-perplexity',
  'web-search-tavily', 'web-search-brave', 'web-search-kagi', 'web-search-cloudflare', 'web-firecrawl', 'network-proxy',
  'session-title-llm',
] as const

/** Maximum decoded WAV bytes admitted by one speech.transcribe request. */
const SPEECH_MAX_AUDIO_BYTES = 4 * 1024 * 1024
/** Maximum recording duration admitted by one speech.transcribe request. */
const SPEECH_MAX_DURATION_SECONDS = 120

/** Provider work budget: at most 100 calls and 2,000 inspected hits. */
const SESSION_SEARCH_PROVIDER_CALL_LIMIT = 100

/** Bound cold-log stat fan-out and settle each started batch before cancellation returns. */
const COLD_SUMMARY_BATCH_SIZE = 16
/** Upper bound of one complete-output page read by a viewer, in bytes. */
const JOB_OUTPUT_PAGE_BYTES = 256 * 1024

/** Upper bound of one artifact page read by a viewer, in characters. */
const ARTIFACT_PAGE_CHARS = 50_000

/** Default maximum artifact size eligible for one cold blankness read. */
export const DEFAULT_COLD_BLANK_PROBE_MAX_BYTES = 1024
/** Default number of frames retained for one slow stream consumer. */
export const DEFAULT_STREAM_QUEUE_MAX_FRAMES = 1024
/** Default cap on concurrent entity-stream subscriptions per page downlink. */
export const DEFAULT_ENTITY_STREAM_SUBS_MAX_PER_PAGE = 256
/** Default trailing coalescing window for one workspace file watch burst. */
export { DEFAULT_FILE_WATCH_DEBOUNCE_MS } from './workspace-watcher.ts'
/** Default cap on concurrent workspace file watch subscriptions per workspace. */
export { DEFAULT_FILE_WATCH_MAX_PER_WORKSPACE } from './workspace-watcher.ts'

/** Decode the browser payload while rejecting non-canonical base64 forms. */
function decodeBase64(data: string): Uint8Array {
  const decoded = Buffer.from(data, 'base64')
  if (data.length === 0 || decoded.toString('base64') !== data) {
    throw new AttachmentError('Image upload is not canonical base64.', 'INVALID_IMAGE_BASE64')
  }
  return new Uint8Array(decoded)
}

/** Durable prompt content plus the generic-file references admitted alongside it. */
interface DurablePrompt {
  blocks: ContentBlock[]
  files: readonly FileAttachmentRef[]
}

/** Validate one prompt as a batch before publishing any durable image object. */
async function durablePromptContent(ctx: Context, content: readonly PromptContentPart[]): Promise<DurablePrompt> {
  if (content.every(part => part.type === 'text')) {
    return { blocks: content.map(part => ({ type: 'text', text: part.text })), files: [] }
  }
  // File receipts first: admission verifies every referenced object (digest
  // included) and publishes every read-only handle before anything else is
  // committed, so one bad receipt rolls the whole prompt back.
  const limits = ctx.attachments.imageLimits
  if (content.filter(part => part.type === 'image').length > limits.maxImagesPerMessage) {
    throw new AttachmentError('Prompt exceeds the configured image-count limit.', 'TOO_MANY_IMAGES')
  }
  const prepared = content.map(part => part.type === 'text'
    ? { kind: 'text' as const, part }
    : part.type === 'image'
      ? ('data' in part
        ? { kind: 'encoded-image' as const, part, data: decodeBase64(part.data) }
        : { kind: 'staged-image' as const, part })
      : { kind: 'file' as const, part })
  const encodedImages = prepared.filter(item => item.kind === 'encoded-image')
  const stagedImages = prepared.filter(item => item.kind === 'staged-image')
  const totalBytes = encodedImages.reduce((sum, image) => sum + image.data.byteLength, 0)
    + stagedImages.reduce((sum, image) => sum + image.part.ref.bytes, 0)
  if (totalBytes > limits.maxMessageImageBytes) {
    throw new AttachmentError('Prompt exceeds the configured aggregate image-byte limit.', 'IMAGES_TOO_LARGE')
  }
  for (const image of encodedImages) {
    await ctx.attachments.validateImage({
      data: image.data,
      mediaType: image.part.mediaType,
      ...image.part.name === undefined ? {} : { name: image.part.name },
    })
  }
  // Staged image receipts follow the file-receipt discipline: every referenced
  // object is read and digest-verified before anything is committed, so one
  // bad receipt rolls the whole prompt back.
  const verifiedImages = new Map<string, ImageAttachmentRef>()
  for (const image of stagedImages) {
    try {
      const stored = await ctx.attachments.readImage(image.part.ref)
      verifiedImages.set(String(image.part.ref.attachmentId), stored.ref)
    } catch (error) {
      if (error instanceof AttachmentError) throw error
      throw new AttachmentError('Referenced image failed storage verification.', 'ATTACHMENT_READ_FAILED', { cause: error })
    }
  }
  const fileBlocks = new Map<string, ContentBlock>()
  const admittedFiles = new Map<string, FileAttachmentRef>()
  for (const part of content) {
    if (part.type !== 'file') continue
    if (!/^sha256:[0-9a-f]{64}$/.test(part.attachmentId)) {
      throw new AttachmentError('File reference is not a valid attachment id.', 'INVALID_ATTACHMENT_REF')
    }
    const ref: FileAttachmentRef = {
      attachmentId: AttachmentId(part.attachmentId),
      bytes: part.bytes,
      ...(part.mediaType !== undefined ? { mediaType: part.mediaType } : {}),
      ...(part.name !== undefined ? { name: part.name } : {}),
    }
    try {
      await ctx.attachments.readFile(ref)
    } catch (error) {
      if (error instanceof AttachmentError) throw error
      throw new AttachmentError('Referenced file failed storage verification.', 'ATTACHMENT_READ_FAILED', { cause: error })
    }
    const path = await ctx.attachments.publishFileHandle(ref)
    if (!admittedFiles.has(part.attachmentId)) {
      admittedFiles.set(part.attachmentId, ref)
      fileBlocks.set(part.attachmentId, { type: 'text', text: fileHandleText(ref, path) })
    }
  }
  const blocks: ContentBlock[] = []
  for (const item of prepared) {
    if (item.kind === 'encoded-image') {
      const attachment = await ctx.attachments.saveImage({
        data: item.data,
        mediaType: item.part.mediaType,
        ...item.part.name === undefined ? {} : { name: item.part.name },
      })
      blocks.push({ type: 'image', attachment })
      continue
    }
    if (item.kind === 'staged-image') {
      const verified = verifiedImages.get(String(item.part.ref.attachmentId))
      if (verified !== undefined) blocks.push({ type: 'image', attachment: verified })
      continue
    }
    if (item.kind === 'file') {
      const block = fileBlocks.get(item.part.attachmentId)
      if (block !== undefined) blocks.push(block)
      continue
    }
    blocks.push({ type: 'text', text: item.part.text })
  }
  return { blocks, files: [...admittedFiles.values()] }
}

/** Search durable content for an image reference, including nested tool results. */
function imageBlockIn(content: unknown, match: (ref: ImageAttachmentRef) => boolean): ImageAttachmentRef | undefined {
  if (!Array.isArray(content)) return undefined
  for (const value of content) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const block = value as { type?: unknown; attachment?: unknown; content?: unknown }
    if (block.type === 'image' && typeof block.attachment === 'object' && block.attachment !== null) {
      const ref = block.attachment as ImageAttachmentRef
      if (match(ref)) return ref
    }
    if (block.type === 'tool-result') {
      const nested = imageBlockIn(block.content, match)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/** Search declared first-party content carriers for an image reference. */
function imageInEvent(event: SessionEvent, match: (ref: ImageAttachmentRef) => boolean): ImageAttachmentRef | undefined {
  const data = event.data as {
    content?: unknown
    message?: { content?: unknown }
    inserted?: unknown
    chunk?: { type?: unknown; block?: unknown }
  }
  switch (event.type) {
    // `user/message` data is the message itself, so its content is direct.
    case 'user/message':
      return imageBlockIn(data.content, match)
    // Tool results keep their v0 shape: user-role messages whose tool-result
    // blocks nest the attachment-bearing content.
    case 'tool/result':
    case 'assistant/message':
      return imageBlockIn(data.message?.content, match)
    case 'agent/inbox/spliced': {
      const messages = data.inserted
      if (!Array.isArray(messages)) return undefined
      for (const message of messages as readonly unknown[]) {
        if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
        const inserted = imageBlockIn((message as { readonly content?: unknown }).content, match)
        if (inserted !== undefined) return inserted
      }
      return undefined
    }
    case 'assistant/chunk':
      if (data.chunk?.type === 'block-end') return imageBlockIn([data.chunk.block], match)
      return undefined
    default:
      return undefined
  }
}

/**
 * One session log visited in order. An inspected log is an array walk; an
 * attached session streams its stored prefix, so a whole-log search never
 * retains it.
 */
type EventWalk = (visit: (event: SessionEvent) => void) => void

/** Resolve the first reference matching one opaque id, with the seq of the event that carries it. */
function referencedImage(walk: EventWalk, attachmentId: string): { ref: ImageAttachmentRef; seq: number } | undefined {
  let found: { ref: ImageAttachmentRef; seq: number } | undefined
  walk((event) => {
    if (found !== undefined) return
    const ref = imageInEvent(event, candidate => String(candidate.attachmentId) === attachmentId)
    if (ref !== undefined) found = { ref, seq: event.seq }
  })
  return found
}

/**
 * The call config of the request that next carried an image: the header in
 * effect at the first step or turn boundary after the carrying event. When the
 * log ends without such a boundary (an interrupted turn), the header current at
 * the end stands in — the route the next request would use.
 */
function carryingCallConfig(walk: EventWalk, carrierSeq: number): LlmCallConfig | undefined {
  let header: LlmCallConfig | undefined
  let carried = false
  walk((event) => {
    if (carried) return
    if (event.type === 'request/header') {
      header = (event.data as { header: { config: LlmCallConfig } }).header.config
    } else if (event.seq > carrierSeq && (event.type === 'step/start' || event.type === 'turn/start')) {
      carried = true
    }
  })
  return header
}

/**
 * Product settings intentionally exposed beside model-provider namespaces.
 *
 * The agent-preset namespace carries one field — which preset a session with
 * no explicit choice is composed from — and both browser surfaces that offer
 * that choice write it through `settings.update`, so it has to cross the
 * configuration boundary or the pickers silently fail to persist.
 */
const PRODUCT_SETTINGS_NAMESPACES = new Set([
  'ui-onboarding', AGENT_PRESET_SETTINGS_NAMESPACE, MODEL_POLICY_SETTINGS_NAMESPACE,
])

/** Strict browser-zone profile: UTC or an IANA Area/Location-style identifier. */
const IANA_TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$/

/** Validate and canonicalize one browser-supplied IANA zone at the wire boundary. */
function canonicalClientTimeZone(value: string): string | undefined {
  if (value.length === 0 || value.trim() !== value
    || (value !== 'UTC' && !IANA_TIME_ZONE.test(value))) return undefined
  try {
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone: value })
      .resolvedOptions().timeZone
    /* v8 ignore next -- Intl returns UTC or a canonical IANA Area/Location for accepted input. */
    if (canonical !== 'UTC' && !IANA_TIME_ZONE.test(canonical)) return undefined
    return canonical
  } catch {
    // Intl rejects unsupported zone names; the RPC maps that parser rejection below.
    return undefined
  }
}

/**
 * The innermost `llm/prompt-origin` resolution: a `web` or `cli` origin is
 * logged as declared, and a `bot` origin is refused, because only a listener
 * that vouches for the caller may accept one.
 */
function resolvePromptOrigin({ origin }: PromptOriginRequest): DurablePromptOrigin | undefined {
  return origin.channel === 'bot' ? undefined : { channel: origin.channel }
}

/** Read live abort state across awaits without treating it as synchronously immutable. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

/**
 * Identify the session-query "not found" failure by its stable machine code.
 * @param error - an arbitrary rejection from the query service.
 * @returns whether the error reports a missing Session.
 */
function isSessionNotFound(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
}

/**
 * Message-boundary pagination: count maxMessages append-origin messages
 * backwards from the window tail. Replacement copies never entered the
 * conversation a reader sees — they restate a shadowed range for the model
 * alone — so they consume no quota; the page stays one contiguous raw range,
 * which keeps a compaction's log-only `compaction/summary` record on the same page as its
 * replacement. The cut is the starting seq of the oldest message group (chunks
 * group via sourceEventSeqs — never cut mid-message). The tail page naturally
 * includes the in-progress partial.
 */
function paginate(
  events: readonly SessionEvent[],
  beforeSeq: number | undefined,
  maxMessages: number,
  preferLatestCheckpoint = false,
): { events: SessionEvent[]; hasMore: boolean } {
  return paginateSessionHistory(events, {
    ...beforeSeq === undefined ? {} : { beforeSeq },
    maxMessages,
    ...(preferLatestCheckpoint ? { preferLatestCheckpoint: true } : {}),
  })
}

/** Exclusive forward event pagination used by reconnect and gap repair. */
function paginateForward(
  events: readonly SessionEvent[],
  afterSeq: number,
  maxEvents: number,
): { events: SessionEvent[]; hasMore: boolean } {
  let low = 0
  let high = events.length
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2)
    if ((events[middle] as SessionEvent).seq <= afterSeq) low = middle + 1
    else high = middle
  }
  const end = Math.min(low + maxEvents, events.length)
  return { events: events.slice(low, end), hasMore: end < events.length }
}

/** Wrap an ok result echoing the request's rpcId. */
function ok<T>(request: RpcRequest<unknown>, value: T): RpcResponse<T> {
  return {
    rpcId: request.rpcId,
    result: { ok: true, value },
    ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
  }
}

/** The ledger's request refusals, reported to the caller by code. */
const USAGE_REFUSED_CODES: ReadonlySet<SessionQueryError['code']> = new Set([
  'SESSION_QUERY_INVALID_CURSOR',
  'SESSION_QUERY_INVALID_LIMIT',
  'SESSION_QUERY_INVALID_FILTER',
])

/**
 * Answer one ledger read from the session-query service, mapping its typed
 * refusals onto the wire. A composition without the service, or a provider that
 * keeps no ledger, reports `usage-unavailable`; a refused request carries the
 * service's closed code as `reason`; anything else is an internal failure.
 */
async function usageResult<T>(
  request: RpcRequest<unknown>,
  query: SessionQueryEngine | undefined,
  run: (query: SessionQueryEngine, signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<RpcResponse<T>> {
  if (query === undefined) {
    return err(request, {
      code: 'usage-unavailable',
      message: 'the usage ledger is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
      details: {},
    })
  }
  if (signal?.aborted) {
    return err(request, { code: 'cancelled', message: 'usage read was aborted', details: {} })
  }
  try {
    return ok(request, await run(query, signal ?? new AbortController().signal))
  } catch (error: unknown) {
    if (signal?.aborted || (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED')) {
      return err(request, { code: 'cancelled', message: 'usage read was aborted', details: {} })
    }
    if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_USAGE_UNAVAILABLE') {
      return err(request, { code: 'usage-unavailable', message: error.message, details: {} })
    }
    if (error instanceof SessionQueryError && USAGE_REFUSED_CODES.has(error.code)) {
      return err(request, { code: 'usage-request-rejected', message: error.message, details: { reason: error.code } })
    }
    // XXX: Redact provider details before exposing this gateway beyond
    // its current single-user local deployment.
    return err(request, {
      code: 'internal',
      message: `usage read failed: ${String(error)}`,
      details: {},
    })
  }
}

/**
 * Build the provider/model catalog over every registered route. Shared by the
 * session-scoped `session.models` and host-scoped `llm.models`. Catalog
 * membership stays advisory: an unlisted session selection remains valid for
 * provider dispatch, but is not injected back into the selector after its
 * owning catalog stops advertising it. Per-provider failures ride `failures`
 * without failing the sound groups; groups that advertise nothing are dropped.
 */
async function buildModelCatalog(ctx: Context): Promise<{
  groups: ModelProviderGroup[]
  failures: ModelCatalogFailure[]
}> {
  const catalog = await Promise.all(ctx.llm.listProviders().map(async (provider) => {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async (model) => {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        const reasoning: ModelReasoning | undefined = resolved.reasoning === undefined
          ? undefined
          : {
            efforts: resolved.reasoning.efforts.map(effort => ({
              id: effort.id,
              name: effort.name,
              ...effort.description === undefined
                ? {}
                : { description: effort.description },
            })),
            ...resolved.reasoning.defaultEffort === undefined
              ? {}
              : { defaultEffort: resolved.reasoning.defaultEffort },
          }
        return {
          id: model.id,
          name: model.name,
          ...model.description === undefined ? {} : { description: model.description },
          ...reasoning === undefined ? {} : { reasoning },
        }
      }))
      const group: ModelProviderGroup = {
        id: provider.id,
        name: provider.name,
        models: entries,
      }
      return { kind: 'group' as const, group }
    } catch (error: unknown) {
      const failure: ModelCatalogFailure = {
        id: provider.id,
        name: provider.name,
        message: error instanceof Error ? error.message : String(error),
      }
      return { kind: 'failure' as const, failure }
    }
  }))
  return {
    groups: catalog.flatMap(item => item.kind === 'group' ? [item.group] : []).filter(group => group.models.length > 0),
    failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
  }
}

/** Wrap an error result echoing the request's rpcId. */
function err<T>(request: RpcRequest<unknown>, error: RpcError): RpcResponse<T> {
  return {
    rpcId: request.rpcId,
    result: { ok: false, error },
    ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
  }
}

/** The value `tools.plan` answers: a session may run without a plan. */
type ToolPlanReadValue = { sessionId: SessionId; plan: ToolPlanView | null }

/** The value `tools.applyPlan` answers: a commit returns the plan it produced. */
type ToolPlanWriteValue = { sessionId: SessionId; plan: ToolPlanView }

/** Answer one plan call, turning the registry's refusal into the wire's error. */
function planAnswer<T>(request: RpcRequest<unknown>, answer: () => RpcResponse<T>): RpcResponse<T> {
  try {
    return answer()
  } catch (error: unknown) {
    const sessionId = (request.payload as { sessionId: SessionId }).sessionId
    return err<T>(request, planRefusal(sessionId, error))
  }
}

/** The refusal for a session the host holds no live agent for. */
function notAttached(sessionId: SessionId): RpcError {
  return { code: 'session-not-found', message: `session "${sessionId}" not found (not attached)`, details: { sessionId } }
}

/** The refusal for a deployment that composes no tool registry. */
function noToolRegistry(sessionId: SessionId): RpcError {
  return { code: 'tools-unavailable', message: 'this host composes no tool registry, so no session runs a tool plan', details: { sessionId } }
}

/**
 * The RPC refusal a tool plan failure becomes. The registry words a stale
 * draft as a conflict; every other refusal is an invalid draft.
 */
function planRefusal(sessionId: SessionId, error: unknown): RpcError {
  const message = error instanceof Error ? error.message : String(error)
  return {
    code: /^tools: tool plan change .* conflicts:/u.test(message) ? 'tools-plan-conflict' : 'tools-plan-invalid',
    message,
    details: { sessionId },
  }
}

/**
 * The RPC refusal a preset failure becomes, or undefined when the failure is
 * about something else.
 *
 * Both the session-create path and the switch path can be handed the same two
 * failures, and a client that has to branch on the code needs them worded the
 * same from either.
 * @param request - the request being answered.
 * @param error - the thrown value.
 * @returns the refusal, or undefined when the caller should keep handling.
 */
function presetFailure(request: RpcRequest<unknown>, error: unknown): RpcResponse<never> | undefined {
  if (error instanceof UnknownPresetError) {
    return err(request, {
      code: 'agent-preset-not-found',
      message: error.message,
      details: { agentPreset: error.presetId, available: [...error.available] },
    })
  }
  if (error instanceof PresetMountError) {
    return err(request, {
      code: 'agent-preset-invalid',
      message: error.message,
      details: { agentPreset: error.presetId, reason: error.reason },
    })
  }
  // A pick is refused in the operation that would publish the session, so the
  // same code answers from either path: nothing was created.
  if (error instanceof UnknownPresetChoiceError || error instanceof PresetChoiceValueError) {
    return err(request, {
      code: 'agent-preset-invalid',
      message: error.message,
      details: { agentPreset: error.presetId, reason: error.message },
    })
  }
  return undefined
}

/**
 * Bounded ring buffer: amortized O(1) push and take with immediate slot
 * clearing, replacing the array-with-shift backing the stream queues previously
 * paid O(n) per frame for. Capacity grows only by doubling from a re-linearized
 * copy; draining to empty releases every slot.
 */
class RingSlots<F> {
  private slots: (F | undefined)[] = []
  private head = 0
  private count = 0

  get length(): number {
    return this.count
  }

  push(item: F): void {
    if (this.count === this.slots.length) {
      if (this.head === 0) {
        this.slots.push(item)
        this.count += 1
        return
      }
      const grown = new Array<F | undefined>(Math.max(this.slots.length * 2, 4))
      for (let index = 0; index < this.count; index += 1) {
        grown[index] = this.slots[(this.head + index) % this.slots.length]
      }
      grown[this.count] = item
      this.slots = grown
      this.head = 0
      this.count += 1
      return
    }
    this.slots[(this.head + this.count) % this.slots.length] = item
    this.count += 1
  }

  take(): F | undefined {
    if (this.count === 0) return undefined
    const item = this.slots[this.head] as F
    this.slots[this.head] = undefined
    this.head = (this.head + 1) % this.slots.length
    this.count -= 1
    if (this.count === 0) {
      this.head = 0
      this.slots.length = 0
    }
    return item
  }
}

/** Simple async queue: core callbacks push, the AsyncIterable pulls; abort/return cleans up. */
class FrameQueue<F> {
  private buffer = new RingSlots<F>()
  private initial: Iterable<F> | undefined
  private waiter: (() => void) | undefined
  private done = false
  private failure: Error | undefined

  constructor(private readonly maxFrames: number) {}

  /** Install a lazy bootstrap source that does not occupy the bounded live buffer. */
  seed(items: Iterable<F>): void {
    if (this.initial !== undefined) throw new Error('stream frame queue bootstrap already installed')
    this.initial = items
  }

  push(item: F): boolean {
    if (this.done) return false
    if (this.buffer.length >= this.maxFrames) {
      this.done = true
      this.failure = new Error(`stream frame queue overflow at ${String(this.maxFrames)} frames`)
      this.waiter?.()
      return false
    }
    this.buffer.push(item)
    this.waiter?.()
    return true
  }

  end(): void {
    this.done = true
    this.waiter?.()
  }

  async *iterate(signal: AbortSignal, cleanup: () => void): AsyncGenerator<F> {
    const onAbort = (): void => { this.end() }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      for (const item of this.initial ?? []) {
        if (signal.aborted) return
        yield item
      }
      this.initial = undefined
      while (true) {
        while (this.buffer.length > 0) yield this.buffer.take() as F
        if (this.done || signal.aborted) {
          if (!signal.aborted && this.failure !== undefined) throw this.failure
          return
        }
        await new Promise<void>((resolve) => { this.waiter = resolve })
        this.waiter = undefined
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      cleanup()
    }
  }
}

/**
 * Server-side frame mint: pure pushes get a fresh rpcId per frame (answerable
 * frames — approval/question requested — mint their stable id in their
 * pending registries instead).
 */
function frame<F>(payload: F): RpcRequest<F> {
  return { rpcId: RpcId(randomUUID()), payload }
}

/** Wake interval of a usage stream's tail: the poll discovers rows sessions this process does not hold live settle. */
const USAGE_STREAM_POLL_MS = 10_000

/**
 * Narrow one allowlisted host event's argument list to the JSON values the
 * wrapper frame carries. A rejected argument is an allowlist mistake (the
 * forwarded path applies no projection), not hostile input, so it throws rather
 * than degrading to a lossy frame. The throw surfaces where the forwarding
 * listener runs, so the emitter's own listener containment logs it and drops
 * that frame — loud in the Host log, not at load or at the emit. Exported for
 * the test that owns this decision: every currently allowlisted event has a
 * statically JSON-safe payload, so a type-legal `ctx.emit` cannot reach the
 * rejection branch.
 * @param event - forwarded host event name, named in the failure.
 * @param args - the emitter's argument list.
 * @returns the same arguments typed as JSON values.
 */
export function assertJsonArgs(event: string, args: readonly unknown[]): JsonValue[] {
  for (const [index, arg] of args.entries()) {
    if (!isJsonValue(arg)) {
      throw new Error(`forwarded host event "${event}" argument ${index} is not lossless JSON data`)
    }
  }
  return args as JsonValue[]
}

/** Queue the subscription baseline frame. */
function subscribeSession(queue: FrameQueue<RpcRequest<MuxFrame>>, session: Session): void {
  queue.push(frame({ type: 'session/subscribed', sessionId: session.id, lastSeq: session.seq - 1 }))
}

/**
 * Project one archive-admission activity onto its wire view: the family key
 * stays opaque so merged families surface without a contract change.
 * @param activity - the host-reported activity.
 * @returns the wire projection.
 */
function sessionActivityView(activity: SessionActivity): { kind: string; items?: { id: string; label?: string }[] } {
  return {
    kind: activity.kind,
    ...activity.items === undefined ? {} : {
      items: activity.items.map(item => ({
        id: item.id,
        ...item.label === undefined ? {} : { label: item.label },
      })),
    },
  }
}

/**
 * Whether the Agent's session, or a session above it in its subagent lineage,
 * is archived. Lineage follows the durable header fields through
 * subagent-origin sessions only: a fork of an archived session is an
 * independent conversation.
 * @param ctx - Host context.
 * @param agent - the Agent proposing a step.
 * @returns whether an archived session owns the step.
 */
function underArchivedSession(ctx: Context, agent: Agent): boolean {
  const archived = ctx.workspaceRegistry.archivedSessionIds
  let header = agent.session.header
  const visited = new Set<SessionId>()
  while (!visited.has(header.id)) {
    if (archived.includes(header.id)) return true
    visited.add(header.id)
    if (header.origin !== 'subagent' || header.parentSession === undefined) return false
    const parent = ctx.sessions.get(header.parentSession)
    if (parent === undefined) return archived.includes(header.parentSession)
    header = parent.header
  }
  return false
}

/**
 * Project registry snapshots onto the wire view, dropping the three internal
 * fields {@link JobView} documents as absent. A record's optional fields ride
 * along when present; a recorded `null` exit code or signal is a value and
 * rides along too.
 */
function jobViews(snapshots: readonly JobSnapshot[]): JobView[] {
  return snapshots.map(job => ({
    operationId: `job:${job.id}`,
    id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    ...job.detail === undefined ? {} : { detail: job.detail },
    startedAt: job.startedAt,
    ...job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt },
    ...job.foreground === undefined ? {} : { foreground: job.foreground },
    ...job.toolCall === undefined ? {} : { toolCall: job.toolCall },
    ...job.cwd === undefined ? {} : { cwd: job.cwd },
    ...job.exitCode === undefined ? {} : { exitCode: job.exitCode },
    ...job.signal === undefined ? {} : { signal: job.signal },
  }))
}

/**
 * Whether one committed event ends a session's blank phase: a turn ran, or
 * the log is an imported archive, which can never become the reusable blank
 * session of its workspace even when its history holds no turn.
 */
function endsBlank(event: SessionEvent): boolean {
  return event.type === 'turn/start' || event.type === 'import/record'
}

/**
 * Whether the session's conversation has started: no turn has run yet (a
 * turn is one model-loop execution). Standalone plugin events — command
 * lifecycle records, plan/mode, titles, goals — never open a turn, so
 * running `/plan` or `/goal` on a fresh session keeps it blank
 * (list-hidden, reusable).
 */
function sessionBlank(session: Session): boolean {
  return sessionListMetadataOf(session).blank
}

/** Advance the Session-list hint projection by one committed event. */
function applySessionListMetadata(state: SessionListMetadata, event: SessionEvent): SessionListMetadata {
  const blank = state.blank && !endsBlank(event)
  const lastPromptAt = event.type === 'user/message' && event.data.source.kind === 'user'
    ? event.time
    : state.lastPromptAt
  return blank === state.blank && lastPromptAt === state.lastPromptAt
    ? state
    : { blank, lastPromptAt }
}

/** Fold exact list metadata for an inspected Session log. */
function sessionListMetadata(events: readonly SessionEvent[]): SessionListMetadata {
  let state: SessionListMetadata = { blank: true, lastPromptAt: null }
  for (const event of events) state = applySessionListMetadata(state, event)
  return state
}

/** Checkpoint key of the list metadata this gateway stores while a completed turn's boundary is published. */
const LIST_METADATA_CHECKPOINT = 'host-apiproxy/sessionListMetadata'

/** The list metadata of the events before a windowed session's window; that prefix never changes, so it is derived once per session. */
const listMetadataBeforeWindow = new WeakMap<Session, SessionListMetadata>()

/** The list metadata a boundary carried, or undefined when it carries none this gateway can read. */
function checkpointedListMetadata(value: unknown): SessionListMetadata | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { blank, lastPromptAt } = value as { blank?: unknown; lastPromptAt?: unknown }
  if (typeof blank !== 'boolean') return undefined
  if (typeof lastPromptAt !== 'number' && lastPromptAt !== null) return undefined
  return { blank, lastPromptAt }
}

/** Fold list metadata over the events of one sequence range of a session's log. */
function foldListMetadata(session: Session, fromSeq: number, toSeq: number, state: SessionListMetadata): SessionListMetadata {
  let next = state
  session.readEvents(fromSeq, toSeq, (event) => { next = applySessionListMetadata(next, event) })
  return next
}

/**
 * The exact list metadata of one attached session. A windowed session folds
 * its resident events over the metadata of its stored prefix: the state its
 * boundary carried, or — for a boundary written before any state was stored —
 * one streamed fold of that prefix, kept for the session's lifetime. Listing
 * therefore never materialises the stored prefix.
 * @param session - the attached session.
 * @returns whether the conversation has started, and when the latest human prompt landed.
 */
function sessionListMetadataOf(session: Session): SessionListMetadata {
  const windowStart = session.firstResidentSeq
  if (windowStart === 0) return foldListMetadata(session, 0, session.seq, { blank: true, lastPromptAt: null })
  let stored = listMetadataBeforeWindow.get(session)
  if (stored === undefined) {
    stored = checkpointedListMetadata(session.checkpointState(LIST_METADATA_CHECKPOINT))
      ?? foldListMetadata(session, 0, windowStart, { blank: true, lastPromptAt: null })
    listMetadataBeforeWindow.set(session, stored)
  }
  return foldListMetadata(session, windowStart, session.seq, stored)
}

/** Sort by creation or latest human prompt, whichever is newer. */
function sessionListUpdatedAt(header: SessionHeader, metadata: SessionListMetadata | undefined): number {
  return Math.max(header.createdAt, metadata?.lastPromptAt ?? 0)
}

/** Shared Session-header projection for list baselines and creation frames. */
function sessionListFields(header: SessionHeader): {
  parentSessionId?: SessionId
  origin?: 'subagent' | 'peer'
  cwd?: string
  agentProfile?: string
} {
  const agentProfile = resolveSessionProfile({ header })
  return {
    ...header.parentSession === undefined ? {} : { parentSessionId: header.parentSession },
    ...header.origin === undefined ? {} : { origin: header.origin },
    ...header.cwd === undefined ? {} : { cwd: header.cwd },
    ...agentProfile === undefined ? {} : { agentProfile },
  }
}

/** SessionSummary projection for attached sessions. */
function summarize(session: Session, running: boolean): SessionSummary {
  const metadata = sessionListMetadataOf(session)
  return {
    sessionId: session.id,
    updatedAt: sessionListUpdatedAt(session.header, metadata),
    running,
    blank: metadata.blank,
    ...sessionListFields(session.header),
  }
}

/**
 * Verify a possibly blank cold Session only when its physical artifact passes
 * the configured per-Session size check. A stale `blank: true`, an
 * absent cache row, a large or location-less artifact, and read failures all
 * resolve to visible (`false`); listing must never hide a conversation on a
 * cache hint or an unavailable optimization.
 */
async function probeColdSessionMetadata(
  ctx: Context,
  persistence: SessionPersistence,
  meta: SessionHeader,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<SessionListMetadata | undefined> {
  if (maxBytes === 0) return undefined
  signal?.throwIfAborted()
  const location = persistence.locate(meta)
  if (location === undefined) return undefined
  signal?.throwIfAborted()
  let size: number
  try {
    size = (await stat(location.path)).size
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
  if (size > maxBytes) return undefined
  try {
    const { events } = await persistence.readFrom(meta.id, 0, signal)
    signal?.throwIfAborted()
    return sessionListMetadata(events)
  } catch (error) {
    signal?.throwIfAborted()
    ctx.logger.warn(`session.list: blank probe for "${meta.id}" failed (serving it as visible): ${String(error)}`)
    return undefined
  }
}

/** SessionSummary projection for a cold persisted Session. */
async function summarizeCold(
  ctx: Context,
  persistence: SessionPersistence,
  meta: SessionHeader,
  metadata: SessionListMetadata | undefined,
  blankProbeMaxBytes: number,
  signal?: AbortSignal,
): Promise<SessionSummary> {
  const probed = metadata?.blank === false
    ? undefined
    : await probeColdSessionMetadata(ctx, persistence, meta, blankProbeMaxBytes, signal)
  return {
    sessionId: meta.id,
    updatedAt: sessionListUpdatedAt(meta, probed ?? metadata),
    running: false,
    blank: metadata?.blank === false ? false : probed?.blank ?? false,
    // Header-only: reading the log for a blank-window preset switch would
    // defeat the same index read, and attaching the session replaces this row
    // with `summarize()`, which resolves the switch from the events.
    ...sessionListFields(meta),
  }
}

/** Map a browse-primitive failure onto the wire error vocabulary (unknown throws stay internal). */
function directoryError(error: unknown): RpcError {
  if (error instanceof DirectoryPickerError) {
    return { code: error.code, message: error.message, details: { path: error.path } }
  }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error), details: {} }
}

/**
 * Map a panel controller's failure onto the wire error vocabulary, shared by
 * every controller-backed stream (unknown throws stay internal).
 */
function controllerStreamError(error: unknown): RpcError {
  const remote = remoteErrorOf(error)
  if (remote !== undefined) {
    // A controller's RemoteError codes are carrier vocabulary members; the
    // cast collapses the open remote code union onto the wire union.
    return { code: remote.code, message: remote.message, details: remote.details } as RpcError
  }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error), details: {} }
}

/** Resolved Agent model and project-directory defaults consumed by the API implementation. */
export interface ApiProxyDefaults {
  /**
   * The model selection a session starts from when its own log names none. Read on
   * every access rather than captured, so a default saved during this process
   * reaches the sessions that have not run a turn yet.
   */
  defaultModelSelection: () => ModelSelection
  /**
   * Record a selection as the new default. Either absent, or a closure that
   * may itself decline — the gateway plugin always passes one, and it no-ops
   * when the deployment mounts no settings provider or when the write races
   * service teardown. A switch then stays process-local. A rejection is
   * reported and swallowed: the switch already applies to its own session,
   * and undoing it because storage failed would be the worse outcome.
   */
  saveDefaultModelSelection?: (selection: ModelSelection) => Promise<void>
  /** Default project directory for new sessions whose create request names neither a workspace nor a cwd. */
  cwd: string
  /** Native open-with-default-application; injectable for carrier tests. */
  openPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native text-editor handoff; injectable for settings-document tests. */
  openTextFile?: (path: string, signal: AbortSignal) => Promise<void>
  /** Validated DEFLATE level for session-log ZIP entries; defaults to 6. */
  sessionExportCompressionLevel?: SessionLogCompressionLevel
  /** Maximum served size of one plugin-export tarball; defaults to 128 MiB. */
  pluginExportMaxBytes?: number
  /** `pnpm pack` runner for plugin export; injectable for carrier tests. */
  pluginExportPack?: PluginPackSpawn
  /** Maximum artifact size eligible for one cold blankness read. */
  coldBlankProbeMaxBytes?: number
  /** Maximum frames retained by one mux or host stream. */
  streamQueueMaxFrames?: number
  /** Maximum concurrent entity-stream subscriptions bound to one page downlink. */
  entityStreamSubsMaxPerPage?: number
  /** Trailing coalescing window in milliseconds for one workspace file watch burst. */
  fileWatchDebounceMs?: number
  /** Maximum concurrent workspace file watch subscriptions per workspace. */
  fileWatchMaxPerWorkspace?: number
  /**
   * fs.watch boundary for workspace file watches; injectable for deterministic
   * carrier tests, like {@link openPath}. Absent, node:fs watch serves.
   */
  watchFileSystem?: WatchOpener
  /**
   * Whether handing a path to the native opener can work at all — the
   * `hasDocument` capability the preset roster reports, and the switch
   * between opening a preset directory and answering its path as text.
   * Absent, an injected `openPath` counts as openable and everything else
   * falls back to platform detection ({@link canOpenNativePath}).
   */
  canOpenPath?: () => boolean
}

/** The tool/call payload fields the presenter path reads. */
interface ToolCallData { callId: string; name: string; arguments: string }
/** The approval audit pair: an ask record and the decision that settles it. */
type ApprovalAudit = Extract<SessionEvent, { type: 'approval/asked' | 'approval/decided' }>
/**
 * One outstanding approval question: the stable server-request id, the frame
 * material replayed to late mux subscribers, and the resolver that settles the
 * answerer's promise back into `ctx.approval`.
 */
interface PendingApproval {
  rpcId: RpcId
  sessionId: SessionId
  approvalId: ApprovalRequestId
  toolName: string
  callId?: CallId
  reason?: string
  /** The requester's own answer options, when it brought any. */
  choices?: readonly ApprovalChoice[]
  resolve(decision: ApprovalDecision): void
}

/** Project a pending entry into its answerable mux frame (initial push and mux-open replay share it). */
function requestedFrame(pending: PendingApproval): RpcRequest<Extract<MuxFrame, { type: 'approval/requested' }>> {
  return {
    rpcId: pending.rpcId,
    payload: {
      type: 'approval/requested',
      sessionId: pending.sessionId,
      approvalId: pending.approvalId,
      toolName: pending.toolName,
      ...pending.callId === undefined ? {} : { callId: pending.callId },
      ...pending.reason === undefined ? {} : { reason: pending.reason },
      ...pending.choices === undefined ? {} : { choices: pending.choices },
    },
  }
}

/** One host-owned question wait, addressed by the stable server-request id. */
interface PendingQuestion {
  rpcId: RpcId
  sessionId: SessionId
  questions: AskUserQuestionItem[]
  resolve: (answer: AskUserQuestionAnswer) => void
  reject: (error: UserQuestionError) => void
  signal?: AbortSignal
  onAbort?: () => void
}

/** Project a pending question into the answerable request shared by mux and status snapshots. */
function questionRequestedFrame(
  pending: PendingQuestion,
): RpcRequest<Extract<MuxFrame, { type: 'question/requested' }>> {
  return {
    rpcId: pending.rpcId,
    payload: {
      type: 'question/requested',
      sessionId: pending.sessionId,
      questions: pending.questions,
    },
  }
}

/** Validate one answer batch against the exact question request it resolves. */
function matchesQuestions(payload: QuestionResponsePayload, pending: PendingQuestion): boolean {
  if (payload.sessionId !== pending.sessionId) return false
  const answers = payload.answer.answers
  if (answers.length !== pending.questions.length) return false
  return answers.every((answer, index) => {
    const question = pending.questions[index] as AskUserQuestionItem
    if (answer.id !== question.id) return false
    if (new Set(answer.selected).size !== answer.selected.length) return false
    const custom = answer.custom?.trim()
    if (custom !== undefined && custom === '') return false
    if (question.multiSelect !== true) {
      if (custom !== undefined && answer.selected.length > 0) return false
      if (answer.selected.length > 1) return false
    }
    const labels = new Set((question.options ?? []).flatMap(option => answerableOptionLabels(option.label)))
    return answer.selected.every(label => labels.has(label))
  })
}

/**
 * Compute the render intent for a tool/call or tool/result event through the
 * presenters registered at this moment; every other event type gets none. A
 * result's presenter needs its call's parsed args — `argsFor` supplies them
 * (live: the per-session call table; history: an in-page backscan), returning
 * undefined when the pairing is unavailable (e.g. the call fell off the page),
 * which soft-falls to no view. Presenter or JSON.parse throws also soft-fall:
 * the client's documented default (generic JSON card) covers every miss.
 */
function viewFor(
  ctx: Context,
  event: SessionEvent,
  argsFor: (callId: string) => unknown,
  // Presenters live with the definitions, and definitions live in the scope
  // chain: a preset registers its tools into its standing layer. A live agent
  // is a scope whose chain passes through its preset; a cold read passes the
  // preset's standing key directly — no agent, no resume. An undefined scope
  // sees only the global layer, which is the pre-preset deployment shape.
  scope?: ScopeKey,
): ToolEventView | undefined {
  try {
    if (event.type === 'tool/call') {
      const { name, arguments: raw } = event.data as ToolCallData
      const view = ctx.tools.presenterFor(name, scope)?.presentCall?.(JSON.parse(raw))
      return view === undefined ? undefined : { for: 'call', view }
    }
    if (event.type === 'tool/result') {
      const { message, meta } = event.data
      const [result] = message.content
      const callId = message.source.callId
      const call = argsFor(callId) as { name: string; args: unknown } | undefined
      if (call === undefined) return undefined
      const view = ctx.tools.presenterFor(call.name, scope)?.presentResult?.(call.args, {
        content: result.content,
        isError: result.isError === true,
        ...meta === undefined ? {} : { meta },
      })
      return view === undefined ? undefined : { for: 'result', view }
    }
  } catch (error: unknown) {
    // A throwing presenter (or unparseable arguments) must not break delivery;
    // the event still ships, just without a view.
    console.error(`api-proxy: presenter failed for ${event.type}, falling back to generic: ${String(error)}`)
  }
  return undefined
}

/**
 * Resolve a tool/result's call pairing by scanning a window of events backwards
 * for the matching tool/call. Used by the history path, where the page is the
 * window — a cross-page pairing soft-falls to no view.
 */
function backscanArgs(events: readonly SessionEvent[], callId: string): { name: string; args: unknown } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as SessionEvent
    if (event.type !== 'tool/call') continue
    if ((event.data as ToolCallData).callId !== callId) continue
    return callArgsOf(event)
  }
  return undefined
}

/** A tool/call's name and parsed arguments; a live parse failure soft-falls to no pairing. */
function callArgsOf(event: SessionEvent): { name: string; args: unknown } | undefined {
  const data = event.data as ToolCallData
  try {
    return { name: data.name, args: JSON.parse(data.arguments) }
  } catch {
    // Unparseable stored arguments: same soft-fall as a live parse failure.
    return undefined
  }
}

/**
 * The newest `tool/call` with one id below a sequence, for a live session's
 * result-view pairing after a call-table miss. Only `tool/call` events are
 * visited, newest first, and a stored one costs a single read, so a pairing
 * never materialises the session's stored prefix. A resumed session's
 * boundary summary names one stored `tool/call` — the newest — so a call
 * older than that soft-falls to no view, like a call off a history page.
 * @param session - the session the result belongs to.
 * @param callId - identity of the call being paired.
 * @param beforeSeq - exclusive upper bound; the result's own sequence.
 * @returns the call's name and parsed arguments, or undefined when no such call is logged or its arguments do not parse.
 */
function callArgsBelow(session: Session, callId: string, beforeSeq: number): { name: string; args: unknown } | undefined {
  let event = session.latestEvent(['tool/call'], beforeSeq)
  while (event !== undefined) {
    if (event.type === 'tool/call' && (event.data as ToolCallData).callId === callId) return callArgsOf(event)
    event = session.latestEvent(['tool/call'], event.seq)
  }
  return undefined
}

/** Render one detached history page through the same presenter path as ordinary history. */
function historyPage(
  ctx: Context,
  events: readonly SessionEvent[],
  beforeSeq: number | undefined,
  maxMessages: number | undefined,
  scope?: ScopeKey,
  forward?: { afterSeq: number; maxEvents: number },
  preferLatestCheckpoint = false,
): { events: HistoryEntry[]; hasMore: boolean } {
  const page = forward === undefined
    ? paginate(events, beforeSeq, maxMessages ?? DEFAULT_MAX_MESSAGES, preferLatestCheckpoint)
    : paginateForward(events, forward.afterSeq, forward.maxEvents)
  return {
    events: presentHistoryEvents(ctx, page.events, scope),
    hasMore: page.hasMore,
  }
}

/** Add host-computed presentation views to an already bounded raw page. */
function presentHistoryEvents(
  ctx: Context,
  events: readonly SessionEvent[],
  scope?: ScopeKey,
): HistoryEntry[] {
  return events.map((event) => {
    const view = viewFor(ctx, event, callId => backscanArgs(events, callId), scope)
    return { event, ...view === undefined ? {} : { view } }
  })
}

/**
 * The projection baseline for one history tail page: the registry's
 * watermark-cache snapshot — one fully synchronous read (no await between the
 * page slice and this), so all values and `asOfSeq` form a single consistent
 * cut and `asOfSeq` equals the window tail event seq. The carrier holds zero
 * domain knowledge (each value passed its unit's own schema inside the
 * registry). An absent registry means the deployment has no projection seam:
 * the whole block is absent and clients treat every key as capability-absent.
 */
/**
 * Which session a transcript read is served from. An attached session is the
 * live object and keeps appending, so its events and projection baseline are
 * read together in one synchronous step; a detached one is already a frozen
 * inspection.
 */
type HistorySource =
  | {
    readonly kind: 'attached'
    readonly session: Session
    /** The stored tail a windowed session's backward page may reach into, read before the cut. */
    readonly stored?: StoredTail
  }
  | {
    readonly kind: 'detached'
    readonly header: SessionHeader
    readonly events: SessionEvent[]
    readonly pageHasMore?: boolean
    readonly projections?: SessionProjectionsBlock
  }

/** The attached member of {@link HistorySource}. */
type AttachedSource = Extract<HistorySource, { kind: 'attached' }>

/** The tail of a windowed session's stored prefix, as far back as one backward page can reach. */
interface StoredTail {
  readonly events: readonly SessionEvent[]
  /** Whether stored events remain before `events`. */
  readonly hasMore: boolean
}

/**
 * One backward display page of an attached session's log. The page is cut
 * from the resident suffix, preceded by the stored tail a windowed session
 * read beforehand: the paginator sees both as one log, so the page and its
 * `hasMore` equal what a non-windowed session returns while the stored prefix
 * itself is never materialised.
 * @param source - the attached session, with the stored tail a windowed session read.
 * @param beforeSeq - exclusive upper bound; omitted for the latest page.
 * @param maxMessages - append-origin message quota.
 * @param preferLatestCheckpoint - stop an initial page at the latest replacement checkpoint.
 * @returns the page's events in log order and whether earlier events remain.
 */
function attachedBackwardPage(
  source: AttachedSource,
  beforeSeq: number | undefined,
  maxMessages: number,
  preferLatestCheckpoint: boolean,
): { events: SessionEvent[]; hasMore: boolean } {
  const { session, stored } = source
  const resident = session.eventsFrom(session.firstResidentSeq)
  const page = paginate(stored === undefined ? resident : [...stored.events, ...resident], beforeSeq, maxMessages, preferLatestCheckpoint)
  return { events: page.events, hasMore: page.hasMore || stored?.hasMore === true }
}

/**
 * One forward raw-event page of an attached session's log: the events after a
 * reconnecting client's cursor. Exactly that range is read — from memory
 * while it lies in the window, streamed from storage before it.
 * @param session - the attached session.
 * @param afterSeq - the client's last seen sequence.
 * @param maxEvents - maximum number of raw events to return.
 * @returns the page's events in log order and whether later events remain.
 */
function attachedForwardPage(session: Session, afterSeq: number, maxEvents: number): { events: SessionEvent[]; hasMore: boolean } {
  const from = afterSeq + 1
  const to = Math.min(from + maxEvents, session.seq)
  const events: SessionEvent[] = []
  session.readEvents(from, to, (event) => { events.push(event) })
  return { events, hasMore: to < session.seq }
}

function projectionsFor(ctx: Context, session: Session): SessionProjectionsBlock | undefined {
  const registry = ctx.get('sessionProjections')
  if (registry === undefined) return undefined
  return registry.snapshot(session)
}

/**
 * The projection baseline of one session.list row, fail-soft: attached
 * sessions cut the registry's live watermark cache; cold sessions view the
 * persisted projection cache's identity-checked stored rows (zero log loads
 * either way — the listing use case the cache exists for). The block shape
 * (values + asOfSeq) matches the history tail's, so a client seeds its
 * value store under the same higher-seq-wins rule. Any failure — and an
 * empty value set — yields an absent block: a listing without projections
 * is degraded, never broken.
 */
function listProjectionsFor(ctx: Context, meta: SessionHeader, session: Session | undefined): SessionProjectionsBlock | undefined {
  try {
    // Summary subset: list rows carry only keys whose definition did not opt
    // out with `summary: false` — heavy list-shaped values stay off the
    // listing wire while every open face keeps serving them.
    const summaryKeys = ctx.get('sessionProjections')?.summaryKeys()
    const block = session !== undefined
      ? ctx.get('sessionProjections')?.snapshot(session)
      : ctx.get('sessionProjectionCache')?.cachedSnapshot(meta, summaryKeys)
    const values = block === undefined
      ? undefined
      : summaryKeys === undefined
        ? block.values
        : Object.fromEntries(Object.entries(block.values).filter(([key]) => summaryKeys.has(key)))
    return values !== undefined && block !== undefined && Object.keys(values).length > 0 ? { asOfSeq: block.asOfSeq, values } : undefined
  } catch (error) {
    ctx.logger.warn(`session.list: projection column for "${meta.id}" failed (serving the row without it): ${String(error)}`)
    return undefined
  }
}

/** Projection baseline for a detached history tail without Agent activation. */
function detachedProjectionsFor(
  ctx: Context,
  events: readonly SessionEvent[],
): SessionProjectionsBlock | undefined {
  const registry = ctx.get('sessionProjections')
  if (registry === undefined) return undefined
  return registry.restore({}, events, 0).snapshot
}

/**
 * Best-effort projections for one subagent history page, fail-soft like
 * {@link listProjectionsFor}: a registered unit throwing on a corrupt payload
 * never blocks transcript reading — the page is served without the block.
 * @param ctx - context carrying the logger for the degradation warning.
 * @param childSessionId - the child whose page is being decorated.
 * @param compute - the arm-specific fold (live watermark or detached restore).
 * @returns the projections block, or undefined when the fold failed.
 */
function subagentHistoryProjections(
  ctx: Context,
  childSessionId: SessionId,
  compute: () => SessionProjectionsBlock | undefined,
): SessionProjectionsBlock | undefined {
  try {
    return compute()
  } catch (error) {
    ctx.logger.warn(`subagent.history: projections for "${childSessionId}" failed (serving the page without them): ${String(error)}`)
    return undefined
  }
}

/** Map continuation admission failures without exposing provider details. */
function subagentPromptError(
  request: RpcRequest<{ childSessionId: SessionId }>,
  error: unknown,
  signal: AbortSignal,
): RpcResponse<never> {
  const childSessionId = request.payload.childSessionId
  if (signal.aborted) {
    return err(request, { code: 'cancelled', message: 'subagent prompt was cancelled', details: {} })
  }
  if (error instanceof SubagentError) {
    switch (error.code) {
      case 'NOT_RESUMABLE':
        return err(request, {
          code: 'subagent-not-resumable',
          message: 'subagent cannot be resumed',
          details: { childSessionId },
        })
      case 'UNAUTHORIZED':
        return err(request, {
          code: 'subagent-unauthorized',
          message: 'subagent does not belong to this parent',
          details: { childSessionId },
        })
      case 'DRAINING':
      case 'ACTIVATION_CLOSING':
      case 'CONTINUATION_UNAVAILABLE':
      case 'PERSISTENCE_UNAVAILABLE':
        return err(request, {
          code: 'subagent-delivery-unavailable',
          message: 'subagent follow-up is temporarily unavailable',
          details: { childSessionId },
        })
      default:
        break
    }
  }
  return err(request, { code: 'internal', message: 'subagent prompt failed', details: {} })
}

/** Stable RPC face of the missing projections capability, shared by every catalog read path. */
function projectionsUnavailableError(): RpcError {
  return {
    code: 'internal',
    message: 'subagent catalog is unavailable: this deployment does not mount the sessionProjections registry (load @deepseek-ai/dsh-session-projection)',
    details: {},
  }
}

/** Verify one address and mode against the complete direct-child catalog. */
async function catalogChild(
  ctx: Context,
  address: SubagentAddress,
  signal?: AbortSignal,
): Promise<{
  entry?: Extract<CatalogSubagentListEntry, { kind: 'child' }>
  error?: RpcError
}> {
  const { parentSessionId, childSessionId, mode } = address
  try {
    const entries = await ctx.subagents.listChildren(parentSessionId, signal)
    const entry = entries.find(candidate => candidate.id === childSessionId)
    if (entry === undefined || (entry.kind === 'child' && entry.mode !== mode)) {
      return {
        error: {
          code: 'subagent-not-found',
          message: `session "${childSessionId}" is not a ${mode} direct child of "${parentSessionId}"`,
          details: { parentSessionId, childSessionId },
        },
      }
    }
    if (entry.kind === 'diagnostic') {
      return {
        error: {
          code: 'subagent-catalog-diagnostic',
          message: `subagent "${childSessionId}" is ${entry.reason}`,
          details: { parentSessionId, childSessionId, reason: entry.reason },
        },
      }
    }
    return { entry }
  } catch (error: unknown) {
    if (signal?.aborted || (error instanceof SubagentError && error.code === 'CANCELLED')) {
      return { error: { code: 'cancelled', message: 'subagent catalog read was cancelled', details: {} } }
    }
    if (error instanceof SubagentError && error.code === 'SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE') {
      return { error: projectionsUnavailableError() }
    }
    return { error: { code: 'internal', message: 'subagent catalog read failed', details: {} } }
  }
}

/**
 * The requested preset differs from the one this session already runs.
 *
 * A session's composition is fixed at creation: its history was produced under
 * that preset's tools, so adopting the identity under a different one would
 * replay tool calls the rebuilt agent cannot make. Naming a different preset
 * is therefore a caller error rather than a switch.
 */
/** The roster is absent: this deployment composes no agent presets at all. */
function noRoster(agentPreset: string): RpcError {
  return {
    code: 'agent-preset-not-found',
    message: 'this deployment composes no agent presets',
    details: { agentPreset, available: [] },
  }
}

/** Map one authoring/roster failure onto its wire code. */
function presetError(agentPreset: string, error: unknown): RpcError {
  if (error instanceof UnknownPresetError) {
    return {
      code: 'agent-preset-not-found',
      message: error.message,
      details: { agentPreset: error.presetId, available: [...error.available] },
    }
  }
  if (error instanceof PresetNotWritableError) {
    return { code: 'agent-preset-read-only', message: error.message, details: { agentPreset, reason: error.message } }
  }
  if (error instanceof InvalidPresetIdError || error instanceof PresetExistsError || error instanceof PresetMountError) {
    return { code: 'agent-preset-invalid', message: error.message, details: { agentPreset, reason: error.message } }
  }
  return { code: 'internal', message: `agent preset "${agentPreset}": ${String(error)}`, details: {} }
}

class AgentPresetConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedPreset: string,
    readonly existingPreset: string | undefined,
  ) {
    super(
      existingPreset === undefined
        ? `session "${sessionId}" records no agent preset, so it cannot be adopted under one; `
        + 'a deployment composing no roster records none on any session — '
        : `session "${sessionId}" already runs agent preset ${JSON.stringify(existingPreset)}; `
      + `requested ${JSON.stringify(requestedPreset)}. A session's preset is fixed at creation.`,
    )
  }
}

/** Requested identity already belongs to a session with another project cwd. */
class SessionCwdConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedCwd: string,
    readonly existingCwd: string | undefined,
  ) {
    super(
      `session "${sessionId}" already exists with cwd ${JSON.stringify(existingCwd)}; `
      + `requested ${JSON.stringify(requestedCwd)}`,
    )
  }
}

/** An explicit Host naming operation would duplicate another Workspace title. */
class WorkspaceNameConflictError extends Error {
  constructor(readonly workspaceName: string) {
    super(`workspace name '${workspaceName}' is already in use`)
    this.name = 'WorkspaceNameConflictError'
  }
}

/** Shared workspace-not-found error response of the workspace.* mutation rows. */
function workspaceNotFound<T>(request: RpcRequest<unknown>, workspaceId: string): RpcResponse<T> {
  return err(request, {
    code: 'workspace-not-found',
    message: `workspace "${workspaceId}" not found`,
    details: { workspaceId },
  })
}

/** Map one expected inspection failure to its wire error without exposing Host command output. */
function inspectionError(error: WorkspaceInspectorError, workspaceId: string, path: string): RpcError {
  const inspectedPath = error.path ?? path
  switch (error.code) {
    case 'workspace-path-invalid':
    case 'workspace-entry-not-found':
    case 'workspace-entry-not-readable':
    case 'workspace-entry-type-invalid':
    case 'workspace-file-binary':
    case 'workspace-file-preview-unsupported':
    case 'workspace-file-too-large':
    case 'workspace-search-failed':
    case 'workspace-entry-stalled':
    case 'workspace-root-stalled':
      return {
        code: error.code,
        message: error.message,
        details: { workspaceId, path: inspectedPath },
      }
    case 'workspace-git-not-repository':
      return {
        code: error.code,
        message: error.message,
        details: { workspaceId },
      }
    case 'workspace-git-failed':
      return {
        code: error.code,
        message: error.message,
        details: { workspaceId, operation: error.operation ?? 'unknown' },
      }
  }
}

/** Map expected filesystem/Git inspection failures without exposing Host command output. */
function workspaceInspectionFailure<T>(
  request: RpcRequest<unknown>,
  workspaceId: string,
  path: string,
  error: unknown,
  signal: AbortSignal,
): RpcResponse<T> {
  if (signal.aborted) {
    return err(request, { code: 'cancelled', message: 'workspace inspection was cancelled', details: {} })
  }
  if (!(error instanceof WorkspaceInspectorError)) {
    return err(request, { code: 'internal', message: 'workspace inspection failed', details: {} })
  }
  return err(request, inspectionError(error, workspaceId, path))
}

/**
 * Map one watch-stream failure to its closing stream/error frame. Abort needs
 * no frame — the consumer is gone and the queue drops anything pushed after.
 */
function watchStreamError(error: unknown, workspaceId: string, path: string, signal: AbortSignal): RpcError | undefined {
  if (signal.aborted) return undefined
  if (error instanceof WorkspaceWatchError) {
    return { code: 'workspace-watch-unsupported', message: error.message, details: { workspaceId, path } }
  }
  if (error instanceof WorkspaceInspectorError) {
    return inspectionError(error, workspaceId, path)
  }
  return {
    code: 'internal',
    message: `workspace file watch failed: ${error instanceof Error ? error.message : String(error)}`,
    details: {},
  }
}

/** Wire projection of one workspace entity (the workspace.* value row). */
function workspaceView(workspace: Workspace): WorkspaceView {
  return {
    workspaceId: workspace.id,
    path: workspace.path,
    title: workspace.title,
    sessionIds: [...workspace.sessionIds],
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  }
}

/** Wire projection of the durable record carried by `domain/changed`. */
function changedWorkspaceView(workspaceId: string, value: unknown): WorkspaceView {
  const record: WorkspaceRecord = workspaceRecord.parse(value)
  return {
    workspaceId: workspaceId as WorkspaceId,
    path: record.path,
    title: record.title,
    sessionIds: [...record.sessionIds],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

/**
 * Implement ApiProxy over a composed host context.
 * @param ctx - a context with the Host spine and Workspace registry mounted.
 * @param defaults - host routing and project-directory defaults.
 * @returns the ApiProxy implementation.
 */
export function createApiProxy(ctx: Context, defaults: ApiProxyDefaults): ApiProxy {
  const bootId = HostBootId(randomUUID())
  const sessionExportCompressionLevel = defaults.sessionExportCompressionLevel
    ?? DEFAULT_SESSION_LOG_COMPRESSION_LEVEL
  const pluginExportMaxBytes = defaults.pluginExportMaxBytes ?? DEFAULT_PLUGIN_EXPORT_MAX_BYTES
  const coldBlankProbeMaxBytes = defaults.coldBlankProbeMaxBytes
    ?? DEFAULT_COLD_BLANK_PROBE_MAX_BYTES
  const streamQueueMaxFrames = defaults.streamQueueMaxFrames
    ?? DEFAULT_STREAM_QUEUE_MAX_FRAMES
  const entityStreamSubsMaxPerPage = defaults.entityStreamSubsMaxPerPage
    ?? DEFAULT_ENTITY_STREAM_SUBS_MAX_PER_PAGE
  const fileWatchDebounceMs = defaults.fileWatchDebounceMs
    ?? DEFAULT_FILE_WATCH_DEBOUNCE_MS
  const fileWatchMaxPerWorkspace = defaults.fileWatchMaxPerWorkspace
    ?? DEFAULT_FILE_WATCH_MAX_PER_WORKSPACE
  /** Open workspace file watch subscriptions, keyed by workspace id string. */
  const fileWatchCounts = new Map<string, number>()
  /** The seed model each create/resume declares; re-read so it never goes stale. */
  const agentOptions = (): AgentOptions => {
    const { provider, model } = defaults.defaultModelSelection()
    return { provider, model }
  }
  type WebModelSelectionRef = ModelSelectionRef & { current: ModelSelection }
  const selections = new WeakMap<Agent, WebModelSelectionRef>()
  /** Explicit close operations, also the admission fence for Host mutations. */
  const sessionClosures = new Map<SessionId, Promise<void>>()
  /** Durable delete operations, also the cold-resume/create admission fence. */
  const sessionDeletions = new Map<SessionId, Promise<{ error?: RpcError }>>()
  /** Archive operations fence new interaction while an idle Agent is closing. */
  const sessionArchives = new Map<SessionId, Promise<{ error?: RpcError }>>()
  /** Parent-scoped fork/delete serialization preserves immutable lineage. */
  const sessionLineageChains = new Map<SessionId, Promise<void>>()
  /** Client-chosen identity creation/resume, deduplicated across concurrent retries. */
  const sessionCreations = new Map<SessionId, Promise<Agent>>()
  /** Serializes path ownership and explicit title checks with Workspace mutations. */
  let workspaceCreationChain = Promise.resolve()
  const pendingQuestions = new Map<RpcId, PendingQuestion>()
  const pendingApprovals = new Map<RpcId, PendingApproval>()
  const promptOperations = new Map<string, {
    operationId: string
    kind: 'session.prompt' | 'subagent.prompt'
    sessionId: SessionId
    messageId: MessageId
    acceptedAt: number
  }>()
  const maxPromptOperations = 1024

  function rememberPromptOperation(operation: {
    operationId: string
    kind: 'session.prompt' | 'subagent.prompt'
    sessionId: SessionId
    messageId: MessageId
    acceptedAt: number
  }): void {
    while (promptOperations.size >= maxPromptOperations) {
      const oldest = promptOperations.keys().next().value
      if (oldest === undefined) break
      promptOperations.delete(oldest)
    }
    promptOperations.set(operation.operationId, operation)
  }
  const muxQueues = new Set<FrameQueue<RpcRequest<MuxFrame>>>()
  const addressedMuxAuthorizations = new Map<string, Set<SessionId>>()
  const addressedMuxSubscribers = new Map<FrameQueue<RpcRequest<MuxFrame>>, {
    readonly principalKey: string | undefined
    readonly subscribe: (session: Session) => void
  }>()
  const hostQueues = new Set<FrameQueue<RpcRequest<HostFrame>>>()

  // --- Page presence routing ----------------------------------------------
  // A browser page binds each of its mux streams with a stable `page` token
  // and declares the sessions it has open through `events.adopt`. Per session
  // the most recent declarer owns the notifications: occurrences detected
  // once centrally are pushed as `session/notify` frames to that page's live
  // streams only (each stream's own session-visibility fence still applies),
  // and a session no adopting page still serves is not delivered at all.
  interface PageMuxFace {
    readonly queue: FrameQueue<RpcRequest<MuxFrame>>
    readonly visible: (sessionId: SessionId) => boolean
  }
  const pageStreams = new Map<string, Set<PageMuxFace>>()
  const pageAdoptions = new Map<string, Set<SessionId>>()
  const sessionAdopters = new Map<SessionId, string[]>()

  /** Drop one page's adoption of a session (whole-set replacement or stream teardown). */
  function unadoptPage(page: string, sessionId: SessionId): void {
    const adopters = sessionAdopters.get(sessionId)
    if (adopters === undefined) return
    const index = adopters.lastIndexOf(page)
    if (index >= 0) adopters.splice(index, 1)
    if (adopters.length === 0) sessionAdopters.delete(sessionId)
  }

  /** Unbind one closed mux stream; the page's last stream takes its adoptions with it. */
  function releasePageStream(page: string, face: PageMuxFace): void {
    const faces = pageStreams.get(page)
    if (faces === undefined) return
    faces.delete(face)
    if (faces.size !== 0) return
    pageStreams.delete(page)
    const adopted = pageAdoptions.get(page)
    if (adopted === undefined) return
    pageAdoptions.delete(page)
    for (const sessionId of adopted) unadoptPage(page, sessionId)
  }

  // --- Entity-stream downlink routing --------------------------------------
  // The four per-entity stream families (terminal follow, terminal hold,
  // browser follow, workspace file watch) multiplex onto one page-scoped
  // downlink as addressable substreams, so a browser page holds a constant
  // number of long-lived connections no matter how many entities it watches —
  // the HTTP/1.1 per-origin pool is finite and shared across tabs.
  interface EntityStreamFace {
    readonly queue: FrameQueue<RpcRequest<StreamsFrame>>
  }
  const entityStreamFaces = new Map<string, Set<EntityStreamFace>>()
  interface EntitySubEntry {
    readonly sub: string
    readonly page: string
    readonly controller: AbortController
    readonly deliver: (payload: StreamsFrame) => void
  }
  const entitySubs = new Map<string, EntitySubEntry>()

  /** Count the page's open substreams — the `entityStreamSubsMaxPerPage` fence. */
  function entitySubsOfPage(page: string): number {
    let open = 0
    for (const entry of entitySubs.values()) if (entry.page === page) open += 1
    return open
  }

  /**
   * Unbind one closed downlink; the page's last live downlink aborts every
   * substream it still holds, which is the substream form of stream-abort
   * detach (terminal/browser attachments detach, holds release, watchers close).
   */
  function releaseEntityStreamFace(page: string, face: EntityStreamFace): void {
    const faces = entityStreamFaces.get(page)
    if (faces === undefined) return
    faces.delete(face)
    if (faces.size !== 0) return
    entityStreamFaces.delete(page)
    for (const [sub, entry] of entitySubs) {
      if (entry.page !== page) continue
      entitySubs.delete(sub)
      entry.controller.abort()
    }
  }

  /** Route one detected occurrence to the owning page's live streams. */
  function deliverNotify(occurrence: NotifyOccurrence): void {
    const owner = sessionAdopters.get(occurrence.sessionId)?.at(-1)
    if (owner === undefined) return
    const faces = pageStreams.get(owner)
    if (faces === undefined) return
    const payload: MuxFrame = {
      type: 'session/notify',
      sessionId: occurrence.sessionId,
      kind: occurrence.kind,
      sourceKey: occurrence.sourceKey,
      ...occurrence.questions === undefined ? {} : { questions: occurrence.questions },
    }
    const envelope = frame(payload)
    for (const face of faces) {
      if (face.visible(occurrence.sessionId)) face.queue.push(envelope)
    }
  }

  const notifyDetector = new NotifyDetector(deliverNotify)
  let settingsExposureRevision = 0

  const principalKey = (request: RpcRequest<unknown>): string | undefined => request.principal === undefined
    ? undefined
    : JSON.stringify(authenticationPrincipalIdentity(request.principal))

  /** Collapse Host-owned configuration topology signals into one remote contract. */
  const announceSettingsExposure = (): void => {
    settingsExposureRevision += 1
    const revision = settingsExposureRevision
    for (const listener of ctx.events.dispatch('emit', ['settings/exposure-changed', revision]) as Array<(value: number) => unknown>) {
      try {
        const returned = listener(revision)
        if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(returned as PromiseLike<unknown>).catch((error: unknown) => {
            ctx.logger.warn('api-proxy: settings exposure listener rejected', error)
          })
        }
      } catch (error) {
        ctx.logger.warn('api-proxy: settings exposure listener threw', error)
      }
    }
  }
  ctx.on('settings/description-changed', announceSettingsExposure)
  ctx.on('capabilities/change', announceSettingsExposure)
  ctx.on('llm/adapters-updated', announceSettingsExposure)

  /** Read one operation without exposing the underlying job or session record. */
  async function operationGet(request: RpcRequest<{ operationId: string; sessionId?: SessionId }>): Promise<RpcResponse<OperationView>> {
    const prompt = promptOperations.get(request.payload.operationId)
    if (prompt !== undefined) {
      if (request.payload.sessionId !== undefined && request.payload.sessionId !== prompt.sessionId) {
        return err(request, {
          code: 'operation-not-found',
          message: `operation "${request.payload.operationId}" was not found`,
          details: { operationId: request.payload.operationId },
        })
      }
      try {
        const status = await workStatusFor(prompt.sessionId, prompt.messageId)
        return ok(request, {
          operationId: prompt.operationId,
          kind: prompt.kind,
          status: operationStatusOf(status),
          acceptedAt: prompt.acceptedAt,
          sessionId: prompt.sessionId,
          messageId: prompt.messageId,
        })
      } catch {
        return err(request, {
          code: 'operation-not-found',
          message: `operation "${request.payload.operationId}" is no longer available`,
          details: { operationId: request.payload.operationId },
        })
      }
    }

    if (!request.payload.operationId.startsWith('job:')) {
      return err(request, {
        code: 'operation-not-found',
        message: `operation "${request.payload.operationId}" was not found`,
        details: { operationId: request.payload.operationId },
      })
    }
    const jobs = ctx.get('jobs')
    if (jobs === undefined) {
      return err(request, {
        code: 'operation-not-found',
        message: `operation "${request.payload.operationId}" was not found`,
        details: { operationId: request.payload.operationId },
      })
    }
    const caller = request.payload.sessionId === undefined ? undefined : ctx.agents.get(request.payload.sessionId)
    try {
      const jobId = JobId(request.payload.operationId.slice('job:'.length))
      const job = jobs.get(jobId, caller)
      const status: OperationStatus = job.status === 'running' || job.status === 'stopping'
        ? 'running'
        : job.status === 'completed'
          ? 'succeeded'
          : job.status === 'killed'
            ? 'cancelled'
            : 'failed'
      return ok(request, {
        operationId: request.payload.operationId,
        kind: 'job',
        status,
        acceptedAt: job.startedAt,
        ...job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt },
        ...job.ownerSession === undefined ? {} : { sessionId: job.ownerSession },
        jobId: job.id,
      })
    } catch {
      return err(request, {
        code: 'operation-not-found',
        message: `operation "${request.payload.operationId}" was not found`,
        details: { operationId: request.payload.operationId },
      })
    }
  }

  function serializeSessionLineage<T>(parentId: SessionId, operation: () => Promise<T>): Promise<T> {
    const result = (sessionLineageChains.get(parentId) ?? Promise.resolve()).then(operation)
    const tail = result.then(() => undefined, () => undefined)
    sessionLineageChains.set(parentId, tail)
    void tail.finally(() => {
      if (sessionLineageChains.get(parentId) === tail) sessionLineageChains.delete(parentId)
    })
    return result
  }

  /**
   * Resolve the selection one session is pointed at, without owning an Agent.
   *
   * A live Agent answers from {@link selectionFor}, which is the only place an
   * in-process pick exists: that tier is per-Agent, so a session with no Agent
   * cannot have one. Otherwise persistence observes the latest logged request
   * header without joining the per-session mutation chain. Reading the
   * selection neither resumes the session nor queues behind an unrelated
   * history page; the subagent fence still applies, because it decides whether
   * the identity is servable at all.
   * @param sessionId - the session whose selection is being read.
   * @returns the selection in force: a live pick, the recorded header, else the host default.
   * @throws {@link SessionNotFound} when no project-backed session has that identity.
   * @throws {@link SubagentSessionOwnership} when subagent routing owns it.
   */
  async function modelSelectionFor(sessionId: SessionId): Promise<ModelSelection> {
    const resident = residentModelSelectionFor(sessionId)
    if (resident !== undefined) return resident
    const header = await detachedHeaderFor(sessionId)
    const published = residentModelSelectionFor(sessionId)
    if (published !== undefined) return published
    if (hasSubagentOwner({ header }, undefined)) throw new SubagentSessionOwnership(sessionId)
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('session persistence is not configured (load a dsh-session-persistence backend)')
    }
    const logged = await persistence.readRequestHeader(sessionId)
    const raced = residentModelSelectionFor(sessionId)
    return raced ?? recordedSelection(logged?.config)
  }

  /** Return an attached selection, or `undefined` when the identity remains cold. */
  function residentModelSelectionFor(sessionId: SessionId): ModelSelection | undefined {
    const live = ctx.agents.get(sessionId)
    if (live !== undefined) {
      if (hasSubagentOwner(live.session, live)) throw new SubagentSessionOwnership(sessionId)
      return selectionFor(live).current
    }
    const attached = ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      if (hasSubagentOwner(attached, undefined)) throw new SubagentSessionOwnership(sessionId)
      return recordedSelection(attached.requestHeader()?.config)
    }
    return undefined
  }

  /** Project a logged call config onto the wire selection, else the host default. */
  function recordedSelection(logged: LlmCallConfig | undefined): ModelSelection {
    if (logged === undefined) return defaults.defaultModelSelection()
    return {
      provider: logged.provider,
      model: logged.model,
      ...logged.reasoningEffort === undefined ? {} : { reasoningEffort: logged.reasoningEffort },
    }
  }

  /** Project a durable policy snapshot into the small descriptor used by clients. */
  function profileDescriptor(snapshot: ModelProfileSnapshot): ModelProfileDescriptor {
    return {
      id: snapshot.id,
      name: snapshot.name,
      ...snapshot.description === undefined ? {} : { description: snapshot.description },
      unrestricted: snapshot.unrestricted,
      ...snapshot.defaultTarget === undefined ? {} : { defaultTarget: snapshot.defaultTarget },
    }
  }

  /** Read the policy state without resuming a cold Session. */
  async function modelPolicyStateFor(sessionId: SessionId): Promise<{
    profile: ModelProfileDescriptor
    profiles: readonly ModelProfileDescriptor[]
    target?: ModelTarget
    routes: ModelRouteDescriptor[]
    snapshot?: ModelProfileSnapshot
  }> {
    const policy = ctx.get('modelPolicy')
    if (policy === undefined) {
      return {
        profile: {
          id: UNRESTRICTED_MODEL_PROFILE_ID,
          name: 'Unrestricted',
          description: 'All registered concrete models and routes are allowed.',
          unrestricted: true,
        },
        profiles: [],
        routes: [],
      }
    }
    const attached = ctx.sessions.get(sessionId)
    const events = attached?.events ?? (ctx.agents.get(sessionId)?.session.events)
    const sourceEvents = events ?? (await readSessionState(sessionId)).events
    const snapshot = effectiveModelProfile(sourceEvents)
      ?? policy.snapshotFor(UNRESTRICTED_MODEL_PROFILE_ID)
    const profile = profileDescriptor(snapshot)
    const target = effectiveModelTarget(sourceEvents)
    const routes = policy.listRoutes().filter(route => snapshot.unrestricted || snapshot.routes.includes(route.id))
    return {
      profile,
      profiles: policy.listProfiles(),
      ...target === undefined ? {} : { target },
      routes,
      snapshot,
    }
  }

  /** Keep the advisory model catalog within a restricted Session Profile. */
  function catalogForProfile(groups: ModelProviderGroup[], snapshot: ModelProfileSnapshot | undefined): ModelProviderGroup[] {
    if (snapshot === undefined || snapshot.unrestricted) return groups
    const allowed = [...snapshot.models, ...Object.values(snapshot.routeSnapshots).flatMap(route => route.targets)]
    return groups.map(group => ({
      ...group,
      models: group.models.filter(model => allowed.some(selection =>
        selection.provider === group.id
        && selection.model === model.id
         && (selection.reasoningEffort === undefined
           || model.reasoning?.efforts.some(effort => effort.id === selection.reasoningEffort) === true),
      )),
    })).filter(group => group.models.length > 0)
  }

  /** Resolve the concrete selection represented by a policy target in a cold view. */
  function concreteTargetForView(
    target: ModelTarget | undefined,
    routes: readonly ModelRouteDescriptor[],
  ): ModelSelection | undefined {
    if (target === undefined) return undefined
    const selected = target.kind === 'model' ? target.selection : routes.find(route => route.id === target.route)?.targets[0]
    if (selected === undefined) return undefined
    return {
      provider: selected.provider,
      model: selected.model,
      ...selected.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(selected.reasoningEffort) },
    }
  }

  /**
   * Install or return the session-local model selection that prompt assembly snapshots.
   *
   * Precedence, resolved on every read rather than seeded once: a selection
   * made in this process, else the session's own latest logged request/header,
   * else the live Agent default. Re-reading keeps the two tiers exact in both
   * directions: a session with a recorded request derives its selection from
   * its log, while a blank session reads any default saved after it was
   * created. There is no create-time per-session override tier on this wire.
   */
  function selectionFor(agent: Agent): WebModelSelectionRef {
    const installed = selections.get(agent)
    if (installed !== undefined) return installed
    let picked: ModelSelection | undefined
    const selection: WebModelSelectionRef = {
      get current(): ModelSelection {
        if (picked !== undefined) return picked
        const policy = ctx.get('modelPolicy')
        const target = effectiveModelTarget(agent.session.events)
        const concrete = target === undefined || policy === undefined
          ? undefined
          : policy.concreteTarget(agent.session, target)
        if (concrete !== undefined) {
          return {
            provider: concrete.provider,
            model: concrete.model,
            ...concrete.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(concrete.reasoningEffort) },
          }
        }
        // Incrementally folded by the session, so a per-step read costs
        // O(new events) rather than a rescan.
        return recordedSelection(agent.session.requestHeader()?.config)
      },
      set current(next: ModelSelection) {
        picked = next
      },
      assembled: undefined,
    }
    installModelSelection(agent.ctx, selection)
    selections.set(agent, selection)
    return selection
  }

  /** Pre-publication setup used by both fresh and resumed Web agents. */
  function installSelection(agentCtx: Context): void {
    const agent = agentCtx.agent
    if (agent === undefined) throw new Error('api-proxy: agent setup has no scoped agent')
    selectionFor(agent)
  }

  /**
   * Reject an attempt to run an existing session under a different preset.
   *
   * A caller that names no preset always adopts the session as it is, so the
   * common paths — reconnecting, resuming, retrying a create — are unaffected.
   * @param sessionId - the identity being adopted.
   * @param requested - the preset the request named, if any.
   * @param existing - the preset the session RUNS, if any; both callers resolve
   * it from the log, which differs from the creation header once a blank
   * session has switched.
   * @throws when both are present and differ.
   */
  function assertPresetUnchanged(
    sessionId: SessionId,
    requested: string | undefined,
    existing: string | undefined,
  ): void {
    if (requested === undefined || requested === existing) return
    throw new AgentPresetConflict(sessionId, requested, existing)
  }

  /**
   * Resolve the preset an agent will be composed from, and the setup that
   * installs it.
   *
   * The id is resolved BEFORE the session exists because the session boundary
   * snapshots `meta` before asynchronous setup begins — a preset discovered
   * during setup could never reach the header. Mounting still happens in
   * setup, where a failure rolls the whole creation back rather than leaving a
   * published session whose capabilities are half-installed.
   *
   * A deployment with no preset roster composes nothing and every session
   * shares the host composition, which is the behavior before presets existed.
   * @param presetId - the requested preset, or `undefined` for the default.
   * @returns the id to record on the header (absent without a roster) and the setup callback.
   * @throws when the roster supplies no such preset.
   */
  async function composeAgent(
    presetId: string | undefined,
    applyProfilePermission = false,
    modelProfileId?: string,
    choices: AgentPresetChoices = {},
  ): Promise<{
    agentProfile?: string
    setup: (agentCtx: Context) => Promise<void>
  }> {
    const presets = ctx.get('agentPresets')
    if (presets === undefined) {
      return {
        setup: (agentCtx: Context) => {
          installSelection(agentCtx)
          const agent = agentCtx.agent
          if (agent !== undefined) ctx.get('modelPolicy')?.initialize(agent.session, modelProfileId)
          return Promise.resolve()
        },
      }
    }
    const profile = await presets.resolve(presetId)
    const resolvedId = profile.id
    return {
      agentProfile: resolvedId,
      setup: async (agentCtx: Context) => {
        installSelection(agentCtx)
        const policyAgent = agentCtx.agent
        if (policyAgent !== undefined) ctx.get('modelPolicy')?.initialize(policyAgent.session, modelProfileId)
        await presets.mount(agentCtx, resolvedId)
        // The picks reach the rows that declared the choices while the agent is
        // still unpublished: one that cannot be recorded rolls the creation back.
        if (Object.keys(choices).length > 0) await presets.applyChoices(agentCtx, choices)
        if (applyProfilePermission && profile.permissionPreset !== undefined) {
          const permissions = ctx.get('permissionPresets')
          if (permissions === undefined) {
            throw new Error(`agent profile "${resolvedId}" requires permission preset "${profile.permissionPreset}", but permission presets are not composed`)
          }
          const agent = agentCtx.agent
          if (agent === undefined) throw new Error('api-proxy: agent setup has no scoped agent')
          permissions.set(agent.session, profile.permissionPreset)
        }
        if (applyProfilePermission && profile.supervisionMode !== undefined) {
          const supervision = ctx.get('supervision')
          if (supervision === undefined) {
            throw new Error(`agent profile "${resolvedId}" requires supervision mode "${profile.supervisionMode}", but supervision is not composed`)
          }
          const agent = agentCtx.agent
          if (agent === undefined) throw new Error('api-proxy: agent setup has no scoped agent')
          setSupervisionMode(agent.session, profile.supervisionMode)
        }
      },
    }
  }

  const hasSubagentOwner = (
    session: Pick<Session, 'header'>,
    agent: Agent | undefined,
  ): boolean => hasApiRemoteSubagentOwner(ctx, session, agent)
  const subagentOwnershipError = (sessionId: SessionId): RpcError =>
    apiRemoteSubagentOwnershipError(sessionId)
  const inspectServable = (
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<{ meta: SessionHeader; events: SessionEvent[] }> =>
    inspectApiRemoteSession(ctx, sessionId, signal)
  const detachedHeaderFor = async (sessionId: SessionId, signal?: AbortSignal): Promise<SessionHeader> => {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('session persistence is not configured (load a dsh-session-persistence backend)')
    }
    const header = (await persistence.list(signal)).find(candidate => candidate.id === sessionId)
    if (header === undefined || header.cwd === undefined) {
      throw new SessionNotFound(`session "${sessionId}" not found`)
    }
    return header
  }
  // Cold resume composes the preset the session recorded, for the same reason
  // `session.create` does: its history was produced under that composition.
  // Every operation that needs a running Agent arrives here, so leaving it out
  // meant a session resumed after a restart ran on host tools and the
  // deployment persona. The recorded profile is an immutable header field,
  // and the resume that follows loads the log itself, so this resolves from
  // the header alone rather than reading every event a second time.
  const agentFor = createApiRemoteAgentResolver(ctx, {
    agentOptions,
    setup: async ({ meta }) => (await composeAgent(resolveSessionProfile({ header: meta }))).setup,
  })

  /** Return the close/delete admission failure currently owning one id. */
  function sessionUnavailable(sessionId: SessionId): { error: RpcError } | undefined {
    const operation = sessionClosures.has(sessionId)
      ? 'closing'
      : sessionDeletions.has(sessionId) ? 'being deleted'
        : sessionArchives.has(sessionId) ? 'being archived' : undefined
    if (operation === undefined) return undefined
    return {
      error: {
        code: 'agent-busy',
        message: `session "${sessionId}" is ${operation}`,
        details: {
          reason: operation === 'closing'
            ? 'SESSION_CLOSING'
            : operation === 'being deleted' ? 'SESSION_DELETING' : 'SESSION_ARCHIVING',
        },
      },
    }
  }

  /** Refuse model-facing mutations after the archive commit point. */
  function archivedSessionUnavailable(sessionId: SessionId): { error: RpcError } | undefined {
    const workspaceRegistry = ctx.get('workspaceRegistry')
    if (workspaceRegistry === undefined || !workspaceRegistry.archivedSessionIds.includes(sessionId)) return undefined
    return {
      error: {
        code: 'agent-busy',
        message: `session "${sessionId}" is archived and read-only`,
        details: { reason: 'SESSION_ARCHIVED' },
      },
    }
  }

  /** Resolve a live ordinary mutation target while close/delete owns its id. */
  async function activeAgentFor(sessionId: SessionId) {
    const unavailable = sessionUnavailable(sessionId)
    if (unavailable !== undefined) return unavailable
    const archived = archivedSessionUnavailable(sessionId)
    if (archived !== undefined) return archived
    const found = await agentFor(sessionId)
    return sessionUnavailable(sessionId) ?? archivedSessionUnavailable(sessionId) ?? found
  }

  /** Send one transient frame to every connected mux consumer. */
  function broadcast(payload: MuxFrame): void {
    if ('sessionId' in payload && !ordinarySessionId(payload.sessionId)) return
    const envelope = frame(payload)
    for (const queue of muxQueues) queue.push(envelope)
  }

  /** Resolve ordinary-session visibility conservatively at every transient boundary. */
  function ordinarySessionId(sessionId: SessionId): boolean {
    const session = ctx.sessions.get(sessionId)
    return session !== undefined && session.header.origin === undefined
  }

  function broadcastHost(payload: HostFrame): void {
    const envelope = frame(payload)
    for (const queue of hostQueues) queue.push(envelope)
  }

  // Projection change feed → session/projection push frames. The carrier
  // mints the wire frame (the Service Definition package holds no wire vocabulary); the
  // child activates only when a projection registry is composed, and the
  // subscription unwinds with this gateway's fiber.
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.onChanged((session, key, value, seq) => {
      broadcast({ type: 'session/projection', sessionId: session.id, key, value, seq })
    })
  })

  // Central notification detection: one fold over the live sources (never the
  // per-stream mux replay), routed by page presence at the delivery sink.
  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    notifyDetector.sessionEvent(session.id, event)
  })
  ctx.on('session/disposed', (session: Session) => {
    notifyDetector.sessionDisposed(session.id)
  })
  ctx.on('agent/error', ({ agent }: { agent: Agent; error: unknown }) => {
    notifyDetector.agentError(agent.id)
  })
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.onChanged((session, key, value) => {
      if (key === 'goal') notifyDetector.goalProjection(session.id, value)
    })
  })
  ctx.inject(['jobs'], (jobsCtx) => {
    ctx.effect(() => jobsCtx.jobs.onJobsChanged((owner) => {
      if (owner !== undefined) {
        notifyDetector.jobsSnapshot(owner.id, jobViews(jobsCtx.jobs.list(owner)))
        return
      }
      for (const session of ctx.sessions.list()) {
        notifyDetector.jobsSnapshot(session.id, jobViews(jobsCtx.jobs.list(ctx.agents.get(session.id))))
      }
    }))
  })

  // The cache supplies recency and a monotonic non-blank hint. A cached
  // `blank: true` remains only a prefix fact and is verified on the cold path.
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.register<'sessionListMetadata', SessionListMetadata>({
      key: 'sessionListMetadata',
      schema: sessionListMetadataProjectionSchema,
      init: () => ({ blank: true, lastPromptAt: null }),
      apply: applySessionListMetadata,
      view: state => state,
      // 2: an `import/record` marker ends the blank phase.
      stateVersion: 2,
    })
  })

  // The list metadata of a completed turn rides the boundary the session
  // captures while that turn's end is published, so a later windowed resume
  // lists the session from that state instead of folding its stored prefix.
  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.type === 'turn/end') session.setCheckpointState(LIST_METADATA_CHECKPOINT, sessionListMetadataOf(session))
  })

  // The imageLimits projection unit: the attachments config this proxy
  // enforces at prompt admission, constant per host boot. `apply` keeps the
  // same state reference for every event, so no change frames are ever
  // pushed — baselines alone carry the value — and clients pre-check intake
  // and label upload affordances from it. Registered here, not in the
  // attachment Service Definition: dsh-llm depends on dsh-attachment, so the
  // seam package cannot reference the projection registry without a cycle,
  // and the per-message rules the value describes are this proxy's own
  // admission checks. The child activates only while both seams are composed.
  // `view` reading the live service instead of the (null) state is sanctioned
  // exactly for boot-constant units: the value cannot change within a process
  // lifetime, so the fold stays observationally pure, and a stale persisted
  // cache row re-viewing to the current config is the correct outcome.
  ctx.inject(['sessionProjections', 'attachments'], (projectionCtx) => {
    projectionCtx.sessionProjections.register<'imageLimits', null>({
      key: 'imageLimits',
      schema: imageLimitsProjectionSchema,
      init: () => null,
      apply: state => state,
      view: () => projectionCtx.attachments.imageLimits,
      stateVersion: 1,
    })
  })

  /** Project both durable inbox lists, optionally including the splice currently being emitted. */
  const queueItems = (
    agent: Agent,
    splice?: SessionEventMap['agent/inbox/spliced'],
  ): QueuedInboxItem[] => {
    const project = (target: 'next-turn' | 'next-step'): readonly UserMessage[] => {
      const messages = target === 'next-turn' ? agent.inbox.nextTurn : agent.inbox.nextStep
      return splice?.target === target
        ? messages.toSpliced(splice.start, splice.removedCount ?? 0, ...splice.inserted)
        : messages
    }
    return [
      ...project('next-turn').map(message => ({ id: message.id, placement: 'queued' as const, message })),
      ...project('next-step').map(message => ({
        id: message.id,
        // Only user-origin messages are steering; injected context (approval
        // notices, task completion, attached snapshots) is not a user action
        // and must not render as a pending steering bubble.
        placement: message.source.kind === 'user' ? 'steering' as const : 'context' as const,
        message,
      })),
    ]
  }

  /** Answerable process-local requests for one Session, preserving their response rpcIds. */
  const pendingInteractions = (sessionId: SessionId): SessionPendingInteraction[] => [
    ...[...pendingQuestions.values()]
      .filter(pending => pending.sessionId === sessionId)
      .map(questionRequestedFrame),
    ...[...pendingApprovals.values()]
      .filter(pending => pending.sessionId === sessionId)
      .map(requestedFrame),
  ]

  /** Close a legacy archived Agent once its current work reaches quiescence. */
  async function closeArchivedAgentIfIdle(agent: Agent): Promise<void> {
    const sessionId = agent.id
    const workspaceRegistry = ctx.get('workspaceRegistry')
    if (workspaceRegistry === undefined || !workspaceRegistry.archivedSessionIds.includes(sessionId)
      || sessionClosures.has(sessionId) || sessionDeletions.has(sessionId)
      || agent.status !== 'idle' || queueItems(agent).length > 0
      || pendingInteractions(sessionId).length > 0) return
    const closing = (async () => {
      await ctx.get('subagents')?.drainContinuableDescendants([agent])
      const result = await ctx.agents.closeIfIdle(sessionId)
      if (result === 'closed') {
        ctx.sessions.emitClosed({
          sessionId,
          ...(agent.session.header.parentSession === undefined ? {} : { parentSessionId: agent.session.header.parentSession }),
        })
      }
    })()
    sessionClosures.set(sessionId, closing)
    void closing.finally(() => {
      if (sessionClosures.get(sessionId) === closing) sessionClosures.delete(sessionId)
    }).catch((error: unknown) => {
      ctx.logger.warn(`api-proxy: failed to close archived session "${sessionId}": ${String(error)}`)
    })
    await closing
  }

  async function closeArchivedAgents(): Promise<void> {
    const workspaceRegistry = ctx.get('workspaceRegistry')
    if (workspaceRegistry === undefined) return
    await Promise.all(workspaceRegistry.archivedSessionIds.flatMap((sessionId) => {
      const agent = ctx.agents.get(sessionId)
      if (agent === undefined) return []
      return [closeArchivedAgentIfIdle(agent).catch((error: unknown) => {
        ctx.logger.warn(`api-proxy: legacy archived session "${sessionId}" could not be closed: ${String(error)}`)
      })]
    }))
  }

  ctx.on('agent/status', ({ agent, status }: { agent: Agent; status: AgentStatus }) => {
    if (status === 'idle' && ctx.get('workspaceRegistry')?.archivedSessionIds.includes(agent.id)) {
      void closeArchivedAgentIfIdle(agent).catch((error: unknown) => {
        ctx.logger.warn(`api-proxy: archived session "${agent.id}" remained attached: ${String(error)}`)
      })
    }
  })

  // Archive admission, `turn` family: the running turn, queued prompts, and
  // pending approvals are the API proxy's activity, and the stop cancels the
  // turn through the same path the user's own stop action uses.
  ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    const rest = await next()
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return rest
    if (agent.status !== 'running' && queueItems(agent).length === 0
      && pendingInteractions(sessionId).length === 0) return rest
    return [{ kind: 'turn' as const }, ...rest]
  })

  ctx.on('workspace/session-stop', ({ sessionId }) => {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined || agent.status !== 'running') return
    try {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
    } catch (error: unknown) {
      ctx.logger.warn(`api-proxy: cancelling the turn of archived session "${sessionId}" failed: ${String(error)}`)
    }
  })

  // The archived-session admission gate: an archived session, or a subagent
  // descendant of one, never runs a model step until it is restored. A late
  // waking delivery a stop induces — a cancelled child's settlement, a queued
  // follow-up — proposes a step the gate rejects, which the loop ends
  // without a request; unarchiving lifts the gate for the whole lineage.
  ctx.on('agent/pre-step', ({ agent }, next) =>
    underArchivedSession(ctx, agent)
      ? Promise.resolve({ kind: 'reject' as const })
      : next())

  /** Sample live fields synchronously so the returned values share one JavaScript turn. */
  const attachedStatus = (session: Session): SessionStatusSnapshot => {
    const agent = ctx.agents.get(session.id)
    const exactAgent = agent?.session === session ? agent : undefined
    const jobs = ctx.get('jobs')
    return {
      sessionId: session.id,
      bootId,
      attached: true,
      running: exactAgent?.status === 'running',
      closing: sessionClosures.has(session.id),
      lastSeq: session.seq - 1,
      queue: exactAgent === undefined ? [] : queueItems(exactAgent),
      jobs: exactAgent === undefined || jobs === undefined ? [] : jobViews(jobs.list(exactAgent)),
      interactions: pendingInteractions(session.id),
    }
  }

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'agent/inbox/spliced') return
    const agent = ctx.agents.get(session.id)
    if (agent?.session !== session) return
    broadcast({ type: 'session/queue', sessionId: session.id, items: queueItems(agent, event.data) })
  })

  /** Remove a wait before settling it: synchronous deletion makes the first claimant win. */
  function claimQuestion(pending: PendingQuestion, outcome: 'answered' | 'cancelled'): void {
    pendingQuestions.delete(pending.rpcId)
    if (pending.signal !== undefined && pending.onAbort !== undefined) {
      pending.signal.removeEventListener('abort', pending.onAbort)
    }
    broadcast({
      type: 'question/resolved', sessionId: pending.sessionId,
      questionRpcId: pending.rpcId, outcome,
    })
    notifyDetector.pendingResolved('question', String(pending.rpcId))
  }

  const disposeProvider = ctx.userQuestions.registerProvider({
    ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
      const sessionId = request.agent?.id
      if (sessionId === undefined) {
        return Promise.reject(new UserQuestionError(
          'web user interaction requires an agent-owned session', 'ASK_MISSING_AGENT'))
      }
      return new Promise<AskUserQuestionAnswer>((resolve, reject) => {
        const rpcId = RpcId(randomUUID())
        const pending: PendingQuestion = {
          rpcId, sessionId, questions: request.questions, resolve, reject,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        }
        const onAbort = (): void => {
          claimQuestion(pending, 'cancelled')
          reject(new UserQuestionError(
            'ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
        }
        pending.onAbort = onAbort
        pendingQuestions.set(rpcId, pending)
        request.signal?.addEventListener('abort', onAbort, { once: true })
        if (ordinarySessionId(pending.sessionId)) {
          const envelope = questionRequestedFrame(pending)
          for (const queue of muxQueues) queue.push(envelope)
        }
        notifyDetector.questionRequested(pending.sessionId, String(pending.rpcId), request.questions)
      })
    },
  })
  ctx.effect(() => () => {
    disposeProvider()
    for (const pending of [...pendingQuestions.values()]) {
      claimQuestion(pending, 'cancelled')
      pending.reject(new UserQuestionError(
        'web user-questions provider was disposed', 'ASK_ABORTED'))
    }
  }, 'api-proxy: user-questions provider')

  // --- Approval pending registry ------------------------------------------
  // The proxy is the approval channel for every agent this host owns: an ask
  // through `ctx.approval` becomes an answerable server-request on the mux
  // stream (stable rpcId), settled by POST /api/respond. The entry survives
  // client disconnects — mux-open replays still-pending requested frames with
  // the same rpcId (the refresh-recovery baseline) — and withdraws on the
  // ask's own abort signal (turn cancel), pushing `cancelled` to subscribers.
  if (ctx.get('approval') !== undefined) {
    // Teardown parity with the question provider above: a gateway disposed
    // while approvals are pending settles every entry as 'cancelled' (the
    // service's fail-closed vocabulary), so no ask promise dangles past the
    // proxy's lifetime and subscribers see the withdrawal.
    ctx.effect(() => () => {
      for (const pending of [...pendingApprovals.values()]) pending.resolve('cancelled')
    }, 'api-proxy: approval registry teardown')
    ctx.on('approval/request', (req, next) => {
      // Dispatch rides a microtask behind the service's own signal check: an
      // abort landing in that window would register the abort listener AFTER
      // the signal fired — never invoked, entry pending forever, zombie frame
      // on every mux replay. Settle synchronously instead of publishing.
      if (req.signal?.aborted === true) return Promise.resolve<ApprovalDecision>('cancelled')
      // The audit pair `approval/asked` is already appended by the service
      // before dispatch, but dispatch rides a microtask: parallel tool calls
      // can append several asked events before any answerer runs. THIS
      // request's event is therefore the newest asked event that is still
      // undecided, unclaimed by another pending entry, and — when the ask
      // names a call — carries the same callId. Only the audit pair is
      // visited, newest first, so a resumed session's stored prefix stays unread.
      const session = req.agent.session
      const auditBefore = (beforeSeq?: number): ApprovalAudit | undefined =>
        session.latestEvent(['approval/asked', 'approval/decided'], beforeSeq) as ApprovalAudit | undefined
      const claimed = new Set<ApprovalRequestId>()
      for (const entry of pendingApprovals.values()) claimed.add(entry.approvalId)
      const decided = new Set<ApprovalRequestId>()
      let approvalId: ApprovalRequestId | undefined
      for (let audit = auditBefore(); audit !== undefined; audit = auditBefore(audit.seq)) {
        if (audit.type === 'approval/decided') {
          decided.add(audit.data.id)
          continue
        }
        if (decided.has(audit.data.id) || claimed.has(audit.data.id)) continue
        // Symmetric pairing: a callId-bearing ask only takes its own call's
        // record, and a callId-less ask only takes a callId-less record —
        // so neither shape can steal the other's audit id under parallel
        // asks. (Today every producer — the tool executor — passes callId;
        // the callId-less arm guards any future non-tool asker.)
        if ((req.callId ?? null) !== (audit.data.callId ?? null)) continue
        approvalId = audit.data.id
        break
      }
      // No asked event means the request bypassed the service's audit path —
      // not this channel's question; delegate to the fail-closed default.
      if (approvalId === undefined) return next()
      const id = approvalId
      return new Promise<ApprovalDecision>((resolve) => {
        const settle = (decision: ApprovalDecision): void => {
          /* v8 ignore next 3 -- defensive double-settle guard: respond() routes
             through the pending table (a settled id is not-pending before it can
             re-settle) and the first settle removes the abort listener, so no
             reachable path settles twice; kept against future settle callers. */
          if (!pendingApprovals.delete(pending.rpcId)) return
          req.signal?.removeEventListener('abort', onAbort)
          // Subscribers learn that the action may run; which of the requester's
          // options the person picked is the requester's business, not a UI state.
          broadcast({ type: 'approval/resolved', sessionId: pending.sessionId, approvalId: id, outcome: typeof decision === 'string' ? decision : decision.outcome })
          notifyDetector.pendingResolved('approval', String(pending.rpcId))
          // A cancelled ask was already settled by the service's own signal
          // race, which discards this late resolution; resolving is a no-op
          // there and keeps this promise from dangling forever.
          resolve(decision)
        }
        const onAbort = (): void => { settle('cancelled') }
        const pending: PendingApproval = {
          rpcId: RpcId(randomUUID()),
          sessionId: req.agent.session.id,
          approvalId: id,
          toolName: req.toolName,
          ...req.callId === undefined ? {} : { callId: req.callId },
          ...req.reason === undefined ? {} : { reason: req.reason },
          ...req.choices === undefined ? {} : { choices: req.choices },
          resolve: settle,
        }
        pendingApprovals.set(pending.rpcId, pending)
        req.signal?.addEventListener('abort', onAbort, { once: true })
        if (ordinarySessionId(pending.sessionId)) {
          const envelope = requestedFrame(pending)
          for (const queue of muxQueues) queue.push(envelope)
        }
        notifyDetector.approvalRequested(pending.sessionId, String(pending.rpcId))
      })
    })
  }

  /** One session's complete log with its header: what a fork boundary or a continuation seed is cut from. */
  type SessionReadState = {
    id: SessionId
    header: SessionHeader
    events: SessionEvent[]
  }

  /**
   * Read one session's complete log without acquiring an Agent owner. An
   * attached session streams its stored prefix into the result, so only a
   * caller that needs the whole log may ask for it; a fold over part of the
   * log reads the attached session itself.
   */
  async function readSessionState(sessionId: SessionId): Promise<SessionReadState> {
    const attached = ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      const events: SessionEvent[] = []
      attached.readEvents(0, attached.seq, (event) => { events.push(event) })
      return { id: attached.id, header: attached.header, events }
    }
    const inspected = await inspectServable(sessionId)
    return { id: inspected.meta.id, header: inspected.meta, events: inspected.events }
  }

  /** Classify one message of one session: an attached session folds from the turn that queued it, a cold one from its inspected log. */
  async function workStatusFor(sessionId: SessionId, messageId: MessageId): Promise<SessionWorkStatus> {
    const attached = ctx.sessions.get(sessionId)
    if (attached !== undefined) return workStatusIn(attached, messageId)
    return workStatusOf((await inspectServable(sessionId)).events, messageId)
  }

  /**
   * The last sequence a cold session's stored log holds: one tail event, or —
   * on a backend without the raw page reader — an inspection.
   * @param sessionId - the cold session being polled.
   * @param signal - optional cancellation for persistence reads.
   * @returns the last stored sequence, or -1 for an empty log.
   * @throws {@link SessionNotFound} when no project-backed session has that identity.
   */
  async function coldLastSeq(sessionId: SessionId, signal?: AbortSignal): Promise<number> {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.readRawEventPage !== 'function') {
      return (await inspectServable(sessionId, signal)).events.at(-1)?.seq ?? -1
    }
    await detachedHeaderFor(sessionId, signal)
    const page = await persistence.readRawEventPage(sessionId, { maxEvents: 1 }, signal)
    return page.events.at(-1)?.seq ?? -1
  }

  /** Resolve the Workspace inherited by a fork without making ordinary loose lineage grouped. */
  async function forkWorkspace(source: Pick<Session, 'id' | 'header'>): Promise<Workspace | undefined> {
    const workspaces = ctx.workspaceRegistry.list()
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(source.id))
    if (direct !== undefined || source.header.origin !== 'subagent') return direct

    const lineage = await ctx.sessionQuery.traceSession(source.id)
    for (const ancestor of lineage.ancestors) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }

  /**
   * Resolve which session one transcript read is served from, without
   * acquiring an Agent owner. This is the read's only asynchronous step
   * besides ensuring the composition; the caller takes its cut afterwards.
   * @param sessionId - the transcript being read.
   * @param pageRequest - the backward page request, when the caller has one.
   * @param canPageCold - whether a cold session may be paged instead of fully inspected.
   * @param signal - optional cancellation for persistence reads.
   * @returns the attached session, or the inspected detached header and events.
   * @throws {@link ApiRemoteSessionNotFound} when no project-backed session has that identity.
   */
  async function historySourceFor(
    sessionId: SessionId,
    pageRequest: SessionHistoryPageRequest | undefined,
    canPageCold: boolean,
    signal?: AbortSignal,
  ): Promise<HistorySource> {
    const attached = ctx.sessions.get(sessionId)
    if (attached !== undefined) return attachedSourceFor(attached, pageRequest, signal)
    if (pageRequest !== undefined && canPageCold) {
      const page = await readApiRemoteSessionHistoryPage(ctx, sessionId, pageRequest, signal)
      return { kind: 'detached', header: page.meta, events: page.events, pageHasMore: page.hasMore }
    }
    const inspected = await inspectServable(sessionId, signal)
    return { kind: 'detached', header: inspected.meta, events: inspected.events }
  }

  /** A windowed session's backward page source: the stored page alone, or the session with the stored tail its page needs. */
  type WindowedSource =
    | { readonly kind: 'detached'; readonly header: SessionHeader; readonly events: SessionEvent[]; readonly pageHasMore: boolean }
    | { readonly kind: 'attached'; readonly session: Session; readonly stored: StoredTail }

  /**
   * The source of one attached session's transcript read. A windowed session
   * whose backward page may reach before its window first reads the stored
   * tail through the persistence tail reader — the read's only asynchronous
   * step, so the cut and the projection baseline still share one JavaScript
   * turn; every other attached read is served from memory alone.
   * @param session - the attached session.
   * @param pageRequest - the backward page request; undefined for a forward page.
   * @param signal - optional cancellation for the persistence read.
   * @returns the attached session, with the stored tail a windowed page needs.
   */
  async function attachedSourceFor(
    session: Session,
    pageRequest: SessionHistoryPageRequest | undefined,
    signal?: AbortSignal,
  ): Promise<HistorySource> {
    if (pageRequest === undefined || session.firstResidentSeq === 0) return { kind: 'attached', session }
    return windowedSourceFor(session, pageRequest, signal)
  }

  /**
   * The source of one windowed session's backward page. The persistence tail
   * reader supplies the stored part before the caller's cut. A page that ends
   * at or below the window is storage's alone and is served like a cold page;
   * any other page gets the stored tail its quota can reach.
   * @param session - the attached windowed session.
   * @param pageRequest - the backward page request.
   * @param signal - optional cancellation for the persistence read.
   * @returns the stored page alone, or the attached session with the stored tail its page needs.
   */
  async function windowedSourceFor(
    session: Session,
    pageRequest: SessionHistoryPageRequest,
    signal?: AbortSignal,
  ): Promise<WindowedSource> {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('session persistence is not configured (load a dsh-session-persistence backend)')
    }
    const windowStart = session.firstResidentSeq
    const endsInStorage = pageRequest.beforeSeq !== undefined && pageRequest.beforeSeq <= windowStart
    const { preferLatestCheckpoint, ...backward } = pageRequest
    const stored = await persistence.readHistoryPage(session.id, {
      ...backward,
      ...endsInStorage ? {} : { beforeSeq: windowStart, ...preferLatestCheckpoint === true ? { preferLatestCheckpoint: true } : {} },
    }, signal)
    return endsInStorage
      ? { kind: 'detached', header: session.header, events: stored.events, pageHasMore: stored.hasMore }
      : { kind: 'attached', session, stored }
  }

  /**
   * One detached transcript cut: the events and the projection baseline that
   * describe the SAME log position. A frozen inspection does not append, so
   * the two reads are simply taken together; an attached session is cut by the
   * caller against the live object.
   * @param source - the inspected session this read is served from.
   * @param includeProjections - whether the caller asked for the baseline (a tail page does).
   * @returns the events and, when asked, the baseline for that same position.
   */
  function historyCutOf(
    source: Extract<HistorySource, { kind: 'detached' }>,
    includeProjections: boolean,
  ): { events: readonly SessionEvent[]; projections?: SessionProjectionsBlock } {
    const projections = includeProjections
      ? source.projections ?? detachedProjectionsFor(ctx, source.events)
      : undefined
    return { events: source.events, ...projections === undefined ? {} : { projections } }
  }

  /**
   * The registry view scope a transcript's presenters resolve in.
   *
   * A live agent is that scope itself (its chain passes through its preset's
   * standing layer). Otherwise the session's recorded preset — a header field
   * — names the preset's STANDING key, which serves without resuming
   * anything: the mount composes plugins but starts no agent, session, or
   * turn, and the log stays unread. No roster, no recorded preset, or a
   * preset the roster no longer supplies all fall back to the global layer:
   * the transcript still serves, with the generic cards a viewless entry
   * renders.
   * @param sessionId - the transcript being read.
   * @param header - that session's creation header, attached or inspected.
   * @returns the scope to pass to presenter lookups, or undefined for global.
   */
  async function presenterScopeFor(
    sessionId: SessionId,
    header: SessionHeader,
  ): Promise<ScopeKey | undefined> {
    const live = ctx.get('agents')?.get(sessionId)
    if (live !== undefined) return live
    const presets = ctx.get('agentPresets')
    if (presets === undefined) return undefined
    try {
      // An unrecorded preset (a log from before the roster existed) renders
      // through the DEFAULT preset's standing layer: that is the composition
      // an unnamed session composes today, and presenters are pure display,
      // so the worst a mismatch produces is the generic card it had anyway.
      return await presets.standingKeyFor(resolveSessionProfile({ header }))
    } catch {
      // Swallows only the unknown/unusable-preset rejection from the roster:
      // a deleted or broken preset must degrade this read, never fail it.
      return undefined
    }
  }

  /** Resolve one requested identity to a live agent, creating or resuming it once. */
  async function ensureSession(
    sessionId: SessionId,
    cwd: string,
    checkPersistedIdentity: boolean,
    presetId?: string,
    modelProfileId?: string,
    choices: AgentPresetChoices = {},
  ): Promise<Agent> {
    const archived = archivedSessionUnavailable(sessionId)
    if (archived !== undefined) throw new Error(archived.error.message)
    if (sessionDeletions.has(sessionId)) {
      throw new Error(`session "${sessionId}" is being deleted`)
    }
    let creation = sessionCreations.get(sessionId)
    if (creation === undefined) {
      creation = (async () => {
        const attached = ctx.sessions.get(sessionId)
        const live = ctx.agents.get(sessionId)
        if (attached !== undefined && hasSubagentOwner(attached, live)) {
          throw new SubagentSessionOwnership(sessionId)
        }
        if (live !== undefined) return live

        const persistence = checkPersistedIdentity ? ctx.get('sessionPersistence') : undefined
        const stored = persistence === undefined
          ? undefined
          : (await persistence.list()).find(header => header.id === sessionId)
        if (persistence !== undefined && stored !== undefined) {
          // The listed header decides ownership, cwd, and composition: the
          // resume that follows loads the log itself, so inspecting it here
          // would materialise a long session's whole stored prefix for
          // facts the header already carries.
          // Ownership first: explicit-id adoption of a session-backed
          // subagent must answer `agent-busy` regardless of the requested
          // cwd (the api/commands.ts contract), not a cwd conflict.
          if (hasSubagentOwner({ header: stored }, undefined)) {
            throw new SubagentSessionOwnership(sessionId)
          }
          if (stored.cwd !== cwd) {
            throw new SessionCwdConflict(sessionId, cwd, stored.cwd)
          }
          const storedPreset = resolveSessionProfile({ header: stored })
          assertPresetUnchanged(sessionId, presetId, storedPreset)
          // The stored preset wins over anything the request names: a resumed
          // session's history was produced under that composition, and
          // rebuilding it differently would replay tool calls the model can no
          // longer make.
          return (await ctx.agents.resume({
            resumeSessionId: sessionId,
            agentOptions: agentOptions(),
            setup: (await composeAgent(storedPreset)).setup,
          })).agent
        }

        try {
          await mkdir(cwd, { recursive: true })
        } catch (error: unknown) {
          throw new Error(`failed to ensure project directory "${cwd}": ${String(error)}`, { cause: error })
        }
        const composition = await composeAgent(presetId, true, modelProfileId, choices)
        return (await ctx.agents.create({
          sessionId,
          agentOptions: agentOptions(),
          meta: {
            cwd,
            ...composition.agentProfile === undefined ? {} : { agentProfile: composition.agentProfile },
          },
          setup: composition.setup,
        })).agent
      })().catch((error: unknown) => {
        // Another Host entry path may have published the same identity while
        // this operation crossed an asynchronous persistence/filesystem step.
        const live = ctx.agents.get(sessionId)
        if (live !== undefined) {
          if (hasSubagentOwner(live.session, live)) throw new SubagentSessionOwnership(sessionId)
          return live
        }
        const attached = ctx.sessions.get(sessionId)
        if (attached !== undefined && hasSubagentOwner(attached, undefined)) {
          throw new SubagentSessionOwnership(sessionId)
        }
        throw error
      }).finally(() => {
        sessionCreations.delete(sessionId)
      })
      sessionCreations.set(sessionId, creation)
    }
    const agent = await creation
    if (hasSubagentOwner(agent.session, agent)) throw new SubagentSessionOwnership(sessionId)
    // Beside the cwd check for the same reason, and after the await so it
    // covers every path that yields a live agent — freshly created, adopted
    // live, resumed from disk, or recovered by the concurrent-creation catch.
    assertPresetUnchanged(sessionId, presetId, resolveSessionProfile(agent.session))
    if (agent.session.header.cwd !== cwd) {
      throw new SessionCwdConflict(sessionId, cwd, agent.session.header.cwd)
    }
    return agent
  }

  /** Resolve or create one path while holding the Host's workspace-create chain. */
  function ensureWorkspace(path: string): Promise<{ workspace: Workspace; created: boolean }> {
    const operation = workspaceCreationChain.then(async () => {
      const existing = await ctx.workspaceRegistry.resolveByPath(path)
      if (existing !== undefined) return { workspace: existing, created: false }
      return { workspace: await ctx.workspaceRegistry.create(path), created: true }
    })
    workspaceCreationChain = operation.then(() => undefined, () => undefined)
    return operation
  }

  /** The persistence listing in flight, shared by every caller that arrives before it settles. */
  let coldListing: Promise<SessionHeader[]> | undefined

  /**
   * Join the persistence listing in flight, or start one: requests that arrive
   * while a slow Host is still walking the Session tree read one walk. An
   * aborted caller stops waiting; the walk it leaves keeps serving the others.
   * @param persistence - the mounted persistence service.
   * @param signal - the caller's cancellation.
   * @returns the persisted Session headers.
   */
  function listCold(persistence: SessionPersistence, signal?: AbortSignal): Promise<SessionHeader[]> {
    coldListing ??= persistence.list().finally(() => { coldListing = undefined })
    const listing = coldListing
    if (signal === undefined) return listing
    return new Promise((resolve, reject) => {
      const aborted = (): void => {
        reject(signal.reason instanceof Error ? signal.reason : new Error('the persistence listing was aborted', { cause: signal.reason }))
      }
      signal.addEventListener('abort', aborted, { once: true })
      void listing.then(resolve, reject).finally(() => { signal.removeEventListener('abort', aborted) })
    })
  }

  /**
   * Build the session.list baseline shared by listing and search visibility.
   * Attached sessions come from memory; servable cold sessions merge from
   * persistence, and the final order is newest-first.
   */
  async function listVisibleSessionSummaries(signal?: AbortSignal): Promise<SessionSummary[]> {
    signal?.throwIfAborted()
    const summarizeAttached = (session: Session): SessionSummary => {
      const agent = ctx.agents.get(session.id)
      const projections = listProjectionsFor(ctx, session.header, session)
      return {
        ...summarize(session, agent?.status === 'running'),
        ...projections === undefined ? {} : { projections },
      }
    }
    const items = ctx.sessions.list()
      .filter(session => session.header.origin === undefined)
      .map(summarizeAttached)
    signal?.throwIfAborted()
    const attached = new Set(items.map(item => item.sessionId))
    const persistence = ctx.get('sessionPersistence')
    if (persistence !== undefined) {
      const cold = (await listCold(persistence, signal))
        .filter(meta => !attached.has(meta.id) && meta.cwd !== undefined && meta.origin === undefined)
      signal?.throwIfAborted()
      for (let offset = 0; offset < cold.length; offset += COLD_SUMMARY_BATCH_SIZE) {
        signal?.throwIfAborted()
        const batch = cold.slice(offset, offset + COLD_SUMMARY_BATCH_SIZE)
        const settled = await Promise.allSettled(
          batch.map(async (meta) => {
            // Projection hints remain optional. Blank verification may read
            // this Session's artifact only when it passes the configured size check.
            const projections = listProjectionsFor(ctx, meta, undefined)
            const summary = await summarizeCold(
              ctx,
              persistence,
              meta,
              projections?.values.sessionListMetadata,
              coldBlankProbeMaxBytes,
              signal,
            )
            const attachedSession = ctx.sessions.get(meta.id)
            if (attachedSession !== undefined) return summarizeAttached(attachedSession)
            return {
              ...summary,
              ...projections === undefined ? {} : { projections },
            }
          }),
        )
        const summaries: SessionSummary[] = []
        let rejected = false
        let failure: unknown
        for (const result of settled) {
          if (result.status === 'fulfilled') {
            summaries.push(result.value)
          } else if (!rejected) {
            rejected = true
            failure = result.reason
          }
        }
        if (rejected) throw failure
        signal?.throwIfAborted()
        items.push(...summaries)
      }
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt)
    return items
  }

  /**
   * Resolve the goal service THIS agent runs.
   *
   * The service is per session: an agent preset mounts it behind an `isolate`
   * realm, which no host context resolves. Reading it from the root would
   * answer "absent" for a session whose composition mounts it — so the lookup
   * is keyed by the agent, and only a deployment composing it nowhere is
   * genuinely absent.
   */
  function goalServiceFor(agent: Agent): NonNullable<ReturnType<typeof ctx.get<'goals'>>> | { error: RpcError } {
    const presets = ctx.get('agentPresets')
    const goals = presets?.serviceFor(agent, 'goals') ?? ctx.get('goals')
    if (goals === undefined) {
      return { error: { code: 'internal', message: 'goal service is absent: neither this session\'s agent preset nor the host composition mounts @deepseek-ai/dsh-goal', details: {} } }
    }
    return goals
  }

  /** Map one goal-domain rejection to the wire error (stable GoalError codes ride in details). */
  function goalError(request: RpcRequest<unknown>, error: unknown): RpcResponse<never> {
    const details = error instanceof GoalError ? { goalCode: error.code } : {}
    return err(request, { code: 'internal', message: String(error), details })
  }

  /** Resolve a session's agent, apply one goal mutation, and acknowledge with the new CAS ref. */
  async function mutateGoal(
    request: RpcRequest<{ sessionId: SessionId }>,
    mutation: (goals: NonNullable<ReturnType<typeof ctx.get<'goals'>>>, agent: Agent) => CoreGoalRef,
  ): Promise<RpcResponse<{ ref: GoalRef }>> {
    const found = await activeAgentFor(request.payload.sessionId)
    if ('error' in found) return err(request, found.error)
    const goals = goalServiceFor(found.agent)
    if ('error' in goals) return err(request, goals.error)
    try {
      const ref = mutation(goals, found.agent)
      return ok(request, { ref: { id: ref.id, revision: ref.revision } })
    } catch (error: unknown) {
      return goalError(request, error)
    }
  }

  /**
   * Whether an adapter currently serves this provider, and therefore whether
   * a session selecting it can start a turn. Catalog membership cannot answer
   * it: an adapter may serve a model its own catalog stopped advertising, so
   * a provider missing from the groups is not the same as one nothing serves.
   * A composition with no llm registry at all cannot judge and says yes —
   * the dispatch it would have refused fails on its own terms.
   */
  function routeServed(provider: string): boolean {
    const llm = ctx.get('llm')
    return llm === undefined || llm.listProviders().some(entry => entry.id === provider)
  }

  /**
   * Resolve the addressed agent for a turn-starting method and refuse when no
   * adapter serves its current selection: a provider nothing serves cannot start a
   * turn, and letting it try spends the whole pre-step path to fail inside
   * the adapter with a message about registration. Refusing here names the
   * model the session is pointed at while the draft is still in the composer.
   * This is `session.prompt`'s enforcement boundary: a client that disables
   * its input is an affordance, and the method stays callable regardless.
   */
  async function turnAgentFor<T>(
    request: RpcRequest<unknown>, sessionId: SessionId,
  ): Promise<{ agent: Agent } | { refused: RpcResponse<T> }> {
    const found = await activeAgentFor(sessionId)
    if ('error' in found) return { refused: err(request, found.error) }
    const agent = found.agent
    const selection = selectionFor(agent).current
    if (!routeServed(selection.provider)) {
      return {
        refused: err(request, {
          code: 'model-unavailable',
          message: `no adapter serves provider "${selection.provider}"; select a model for this session`,
          details: { provider: selection.provider, model: selection.model },
        }),
      }
    }
    return { agent }
  }

  /** Missing-service report shared by the settings domain (skills-domain stance). */
  function settingsAbsent(): RpcError {
    return { code: 'internal', message: 'settings service is absent: this deployment does not mount a settings provider (e.g. @deepseek-ai/dsh-settings-file) in its composition', details: {} }
  }

  /** Open one Host-resolved target and map native failures onto the wire vocabulary. */
  async function openTarget(
    request: RpcRequest<unknown>, path: string, signal: AbortSignal,
    open: (path: string, signal: AbortSignal) => Promise<void>,
  ): Promise<RpcResponse<{ opened: true }>> {
    try {
      await open(path, signal)
      return ok(request, { opened: true as const })
    } catch (error: unknown) {
      if (signal.aborted) {
        return err(request, {
          code: 'cancelled',
          message: 'path open was aborted',
          details: {},
        })
      }
      return err(request, {
        code: 'internal',
        message: `path open failed: ${error instanceof Error ? error.message : String(error)}`,
        details: {},
      })
    }
  }

  /** Open one Host-resolved path with its default application. */
  function openPath(
    request: RpcRequest<unknown>, path: string, signal: AbortSignal,
  ): Promise<RpcResponse<{ opened: true }>> {
    const open = defaults.openPath
      ?? ((target: string, openSignal: AbortSignal) => openNativePath(target, openSignal))
    return openTarget(request, path, signal, open)
  }

  /**
   * Open one wire-addressed path: the same native hand-off, behind the
   * admission checks a browser payload must pass. The path must be absolute
   * and name an entry the host can stat, and a missing or inaccessible target
   * reports one typed refusal (no probing which of the two it was) — nothing
   * reaches the native hand-off before those checks pass.
   */
  async function openWirePath(
    request: RpcRequest<unknown>, path: string, signal: AbortSignal,
  ): Promise<RpcResponse<{ opened: true }>> {
    if (!isAbsolute(path)) {
      return err(request, {
        code: 'bad-request',
        message: 'host.openPath requires an absolute path',
        details: { issues: [] },
      })
    }
    try {
      await stat(path)
    } catch (error: unknown) {
      if (signal.aborted) {
        return err(request, {
          code: 'cancelled',
          message: 'path open was aborted',
          details: {},
        })
      }
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') {
        return err(request, {
          code: 'host-path-not-found',
          message: `path does not exist or is not accessible: ${path}`,
          details: { path },
        })
      }
      return err(request, {
        code: 'internal',
        message: `path open failed: ${error instanceof Error ? error.message : String(error)}`,
        details: {},
      })
    }
    return openPath(request, path, signal)
  }

  /** Open one Host-resolved text document in a native editor. */
  function openTextFile(
    request: RpcRequest<unknown>, path: string, signal: AbortSignal,
  ): Promise<RpcResponse<{ opened: true }>> {
    const open = defaults.openTextFile
      ?? ((target: string, openSignal: AbortSignal) => openNativeTextFile(target, openSignal))
    return openTarget(request, path, signal, open)
  }

  /** Whether this deployment can hand a path to a native opener at all. */
  function canOpenPaths(): boolean {
    if (defaults.canOpenPath !== undefined) return defaults.canOpenPath()
    // An injected opener is by definition usable; otherwise ask the platform.
    return defaults.openPath !== undefined || canOpenNativePath()
  }

  /** Missing-service report shared by the credentials domain. */
  function credentialsAbsent(): RpcError {
    return { code: 'internal', message: 'credentials service is absent: this deployment does not mount a credential provider (e.g. @deepseek-ai/dsh-credentials-local) in its composition', details: {} }
  }

  /** Map one redacted settings descriptor to its wire view. */
  function namespaceView(descriptor: SettingsDescriptor): SettingsNamespaceView {
    return {
      ns: String(descriptor.ns),
      schema: descriptor.schema,
      value: descriptor.value,
      ...descriptor.base === undefined ? {} : { base: descriptor.base },
      ...descriptor.user === undefined ? {} : { user: descriptor.user },
      applies: descriptor.applies,
      secrets: (descriptor.secrets ?? []).map(secret => ({ path: [...secret.path], set: secret.set })),
      revision: descriptor.revision,
    }
  }

  /** Settings namespaces whose changes can invalidate the model catalog. */
  function modelProviderNamespaces(): Set<string> {
    return new Set(ctx.llm.listConfigurableProviders().map(entry => entry.settingsNs))
  }

  /**
   * The settings namespaces this proxy serves: configurable model providers
   * plus the small explicit Web preference and product-owned allowlists. The
   * settings seam remains general; a future registration does not become
   * remotely readable or writable by default.
   */
  function exposedNamespaces(): Set<string> {
    const exposed = modelProviderNamespaces()
    for (const ns of WEB_SETTINGS_NAMESPACES) exposed.add(ns)
    for (const ns of PRODUCT_SETTINGS_NAMESPACES) exposed.add(ns)
    return exposed
  }

  /** Refuse a namespace outside the explicit configuration-client boundary. */
  function notExposed(request: RpcRequest<unknown>, ns: string): RpcResponse<SettingsNamespaceView> {
    return err(request, {
      code: 'settings-not-exposed',
      message: `settings namespace "${ns}" is not exposed to configuration clients`,
      details: { ns },
    })
  }

  /**
   * Run one settings write (merge or wholesale replace) and acknowledge with
   * the namespace's new redacted view. A namespace outside the configuration
   * boundary is refused before the seam is touched; every seam refusal —
   * unknown or invalid namespace, read-only provider, schema validation,
   * storage — becomes one `settings-rejected` carrying the seam's own message.
   */
  async function settingsWrite(
    request: RpcRequest<unknown>,
    ns: string,
    mode: 'update' | 'replace' | 'mutate',
    section: object,
    expectedRevision?: number,
  ): Promise<RpcResponse<SettingsNamespaceView>> {
    const settings = ctx.get('settings')
    if (settings === undefined) return err(request, settingsAbsent())
    const rejected = (error: unknown): RpcResponse<SettingsNamespaceView> => {
      // A stale writer is its own outcome, not a malformed request: the client
      // must re-read and re-apply rather than treat the write as invalid.
      if (error instanceof SettingsConflictError) {
        return err(request, {
          code: 'settings-conflict',
          message: error.message,
          details: { ns, expected: error.expected, actual: error.actual },
        })
      }
      return err(request, {
        code: 'settings-rejected',
        message: error instanceof Error ? error.message : String(error),
        details: { ns },
      })
    }
    let branded: SettingsNamespace
    try {
      branded = settingsNamespace(ns)
    } catch (error: unknown) {
      // A malformed name is a client bug, reported as such; it could never be
      // in the exposed set either, so naming the real fault costs no ground.
      return rejected(error)
    }
    if (!exposedNamespaces().has(ns)) return notExposed(request, ns)
    try {
      if (mode === 'update') await settings.update(branded, section, expectedRevision)
      else if (mode === 'replace') await settings.replace(branded, section, expectedRevision)
      else await settings.mutate(branded, section as SettingsPathOp[], expectedRevision)
    } catch (error: unknown) {
      return rejected(error)
    }
    const descriptor = settings.describe({ redactSecrets: true }).find(candidate => candidate.ns === branded)
    if (descriptor === undefined) {
      // The write committed but the namespace vanished before this read: only
      // a concurrent registrant disposal can produce it.
      return err(request, { code: 'internal', message: `settings namespace "${ns}" was disposed after the ${mode}`, details: {} })
    }
    return ok(request, namespaceView(descriptor))
  }

  // --- Per-entity stream producers (hoisted) -------------------------------
  // The entity-stream substream manager composes these by family; the object
  // literal below wires the same functions as the events/workspaceFiles
  // members, so the SSE carrier and the substream downlink run identical
  // producers — one behavior, two carriers.
  /** Host-path workspace inspection refusal while the execution world is remote. */
  const workspaceWorldError = (): RpcError | undefined => {
    if (ctx.get('subprocess')?.locality !== 'remote') return undefined
    return {
      code: 'workspace-world-remote',
      message: 'Workspace inspection reads host paths; it is unavailable while the execution world is remote.',
      details: {},
    }
  }

  const watchFilesStream: NonNullable<ApiProxy['workspaceFiles']>['watchFiles'] = (request, signal) => {
    const { workspaceId } = request.payload
    const path = request.payload.path ?? ''
    const queue = new FrameQueue<RpcRequest<WorkspaceFileWatchFrame>>(streamQueueMaxFrames)
    const worldError = workspaceWorldError()
    if (worldError !== undefined) {
      queue.push(frame({ type: 'stream/error', error: worldError }))
      queue.end()
      return queue.iterate(signal, () => {})
    }
    const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
    if (workspace === undefined) {
      queue.push(frame({ type: 'stream/error', error: {
        code: 'workspace-not-found',
        message: `workspace "${workspaceId}" not found`,
        details: { workspaceId },
      } }))
      queue.end()
      return queue.iterate(signal, () => {})
    }
    const openWatches = fileWatchCounts.get(workspaceId) ?? 0
    if (openWatches >= fileWatchMaxPerWorkspace) {
      queue.push(frame({ type: 'stream/error', error: {
        code: 'workspace-watch-limit-reached',
        message: `workspace "${workspaceId}" already holds ${String(openWatches)} open file watches`,
        details: { workspaceId, limit: fileWatchMaxPerWorkspace },
      } }))
      queue.end()
      return queue.iterate(signal, () => {})
    }
    fileWatchCounts.set(workspaceId, openWatches + 1)
    // The count reservation is released exactly once, whether the feed
    // ends by itself or the consumer unsubscribes mid-stream.
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      const remaining = (fileWatchCounts.get(workspaceId) ?? 1) - 1
      if (remaining <= 0) fileWatchCounts.delete(workspaceId)
      else fileWatchCounts.set(workspaceId, remaining)
    }
    void (async () => {
      try {
        for await (const watchFrame of watchWorkspaceFiles(workspace.path, path, signal, {
          debounceMs: fileWatchDebounceMs,
          ...(defaults.watchFileSystem === undefined ? {} : { open: defaults.watchFileSystem }),
        })) {
          queue.push(frame(watchFrame))
        }
      } catch (error: unknown) {
        const streamError = watchStreamError(error, workspaceId, path, signal)
        if (streamError !== undefined) queue.push(frame({ type: 'stream/error', error: streamError }))
      } finally {
        release()
        queue.end()
      }
    })()
    return queue.iterate(signal, release)
  }

  const terminalStream: EventsApi['terminal'] = (request, signal) => {
    const queue = new FrameQueue<RpcRequest<TerminalStreamFrame>>(streamQueueMaxFrames)
    const controller = ctx.get('terminalController')
    const { sessionId, id, attachmentId } = request.payload
    if (controller === undefined) {
      queue.push(frame({ type: 'stream/error', error: {
        code: 'terminal-unavailable',
        message: 'terminal service is absent: the host composition does not mount @deepseek-ai/dsh-api-terminal-controller',
        details: {},
      } }))
      return queue.iterate(signal, () => {})
    }
    // Subagent-origin sessions never expose their PTY surface, the same
    // visibility fence every host handler applies.
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined || agent.session.header.origin === 'subagent') {
      queue.push(frame({ type: 'stream/error', error: {
        code: 'terminal-unavailable',
        message: 'Terminal is closing or unavailable',
        details: {},
      } }))
      return queue.iterate(signal, () => {})
    }
    // The stream lifetime IS the attachment: abort detaches, and each
    // follower frame becomes one queue push (SSE backpressure applies).
    void (async () => {
      try {
        for await (const terminalFrame of controller.follow(agent, id, attachmentId, signal)) {
          queue.push(frame(terminalFrame))
        }
      } catch (error) {
        queue.push(frame({ type: 'stream/error', error: controllerStreamError(error) }))
      }
    })()
    return queue.iterate(signal, () => {})
  }

  const holdStream: EventsApi['hold'] = (request, signal) => {
    const queue = new FrameQueue<RpcRequest<HoldStreamFrame>>(streamQueueMaxFrames)
    const controller = ctx.get('terminalController')
    const { sessionId, id } = request.payload
    if (controller === undefined) {
      queue.push(frame({ type: 'stream/error', error: {
        code: 'terminal-unavailable',
        message: 'terminal service is absent: the host composition does not mount @deepseek-ai/dsh-api-terminal-controller',
        details: {},
      } }))
      return queue.iterate(signal, () => {})
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined || agent.session.header.origin === 'subagent') {
      queue.push(frame({ type: 'stream/error', error: {
        code: 'terminal-unavailable',
        message: 'Terminal is closing or unavailable',
        details: {},
      } }))
      return queue.iterate(signal, () => {})
    }
    // An open stream holds the terminal against idle reclamation; abort
    // releases the hold through the retention generator's finally.
    void (async () => {
      try {
        for await (const retained of controller.retain(sessionId, id, signal)) {
          queue.push(frame(retained))
        }
      } catch (error) {
        queue.push(frame({ type: 'stream/error', error: controllerStreamError(error) }))
      }
    })()
    return queue.iterate(signal, () => {})
  }

  /* jscpd:ignore-start */
  // The browser producer parallels the terminal producer: one retention queue
  // per attachment over a different controller.
  const browserStream: EventsApi['browser'] = (request, signal) => {
    const queue = new FrameQueue<RpcRequest<BrowserStreamFrame>>(streamQueueMaxFrames)
    const controller = ctx.get('browserController')
    const { sessionId, id, attachmentId } = request.payload
    if (controller === undefined) {
      queue.push(frame({ type: 'stream/error', error: {
        code: 'browser-unavailable',
        message: 'browser service is absent: the host composition does not mount @deepseek-ai/dsh-api-browser-controller',
        details: {},
      } }))
      return queue.iterate(signal, () => {})
    }
    // Subagent-origin sessions never expose their browser surface, the same
    // visibility fence every host handler applies.
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined || agent.session.header.origin === 'subagent') {
      queue.push(frame({ type: 'stream/error', error: {
        code: 'browser-unavailable',
        message: 'The page no longer exists in this Session',
        details: {},
      } }))
      return queue.iterate(signal, () => {})
    }
    // The stream lifetime IS the attachment: abort detaches, and each
    // follower frame becomes one queue push (SSE backpressure applies).
    void (async () => {
      try {
        for await (const browserFrame of controller.follow(agent, id, attachmentId, signal)) {
          queue.push(frame(browserFrame))
        }
      } catch (error) {
        queue.push(frame({ type: 'stream/error', error: controllerStreamError(error) }))
      }
    })()
    return queue.iterate(signal, () => {})
  }
  /* jscpd:ignore-end */

  return {
    api: {
      describe(request) {
        return Promise.resolve(ok<ApiContractDescription>(request, {
          version: 1,
          methods: RPC_METHOD_METADATA.map(method => ({ ...method })),
        }))
      },
    },
    operations: {
      get: operationGet,
    },
    usage: {
      // The wire cursor is an opaque string; the ledger brands it on its side.
      async read(request, signal) {
        const { after, ...payload } = request.payload
        return usageResult<UsageReadValue>(request, ctx.get('sessionQuery'), (query, signal) => query.readUsage({
          ...payload,
          ...after === undefined ? {} : { after: SessionUsageCursor(after) },
        }, { signal }), signal)
      },
      async summarize(request, signal) {
        return usageResult<UsageSummaryValue>(
          request,
          ctx.get('sessionQuery'),
          (query, signal) => query.summarizeUsage(request.payload, { signal }),
          signal,
        )
      },
      async *stream(request, signal) {
        const query = ctx.get('sessionQuery')
        if (query === undefined) {
          throw new SessionQueryError(
            'the usage ledger is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
            'SESSION_QUERY_USAGE_UNAVAILABLE',
          )
        }
        let after: SessionUsageCursor | undefined
          = request.payload.after === undefined ? undefined : SessionUsageCursor(request.payload.after)
        // Live sessions wake the tail directly; the ledger of sessions this
        // process does not hold live (harness logs it only persists) settles
        // rows without any local event, and only the poll discovers them. A
        // settlement that lands while the tail reads its next page latches,
        // so the wait never sits out a wake that already happened.
        let wake: (() => void) | undefined
        let woken = false
        const disposers = [ctx.on('session/event', () => {
          woken = true
          wake?.()
        })]
        try {
          while (true) {
            // An event that lands while this page is being read latches the
            // wake, so the tail never sits out a settlement that already
            // happened.
            woken = false
            const page = await query.readUsage({
              ...(after === undefined ? {} : { after }),
              ...request.payload.limit === undefined ? {} : { limit: request.payload.limit },
              ...request.payload.family === undefined ? {} : { family: request.payload.family },
              ...request.payload.sessionIds === undefined ? {} : { sessionIds: request.payload.sessionIds },
            }, { signal })
            if (page.rows.length > 0 || page.deletions.length > 0) {
              yield {
                rpcId: RpcId(randomUUID()),
                payload: {
                  type: 'usage/page',
                  page: {
                    rows: page.rows,
                    deletions: page.deletions,
                    pendingSessions: page.pendingSessions,
                    ...page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor },
                    ...page.restarted === true ? { restarted: true as const } : {},
                  },
                },
              }
            }
            if (page.nextCursor === undefined) {
              if (signal.aborted) return
              // The ledger holds nothing further at the cursor: wait for the
              // next settlement, the poll, or the stream's end.
              await new Promise<void>((resolve) => {
                const done = (): void => {
                  clearTimeout(timer)
                  signal.removeEventListener('abort', onAbort)
                  wake = undefined
                  resolve()
                }
                const timer = setTimeout(done, USAGE_STREAM_POLL_MS)
                const onAbort = (): void => {
                  done()
                }
                if (signal.aborted || woken) {
                  done()
                  return
                }
                signal.addEventListener('abort', onAbort)
                wake = done
              })
              continue
            }
            after = SessionUsageCursor(page.nextCursor)
          }
        } finally {
          wake = undefined
          for (const dispose of disposers) dispose()
        }
      },
    },

    sessions: {
      // Attached sessions summarize without reading a stored prefix;
      // persisted-but-unattached (cold) sessions merge in from the persistence
      // store so history survives restarts.
      // Logs without a cwd are not served; every session records its project
      // at create time.
      async list(request) {
        return ok(request, { items: await listVisibleSessionSummaries() })
      },

      async search(request, signal) {
        const cancelled = () => err<{ items: SessionSearchItem[]; hasMore: boolean; nextCursor?: string }>(request, {
          code: 'cancelled',
          message: 'session search was aborted',
          details: {},
        })
        if (isAborted(signal)) return cancelled()
        const sessionQuery = ctx.get('sessionQuery')
        if (sessionQuery === undefined) {
          return err(request, {
            code: 'internal',
            message: 'session search is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
            details: {},
          })
        }
        const scope = request.payload.scope ?? 'messages'
        const activeOnly = request.payload.archive === 'active'
        const cursorRequest: SessionSearchCursorRequest = { query: request.payload.query, scope, activeOnly }
        const continuation = request.payload.cursor === undefined
          ? undefined
          : decodeSessionSearchCursor(request.payload.cursor, cursorRequest)
        if (request.payload.cursor !== undefined && continuation === undefined) {
          return err(request, {
            code: 'session-search-rejected',
            message: 'session search cursor is invalid',
            details: { reason: 'SESSION_QUERY_INVALID_CURSOR' },
          })
        }
        try {
          const visible = await listVisibleSessionSummaries(signal)
          if (isAborted(signal)) return cancelled()
          const archived = new Set(ctx.get('workspaceRegistry')?.archivedSessionIds)
          const visibleIds = new Set(visible
            .filter(item => !activeOnly || (!item.blank && !archived.has(item.sessionId)))
            .map(item => item.sessionId))
          if (visibleIds.size === 0) return ok(request, { items: [], hasMore: false })
          const types = SESSION_SEARCH_TYPES[scope]
          const surfaces = [...new Set(types.map(type => type === 'tool/call' ? 'log-only' : 'current'))]
          const authorized: SessionSearchItem[] = []
          const acceptedIds = new Set<SessionId>()
          const seenCursors = new Set<SessionSearchCursor>()
          let cursor = continuation?.provider
          let skip = continuation?.skip ?? 0
          let providerCallCount = 0
          let providerPageLimit = continuation?.limit ?? SESSION_SEARCH_RESULT_LIMIT
          // The first accepted row past the page proves more results; the next
          // batch resumes at that row of the page holding it.
          let resume: SessionSearchContinuation | undefined
          while (resume === undefined) {
            if (isAborted(signal)) return cancelled()
            if (providerCallCount >= SESSION_SEARCH_PROVIDER_CALL_LIMIT) {
              throw new Error(
                `session search provider exceeded the ${SESSION_SEARCH_PROVIDER_CALL_LIMIT}-call work budget`,
              )
            }
            providerCallCount++
            const requestedCursor = cursor
            const requestedPageLimit = providerPageLimit
            let page
            try {
              page = await sessionQuery.searchSessions({
                query: request.payload.query,
                eventFilters: [
                  { kind: 'type', values: types },
                  { kind: 'surface', values: surfaces },
                ],
                limit: requestedPageLimit,
                ...requestedCursor === undefined ? {} : { cursor: requestedCursor },
              }, { signal })
            } catch (error: unknown) {
              if (isAborted(signal)) return cancelled()
              if (
                requestedCursor === undefined
                && error instanceof SessionQueryError
                && error.code === 'SESSION_QUERY_INVALID_LIMIT'
                && requestedPageLimit > 1
              ) {
                providerPageLimit = Math.max(1, Math.floor(requestedPageLimit / 2))
                continue
              }
              // A continuation the client holds is never restarted: its batches
              // would repeat, so a moved-on index generation is reported instead.
              if (
                requestedCursor !== undefined
                && continuation === undefined
                && error instanceof SessionQueryError
                && error.code === 'SESSION_QUERY_STALE_CURSOR'
              ) {
                authorized.length = 0
                acceptedIds.clear()
                seenCursors.clear()
                cursor = undefined
                skip = 0
                continue
              }
              throw error
            }
            if (isAborted(signal)) return cancelled()
            const providerItemCount = page.items.length
            if (providerItemCount > requestedPageLimit) {
              throw new Error(
                `session search provider returned ${providerItemCount} items; maximum is ${requestedPageLimit}`,
              )
            }
            // Host visibility is the authorization boundary. Consume the
            // provider's globally ranked results rather than binding every
            // visible id into one SQLite statement. In the union scope only
            // independent tool calls may come from the raw log.
            for (const [offset, hit] of page.items.slice(skip).entries()) {
              const row = skip + offset
              const type = types.find(candidate => candidate === hit.bestMatch.type)
              const surface = type === 'tool/call' ? 'log-only' : 'current'
              if (
                !visibleIds.has(hit.header.id)
                || hit.bestMatch.sessionId !== hit.header.id
                || type === undefined || hit.bestMatch.surface !== surface
                || acceptedIds.has(hit.header.id)
              ) continue
              if (authorized.length === SESSION_SEARCH_RESULT_LIMIT) {
                /* v8 ignore next -- a page holds at most the page size, so the row past a full batch is never on page one. */
                if (requestedCursor === undefined) throw new Error('session search provider paged beyond its limit')
                resume = { limit: requestedPageLimit, skip: row, provider: requestedCursor }
                break
              }
              const snippet = truncateUnicodeCodePoints(
                hit.bestMatch.snippet,
                SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
              )
              acceptedIds.add(hit.header.id)
              authorized.push({
                sessionId: hit.header.id,
                type, surface, seq: hit.bestMatch.seq, time: hit.bestMatch.time,
                snippet,
              })
            }
            skip = 0
            const nextCursor = page.nextCursor
            if (nextCursor !== undefined) {
              if (seenCursors.has(nextCursor)) {
                throw new Error('session search provider repeated a continuation cursor')
              }
              seenCursors.add(nextCursor)
            }
            if (resume !== undefined || nextCursor === undefined) break
            cursor = nextCursor
          }
          return ok(request, {
            items: authorized,
            hasMore: resume !== undefined,
            ...resume === undefined ? {} : { nextCursor: encodeSessionSearchCursor(resume, cursorRequest) },
          })
        } catch (error: unknown) {
          if (
            isAborted(signal)
            || (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED')
          ) return cancelled()
          if (
            continuation !== undefined
            && error instanceof SessionQueryError
            && (error.code === 'SESSION_QUERY_STALE_CURSOR' || error.code === 'SESSION_QUERY_INVALID_CURSOR')
          ) {
            return err(request, {
              code: 'session-search-rejected',
              message: error.message,
              details: { reason: error.code },
            })
          }
          // XXX: Redact provider details before exposing this gateway beyond
          // its current single-user local deployment.
          return err(request, {
            code: 'internal',
            message: `session search failed: ${String(error)}`,
            details: {},
          })
        }
      },

      async create(request) {
        const sessionId = request.payload.sessionId ?? `session-${randomUUID()}` as SessionId
        const archived = archivedSessionUnavailable(sessionId)
        if (archived !== undefined) return err(request, archived.error)
        let workspace: Workspace | undefined
        if (request.payload.workspaceId !== undefined) {
          workspace = ctx.workspaceRegistry.get(brandWorkspaceId(request.payload.workspaceId))
          if (workspace === undefined) {
            return err(request, {
              code: 'workspace-not-found',
              message: `workspace "${request.payload.workspaceId}" not found`,
              details: { workspaceId: request.payload.workspaceId },
            })
          }
        }
        const cwd = workspace?.path ?? request.payload.cwd ?? defaults.cwd
        const requestedPreset = request.payload.agentProfile
        // Validate a birth shell choice against the probed registry BEFORE
        // anything is created: an explicit unavailable entry fails closed.
        const shellChoice = request.payload.shell
        if (shellChoice !== undefined && shellChoice !== 'platform-default') {
          const service: SessionShellService | undefined = ctx.get('sessionShell')
          const available = service?.describe().entries.some(entry => entry.id === shellChoice && entry.available)
          if (service === undefined || available !== true) {
            return err(request, {
              code: 'shell-unavailable',
              message: service === undefined
                ? 'session shell selection is not configured on this host'
                : `the "${shellChoice}" shell is unavailable on this host`,
              details: {},
            })
          }
        }
        const choices = request.payload.choices
        if (choices !== undefined && Object.keys(choices).length > 0 && ctx.get('agentPresets') === undefined) {
          return err(request, noRoster(requestedPreset ?? ''))
        }
        try {
          await ensureSession(
            sessionId, cwd, request.payload.sessionId !== undefined, requestedPreset, request.payload.modelProfile, choices,
          )
        } catch (error: unknown) {
          if (error instanceof AgentPresetConflict) {
            return err(request, {
              code: 'agent-preset-conflict',
              message: error.message,
              details: {
                sessionId: error.sessionId,
                requestedPreset: error.requestedPreset,
                ...error.existingPreset === undefined ? {} : { existingPreset: error.existingPreset },
              },
            })
          }
          const refused = presetFailure(request, error)
          if (refused !== undefined) return refused
          if (error instanceof SessionCwdConflict) {
            return err(request, {
              code: 'session-conflict',
              message: error.message,
              details: {
                sessionId: error.sessionId,
                requestedCwd: error.requestedCwd,
                ...error.existingCwd === undefined ? {} : { existingCwd: error.existingCwd },
              },
            })
          }
          if (error instanceof SubagentSessionOwnership) {
            return err(request, subagentOwnershipError(error.sessionId))
          }
          return err(request, {
            code: 'internal',
            message: `failed to create session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
        if (workspace !== undefined) {
          try {
            await workspace.attachSession(sessionId)
          } catch (error: unknown) {
            return err(request, {
              code: 'workspace-attach-failed',
              message: `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
              details: { sessionId, workspaceId: workspace.id },
            })
          }
        }
        // Echo the composition the session RUNS so a client can label it
        // without waiting for the next list refresh — the create is the commit
        // point that knows it (a caller that named none gets the default).
        // Resolved from the log for the same reason `sessionListFields()` is:
        // this handler also adopts an already-live session, and one that
        // switched while blank runs a preset its header no longer names, so
        // echoing the header would contradict both the adoption this call just
        // allowed and the row `session.list` serves for the same session.
        const created = ctx.agents.get(sessionId)
        // A birth shell choice is one durable event at session birth: it
        // persists even when it equals today's default, so a later default
        // change never shifts a session the user pinned at creation.
        if (shellChoice !== undefined && shellChoice !== 'platform-default' && created !== undefined) {
          created.session.append('session-shell/change', { entry: shellChoice })
        }
        const createdProfile = created === undefined ? undefined : resolveSessionProfile(created.session)
        const createdPolicy = created === undefined ? undefined : ctx.get('modelPolicy')?.profileOf(created.session)
        return ok(request, {
          sessionId,
          ...createdProfile === undefined ? {} : { agentProfile: createdProfile },
          ...createdPolicy === undefined ? {} : { modelProfile: createdPolicy.id },
        })
      },

      async history(request, signal) {
        const {
          sessionId, beforeSeq, maxMessages, afterSeq, maxEvents, projectionMode,
        } = request.payload
        try {
          const backward = afterSeq === undefined
          const projectionCache = ctx.get('sessionProjectionCache')
          const hasProjectionRegistry = ctx.get('sessionProjections') !== undefined
          const preferLatestCheckpoint = projectionMode === 'omit' && beforeSeq === undefined
          const canPageCold = projectionMode === 'omit'
            || !hasProjectionRegistry
            || projectionCache !== undefined
          if (projectionMode === 'only') {
            const attached = ctx.sessions.get(sessionId)
            await presenterScopeFor(sessionId, attached !== undefined
              ? attached.header
              : await detachedHeaderFor(sessionId, signal))
            let projections: SessionProjectionsBlock | undefined
            if (!hasProjectionRegistry) {
              // No registry: the capability is absent, so the response omits the
              // block exactly as the combined response does. Synthesizing an
              // empty baseline here would instead clear every client projection
              // row at or below its `asOfSeq`, including the sidebar title.
              projections = undefined
            } else if (attached !== undefined) {
              projections = projectionsFor(ctx, attached)
            } else {
              try {
                const cached = projectionCache === undefined
                  ? undefined
                  : await projectionCache.coldSnapshot(sessionId, signal)
                if (cached === undefined) throw new Error('projection cache unavailable')
                projections = cached
              } catch {
                signal?.throwIfAborted()
                const inspected = await inspectServable(sessionId, signal)
                projections = detachedProjectionsFor(ctx, inspected.events)
              }
            }
            return ok(request, {
              events: [],
              hasMore: false,
              ...projections === undefined ? {} : { projections },
            })
          }
          let source = await historySourceFor(
            sessionId,
            backward
              ? {
                ...beforeSeq === undefined ? {} : { beforeSeq },
                maxMessages: maxMessages ?? DEFAULT_MAX_MESSAGES,
                ...(preferLatestCheckpoint ? { preferLatestCheckpoint: true } : {}),
              }
              : undefined,
            canPageCold,
            signal,
          )
          // Both awaits happen BEFORE the cut. Ensuring the recorded
          // composition's standing mount is what registers its projection
          // units, so a first cold read would otherwise serve a baseline
          // missing every preset-owned key; and an attached session keeps
          // appending, so awaiting between the two reads would pair events cut
          // at N with a baseline folded to N+1.
          const scope = await presenterScopeFor(
            sessionId,
            source.kind === 'detached' ? source.header : source.session.header,
          )
          const includeProjections = projectionMode !== 'omit' && beforeSeq === undefined
          if (includeProjections
            && source.kind === 'detached'
            && source.pageHasMore !== undefined) {
            try {
              const projections = projectionCache === undefined
                ? undefined
                : await projectionCache.coldSnapshot(sessionId, signal)
              if (projectionCache !== undefined && projections === undefined) {
                throw new Error(`projection cache has no cold baseline for session "${sessionId}"`)
              }
              source = { ...source, ...projections === undefined ? {} : { projections } }
            } catch {
              // A missing or stale optional cache falls back to the existing
              // full inspection so the projection baseline remains correct.
              signal?.throwIfAborted()
              const inspected = await inspectServable(sessionId, signal)
              source = { kind: 'detached', header: inspected.meta, events: inspected.events }
            }
          }
          const forward = afterSeq === undefined
            ? undefined
            : { afterSeq, maxEvents }
          if (source.kind === 'attached') {
            // Cut against the live object in the same JavaScript turn as the
            // baseline, for the reason above.
            const projections = includeProjections ? projectionsFor(ctx, source.session) : undefined
            const page = forward === undefined
              ? attachedBackwardPage(source, beforeSeq, maxMessages ?? DEFAULT_MAX_MESSAGES, preferLatestCheckpoint)
              : attachedForwardPage(source.session, forward.afterSeq, forward.maxEvents)
            return ok(request, {
              events: presentHistoryEvents(ctx, page.events, scope),
              hasMore: page.hasMore,
              ...projections === undefined ? {} : { projections },
            })
          }
          const cut = historyCutOf(source, forward === undefined && includeProjections)
          const page = source.pageHasMore !== undefined && forward === undefined
            ? { events: presentHistoryEvents(ctx, cut.events, scope), hasMore: source.pageHasMore }
            : historyPage(
              ctx,
              cut.events,
              beforeSeq,
              maxMessages,
              scope,
              forward,
              preferLatestCheckpoint,
            )
          return ok(request, {
            events: page.events,
            hasMore: page.hasMore,
            ...cut.projections === undefined ? {} : { projections: cut.projections },
          })
        } catch (error: unknown) {
          if (error instanceof SessionNotFound) {
            return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
          }
          return err(request, {
            code: 'internal',
            message: `history unavailable for session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
      },

      async status(request) {
        const { sessionId } = request.payload
        if (sessionDeletions.has(sessionId)) {
          return err(request, {
            code: 'agent-busy',
            message: `session "${sessionId}" is being deleted`,
            details: { reason: 'SESSION_DELETING' },
          })
        }
        try {
          const attached = ctx.sessions.get(sessionId)
          if (attached !== undefined) return ok(request, attachedStatus(attached))
          const lastSeq = await coldLastSeq(sessionId)
          const resumed = ctx.sessions.get(sessionId)
          if (resumed !== undefined) return ok(request, attachedStatus(resumed))
          return ok(request, {
            sessionId,
            bootId,
            attached: false,
            running: false,
            closing: false,
            lastSeq,
            queue: [],
            jobs: [],
            interactions: [],
          })
        } catch (error: unknown) {
          if (error instanceof SessionNotFound) {
            return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
          }
          return err(request, {
            code: 'internal',
            message: `status unavailable for session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
      },

      async workStatus(request) {
        const { sessionId, messageId } = request.payload
        try {
          return ok(request, { messageId, status: await workStatusFor(sessionId, messageId) })
        } catch (error: unknown) {
          if (error instanceof SessionNotFound) {
            return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
          }
          return err(request, {
            code: 'internal',
            message: `work status unavailable for session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
      },

      async models(request) {
        const { sessionId } = request.payload
        const unavailable = sessionUnavailable(sessionId)
        if (unavailable !== undefined) return err(request, unavailable.error)
        try {
          const policyState = await modelPolicyStateFor(sessionId)
          const current = concreteTargetForView(policyState.target, policyState.routes)
            ?? await modelSelectionFor(sessionId)
          const raced = sessionUnavailable(sessionId)
          if (raced !== undefined) return err(request, raced.error)
          const catalog = await buildModelCatalog(ctx)
          const groups = catalogForProfile(catalog.groups, policyState.snapshot)
          const { failures } = catalog
          const routable = routeServed(current.provider)
          return ok(request, {
            current: { ...current },
            profile: policyState.profile,
            profiles: [...policyState.profiles],
            ...policyState.target === undefined ? {} : { target: policyState.target },
            routes: policyState.routes,
            routable,
            groups,
            failures,
          })
        } catch (error: unknown) {
          const raced = sessionUnavailable(sessionId)
          if (raced !== undefined) return err(request, raced.error)
          if (error instanceof SessionNotFound) {
            return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
          }
          if (error instanceof SubagentSessionOwnership) {
            return err(request, subagentOwnershipError(sessionId))
          }
          return err(request, {
            code: 'internal',
            message: `model selection unavailable for session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
      },

      async selectModel(request) {
        const { sessionId, provider, model, reasoningEffort } = request.payload
        const found = await activeAgentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        return (async () => {
          try {
            const resolved = await ctx.llm.resolveCallConfig({
              provider,
              model,
              ...reasoningEffort === undefined
                ? {}
                : { reasoningEffort: ReasoningEffortId(reasoningEffort) },
            })
            const selected: ModelSelection = {
              provider: resolved.provider,
              model: resolved.model,
              ...resolved.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: resolved.reasoningEffort },
            }
            ctx.get('modelPolicy')?.setTarget(found.agent.session, { kind: 'model', selection: selected })
            selectionFor(found.agent).current = selected
            try {
              await defaults.saveDefaultModelSelection?.(selected)
            } catch (error: unknown) {
              ctx.logger.warn(
                `api-proxy: the model switch applies to this session but was not saved as the default: ${String(error)}`,
              )
            }
            return ok(request, { selected: { ...selected } })
          } catch (error: unknown) {
            if (error instanceof ModelTargetNotAllowedError) {
              return err(request, {
                code: 'model-not-allowed',
                message: error.message,
                details: { profileId: error.profileId },
              })
            }
            return err(request, {
              code: 'model-unavailable',
              message: error instanceof Error ? error.message : String(error),
              details: { provider, model },
            })
          }
        })()
      },

      async selectModelTarget(request) {
        const { sessionId, target } = request.payload
        const found = await activeAgentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const policy = ctx.get('modelPolicy')
        if (policy === undefined) {
          return err(request, { code: 'internal', message: 'model policy is not configured', details: {} })
        }
        return (async () => {
          try {
            const selected = policy.concreteTarget(found.agent.session, target)
            if (selected === undefined) {
              return err(request, {
                code: 'model-unavailable',
                message: 'model route has no concrete targets',
                details: { provider: '', model: '' },
              })
            }
            const resolved = await ctx.llm.resolveCallConfig({
              provider: selected.provider,
              model: selected.model,
              ...selected.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(selected.reasoningEffort) },
            })
            const normalized: ModelSelection = {
              provider: resolved.provider,
              model: resolved.model,
              ...resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort },
            }
            const profile = policy.profileOf(found.agent.session)
            if (!policy.allowsTarget(profile, target)) {
              return err(request, {
                code: 'model-not-allowed',
                message: `model target is not allowed by profile "${profile.id}"`,
                details: { profileId: profile.id },
              })
            }
            policy.setTarget(found.agent.session, target)
            selectionFor(found.agent).current = normalized
            return ok(request, { target, selected: normalized })
          } catch (error: unknown) {
            if (error instanceof ModelTargetNotAllowedError) {
              return err(request, {
                code: 'model-not-allowed',
                message: error.message,
                details: { profileId: error.profileId },
              })
            }
            return err(request, {
              code: 'model-unavailable',
              message: error instanceof Error ? error.message : String(error),
              details: { provider: '', model: '' },
            })
          }
        })()
      },

      async selectModelProfile(request) {
        const { sessionId, profileId } = request.payload
        const found = await activeAgentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const policy = ctx.get('modelPolicy')
        if (policy === undefined) {
          return err(request, { code: 'internal', message: 'model policy is not configured', details: {} })
        }
        try {
          const preview = policy.snapshotFor(profileId)
          const target = preview.defaultTarget
          const previewSelection = target === undefined
            ? undefined
            : policy.concreteTargetForSnapshot(preview, target)
          const normalized = previewSelection === undefined ? undefined : await ctx.llm.resolveCallConfig({
            provider: previewSelection.provider,
            model: previewSelection.model,
            ...previewSelection.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: ReasoningEffortId(previewSelection.reasoningEffort) },
          })
          const snapshot = policy.setProfile(found.agent.session, profileId)
          const selected = normalized === undefined
            ? undefined
            : {
              provider: normalized.provider,
              model: normalized.model,
              ...normalized.reasoningEffort === undefined ? {} : { reasoningEffort: normalized.reasoningEffort },
            }
          if (selected !== undefined) selectionFor(found.agent).current = selected
          return ok(request, {
            profile: profileDescriptor(snapshot),
            ...target === undefined ? {} : { target },
            ...selected === undefined ? {} : { selected },
          })
        } catch (error: unknown) {
          if (error instanceof ModelTargetNotAllowedError) {
            return err(request, {
              code: 'model-not-allowed',
              message: error.message,
              details: { profileId: error.profileId },
            })
          }
          return err(request, {
            code: 'model-unavailable',
            message: error instanceof Error ? error.message : String(error),
            details: { provider: profileId, model: '' },
          })
        }
      },
      async shell(request) {
        const { sessionId } = request.payload
        const found = await activeAgentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const service: SessionShellService | undefined = ctx.get('sessionShell')
        if (service === undefined) {
          return err(request, { code: 'shell-unavailable', message: 'session shell switching is not configured on this host', details: {} })
        }
        const effective = service.effective(found.agent.session)
        const described = service.describe()
        return ok(request, {
          current: {
            entry: effective.entryId,
            label: effective.label,
            stack: effective.stack,
            ...effective.executablePath !== undefined ? { executablePath: effective.executablePath } : {},
            ...effective.degraded !== undefined ? { degraded: effective.degraded } : {},
          },
          switchable: described.switchable,
          entries: described.entries,
        })
      },

      async switchShell(request) {
        const { sessionId, entry } = request.payload
        const found = await activeAgentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const service: SessionShellService | undefined = ctx.get('sessionShell')
        if (service === undefined) {
          return err(request, { code: 'shell-unavailable', message: 'session shell switching is not configured on this host', details: {} })
        }
        try {
          return ok(request, { current: await service.switch(found.agent, entry) })
        } catch (error: unknown) {
          return err(request, { code: 'shell-unavailable', message: error instanceof Error ? error.message : String(error), details: {} })
        }
      },

      async rename(request) {
        const { sessionId, title } = request.payload
        const found = await activeAgentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const titles = ctx.get('sessionTitle')
        if (titles === undefined) {
          return err(request, { code: 'internal', message: 'renaming is unavailable: this deployment mounts no session-title service', details: {} })
        }
        try {
          const accepted = titles.rename(found.agent.session, title)
          return ok(request, { title: accepted.title, seq: accepted.eventSeq })
        } catch (error: unknown) {
          // Only the input's fault maps to title-invalid (the message is
          // product-user-visible in the rename dialog); liveness and disposal
          // races are deployment trouble, not a bad title.
          if (error instanceof SessionTitleInvalidError) {
            return err(request, {
              code: 'title-invalid',
              message: error.message,
              details: { sessionId },
            })
          }
          return err(request, {
            code: 'internal',
            message: `failed to rename session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
      },

      async fork(request) {
        const { sessionId, atSeq } = request.payload
        return serializeSessionLineage(sessionId, async () => {
          const archived = archivedSessionUnavailable(sessionId)
          if (archived !== undefined) return err(request, archived.error)
          if (sessionDeletions.has(sessionId)) {
            return err(request, {
              code: 'agent-busy',
              message: `session "${sessionId}" is being deleted`,
              details: { reason: 'SESSION_DELETING' },
            })
          }
          let source: SessionReadState
          try {
            source = await readSessionState(sessionId)
          } catch (error: unknown) {
            if (error instanceof SessionNotFound) {
              return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
            }
            return err(request, {
              code: 'internal',
              message: `fork source unavailable for session "${sessionId}": ${String(error)}`,
              details: {},
            })
          }
          const events = source.events
          if (isArchivalSession(events)) {
            return err(request, {
              code: 'agent-busy',
              message: `session "${sessionId}" is archival and read-only`,
              details: { reason: 'ARCHIVAL_SESSION' },
            })
          }
          // An in-log anchor belongs to the turn containing it and must never
          // clip backward to an earlier completed turn. Omitted and past-end
          // anchors retain the last-completed-turn shortcut.
          const lastSeq = events.at(-1)?.seq ?? -1
          const anchoredBoundary = atSeq === undefined
            ? undefined
            : events.find(e => e.type === 'turn/end' && e.seq >= atSeq)
          const boundary = anchoredBoundary
          ?? (atSeq === undefined || atSeq > lastSeq
            ? events.findLast(e => e.type === 'turn/end')
            : undefined)
          if (boundary === undefined) {
            return err(request, {
              code: 'fork-unavailable',
              message: atSeq !== undefined && atSeq <= lastSeq
                ? `session "${sessionId}" has not completed the turn containing event ${String(atSeq)}`
                : `session "${sessionId}" has no completed turn to fork from`,
              details: { sessionId },
            })
          }
          // Extend the cut through trailing out-of-band appends (session/title,
          // injections) up to the next turn/start: they are standalone events, so
          // the seed stays balanced, and the child inherits a title generated
          // right after the boundary turn.
          let cut = boundary.seq + 1
          while (cut < events.length && events[cut]?.type !== 'turn/start') cut++
          let workspace: Workspace | undefined
          try {
            workspace = await forkWorkspace(source)
          } catch (error: unknown) {
            return err(request, {
              code: 'internal',
              message: `failed to resolve fork workspace for session "${sessionId}": ${String(error)}`,
              details: {},
            })
          }
          const childId = `session-${randomUUID()}` as SessionId
          // The child inherits the parent's composition for the same reason a
          // resumed session keeps its own: the seeded history was produced under
          // those tools, and composing anything else would strand the tool calls
          // it already carries. Now that no model-facing row sits in the host
          // plane, composing nothing would leave the child with no tools at all.
          const forkComposition = await composeAgent(resolveSessionProfile(source))
          try {
            await ctx.agents.create({
              sessionId: childId,
              seed: events.slice(0, cut),
              meta: {
                ...source.header.cwd === undefined ? {} : { cwd: source.header.cwd },
                parentSession: source.id,
                seedLength: cut,
                ...forkComposition.agentProfile === undefined
                  ? {}
                  : { agentProfile: forkComposition.agentProfile },
              },
              agentOptions: agentOptions(),
              setup: forkComposition.setup,
            })
          } catch (error: unknown) {
            return err(request, {
              code: 'internal',
              message: `failed to fork session "${sessionId}": ${String(error)}`,
              details: {},
            })
          }
          // An ordinary source keeps its direct Workspace. A subagent source is
          // not listed there, so its ordinary fork joins the nearest owning
          // ancestor instead. The child is already published if attach fails.
          if (workspace !== undefined) {
            try {
              await workspace.attachSession(childId)
            } catch (error: unknown) {
              return err(request, {
                code: 'workspace-attach-failed',
                message: `session "${childId}" was forked but could not attach to workspace "${workspace.id}": ${String(error)}`,
                details: { sessionId: childId, workspaceId: workspace.id },
              })
            }
          }
          return ok(request, { sessionId: childId })
        })
      },

      async continueArchive(request) {
        const { sessionId, workspaceId, agentProfile, modelProfile } = request.payload
        // Deletion shares this lineage chain, so a continuation queued behind
        // one reads the outcome (the source is gone) instead of racing it.
        return serializeSessionLineage(sessionId, async () => {
          const archived = archivedSessionUnavailable(sessionId)
          if (archived !== undefined) return err(request, archived.error)
          let source: SessionReadState
          try {
            source = await readSessionState(sessionId)
          } catch (error: unknown) {
            if (error instanceof SessionNotFound) {
              return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
            }
            return err(request, {
              code: 'internal',
              message: `continuation source unavailable for session "${sessionId}": ${String(error)}`,
              details: {},
            })
          }
          let seed: SessionEvent[]
          try {
            seed = continuationSeedOf(source.events)
          } catch (error: unknown) {
            return err(request, {
              code: 'fork-unavailable',
              message: isArchivalSession(source.events)
                ? `session "${sessionId}" cannot be continued: ${String(error)}`
                : `session "${sessionId}" is not an imported archive`,
              details: { sessionId },
            })
          }
          let workspace: Workspace | undefined
          if (workspaceId === undefined) {
            workspace = ctx.workspaceRegistry.list().find(candidate => candidate.sessionIds.includes(source.id))
          } else {
            workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
            if (workspace === undefined) {
              return err(request, {
                code: 'workspace-not-found',
                message: `workspace "${workspaceId}" not found`,
                details: { workspaceId },
              })
            }
          }
          const cwd = workspace?.path ?? source.header.cwd ?? defaults.cwd
          const childId = `session-${randomUUID()}` as SessionId
          let resolvedProfile: string | undefined
          try {
            // A continuation is a new conversation: it composes like create,
            // and records no lineage, so deleting the archive stays possible.
            const composition = await composeAgent(agentProfile, true, modelProfile)
            resolvedProfile = composition.agentProfile
            await ctx.agents.create({
              sessionId: childId,
              seed,
              meta: {
                cwd,
                seedLength: seed.length,
                ...resolvedProfile === undefined ? {} : { agentProfile: resolvedProfile },
              },
              agentOptions: agentOptions(),
              setup: composition.setup,
            })
          } catch (error: unknown) {
            const refused = presetFailure(request, error)
            if (refused !== undefined) return refused
            return err(request, {
              code: 'internal',
              message: `failed to continue session "${sessionId}": ${String(error)}`,
              details: {},
            })
          }
          if (workspace !== undefined) {
            try {
              await workspace.attachSession(childId)
            } catch (error: unknown) {
              return err(request, {
                code: 'workspace-attach-failed',
                message: `session "${childId}" continues "${sessionId}" but could not attach to workspace "${workspace.id}": ${String(error)}`,
                details: { sessionId: childId, workspaceId: workspace.id },
              })
            }
          }
          return ok(request, {
            sessionId: childId,
            ...resolvedProfile === undefined ? {} : { agentProfile: resolvedProfile },
          })
        })
      },

      async prompt(request) {
        const { sessionId, mode, content, clientTimeZone, origin } = request.payload
        const canonicalTimeZone = clientTimeZone === undefined
          ? undefined
          : canonicalClientTimeZone(clientTimeZone)
        if (clientTimeZone !== undefined && canonicalTimeZone === undefined) {
          return err(request, {
            code: 'invalid-time-zone',
            message: 'clientTimeZone must be UTC or a valid IANA Area/Location name',
            details: { value: clientTimeZone },
          })
        }
        if (origin !== undefined && !promptOriginSchema.safeParse(origin).success) {
          return err(request, {
            code: 'bad-request',
            message: 'origin must name web, cli, or bot; a bot origin carries platform and platformUserId, and web and cli carry neither',
            details: { issues: [] },
          })
        }
        const resolved = await turnAgentFor<PromptReceipt>(request, sessionId)
        if ('refused' in resolved) return resolved.refused
        const agent = resolved.agent
        let loggedOrigin: DurablePromptOrigin | undefined
        if (origin !== undefined) {
          const asked: PromptOriginRequest = {
            ...(request.principal === undefined ? {} : { principal: request.principal }),
            sessionId,
            origin,
          }
          loggedOrigin = await ctx.waterfall(
            'llm/prompt-origin', asked, () => Promise.resolve(resolvePromptOrigin(asked)),
          )
          if (loggedOrigin === undefined) {
            return err(request, {
              code: 'origin-not-allowed',
              message: 'the declared prompt origin is not allowed for this caller',
              details: {},
            })
          }
        }
        // Request identity, the optional browser zone, and the resolved origin ride the exact durable user message.
        const source: MessageSource = {
          kind: 'user',
          rpcId: request.rpcId,
          ...(canonicalTimeZone === undefined ? {} : { clientTimeZone: canonicalTimeZone }),
          ...(loggedOrigin === undefined ? {} : { origin: loggedOrigin }),
        }
        const admit = async (): Promise<RpcResponse<PromptReceipt>> => {
          try {
            const durable = await durablePromptContent(ctx, content)
            const message: UserMessage = createUserMessage({
              content: durable.blocks,
              source: {
                ...source,
                ...(durable.files.length > 0 ? { files: durable.files } : {}),
              },
            })
            if (mode === 'steer') agent.steer(message)
            else agent.followup(message)
            const operationId = `operation:${randomUUID()}`
            rememberPromptOperation({
              operationId,
              kind: 'session.prompt',
              sessionId,
              messageId: message.id,
              acceptedAt: Date.now(),
            })
            return ok(request, { accepted: true as const, messageId: message.id, operationId })
          } catch (error: unknown) {
            if (error instanceof AttachmentError) {
              return err(request, {
                code: 'attachment-error',
                message: error.message,
                details: { reason: error.code },
              })
            }
            return err(request, {
              code: 'agent-busy',
              message: 'prompt rejected',
              details: { reason: String(error) },
            })
          }
        }
        return admit()
      },

      async attachment(request) {
        const { sessionId, attachmentId } = request.payload
        const variant = request.payload.variant ?? 'original'
        let walk: EventWalk
        try {
          const attached = ctx.sessions.get(sessionId)
          if (attached !== undefined) {
            walk = (visit) => { attached.readEvents(0, attached.seq, visit) }
          } else {
            const inspected = await inspectServable(sessionId)
            walk = (visit) => {
              for (const event of inspected.events) visit(event)
            }
          }
        } catch (error: unknown) {
          if (error instanceof SessionNotFound) {
            return err(request, {
              code: 'session-not-found',
              message: error.message,
              details: { sessionId },
            })
          }
          return err(request, {
            code: 'internal',
            message: `attachment authorization unavailable for session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
        const found = referencedImage(walk, String(attachmentId))
        if (found === undefined) {
          return err(request, {
            code: 'attachment-error',
            message: 'Image is not referenced by this session.',
            details: { reason: 'ATTACHMENT_NOT_REFERENCED' },
          })
        }
        const { ref, seq } = found
        try {
          const stored = await ctx.attachments.readImage(ref)
          const original = (): { attachment: ImageAttachmentRef; data: string; projected?: boolean } => ({
            attachment: stored.ref,
            data: Buffer.from(stored.data).toString('base64'),
          })
          if (variant !== 'model') return ok(request, original())
          // Model view: project the image the way the route that next carried
          // it receives it. An unresolvable route or policy — and a provider
          // that cannot project — serves the stored original, marked as such.
          try {
            const config = carryingCallConfig(walk, seq)
            const info = config === undefined
              ? undefined
              : await ctx.llm.resolveModelInfo(config.provider, config.model)
            if (info?.imageRequestPolicy === undefined) return ok(request, { ...original(), projected: false })
            const version = await ctx.attachments.readImageRequest(ref, info.imageRequestPolicy)
            return ok(request, {
              attachment: {
                ...ref,
                mediaType: version.mediaType,
                bytes: version.bytes,
                width: version.width,
                height: version.height,
              },
              data: Buffer.from(version.data).toString('base64'),
              projected: true,
            })
          } catch (error: unknown) {
            if (error instanceof AttachmentError && error.code === 'ATTACHMENT_PROJECTION_UNSUPPORTED') {
              return ok(request, { ...original(), projected: false })
            }
            if (error instanceof LlmError) return ok(request, { ...original(), projected: false })
            throw error
          }
        } catch (error: unknown) {
          if (error instanceof AttachmentError) {
            return err(request, {
              code: 'attachment-error',
              message: error.message,
              details: { reason: error.code },
            })
          }
          return err(request, {
            code: 'internal',
            message: 'Unable to read image attachment.',
            details: {},
          })
        }
      },

      updateQueue(request) {
        const { sessionId, itemId, action } = request.payload
        const archived = archivedSessionUnavailable(sessionId)
        if (archived !== undefined) {
          return Promise.resolve(err(request, archived.error))
        }
        if (sessionClosures.has(sessionId)) {
          return Promise.resolve(err(request, {
            code: 'agent-busy',
            message: `session "${sessionId}" is closing`,
            details: { reason: 'SESSION_CLOSING' },
          }))
        }
        if (action.kind === 'edit' && action.content.some(block => block.type !== 'text')) {
          return Promise.resolve(err(request, {
            code: 'attachment-error',
            message: 'queue edits accept text content only',
            details: { reason: 'QUEUE_EDIT_NON_TEXT' },
          }))
        }
        const agent = ctx.agents.get(sessionId)
        if (agent !== undefined && hasSubagentOwner(agent.session, agent)) {
          return Promise.resolve(err(request, subagentOwnershipError(sessionId)))
        }
        if (agent === undefined) {
          return Promise.resolve(err(request, {
            code: 'queue-item-not-found',
            message: 'queued item is no longer pending',
            details: { itemId, status: { state: 'unknown' as const } },
          }))
        }
        const target = agent.inbox.nextTurn.some(message => message.id === itemId)
          ? 'next-turn'
          : agent.inbox.nextStep.some(message => message.id === itemId) ? 'next-step' : undefined
        const message = target === undefined
          ? undefined
          : (target === 'next-turn' ? agent.inbox.nextTurn : agent.inbox.nextStep)
            .find(candidate => candidate.id === itemId)
        if (target === undefined || message === undefined) {
          return Promise.resolve(err(request, {
            code: 'queue-item-not-found',
            message: 'queued item is no longer pending',
            details: { itemId, status: workStatusIn(agent.session, itemId) },
          }))
        }
        // next-step is the steering/context lane: injected context (approval
        // notices, task completion, attached snapshots) is not a user action,
        // so only user-origin occurrences are client-mutable. next-turn keeps
        // accepting plugin follow-ups (QueueDock renders those rows).
        if (target === 'next-step' && message.source.kind !== 'user') {
          return Promise.resolve(err(request, {
            code: 'queue-item-not-user',
            message: 'next-step queue items accept user-origin messages only',
            details: { itemId },
          }))
        }
        if (action.kind === 'steer' && (target !== 'next-turn' || agent.status !== 'running')) {
          return Promise.resolve(err(request, {
            code: 'steer-unavailable',
            message: 'current turn no longer accepts steering',
            details: { itemId },
          }))
        }
        if (action.kind === 'edit') {
          agent.inbox.replace(itemId, freezeMessage({ ...message, content: action.content }))
        } else {
          agent.inbox.remove(itemId)
          if (action.kind === 'steer') agent.steer(message)
        }
        return Promise.resolve(ok(request, {
          accepted: true as const,
          messageId: itemId,
          status: workStatusIn(agent.session, itemId),
        }))
      },

      cancel(request) {
        const { sessionId } = request.payload
        const archived = archivedSessionUnavailable(sessionId)
        if (archived !== undefined) return Promise.resolve(err(request, archived.error))
        const agent = ctx.agents.get(sessionId)
        if (agent === undefined) {
          return Promise.resolve(err(request, {
            code: 'session-not-found',
            message: `session "${sessionId}" not found (not attached)`,
            details: { sessionId },
          }))
        }
        if (hasSubagentOwner(agent.session, agent)) {
          return Promise.resolve(err(request, subagentOwnershipError(sessionId)))
        }
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        return Promise.resolve(ok(request, { accepted: true as const }))
      },

      async close(request) {
        const { sessionId } = request.payload
        const agent = ctx.agents.get(sessionId)
        if (agent === undefined) {
          return err(request, {
            code: 'session-not-found',
            message: `session "${sessionId}" not found (not attached)`,
            details: { sessionId },
          })
        }
        if (hasSubagentOwner(agent.session, agent)) {
          return err(request, subagentOwnershipError(sessionId))
        }
        const parentSessionId = agent.session.header.parentSession
        let closing = sessionClosures.get(sessionId)
        if (closing === undefined) {
          closing = (async () => {
            await ctx.subagents.drainContinuableDescendants([agent])
            if (!await ctx.agents.close(sessionId)) {
              throw new Error(`agent "${sessionId}" detached before close acquired its lifecycle`)
            }
            ctx.sessions.emitClosed({
              sessionId,
              ...(parentSessionId === undefined ? {} : { parentSessionId }),
            })
          })()
          sessionClosures.set(sessionId, closing)
          void closing.finally(() => {
            if (sessionClosures.get(sessionId) === closing) sessionClosures.delete(sessionId)
          }).catch(() => undefined)
        }
        try {
          await closing
          return ok(request, { closed: true as const })
        } catch (error: unknown) {
          return err(request, {
            code: 'internal',
            message: `failed to close session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
      },

      async delete(request) {
        const { sessionId } = request.payload
        if (ctx.sessions.get(sessionId) !== undefined || sessionClosures.has(sessionId)) {
          return err(request, {
            code: 'agent-busy',
            message: `session "${sessionId}" is live; close it before deletion`,
            details: { reason: 'SESSION_MUST_BE_CLOSED' },
          })
        }
        let deletion = sessionDeletions.get(sessionId)
        if (deletion === undefined) {
          deletion = serializeSessionLineage(sessionId, async (): Promise<{ error?: RpcError }> => {
            try {
              const records = await ctx.sessionQuery.listSessions()
              const target = records.find(record => record.header.id === sessionId && record.persisted)
              if (target === undefined) {
                if (!ctx.workspaceRegistry.pendingSessionDeletionIds.includes(sessionId)) {
                  return {
                    error: {
                      code: 'session-not-found',
                      message: `session "${sessionId}" not found in persistence`,
                      details: { sessionId },
                    },
                  }
                }
                await ctx.workspaceRegistry.removeSessionReferences(sessionId)
                await ctx.workspaceRegistry.completeSessionDeletion(sessionId)
                broadcastHost({ type: 'host/session-removed', sessionId })
                return {}
              }
              const recordsById = new Map(records.map(record => [record.header.id, record]))
              const privateDescendantIds: SessionId[] = []
              const blockingChildIds: SessionId[] = []
              const pendingParents = [sessionId]
              const visitedParents = new Set<SessionId>()
              while (pendingParents.length > 0) {
                const parentId = pendingParents.shift() as SessionId
                if (visitedParents.has(parentId)) continue
                visitedParents.add(parentId)
                for (const record of records.filter(candidate => candidate.header.parentSession === parentId)) {
                  if (record.header.origin !== 'subagent') {
                    blockingChildIds.push(record.header.id)
                    continue
                  }
                  if (record.persisted) privateDescendantIds.push(record.header.id)
                  pendingParents.push(record.header.id)
                }
              }
              if (blockingChildIds.length > 0) {
                return {
                  error: {
                    code: 'session-has-children',
                    message: `session "${sessionId}" has descendants and cannot be deleted`,
                    details: { sessionId, childSessionIds: blockingChildIds },
                  },
                }
              }
              for (const childId of privateDescendantIds) {
                if (ctx.sessions.get(childId) !== undefined || sessionClosures.has(childId)) {
                  return {
                    error: {
                      code: 'agent-busy',
                      message: `subagent session "${childId}" is live; close it before deleting its parent`,
                      details: { reason: 'SESSION_MUST_BE_CLOSED' },
                    },
                  }
                }
              }
              if (ctx.sessions.get(sessionId) !== undefined) {
                return {
                  error: {
                    code: 'agent-busy',
                    message: `session "${sessionId}" became live; close it before deletion`,
                    details: { reason: 'SESSION_MUST_BE_CLOSED' },
                  },
                }
              }
              const persistence = ctx.get('sessionPersistence')
              if (persistence === undefined) {
                return { error: { code: 'internal', message: 'session deletion requires persistence', details: {} } }
              }
              const deletionIds = [...privateDescendantIds].reverse()
              deletionIds.push(sessionId)
              for (const deletionId of deletionIds) {
                const record = recordsById.get(deletionId)
                if (record?.persisted !== true) continue
                await ctx.workspaceRegistry.beginSessionDeletion(deletionId)
                await ctx.get('sessionProjectionCache')?.delete(record.header)
                await persistence.delete(deletionId)
                await ctx.workspaceRegistry.removeSessionReferences(deletionId)
                await ctx.workspaceRegistry.completeSessionDeletion(deletionId)
                broadcastHost({ type: 'host/session-removed', sessionId: deletionId })
              }
              return {}
            } catch (error: unknown) {
              return {
                error: {
                  code: 'internal',
                  message: `failed to delete session "${sessionId}": ${String(error)}`,
                  details: {},
                },
              }
            }
          })
          sessionDeletions.set(sessionId, deletion)
          void deletion.finally(() => {
            if (sessionDeletions.get(sessionId) === deletion) sessionDeletions.delete(sessionId)
          }).catch(() => undefined)
        }
        const outcome = await deletion
        return outcome.error === undefined
          ? ok(request, { deleted: true as const, attachmentsRetained: true as const })
          : err(request, outcome.error)
      },
    },

    // Human follow/stop over the live registry. The Agent fence mirrors the
    // model-facing verbs: the owner's session decides servability, and the
    // registry enforces job ownership beyond it.
    jobs: {
      async follow(request) {
        const { sessionId, jobId, offsetBytes } = request.payload
        const found = await activeAgentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const jobs = ctx.get('jobs')
        if (jobs === undefined) {
          return err(request, {
            code: 'job-unavailable',
            message: 'background jobs are unavailable in this deployment',
            details: {},
          })
        }
        try {
          const view = jobs.follow(JobId(jobId), offsetBytes ?? 0, found.agent)
          return ok(request, {
            text: view.text,
            nextOffsetBytes: view.nextOffsetBytes,
            truncated: view.truncated,
            totalBytes: view.totalBytes,
            status: view.snapshot.status,
          })
        } catch (error: unknown) {
          return err(request, {
            code: 'job-unavailable',
            message: error instanceof Error ? error.message : String(error),
            details: {},
          })
        }
      },

      async kill(request) {
        const { sessionId, jobId } = request.payload
        const found = await activeAgentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const jobs = ctx.get('jobs')
        if (jobs === undefined) {
          return err(request, {
            code: 'job-unavailable',
            message: 'background jobs are unavailable in this deployment',
            details: {},
          })
        }
        try {
          // A human stop does not claim the terminal report: the owner's
          // ordinary completion notice still flows.
          return ok(request, { result: jobs.kill(JobId(jobId), found.agent, { reported: false }) })
        } catch (error: unknown) {
          return err(request, {
            code: 'job-unavailable',
            message: error instanceof Error ? error.message : String(error),
            details: {},
          })
        }
      },

      async readOutput(request, signal) {
        // A page nobody waits for must not resume a cold session just to be discarded.
        signal?.throwIfAborted()
        const { sessionId, jobId, stream, offsetBytes, maxBytes } = request.payload
        const found = await activeAgentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const jobs = ctx.get('jobs')
        if (jobs === undefined) {
          return err(request, {
            code: 'job-unavailable',
            message: 'background jobs are unavailable in this deployment',
            details: {},
          })
        }
        try {
          const page = await jobs.readOutputPage(JobId(jobId), found.agent, {
            stream,
            offsetBytes: offsetBytes ?? 0,
            maxBytes: Math.min(maxBytes ?? JOB_OUTPUT_PAGE_BYTES, JOB_OUTPUT_PAGE_BYTES),
          })
          return ok(request, {
            text: page.text,
            nextOffsetBytes: page.nextOffsetBytes,
            totalBytes: page.totalBytes,
          })
        } catch (error: unknown) {
          return err(request, {
            code: 'job-output-unavailable',
            message: error instanceof Error ? error.message : String(error),
            details: {},
          })
        }
      },
    },

    // Paged reads of a spilled tool result: the same artifact the model reads
    // through `artifact_read`, shown to a person without a model in between.
    artifacts: {
      async read(request, signal) {
        const { sessionId, locator, cursor, maxChars } = request.payload
        const found = await activeAgentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const store = ctx.get('spillStore')
        if (store === undefined) {
          return err(request, {
            code: 'artifact-unavailable',
            message: 'artifact storage is unavailable in this deployment',
            details: {},
          })
        }
        try {
          const page = await store.readText({
            signal: signal ?? new AbortController().signal,
            locator: SpillLocator(locator),
            ...cursor !== undefined ? { cursor } : {},
            maxChars: Math.min(maxChars ?? ARTIFACT_PAGE_CHARS, ARTIFACT_PAGE_CHARS),
          })
          return ok(request, {
            text: page.text,
            ...page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {},
          })
        } catch (error: unknown) {
          return err(request, {
            code: 'artifact-unavailable',
            message: error instanceof Error ? error.message : String(error),
            details: {},
          })
        }
      },
    },

    // Voice input over the speech seam. The settings namespace owns the
    // recognizer selection; this surface resolves it per request and enforces
    // the wire intake limits before any provider sees audio.
    speech: {
      async transcribe(request, signal) {
        const speech = ctx.get('speech')
        if (speech === undefined) {
          return err(request, {
            code: 'speech-unavailable',
            message: 'speech recognition is unavailable in this deployment',
            details: {},
          })
        }
        const { wavBase64, language } = request.payload
        if (wavBase64.length > Math.ceil(SPEECH_MAX_AUDIO_BYTES / 3) * 4) {
          return err(request, {
            code: 'speech-transcription-failed',
            message: 'Audio exceeds the configured byte limit',
            details: {},
          })
        }
        let wav: Uint8Array
        try {
          const decoded = Buffer.from(wavBase64, 'base64')
          if (decoded.toString('base64') !== wavBase64) throw new Error('Audio must use canonical base64 encoding')
          if (decoded.byteLength > SPEECH_MAX_AUDIO_BYTES) throw new Error('Audio exceeds the configured byte limit')
          wav = new Uint8Array(decoded)
          validateWav(wav, { maxDurationSeconds: SPEECH_MAX_DURATION_SECONDS })
        } catch (error: unknown) {
          return err(request, {
            code: 'speech-transcription-failed',
            message: error instanceof Error ? error.message : String(error),
            details: {},
          })
        }
        try {
          const result = await speech.transcribe(
            { wav, ...(language === undefined ? {} : { language }) },
            signal,
          )
          return ok(request, { text: result.text })
        } catch (error: unknown) {
          if (signal.aborted) {
            return err(request, { code: 'cancelled', message: 'speech transcription was cancelled', details: {} })
          }
          return err(request, {
            code: 'speech-transcription-failed',
            message: error instanceof Error ? error.message : String(error),
            details: {},
          })
        }
      },

      async prepare(request) {
        const speech = ctx.get('speech')
        if (speech === undefined) {
          return err(request, {
            code: 'speech-unavailable',
            message: 'speech recognition is unavailable in this deployment',
            details: {},
          })
        }
        try {
          const preparation = await speech.prepare()
          if (!('ok' in preparation)) {
            const view: SpeechPrepareView = {
              status: preparation.status,
              ...preparation.detail === undefined ? {} : { detail: preparation.detail },
            }
            return ok(request, view)
          }
          return err(request, {
            code: 'speech-unavailable',
            message: preparation.reason === 'disabled'
              ? 'voice input is disabled (the recognizer is off)'
              : `speech recognizer "${preparation.recognizer}" is not registered`,
            details: {},
          })
        } catch (error: unknown) {
          return err(request, {
            code: 'speech-transcription-failed',
            message: error instanceof Error ? error.message : String(error),
            details: {},
          })
        }
      },
    },

    // The user-global rules editor over the globalRules seam. The service owns
    // home resolution and the write cap; this surface maps its outcomes onto
    // the wire's stable error codes.
    globalRules: {
      async read(request) {
        const globalRules = ctx.get('globalRules')
        if (globalRules === undefined) {
          return err(request, {
            code: 'global-rules-unavailable',
            message: 'the global rules editor is unavailable in this deployment',
            details: {},
          })
        }
        try {
          const view = await globalRules.read()
          return ok(request, {
            exists: view.exists,
            content: view.content,
            ...view.version === undefined ? {} : { version: view.version },
            displayPath: view.displayPath,
            maxBytes: view.maxBytes,
          })
        } catch (error: unknown) {
          return err(request, {
            code: 'global-rules-read-failed',
            message: error instanceof Error ? error.message : String(error),
            details: {},
          })
        }
      },

      async write(request) {
        const globalRules = ctx.get('globalRules')
        if (globalRules === undefined) {
          return err(request, {
            code: 'global-rules-unavailable',
            message: 'the global rules editor is unavailable in this deployment',
            details: {},
          })
        }
        const { content, expectedVersion } = request.payload
        try {
          const outcome = await globalRules.write(content, expectedVersion)
          if (outcome.ok) return ok(request, { version: outcome.version })
          if (outcome.reason === 'conflict') {
            return err(request, {
              code: 'global-rules-conflict',
              message: 'the rules file changed after it was loaded',
              details: outcome.version === undefined ? {} : { version: outcome.version },
            })
          }
          return err(request, {
            code: 'global-rules-too-large',
            message: 'content exceeds the write cap',
            details: { maxBytes: globalRules.maxBytes },
          })
        } catch (error: unknown) {
          return err(request, {
            code: 'global-rules-write-failed',
            message: error instanceof Error ? error.message : String(error),
            details: {},
          })
        }
      },
    },

    subagents: {
      async list(request, signal) {
        try {
          const entries = await ctx.subagents.listChildren(request.payload.parentSessionId, signal)
          return ok(request, {
            entries: entries.map(entry => entry.kind === 'child'
              ? {
                ...entry,
                activity: ctx.agents.get(entry.id)?.status === 'running' ? 'running' : 'inactive',
              }
              : entry),
            parentAvailable: ctx.agents.get(request.payload.parentSessionId) !== undefined,
          })
        } catch (error: unknown) {
          if (signal?.aborted || (error instanceof SubagentError && error.code === 'CANCELLED')) {
            return err(request, {
              code: 'cancelled',
              message: 'subagent catalog read was cancelled',
              details: {},
            })
          }
          if (error instanceof SubagentError && error.code === 'SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE') {
            return err(request, projectionsUnavailableError())
          }
          return err(request, {
            code: 'internal',
            message: 'subagent catalog read failed',
            details: {},
          })
        }
      },

      profiles(request) {
        const parent = ctx.agents.get(request.payload.parentSessionId)
        if (parent === undefined) {
          return Promise.resolve(err(request, {
            code: 'subagent-parent-unavailable',
            message: 'child Profiles require the exact live parent Agent',
            details: { parentSessionId: request.payload.parentSessionId },
          }))
        }
        return Promise.resolve(ok(request, { profiles: ctx.subagents.listChildProfiles(parent) }))
      },

      async history(request, signal) {
        const {
          parentSessionId, childSessionId, mode, beforeSeq, maxMessages,
        } = request.payload
        const verified = await catalogChild(ctx, {
          parentSessionId, childSessionId, mode,
        }, signal)
        if (verified.error !== undefined) return err(request, verified.error)
        // The generic-history data plane: an attached child serves its own
        // log — the resident window plus the stored tail the page needs — and
        // the registry's live watermark projections; a cold child is one
        // persistence inspection plus a detached fold.
        let header: SessionHeader
        let events: readonly SessionEvent[]
        let hasMore: boolean | undefined
        let projections: SessionProjectionsBlock | undefined
        const attached = ctx.sessions.get(childSessionId)
        try {
          if (attached === undefined) {
            const inspected = await inspectServable(childSessionId)
            header = inspected.meta
            events = inspected.events
            projections = beforeSeq === undefined
              ? subagentHistoryProjections(ctx, childSessionId, () => detachedProjectionsFor(ctx, inspected.events))
              : undefined
          } else {
            // A windowed child reads the stored tail its page needs before
            // the cut; the cut itself follows without another await.
            const source = attached.firstResidentSeq === 0
              ? { kind: 'attached' as const, session: attached }
              : await windowedSourceFor(attached, {
                ...beforeSeq === undefined ? {} : { beforeSeq },
                maxMessages: maxMessages ?? DEFAULT_MAX_MESSAGES,
              }, signal)
            if (source.kind === 'detached') {
              header = source.header
              events = source.events
              hasMore = source.pageHasMore
            } else {
              header = attached.header
              const page = attachedBackwardPage(source, beforeSeq, maxMessages ?? DEFAULT_MAX_MESSAGES, false)
              events = page.events
              hasMore = page.hasMore
            }
            projections = beforeSeq === undefined
              ? subagentHistoryProjections(ctx, childSessionId, () => projectionsFor(ctx, attached))
              : undefined
          }
        } catch (error: unknown) {
          if (signal?.aborted) {
            return err(request, {
              code: 'cancelled',
              message: 'subagent history read was cancelled',
              details: {},
            })
          }
          if (error instanceof SessionNotFound) {
            return err(request, {
              code: 'subagent-not-found',
              message: 'subagent disappeared during history read',
              details: { parentSessionId, childSessionId },
            })
          }
          return err(request, {
            code: 'internal',
            message: 'subagent history read failed',
            details: {},
          })
        }
        if (signal?.aborted) {
          return err(request, {
            code: 'cancelled',
            message: 'subagent history read was cancelled',
            details: {},
          })
        }
        if (header.parentSession !== parentSessionId) {
          return err(request, {
            code: 'subagent-unauthorized',
            message: 'subagent parent changed during history read',
            details: { childSessionId },
          })
        }
        // The verified durable address is the read-side twin of the prompt
        // authorization: a principal that opened a child view receives that
        // child's mux stream, or the view would freeze at its first snapshot.
        const streamKey = principalKey(request)
        if (streamKey !== undefined && attached !== undefined) {
          const authorized = addressedMuxAuthorizations.get(streamKey) ?? new Set<SessionId>()
          authorized.add(childSessionId)
          addressedMuxAuthorizations.set(streamKey, authorized)
          for (const subscriber of addressedMuxSubscribers.values()) {
            if (subscriber.principalKey === streamKey) subscriber.subscribe(attached)
          }
        }
        const page = hasMore === undefined
          ? historyPage(ctx, events, beforeSeq, maxMessages)
          : { events: presentHistoryEvents(ctx, events), hasMore }
        return ok(request, { ...page, ...projections === undefined ? {} : { projections } })
      },

      async prompt(request, signal) {
        const { parentSessionId, childSessionId, content, clientTimeZone } = request.payload
        const canonicalTimeZone = clientTimeZone === undefined
          ? undefined
          : canonicalClientTimeZone(clientTimeZone)
        if (clientTimeZone !== undefined && canonicalTimeZone === undefined) {
          return err(request, {
            code: 'invalid-time-zone',
            message: 'clientTimeZone must be UTC or a valid IANA Area/Location name',
            details: { value: clientTimeZone },
          })
        }
        const parent = ctx.agents.get(parentSessionId)
        if (parent === undefined) {
          return err(request, {
            code: 'subagent-parent-unavailable',
            message: `parent session "${parentSessionId}" is not live`,
            details: { parentSessionId },
          })
        }
        const verified = await catalogChild(ctx, {
          parentSessionId, childSessionId, mode: 'continuable',
        }, signal)
        if (verified.error !== undefined) return err(request, verified.error)
        try {
          const messageId = await ctx.subagents.followup(parent, childSessionId, content, {
            source: {
              kind: 'user',
              rpcId: request.rpcId,
              ...(canonicalTimeZone === undefined ? {} : { clientTimeZone: canonicalTimeZone }),
            },
            signal,
          })
          const streamKey = principalKey(request)
          const child = ctx.sessions.get(childSessionId)
          if (streamKey !== undefined && child !== undefined) {
            const authorized = addressedMuxAuthorizations.get(streamKey) ?? new Set<SessionId>()
            authorized.add(childSessionId)
            addressedMuxAuthorizations.set(streamKey, authorized)
            for (const subscriber of addressedMuxSubscribers.values()) {
              if (subscriber.principalKey === streamKey) subscriber.subscribe(child)
            }
          }
          const operationId = `operation:${randomUUID()}`
          rememberPromptOperation({
            operationId,
            kind: 'subagent.prompt',
            sessionId: childSessionId,
            messageId,
            acceptedAt: Date.now(),
          })
          return ok(request, { messageId, operationId })
        } catch (error: unknown) {
          return subagentPromptError(request, error, signal)
        }
      },

      // Deliberately no catalog, history, persistence, or parent Agent lookup:
      // the core primitive alone authorizes the durable address against the
      // live Activation, which is what keeps a live child interruptible while
      // its parent Agent is offline. Absent targets are accepted no-ops there.
      interrupt(request) {
        const { parentSessionId, childSessionId } = request.payload
        try {
          ctx.subagents.interrupt(childSessionId, { kind: 'user', parentSessionId })
        } catch (error: unknown) {
          if (error instanceof SubagentError && error.code === 'UNAUTHORIZED') {
            return Promise.resolve(err(request, {
              code: 'subagent-unauthorized',
              message: 'subagent does not belong to this parent',
              details: { childSessionId },
            }))
          }
          return Promise.resolve(err(request, {
            code: 'internal',
            message: 'subagent interrupt failed',
            details: {},
          }))
        }
        return Promise.resolve(ok(request, { accepted: true as const }))
      },
    },

    workspace: {
      async list(request) {
        await closeArchivedAgents()
        return Promise.resolve(ok(request, {
          items: ctx.workspaceRegistry.list().map(workspaceView),
          archivedSessionIds: [...ctx.workspaceRegistry.archivedSessionIds],
          pinnedSessionIds: [...ctx.workspaceRegistry.pinnedSessionIds],
        }))
      },

      async create(request) {
        const { path } = request.payload
        try {
          const { workspace, created } = await ensureWorkspace(path)
          return ok(request, { workspace: workspaceView(workspace), created })
        } catch (error: unknown) {
          // The registry rejects a path that does not resolve to an existing
          // directory (realpath ENOENT / not-a-directory) — the business
          // error of the typed-path flow, surfaced as a validation failure.
          return err(request, {
            code: 'workspace-invalid-path',
            message: `cannot create a workspace at "${path}": ${error instanceof Error ? error.message : String(error)}`,
            details: { path },
          })
        }
      },

      async rename(request) {
        const { payload } = request
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(payload.workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, payload.workspaceId)
        const title = payload.title.trim()
        // Uniqueness AND the same-title no-op both ride the create chain so
        // they observe the state left by earlier queued renames — checked
        // up front, a queued A→A could report success while an earlier A→B
        // still lands afterwards.
        const operation = workspaceCreationChain.then(async () => {
          if (title === workspace.title) return
          if (ctx.workspaceRegistry.list().some(other => other.id !== workspace.id && other.title === title)) {
            throw new WorkspaceNameConflictError(title)
          }
          await workspace.setTitle(title)
        })
        workspaceCreationChain = operation.then(() => undefined, () => undefined)
        try {
          await operation
        } catch (error: unknown) {
          if (error instanceof WorkspaceNameConflictError) {
            return err(request, {
              code: 'workspace-name-conflict',
              message: error.message,
              details: { name: error.workspaceName },
            })
          }
          throw error
        }
        return ok(request, { workspace: workspaceView(workspace) })
      },

      async delete(request) {
        const { workspaceId } = request.payload
        const operation = workspaceCreationChain.then(() =>
          ctx.workspaceRegistry.delete(brandWorkspaceId(workspaceId)))
        workspaceCreationChain = operation.then(() => undefined, () => undefined)
        if (!await operation) return workspaceNotFound(request, workspaceId)
        return ok(request, { deleted: true as const })
      },

      async insertBefore(request) {
        const { workspaceId, beforeWorkspaceId } = request.payload
        try {
          const workspaceIds = await ctx.workspaceRegistry.insertBefore(
            brandWorkspaceId(workspaceId),
            beforeWorkspaceId === undefined ? undefined : brandWorkspaceId(beforeWorkspaceId),
          )
          return ok(request, { workspaceIds: [...workspaceIds] })
        } catch (error: unknown) {
          if (!(error instanceof WorkspaceOrderInvalidError)) throw error
          return workspaceNotFound(request, error.workspaceId)
        }
      },

      async insertSessionBefore(request) {
        const { payload } = request
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(payload.workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, payload.workspaceId)
        try {
          await workspace.insertSessionBefore(payload.sessionId, payload.beforeSessionId)
        } catch (error: unknown) {
          // Only the entity's unaccounted-id rejection is the business code;
          // storage/durability failures propagate as internal errors.
          if (!(error instanceof WorkspaceMoveInvalidError)) throw error
          return err(request, {
            code: 'workspace-move-invalid',
            message: error.message,
            details: {
              workspaceId: payload.workspaceId,
              sessionId: payload.sessionId,
              ...payload.beforeSessionId === undefined ? {} : { beforeSessionId: payload.beforeSessionId },
            },
          })
        }
        return ok(request, { workspace: workspaceView(workspace) })
      },

      async archiveSession(request) {
        const { sessionId, stopActivity } = request.payload
        if (ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)) {
          return ok(request, { archivedSessionIds: [...ctx.workspaceRegistry.archivedSessionIds] })
        }
        const unavailable = sessionUnavailable(sessionId)
        if (unavailable !== undefined && !sessionArchives.has(sessionId)) return err(request, unavailable.error)
        let archive = sessionArchives.get(sessionId)
        if (archive === undefined) {
          archive = serializeSessionLineage(sessionId, async (): Promise<{ error?: RpcError }> => {
            const archiveError = (error: unknown): RpcError => {
              if (error instanceof WorkspaceActiveSessionError) {
                return {
                  code: 'agent-busy',
                  message: `session "${sessionId}" is active and cannot be archived`,
                  details: {
                    reason: 'SESSION_ACTIVE',
                    activities: error.activities.map(sessionActivityView),
                  },
                }
              }
              if (error instanceof WorkspaceUnknownSessionError) {
                return { code: 'session-not-found', message: error.message, details: { sessionId } }
              }
              return {
                code: 'internal',
                message: `failed to archive session "${sessionId}": ${String(error)}`,
                details: {},
              }
            }
            const session = ctx.sessions.get(sessionId)
            const agent = ctx.agents.get(sessionId)
            let archiveCommitted = false
            if (session !== undefined && agent?.session === session) {
              if (hasSubagentOwner(session, agent)) {
                return { error: subagentOwnershipError(sessionId) }
              }
              try {
                await ctx.workspaceRegistry.archiveSession(
                  sessionId,
                  stopActivity === true ? { stopActivity: true } : {},
                )
                archiveCommitted = true
              } catch (error: unknown) {
                return { error: archiveError(error) }
              }
              if (stopActivity === true) {
                // The registry dispatched the stops with the durable archive
                // set already written; the cancelled work settles through the
                // pre-step gate, and the archived-agent idle close owns the
                // detach and its closed notification, so an explicit close
                // here would only race that path.
                return {}
              }
              try {
                await ctx.get('subagents')?.drainContinuableDescendants([agent])
                const closed = await ctx.agents.closeIfIdle(sessionId)
                if (closed !== 'closed') {
                  await ctx.workspaceRegistry.unarchiveSession(sessionId)
                  return {
                    error: {
                      code: 'agent-busy',
                      message: closed === 'busy'
                        ? `session "${sessionId}" became active before it could be archived`
                        : `session "${sessionId}" is no longer attached`,
                      details: { reason: closed === 'busy' ? 'SESSION_ACTIVE' : 'SESSION_NOT_ATTACHED' },
                    },
                  }
                }
                ctx.sessions.emitClosed({
                  sessionId,
                  ...(session.header.parentSession === undefined ? {} : { parentSessionId: session.header.parentSession }),
                })
              } catch (error: unknown) {
                try {
                  await ctx.workspaceRegistry.unarchiveSession(sessionId)
                } catch (rollbackError: unknown) {
                  return {
                    error: {
                      code: 'internal',
                      message: `failed to close session "${sessionId}" before archiving: ${String(error)}; archive rollback failed: ${String(rollbackError)}`,
                      details: {},
                    },
                  }
                }
                return {
                  error: {
                    code: 'internal',
                    message: `failed to close session "${sessionId}" before archiving: ${String(error)}`,
                    details: {},
                  },
                }
              }
            }
            if (!archiveCommitted) try {
              await ctx.workspaceRegistry.archiveSession(
                sessionId,
                stopActivity === true ? { stopActivity: true } : {},
              )
              return {}
            } catch (error: unknown) {
              return { error: archiveError(error) }
            }
            return {}
          })
          sessionArchives.set(sessionId, archive)
          // The Host stream treats a disposed session as deleted unless an
          // explicit close owns the id. Archiving closes an idle Agent but
          // keeps the durable Session, so share that close fence here.
          const closeFence = archive.then(() => undefined, () => undefined)
          sessionClosures.set(sessionId, closeFence)
          void archive.finally(() => {
            if (sessionArchives.get(sessionId) === archive) sessionArchives.delete(sessionId)
            if (sessionClosures.get(sessionId) === closeFence) sessionClosures.delete(sessionId)
          }).catch(() => undefined)
        }
        const outcome = await archive
        return outcome.error === undefined
          ? ok(request, { archivedSessionIds: [...ctx.workspaceRegistry.archivedSessionIds] })
          : err(request, outcome.error)
      },

      async unarchiveSession(request) {
        const { sessionId } = request.payload
        const unavailable = sessionUnavailable(sessionId)
        if (unavailable !== undefined) return err(request, unavailable.error)
        try {
          await ctx.workspaceRegistry.unarchiveSession(sessionId)
        } catch (error: unknown) {
          return err(request, {
            code: 'internal',
            message: `failed to unarchive session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
        return ok(request, { archivedSessionIds: [...ctx.workspaceRegistry.archivedSessionIds] })
      },

      async archiveAllSessions(request) {
        const { workspaceId } = request.payload
        let archived: readonly SessionId[]
        try {
          const result = await ctx.workspaceRegistry.archiveAllSessions(brandWorkspaceId(workspaceId))
          if (result === undefined) return workspaceNotFound(request, workspaceId)
          archived = result
        } catch (error: unknown) {
          if (error instanceof WorkspaceActiveSessionsError) {
            return err(request, {
              code: 'workspace/sessions-active',
              message: error.message,
              details: {
                workspaceId,
                sessions: error.sessions.map(session => ({
                  sessionId: session.sessionId,
                  activity: session.activity.map(sessionActivityView),
                })),
              },
            })
          }
          return err(request, {
            code: 'internal',
            message: `failed to archive the sessions of workspace "${workspaceId}": ${String(error)}`,
            details: {},
          })
        }
        // The registry wrote every member in one durable write; the idle
        // Agents of the archived sessions close through the same sweep
        // workspace.list runs, so the rows go cold together.
        await closeArchivedAgents()
        return ok(request, {
          archivedSessionIds: [...ctx.workspaceRegistry.archivedSessionIds],
          newlyArchivedSessionIds: [...archived],
        })
      },

      async pinSession(request) {
        const { sessionId } = request.payload
        try {
          await ctx.workspaceRegistry.pinSession(sessionId)
        } catch (error: unknown) {
          if (error instanceof WorkspaceArchivedSessionPinError) {
            return err(request, {
              code: 'agent-busy',
              message: error.message,
              details: { reason: 'SESSION_ARCHIVED' },
            })
          }
          if (error instanceof WorkspaceUnknownSessionError) {
            return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
          }
          return err(request, {
            code: 'internal',
            message: `failed to pin session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
        return ok(request, { pinnedSessionIds: [...ctx.workspaceRegistry.pinnedSessionIds] })
      },

      async unpinSession(request) {
        const { sessionId } = request.payload
        try {
          await ctx.workspaceRegistry.unpinSession(sessionId)
        } catch (error: unknown) {
          return err(request, {
            code: 'internal',
            message: `failed to unpin session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
        return ok(request, { pinnedSessionIds: [...ctx.workspaceRegistry.pinnedSessionIds] })
      },
    },

    workspaceFiles: {
      watchFiles: watchFilesStream,
      async list(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        const path = request.payload.path ?? ''
        try {
          return ok(request, await listWorkspaceFiles(workspace.path, path, signal))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, path, error, signal)
        }
      },

      async search(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId, query, include, exclude } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          return ok(request, await searchWorkspaceFiles(ctx.get('subprocess'), workspace.path, query, signal, {
            ...(include === undefined ? {} : { include }),
            ...(exclude === undefined ? {} : { exclude }),
          }))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, '.', error, signal)
        }
      },

      async read(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId, path, encoding } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          return ok(request, await readWorkspaceFile(workspace.path, path, signal, encoding === undefined ? {} : { encoding }))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, path, error, signal)
        }
      },

      async stat(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId, path } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          return ok(request, await statWorkspaceFile(workspace.path, path, signal))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, path, error, signal)
        }
      },

      async readBytes(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId, path, offset, length } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          return ok(request, await readWorkspaceFileBytes(workspace.path, path, {
            ...offset === undefined ? {} : { offset },
            ...length === undefined ? {} : { length },
          }, signal))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, path, error, signal)
        }
      },

      async readBinary(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId, path } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          return ok(request, await readWorkspaceBinary(workspace.path, path, signal))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, path, error, signal)
        }
      },


    },

    workspaceGit: {
      async status(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          return ok(request, await workspaceGitStatus(workspace.path, signal))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, '.', error, signal)
        }
      },

      async commits(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId, limit = 50 } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          return ok(request, await workspaceGitCommits(workspace.path, limit, signal))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, '.', error, signal)
        }
      },

      async diff(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId, path, staged = false } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          return ok(request, await workspaceGitDiff(workspace.path, path, staged, signal))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, path ?? '.', error, signal)
        }
      },

      async commitFiles(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId, hash } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          return ok(request, await workspaceGitCommitFiles(workspace.path, hash, signal))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, '.', error, signal)
        }
      },

      async commitDiff(request, signal) {
        const worldError = workspaceWorldError()
        if (worldError !== undefined) return err(request, worldError)
        const { workspaceId, hash, path } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          return ok(request, await workspaceGitCommitDiff(workspace.path, hash, path, signal))
        } catch (error: unknown) {
          return workspaceInspectionFailure(request, workspaceId, path, error, signal)
        }
      },
    },

    host: {
      describe(request) {
        // TODO: version should read apps/cli's package.json; placeholder for now.
        const selection = defaults.defaultModelSelection()
        return Promise.resolve(ok(request, {
          bootId,
          version: '0.0.1',
          // Same source as session.create's fallback: the UI's default project
          // must match where an unspecified-cwd session actually lands.
          cwd: defaults.cwd,
          // Read live for the same reason: this is what the NEXT session will
          // start from, so a saved default has to be what it reports.
          provider: selection.provider,
          model: selection.model,
          attachedSessions: ctx.agents.list().length,
          canOpenPath: canOpenPaths(),
          // Optional governor: the tier it resolved tells clients what
          // enforcement backs the resource board (absent when unmounted).
          ...(ctx.get('governor') as { overview(): { tier: 'cgroup' | 'rlimit' | 'observe' } } | undefined) !== undefined
            ? { resourceGovernor: { tier: (ctx.get('governor') as { overview(): { tier: 'cgroup' | 'rlimit' | 'observe' } }).overview().tier } }
            : {},
          // Shell registry snapshot for creation-time selection: boot-stable
          // (restart-applied settings, boot-time probing), absent when this
          // host composes no session-shell service.
          ...((): { shell?: {
            default: { entry: string; label: string; stack: 'bash' | 'pwsh'; executablePath?: string | undefined }
            switchable: boolean
            entries: readonly { id: string; label: string; stack: 'bash' | 'pwsh'; available: boolean; resolvedPath?: string; reason?: string }[]
          } } => {
            const service: SessionShellService | undefined = ctx.get('sessionShell')
            if (service === undefined) return {}
            const described = service.describe()
            const effective = service.defaultEffective()
            return {
              shell: {
                default: {
                  entry: effective.entryId,
                  label: effective.label,
                  stack: effective.stack,
                  ...effective.executablePath !== undefined ? { executablePath: effective.executablePath } : {},
                },
                switchable: described.switchable,
                entries: described.entries,
              },
            }
          })(),
        }))
      },

      async pickDirectory(request, signal) {
        const capability = ctx.directoryPicker.capability()
        if (capability.kind !== 'native') {
          return err(request, {
            code: 'directory-picker-unavailable',
            message: `host.pickDirectory needs the native capability; the composed picker serves "${capability.kind}"`,
            details: { capability: capability.kind },
          })
        }
        try {
          const path = await capability.pick(signal)
          return ok(request, { path })
        } catch (error: unknown) {
          if (signal.aborted) {
            return err(request, {
              code: 'cancelled',
              message: 'directory picker was aborted',
              details: {},
            })
          }
          return err(request, {
            code: 'internal',
            message: `directory picker failed: ${error instanceof Error ? error.message : String(error)}`,
            details: {},
          })
        }
      },

      async listDirectory(request, signal) {
        const capability = ctx.directoryPicker.capability()
        if (capability.kind !== 'browse') {
          return err(request, {
            code: 'directory-picker-unavailable',
            message: `host.listDirectory needs the browse capability; the composed picker serves "${capability.kind}"`,
            details: { capability: capability.kind },
          })
        }
        try {
          // The carrier's signal follows the caller: a disconnect or timeout
          // stops the backend's directory scan instead of outliving it.
          return ok(request, await capability.list(request.payload.path, signal))
        } catch (error: unknown) {
          // An abort is the caller's own timeout/disconnect, not a server
          // failure — same code pickDirectory and command.execute report.
          if (signal.aborted) {
            return err(request, { code: 'cancelled', message: 'directory listing was aborted', details: {} })
          }
          return err(request, directoryError(error))
        }
      },

      async createDirectory(request) {
        const capability = ctx.directoryPicker.capability()
        if (capability.kind !== 'browse') {
          return err(request, {
            code: 'directory-picker-unavailable',
            message: `host.createDirectory needs the browse capability; the composed picker serves "${capability.kind}"`,
            details: { capability: capability.kind },
          })
        }
        try {
          return ok(request, { path: await capability.createDirectory(request.payload.path, request.payload.name) })
        } catch (error: unknown) {
          return err(request, directoryError(error))
        }
      },

      async openPath(request, signal) {
        return openWirePath(request, request.payload.path, signal)
      },
    },

    goals: {
      // Mutations only — the read side is the 'goal' session projection.
      // Every verb resolves the session's agent (agentFor: implicit cold
      // resume, the command.* precedent) and acknowledges with the new CAS
      // ref; the committed goal/change event carries the whole value to every
      // client through the projection frames.
      async create(request) {
        const { objective, maxGoalRounds } = request.payload
        return mutateGoal(request, (goals, agent) => goals.create(agent, {
          objective,
          ...(maxGoalRounds !== undefined ? { maxGoalRounds } : {}),
        }))
      },

      async edit(request) {
        const { ref, objective, maxGoalRounds } = request.payload
        return mutateGoal(request, (goals, agent) => goals.edit(agent, ref, {
          ...(objective !== undefined ? { objective } : {}),
          ...(maxGoalRounds !== undefined ? { maxGoalRounds } : {}),
        }))
      },

      async pause(request) {
        return mutateGoal(request, (goals, agent) => goals.pause(agent, request.payload.ref))
      },

      async resume(request) {
        return mutateGoal(request, (goals, agent) => goals.resume(agent, request.payload.ref))
      },

      async complete(request) {
        return mutateGoal(request, (goals, agent) => goals.complete(agent, request.payload.ref))
      },

      async clear(request) {
        const found = await activeAgentFor(request.payload.sessionId)
        if ('error' in found) return err(request, found.error)
        const goals = goalServiceFor(found.agent)
        if ('error' in goals) return err(request, goals.error)
        try {
          goals.clear(found.agent, request.payload.ref)
          return ok(request, { cleared: true as const })
        } catch (error: unknown) {
          return goalError(request, error)
        }
      },
    },

    agentPresets: {
      // A deployment with no roster answers with an empty list rather than an
      // error: composing no presets is a valid deployment, and the browser
      // simply offers no choice.
      async list(request) {
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return ok(request, { presets: [], authorable: false, hasDocument: false })
        const defaultId = presets.defaultId
        return ok(request, {
          presets: (await presets.list()).map(preset => ({
            id: preset.id,
            trust: preset.trust,
            isDefault: preset.id === defaultId,
            ...preset.name === undefined ? {} : { name: preset.name },
            ...preset.description === undefined ? {} : { description: preset.description },
            ...preset.permissionPreset === undefined ? {} : { permissionPreset: preset.permissionPreset },
            ...preset.supervisionMode === undefined ? {} : { supervisionMode: preset.supervisionMode },
            ...preset.broken === undefined ? {} : { broken: preset.broken },
          })),
          authorable: presets.authorable,
          hasDocument: canOpenPaths(),
        })
      },

      // Authoring is privileged (see PRIVILEGED_METHODS in dsh-client-connection):
      // a composition names the plugins a session runs, so reading one is
      // reconnaissance, and copy/remove/openDocument manage the roster and
      // drive the host desktop.
      async read(request) {
        const { agentPreset } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return err(request, noRoster(agentPreset))
        try {
          const preset = await presets.resolve(agentPreset)
          return ok(request, {
            agentPreset: preset.id,
            trust: preset.trust,
            content: await presets.read(preset.id),
            ...preset.name === undefined ? {} : { name: preset.name },
            ...preset.description === undefined ? {} : { description: preset.description },
          })
        } catch (error: unknown) {
          return err(request, presetError(agentPreset, error))
        }
      },

      async copy(request) {
        const { from, agentPreset, name } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return err(request, noRoster(agentPreset))
        try {
          await presets.copy(from, agentPreset, name)
          return ok(request, { agentPreset })
        } catch (error: unknown) {
          return err(request, presetError(agentPreset, error))
        }
      },

      async openDocument(request, signal) {
        const { agentPreset } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return err(request, noRoster(agentPreset))
        try {
          const preset = await presets.resolve(agentPreset)
          // Same line as copy/remove draw: the shipped install is not the
          // user's to manage, and pointing an editor into it invites edits an
          // upgrade will silently overwrite.
          if (preset.trust !== 'user') {
            throw new PresetNotWritableError(preset.id, 'it ships with the deployment')
          }
          // The id resolved against the Host's own roots is what selects the
          // directory — no browser payload carries a path in either direction
          // unless the deployment has no opener to hand it to.
          const directory = dirname(preset.path)
          if (!canOpenPaths()) return ok(request, { opened: false as const, path: directory })
          return await openPath(request, directory, signal)
        } catch (error: unknown) {
          return err(request, presetError(agentPreset, error))
        }
      },

      async remove(request) {
        const { agentPreset } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return err(request, noRoster(agentPreset))
        try {
          await presets.remove(agentPreset)
          return ok(request, {})
        } catch (error: unknown) {
          return err(request, presetError(agentPreset, error))
        }
      },

      // What a picker offers before a session starts. Composing the Profile's
      // rows is what this read shares with a cold transcript read: the rows
      // declare the choices, and no agent, session, or turn starts here.
      async choices(request) {
        const { agentPreset } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return err(request, noRoster(agentPreset))
        try {
          const preset = await presets.resolve(agentPreset)
          return ok(request, {
            agentPreset: preset.id,
            trust: preset.trust,
            choices: await presets.choices(preset.id),
          })
        } catch (error: unknown) {
          return err(request, presetError(agentPreset, error))
        }
      },
    },

    tools: {
      // The registry decides what a plan holds and when a change conflicts;
      // this surface looks the session up and carries the answer.
      plan(request) {
        const { sessionId, draft } = request.payload
        const tools = ctx.get('tools')
        const agent = ctx.agents.get(sessionId)
        const response = tools === undefined ? err<ToolPlanReadValue>(request, noToolRegistry(sessionId))
          : agent === undefined ? err<ToolPlanReadValue>(request, notAttached(sessionId))
            : planAnswer(request, () => ok<ToolPlanReadValue>(request, { sessionId, plan: tools.toolPlan(agent, draft) ?? null }))
        return Promise.resolve(response)
      },

      applyPlan(request) {
        const { sessionId, draft } = request.payload
        const tools = ctx.get('tools')
        const agent = ctx.agents.get(sessionId)
        const response = tools === undefined ? err<ToolPlanWriteValue>(request, noToolRegistry(sessionId))
          : agent === undefined ? err<ToolPlanWriteValue>(request, notAttached(sessionId))
            : planAnswer(request, () => ok<ToolPlanWriteValue>(request, { sessionId, plan: tools.applyToolPlan(agent, draft) }))
        return Promise.resolve(response)
      },
    },

    skills: {
      // Skill lookup never creates or resumes an agent: the session address
      // resolves to a canonical cwd from the host-resident session header, and
      // the view scope is the live agent or the preset's standing key.
      async list(request) {
        const { sessionId } = request.payload
        const session = ctx.sessions.get(sessionId)
        if (session === undefined) {
          return err(request, {
            code: 'session-not-found',
            message: `session "${sessionId}" not found (not attached)`,
            details: { sessionId },
          })
        }
        if (session.header.cwd === undefined) {
          // Every served session records its project at create time; a
          // cwd-less header is a pre-project legacy log (not served).
          return err(request, { code: 'internal', message: `session "${sessionId}" has no project cwd`, details: {} })
        }
        const cwd = session.header.cwd
        // The host registry is layered per scope and serves every session. A
        // composition may still realm-mount its own registry instead; that
        // instance is invisible to host contexts, so address it through the
        // live agent (`agents.get` keeps the no-side-effect stance above).
        const live = ctx.agents.get(sessionId)
        const presets = ctx.get('agentPresets')
        const scoped = live === undefined ? undefined : presets?.serviceFor(live, 'skills')
        // Same stance as the commands domain: a missing service means no
        // composition mounts dsh-skill, not an empty catalog. `ctx.get` also
        // keeps this handler independent of the gateway plugin's inject list
        // (an undeclared `ctx.skills` property read fails the reflect proxy).
        const skillRegistry = scoped ?? ctx.get('skills')
        if (skillRegistry === undefined) {
          return err(request, { code: 'internal', message: 'skill registry is absent: neither this session\'s agent preset nor the host composition mounts @deepseek-ai/dsh-skill', details: {} })
        }
        // The scope presenters resolve in — the live agent, else the recorded
        // preset's standing key, else the global layer — so a cold session's
        // '/' popup lists the catalog its composition actually serves.
        const scope = await presenterScopeFor(sessionId, session.header)
        try {
          const skills = await skillRegistry.list({ cwd, scope })
          return ok(request, {
            skills: skills.map(skill => ({
              name: skill.name,
              description: skill.description,
              ...skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse },
            })),
          })
        } catch (error: unknown) {
          return err(request, { code: 'internal', message: `skill listing failed: ${String(error)}`, details: {} })
        }
      },
    },

    settings: {
      describe(request) {
        const settings = ctx.get('settings')
        if (settings === undefined) return Promise.resolve(err(request, settingsAbsent()))
        const exposed = exposedNamespaces()
        return Promise.resolve(ok(request, {
          writable: settings.writable,
          hasDocument: settings.documentPath !== undefined,
          namespaces: settings.describe({ redactSecrets: true })
            .filter(descriptor => exposed.has(String(descriptor.ns)))
            .map(namespaceView),
        }))
      },
      async openDocument(request, signal) {
        const settings = ctx.get('settings')
        if (settings === undefined) return err(request, settingsAbsent())
        if (isAborted(signal)) {
          return err(request, {
            code: 'cancelled',
            message: 'settings document open was aborted',
            details: {},
          })
        }
        let path: string | undefined
        try {
          path = await settings.prepareDocument()
        } catch (error: unknown) {
          if (isAborted(signal)) {
            return err(request, {
              code: 'cancelled',
              message: 'settings document preparation was aborted',
              details: {},
            })
          }
          return err(request, {
            code: 'internal',
            message: `settings document preparation failed: ${error instanceof Error ? error.message : String(error)}`,
            details: {},
          })
        }
        if (path === undefined) {
          return err(request, {
            code: 'internal',
            message: 'settings provider has no local document to open',
            details: {},
          })
        }
        if (isAborted(signal)) {
          return err(request, {
            code: 'cancelled',
            message: 'settings document open was aborted',
            details: {},
          })
        }
        return openTextFile(request, path, signal)
      },
      update: request => settingsWrite(request, request.payload.ns, 'update', request.payload.patch, request.payload.expectedRevision),
      replace: request => settingsWrite(request, request.payload.ns, 'replace', request.payload.section, request.payload.expectedRevision),
      mutate: request => settingsWrite(request, request.payload.ns, 'mutate', request.payload.ops, request.payload.expectedRevision),
    },

    credentials: {
      async describe(request) {
        const credentials = ctx.get('credentials')
        if (credentials === undefined) return err(request, credentialsAbsent())
        if (request.payload.refs.length > CREDENTIALS_DESCRIBE_MAX_REFS) {
          return err(request, {
            code: 'bad-request',
            message: `credentials.describe accepts at most ${CREDENTIALS_DESCRIBE_MAX_REFS} references per batch`,
            details: { issues: [] },
          })
        }
        const entries = await Promise.all(request.payload.refs.map(async (ref) => {
          const info = await credentials.describe(credentialRef(ref))
          const view: CredentialView = {
            configured: info.configured,
            ...info.source === undefined ? {} : { source: info.source },
            writable: info.writable,
            ...info.masked === undefined ? {} : { masked: info.masked },
          }
          return [ref, view] as const
        }))
        return ok(request, { credentials: Object.fromEntries(entries) })
      },

      async set(request) {
        const credentials = ctx.get('credentials')
        if (credentials === undefined) return err(request, credentialsAbsent())
        const { ref, value } = request.payload
        try {
          await credentials.set(credentialRef(ref), value)
        } catch (error: unknown) {
          return err(request, {
            code: 'credential-rejected',
            message: error instanceof Error ? error.message : String(error),
            details: { ref },
          })
        }
        return ok(request, {})
      },

      async unset(request) {
        const credentials = ctx.get('credentials')
        if (credentials === undefined) return err(request, credentialsAbsent())
        const { ref } = request.payload
        try {
          await credentials.unset(credentialRef(ref))
        } catch (error: unknown) {
          return err(request, {
            code: 'credential-rejected',
            message: error instanceof Error ? error.message : String(error),
            details: { ref },
          })
        }
        return ok(request, {})
      },
    },

    llm: {
      providers(request) {
        const registered = ctx.llm.listProviders()
        const active = new Set(registered.map(provider => provider.id))
        const directory = ctx.llm.listConfigurableProviders()
        const declared = new Set(directory.map(entry => entry.provider))
        const views: ConfigurableProviderView[] = directory.map(entry => ({
          provider: entry.provider,
          displayName: entry.displayName,
          settingsNs: entry.settingsNs,
          settingsPath: [...entry.settingsPath],
          active: active.has(entry.provider),
          ...entry.declared === undefined ? {} : { declared: entry.declared },
        }))
        // Routes registered without a directory declaration still appear —
        // they exist and serve models — just with no settings address. No
        // adapter claimed them, so nothing can say whether they are shipped.
        for (const provider of registered) {
          if (declared.has(provider.id)) continue
          views.push({
            provider: provider.id,
            displayName: provider.name,
            settingsNs: '',
            settingsPath: [],
            active: true,
          })
        }
        return Promise.resolve(ok(request, { providers: views }))
      },

      async models(request) {
        return ok(request, await buildModelCatalog(ctx))
      },

      modelProfiles(request) {
        const policy = ctx.get('modelPolicy')
        if (policy === undefined) {
          return Promise.resolve(ok(request, {
            defaultProfileId: UNRESTRICTED_MODEL_PROFILE_ID,
            profiles: [{
              id: UNRESTRICTED_MODEL_PROFILE_ID,
              name: 'Unrestricted',
              description: 'All registered concrete models and routes are allowed.',
              unrestricted: true,
            }],
          }))
        }
        return Promise.resolve(ok(request, {
          defaultProfileId: policy.defaultProfileId(),
          profiles: policy.listProfiles().map(profile => ({ ...profile })),
        }))
      },

      async discoverModels(request, signal) {
        const { settingsNs, provider, mode, baseURL, api, apiKey } = request.payload
        try {
          const models = await ctx.llm.discoverModels(settingsNs, {
            ...provider === undefined ? {} : { provider },
            ...mode === undefined ? {} : { mode },
            ...baseURL === undefined ? {} : { baseURL },
            ...api === undefined ? {} : { api },
            ...apiKey === undefined ? {} : { apiKey },
            ...signal === undefined ? {} : { signal },
          })
          return ok(request, { models })
        } catch (error: unknown) {
          // Every failure here is the user's next move, not a transport fault:
          // a wrong endpoint, a rejected key, or a protocol with no listing all
          // end at the same place — fill the models in by hand. The details
          // repeat only what the caller already sent, never the credential.
          return err(request, {
            code: 'model-discovery-failed',
            message: error instanceof Error ? error.message : String(error),
            details: { settingsNs, ...baseURL === undefined ? {} : { baseURL } },
          })
        }
      },
    },

    events: {
      mux(request, signal) {
        const queue = new FrameQueue<RpcRequest<MuxFrame>>(streamQueueMaxFrames)
        muxQueues.add(queue)
        const streamKey = principalKey(request)
        const authorized = streamKey === undefined
          ? undefined
          : addressedMuxAuthorizations.get(streamKey)
        const addressedSessions = new Set<SessionId>(
          Object.keys(request.payload.since ?? {})
            .filter(sessionId => authorized?.has(sessionId as SessionId)) as SessionId[],
        )
        const jobs = ctx.get('jobs')
        // Per-session open-call table for result-view pairing. Bounded by the
        // per-turn call count: entries clear on turn/end; a table miss (stream
        // opened mid-turn) pairs through the newest logged call with that id.
        const liveOpenCalls = new Map<SessionId, Map<string, { name: string; args: unknown }>>()
        const replayCuts = new Map<SessionId, number>()
        const bufferedEvents: Array<{ session: Session; event: SessionEvent }> = []
        const createdDuringBootstrap: Session[] = []
        let bootstrapping = true
        const visibleSession = (session: Session): boolean => session.header.origin === undefined
          || addressedSessions.has(session.id)
        const visibleSessionId = (sessionId: SessionId): boolean => ordinarySessionId(sessionId)
        const pageToken = request.payload.page
        let pageFace: PageMuxFace | undefined
        if (pageToken !== undefined) {
          pageFace = { queue, visible: sessionId => visibleSessionId(sessionId) || addressedSessions.has(sessionId) }
          const faces = pageStreams.get(pageToken) ?? new Set<PageMuxFace>()
          faces.add(pageFace)
          pageStreams.set(pageToken, faces)
        }

        const sessionEventFrame = (
          session: Session,
          event: SessionEvent,
          openCalls: Map<SessionId, Map<string, { name: string; args: unknown }>>,
        ): RpcRequest<MuxFrame> => {
          if (event.type === 'tool/call') {
            const data = event.data as ToolCallData
            try {
              let table = openCalls.get(session.id)
              if (table === undefined) openCalls.set(session.id, table = new Map<string, { name: string; args: unknown }>())
              table.set(data.callId, { name: data.name, args: JSON.parse(data.arguments) })
            } catch {
              // Unparseable model arguments: leave the table unset; the result view soft-falls.
            }
          } else if (event.type === 'turn/end') {
            openCalls.delete(session.id)
          }
          const view = viewFor(
            ctx, event,
            callId => openCalls.get(session.id)?.get(callId) ?? callArgsBelow(session, callId, event.seq),
            ctx.agents.get(session.id),
          )
          return frame({ type: 'session/event', sessionId: session.id, event, ...view === undefined ? {} : { view } })
        }

        const pushSessionEvent = (session: Session, event: SessionEvent): void => {
          if (!visibleSession(session)) return
          queue.push(sessionEventFrame(session, event, liveOpenCalls))
        }

        const subscribeWithReplay = (session: Session, replayAll = false): void => {
          if (!visibleSession(session)) return
          const cut = session.seq - 1
          replayCuts.set(session.id, cut)
          subscribeSession(queue, session)
          const cursor = request.payload.since?.[session.id] ?? (replayAll ? -1 : undefined)
          if (cursor === undefined) return
          session.readEvents(cursor + 1, cut + 1, (event) => { pushSessionEvent(session, event) })
        }

        const jobsFrame = (session: Session): RpcRequest<MuxFrame> | undefined => {
          if (!visibleSession(session)) return undefined
          const views = jobs === undefined ? [] : jobViews(jobs.list(ctx.agents.get(session.id)))
          return views.length === 0
            ? undefined
            : frame({ type: 'session/jobs', sessionId: session.id, jobs: views })
        }

        const pushJobs = (session: Session): void => {
          const envelope = jobsFrame(session)
          if (envelope !== undefined) queue.push(envelope)
        }

        addressedMuxSubscribers.set(queue, {
          principalKey: streamKey,
          subscribe: (session) => {
            if (addressedSessions.has(session.id)) return
            addressedSessions.add(session.id)
            subscribeWithReplay(session, true)
            pushJobs(session)
          },
        })

        const disposers = [
          ctx.on('session/event', (session: Session, event: SessionEvent) => {
            if (bootstrapping) bufferedEvents.push({ session, event })
            else pushSessionEvent(session, event)
          }),
          ctx.on('compaction/progress', ({ session, compactionId, phase, text }) => {
            if (!visibleSession(session)) return
            queue.push(frame({
              type: 'compaction/progress',
              sessionId: session.id,
              compactionId,
              phase,
              text,
            }))
          }),
          ctx.on('session/created', (session: Session) => {
            if (session.header.origin === 'subagent') return
            if (bootstrapping) createdDuringBootstrap.push(session)
            else {
              subscribeWithReplay(session)
              pushJobs(session)
            }
          }),
          ctx.on('session/disposed', (session: Session) => {
            if (!visibleSession(session)) return
            addressedSessions.delete(session.id)
            liveOpenCalls.delete(session.id)
          }),
          ...jobs === undefined ? [] : [jobs.onJobsChanged((owner) => {
            if (owner !== undefined) {
              if (!visibleSession(owner.session)) return
              // The exact owner instance the fence compares against, so the
              // push stays correct even while that Agent's scope is tearing
              // down and a lookup by id would already miss.
              queue.push(frame({ type: 'session/jobs', sessionId: owner.id, jobs: jobViews(jobs.list(owner)) }))
              return
            }
            // An unowned task is visible to every caller, so every subscribed
            // session's set changed with it.
            for (const session of ctx.sessions.list()) {
              if (!visibleSession(session)) continue
              queue.push(frame({
                type: 'session/jobs',
                sessionId: session.id,
                jobs: jobViews(jobs.list(ctx.agents.get(session.id))),
              }))
            }
          })],
        ]
        const sessions = ctx.sessions.list().filter(visibleSession)
        const bootstrapSessions = new Set(sessions)
        for (const session of sessions) replayCuts.set(session.id, session.seq - 1)
        for (let index = 0; index < createdDuringBootstrap.length; index++) {
          const session = createdDuringBootstrap[index] as Session
          bootstrapSessions.add(session)
          replayCuts.set(session.id, session.seq - 1)
        }
        const transientFrames: RpcRequest<MuxFrame>[] = []
        for (const pending of pendingQuestions.values()) {
          if (visibleSessionId(pending.sessionId)) transientFrames.push(questionRequestedFrame(pending))
        }
        // Refresh recovery: still-pending approval questions replay with their
        // stable rpcId so a reconnecting client can still answer them.
        for (const pending of pendingApprovals.values()) {
          if (visibleSessionId(pending.sessionId)) transientFrames.push(requestedFrame(pending))
        }
        // Queue and background-job snapshots are process-local baselines; they
        // replay on every open independently of durable event cursors.
        for (const session of bootstrapSessions) {
          const agent = ctx.agents.get(session.id)
          if (agent?.session === session && agent.inbox.hasPending) {
            transientFrames.push(frame({ type: 'session/queue', sessionId: session.id, items: queueItems(agent) }))
          }
          const envelope = jobsFrame(session)
          if (envelope !== undefined) transientFrames.push(envelope)
        }
        bootstrapping = false
        for (const buffered of bufferedEvents) {
          if (buffered.event.seq > (replayCuts.get(buffered.session.id) ?? -1)) {
            pushSessionEvent(buffered.session, buffered.event)
          }
        }
        queue.seed((function* (): Generator<RpcRequest<MuxFrame>> {
          const replayOpenCalls = new Map<SessionId, Map<string, { name: string; args: unknown }>>()
          for (const session of bootstrapSessions) {
            const cut = replayCuts.get(session.id) ?? -1
            yield frame({ type: 'session/subscribed', sessionId: session.id, lastSeq: cut })
            const cursor = request.payload.since?.[session.id]
            if (cursor === undefined) continue
            const replay: SessionEvent[] = []
            session.readEvents(cursor + 1, cut + 1, (event) => { replay.push(event) })
            for (const event of replay) yield sessionEventFrame(session, event, replayOpenCalls)
          }
          yield* transientFrames
        })())
        return queue.iterate(signal, () => {
          muxQueues.delete(queue)
          addressedMuxSubscribers.delete(queue)
          if (pageToken !== undefined && pageFace !== undefined) releasePageStream(pageToken, pageFace)
          for (const dispose of disposers) dispose()
        })
      },

      host(_request, signal) {
        const queue = new FrameQueue<RpcRequest<HostFrame>>(streamQueueMaxFrames)
        const committedWorkspaces = ctx.workspaceRegistry.list()
        const committedWorkspaceIds = new Set(
          committedWorkspaces.map(workspace => String(workspace.id)),
        )
        let committedWorkspaceOrder = committedWorkspaces.map(workspace => workspace.id)
        // Frame-dedup baseline, same posture as committedWorkspaceIds: the
        // stream opens against the current set; workspace.list re-baselines
        // reconnecting clients, so only later changes need frames.
        let archivedSessionIds = ctx.workspaceRegistry.archivedSessionIds
        let pinnedSessionIds = ctx.workspaceRegistry.pinnedSessionIds
        const disposers = [
          ctx.on('session/created', (session: Session) => {
            if (session.header.origin === 'subagent') return
            queue.push(frame({
              type: 'host/session-added',
              sessionId: session.id,
              // Derived at frame time like summarize(); a just-created session
              // has run no turn yet, so this is constantly true in practice.
              blank: sessionBlank(session),
              // Including cwd lets the client group the new session without refreshing the list.
              ...sessionListFields(session.header),
            }))
          }),
          // An archival import persists without attaching, so it never
          // reaches `session/created`; announce the settled header instead.
          ctx.on('session/imported', (header: SessionHeader) => {
            queue.push(frame({
              type: 'host/session-added',
              sessionId: header.id,
              blank: false,
              ...sessionListFields(header),
            }))
          }),
          ctx.on('session/disposed', (session: Session) => {
            if (session.header.origin === 'subagent') return
            queue.push(frame(sessionClosures.has(session.id)
              ? { type: 'host/session-status', sessionId: session.id, running: false }
              : { type: 'host/session-removed', sessionId: session.id }))
          }),
          ctx.on('agent/status', ({ agent, status }: { agent: Agent; status: AgentStatus }) => {
            if (agent.session.header.origin === 'subagent') return
            queue.push(frame({ type: 'host/session-status', sessionId: agent.id, running: status === 'running' }))
          }),
          ctx.on('agent/error', ({ agent, error }: { agent: Agent; error: unknown }) => {
            if (agent.session.header.origin === 'subagent') return
            queue.push(frame({ type: 'host/agent-error', sessionId: agent.id, message: errorChain(error) }))
          }),
          ctx.on('domain/changed', (change) => {
            if (change.domain !== 'workspace') return
            if (change.table === '') {
              if (change.operation !== 'put') return
              const state = workspaceDomainState.parse(change.value)
              const orderChanged = state.workspaceIds.length === committedWorkspaceOrder.length
                && state.workspaceIds.every(workspaceId => committedWorkspaceIds.has(String(workspaceId)))
                && state.workspaceIds.some((workspaceId, index) => workspaceId !== committedWorkspaceOrder[index])
              for (const workspaceId of state.workspaceIds) {
                if (committedWorkspaceIds.has(workspaceId)) continue
                const workspace = ctx.workspaceRegistry.get(workspaceId)
                if (workspace === undefined) {
                  throw new Error(`committed workspace registry references missing workspace "${workspaceId}"`)
                }
                committedWorkspaceIds.add(workspaceId)
                queue.push(frame({ type: 'host/workspace-changed', workspace: workspaceView(workspace) }))
              }
              committedWorkspaceOrder = [...state.workspaceIds]
              if (orderChanged) {
                queue.push(frame({
                  type: 'host/workspace-order-changed',
                  workspaceIds: [...state.workspaceIds],
                }))
              }
              if (state.archivedSessionIds.length !== archivedSessionIds.length
                || state.archivedSessionIds.some((id, index) => id !== archivedSessionIds[index])) {
                archivedSessionIds = state.archivedSessionIds
                queue.push(frame({
                  type: 'host/archived-sessions-changed',
                  archivedSessionIds: [...state.archivedSessionIds],
                }))
              }
              if (state.pinnedSessionIds.length !== pinnedSessionIds.length
                || state.pinnedSessionIds.some((id, index) => id !== pinnedSessionIds[index])) {
                pinnedSessionIds = state.pinnedSessionIds
                queue.push(frame({
                  type: 'host/pinned-sessions-changed',
                  pinnedSessionIds: [...state.pinnedSessionIds],
                }))
              }
              return
            }
            if (change.table !== 'workspaces') return
            if (change.operation === 'deleted') {
              if (!committedWorkspaceIds.delete(change.key)) return
              queue.push(frame({
                type: 'host/workspace-removed',
                workspaceId: change.key as WorkspaceId,
              }))
              return
            }
            if (!committedWorkspaceIds.has(change.key)) return
            // Existing-entity table writes are complete attach/touch commits.
            // A new entity's first put waits for the global registry write above.
            queue.push(frame({
              type: 'host/workspace-changed',
              workspace: changedWorkspaceView(change.key, change.value),
            }))
          }),
          // Allowlisted host events ride one verbatim wrapper frame each. The
          // allowlist is api-remotes', and `ctx.remote.$on` is the consumer
          // face; nothing here projects, redacts, or renames.
          ...API_REMOTE_FORWARDED_EVENTS.map(name => ctx.on(
            name,
            // The allowlist's shape assertion proves each name is a real,
            // non-scoped, void-returning event, so the rest-parameter handler
            // satisfies every member of the union `on` accepts here;
            // assertJsonArgs proves the payload is JSON-safe before it queues.
            ((...args: unknown[]) => {
              queue.push(frame({
                type: 'host/remote-event',
                event: name,
                args: assertJsonArgs(name, args),
              }))
            }),
          )),
        ]
        hostQueues.add(queue)
        return queue.iterate(signal, () => {
          hostQueues.delete(queue)
          for (const dispose of disposers) dispose()
        })
      },







      terminal: terminalStream,

      hold: holdStream,

      browser: browserStream,

      streams(request, signal) {
        const page = request.payload.page
        const queue = new FrameQueue<RpcRequest<StreamsFrame>>(streamQueueMaxFrames)
        const face: EntityStreamFace = { queue }
        const faces = entityStreamFaces.get(page) ?? new Set<EntityStreamFace>()
        faces.add(face)
        entityStreamFaces.set(page, faces)
        return queue.iterate(signal, () => { releaseEntityStreamFace(page, face) })
      },

      streamsOpen(request) {
        const { page, family } = request.payload
        const faces = entityStreamFaces.get(page)
        if (faces === undefined || faces.size === 0) {
          return Promise.resolve(err(request, {
            code: 'stream-channel-absent',
            message: `page "${page}" holds no live entity-stream downlink`,
            details: { page },
          }))
        }
        if (entitySubsOfPage(page) >= entityStreamSubsMaxPerPage) {
          return Promise.resolve(err(request, {
            code: 'stream-sub-limit-reached',
            message: `page "${page}" already holds ${String(entityStreamSubsMaxPerPage)} open entity-stream subscriptions`,
            details: { limit: entityStreamSubsMaxPerPage },
          }))
        }
        const sub = `sub-${randomUUID()}`
        const deliver = (payload: StreamsFrame): void => {
          const envelope = frame(payload)
          for (const face of faces) face.queue.push(envelope)
        }
        const controller = new AbortController()
        const entry: EntitySubEntry = { sub, page, controller, deliver }
        entitySubs.set(sub, entry)
        deliver({ type: 'sub/ready', sub })
        const principal = request.principal
        const withPrincipal = <R extends RpcRequest<unknown>>(request: R): R => ({
          ...request,
          ...(principal === undefined ? {} : { principal }),
        })
        const producer = family === 'terminal'
          ? terminalStream(withPrincipal({
            rpcId: RpcId(randomUUID()),
            payload: request.payload.payload,
          }), controller.signal)
          : family === 'hold'
            ? holdStream(withPrincipal({
              rpcId: RpcId(randomUUID()),
              payload: request.payload.payload,
            }), controller.signal)
            : family === 'browser'
              ? browserStream(withPrincipal({
                rpcId: RpcId(randomUUID()),
                payload: request.payload.payload,
              }), controller.signal)
              : watchFilesStream(withPrincipal({
                rpcId: RpcId(randomUUID()),
                payload: request.payload.payload,
              }), controller.signal)
        void (async () => {
          try {
            for await (const envelope of producer) {
              deliver({ type: 'sub/frame', sub, frame: envelope.payload })
            }
            deliver({ type: 'sub/end', sub })
          } catch {
            // Mid-producer impl failure mirrors the SSE carrier's failure
            // posture: one family stream/error frame, then the substream end.
            deliver({ type: 'sub/frame', sub, frame: { type: 'stream/error', error: { code: 'internal', message: 'event stream failed', details: {} } } })
            deliver({ type: 'sub/end', sub })
          } finally {
            if (entitySubs.get(sub) === entry) entitySubs.delete(sub)
          }
        })()
        return Promise.resolve(ok(request, { sub }))
      },

      streamsClose(request) {
        const { page, sub } = request.payload
        const entry = entitySubs.get(sub)
        if (entry !== undefined && entry.page === page) {
          entitySubs.delete(sub)
          entry.controller.abort()
        }
        return Promise.resolve(ok(request, {}))
      },

      adopt(request) {
        const { page, sessionIds } = request.payload
        const previous = pageAdoptions.get(page)
        if (previous !== undefined) {
          for (const sessionId of previous) {
            if (sessionIds.includes(sessionId)) continue
            unadoptPage(page, sessionId)
          }
        }
        if (sessionIds.length === 0) pageAdoptions.delete(page)
        else {
          const next = new Set(sessionIds)
          for (const sessionId of sessionIds) {
            unadoptPage(page, sessionId)
            const adopters = sessionAdopters.get(sessionId) ?? []
            adopters.push(page)
            sessionAdopters.set(sessionId, adopters)
          }
          pageAdoptions.set(page, next)
        }
        return Promise.resolve(ok(request, {}))
      },

    },

    downloads: {
      async sessionLog(request, signal) {
        // Clean error path first: missing services answer 500 and a missing
        // root artifact 404 before any zip byte is produced. The root content
        // read here is reused as the first zip entry, so nothing is read twice.
        const deps = sessionLogExportDeps(ctx)
        if (deps.sessionQuery === undefined || deps.sessionPersistence === undefined || deps.attachments === undefined) {
          return new Response(
            'session log export is unavailable: missing session-query, session-persistence, or attachments service',
            { status: 500 },
          )
        }
        if (!deps.sessionPersistence.supportsRawArtifacts) {
          return new Response(
            'session log export is unavailable: the persistence backend does not expose per-session raw artifacts',
            { status: 501 },
          )
        }
        const ready: SessionLogExportReady = {
          sessionQuery: deps.sessionQuery,
          sessionPersistence: deps.sessionPersistence,
          attachments: deps.attachments,
          sessions: deps.sessions,
        }
        let root: SessionRawArtifact | undefined
        try {
          await flushLiveSessionLog(deps, request.sessionId, signal)
          root = await deps.sessionPersistence.readRaw(request.sessionId, signal)
          signal.throwIfAborted()
        } catch {
          signal.throwIfAborted()
          // Root preparation failure: answer 500 without echoing the error,
          // which may carry absolute host paths into the browser error bar.
          return new Response('session log export failed to prepare the stored artifact', { status: 500 })
        }
        if (root === undefined) {
          return new Response('session not found', { status: 404 })
        }
        return new Response(
          streamSessionLogZip(
            ready,
            root,
            request.sessionId,
            request.includeDescendants === true,
            sessionExportCompressionLevel,
            signal,
          ),
          {
            headers: {
              'content-type': 'application/zip',
              'content-disposition': `attachment; filename="${sessionLogZipFilename(request.sessionId)}"`,
            },
          },
        )
      },

      async sessionMarkdown(request, signal) {
        // Clean error path first: a missing session-query service answers 500,
        // an absent Session 404, and any other read failure an opaque 500
        // before any byte is produced.
        const sessionQuery = ctx.get('sessionQuery')
        if (sessionQuery === undefined) {
          return new Response('session markdown export is unavailable: missing session-query service', { status: 500 })
        }
        let events: SessionEvent[]
        try {
          signal.throwIfAborted()
          events = (await sessionQuery.readSession(request.sessionId)).events
          signal.throwIfAborted()
        } catch (error: unknown) {
          signal.throwIfAborted()
          // Absence is session-query's decision: match its stable error code.
          if (isSessionNotFound(error)) return new Response('session not found', { status: 404 })
          // Every other failure stays opaque: the message may carry absolute
          // host paths into the browser toast.
          return new Response('session markdown export failed to read the stored log', { status: 500 })
        }
        return new Response(formatSessionMarkdown(events), {
          headers: {
            'content-type': 'text/markdown; charset=utf-8',
            'content-disposition': `inline; filename="${sessionMarkdownFilename(request.sessionId)}"`,
          },
        })
      },

      async pluginPackage(request, signal) {
        return pluginExportResponse(
          {
            baseUrl: ctx.baseUrl,
            packageName: request.packageName,
            maxBytes: pluginExportMaxBytes,
            ...(defaults.pluginExportPack === undefined ? {} : { pack: defaults.pluginExportPack }),
          },
          signal,
        )
      },
    },

    respond(message: ClientResponse): Promise<RpcReceipt> {
      // Route by the echoed rpcId (the wire correlation): approvals first,
      // then questions — the two registries share one id space of UUIDs.
      const approval = pendingApprovals.get(message.rpcId)
      if (approval !== undefined) {
        if (!message.result.ok) return Promise.resolve({ accepted: false, reason: 'bad-response' })
        const parsed = approvalResponsePayloadSchema.safeParse(message.result.value)
        // The payload's audit correlation must match the entry the rpcId routed
        // to — a mismatched answer is malformed, not merely late.
        if (!parsed.success || parsed.data.approvalId !== approval.approvalId || parsed.data.sessionId !== approval.sessionId) {
          return Promise.resolve({ accepted: false, reason: 'bad-response' })
        }
        // A picked choice must be one the request offered, and only a request
        // that offered choices takes one: anything else is a malformed answer.
        const choice = parsed.data.choice
        if (choice !== undefined && (approval.choices === undefined || parsed.data.outcome !== 'allowed-once' || !approval.choices.some(option => option.id === choice))) {
          return Promise.resolve({ accepted: false, reason: 'bad-response' })
        }
        approval.resolve(choice === undefined ? parsed.data.outcome : { outcome: 'allowed-once', choice })
        return Promise.resolve({ accepted: true })
      }
      const pending = pendingQuestions.get(message.rpcId)
      if (pending === undefined) return Promise.resolve({ accepted: false, reason: 'not-pending' })
      if (!message.result.ok) {
        if (message.result.error.code !== 'cancelled') {
          return Promise.resolve({ accepted: false, reason: 'bad-response' })
        }
        claimQuestion(pending, 'cancelled')
        pending.reject(new UserQuestionError(
          'the user cancelled ask_user_question', 'ASK_CANCELLED'))
        return Promise.resolve({ accepted: true })
      }
      const parsed = questionResponsePayloadSchema.safeParse(message.result.value)
      if (!parsed.success) {
        return Promise.resolve({ accepted: false, reason: 'bad-response' })
      }
      const payload: QuestionResponsePayload = {
        sessionId: parsed.data.sessionId,
        answer: {
          answers: parsed.data.answer.answers.map(answer => ({
            id: answer.id,
            selected: answer.selected,
            ...(answer.custom === undefined ? {} : { custom: answer.custom }),
          })),
        },
      }
      if (!matchesQuestions(payload, pending)) {
        return Promise.resolve({ accepted: false, reason: 'bad-response' })
      }
      claimQuestion(pending, 'answered')
      pending.resolve(payload.answer)
      return Promise.resolve({ accepted: true })
    },
  }
}
