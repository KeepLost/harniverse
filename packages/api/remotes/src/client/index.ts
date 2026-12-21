/** Platform-neutral assembly of generated Host Remote contributions. */

import type { Context } from '@deepseek-ai/cordis'
import commandsRemote from '@deepseek-ai/dsh-commands/remote'
import goalsRemote from '@deepseek-ai/dsh-goal/remote'
import dynamicRemote from '@deepseek-ai/dsh-cordis-host-runner/remote'
import fileReferencesRemote from '@deepseek-ai/dsh-file-reference/remote'
import pluginInventoryRemote from '@deepseek-ai/dsh-host-plugin-inventory/remote'
import officialSessionImportRemote from '@deepseek-ai/dsh-host-official-session-import/remote'
import skinLibraryRemote from '@deepseek-ai/dsh-host-skin-library/remote'
import capabilityManagementRemote from '@deepseek-ai/dsh-host-capability-management/remote'
import messageFeedbackRemote from '@deepseek-ai/dsh-message-feedback/remote'
import readAloudRemote from '@deepseek-ai/dsh-read-aloud/remote'
import pluginReferencesRemote from '@deepseek-ai/dsh-plugin-reference/remote'
import sessionReferencesRemote from '@deepseek-ai/dsh-session-reference/remote'
import schedulerRemote from '@deepseek-ai/dsh-scheduler/remote'
import sessionReadingRemote from '@deepseek-ai/dsh-client-session-reading/remote'
import governorRemote from '@deepseek-ai/dsh-governor/remote'
import queueRemote from '@deepseek-ai/dsh-queue/remote'
import peerHostRemote from '@deepseek-ai/dsh-peer-host/remote'
import networkAuthorityRemote from '@deepseek-ai/dsh-network-authority/remote'
import remoteHostsRemote from '@deepseek-ai/dsh-remote-hosts/remote'
import workspaceFileWriteRemote from '@deepseek-ai/dsh-workspace-file-write/remote'
import chatBotsRemote from '@deepseek-ai/dsh-chat-manager/remote'
import mcpUserConfigRemote from '@deepseek-ai/dsh-mcp-user-config/remote'
import webRemote from '@deepseek-ai/dsh-web/remote'
import type { TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'

export type { TypertClientRemote as ClientRemote } from '@deepseek-ai/dsh-typert-protocol'
export type {
  CapabilityCatalogEntry,
  CapabilityCatalogSnapshot,
  CapabilityCompositionChange,
  CapabilityCompositionSnapshot,
  CapabilityConfigValue,
  CapabilityConfigurationField,
  CapabilityCustomizationDescriptor,
  CapabilityPlan,
  CapabilityPlanBlocker,
  CapabilityMemberCatalogEntry,
  CapabilityMemberDescriptor,
  CapabilityOverride,
  CapabilityRuntimeEntry,
  CapabilityRuntimeStatus,
  CapabilitySelectionValue,
  SessionCapabilitySnapshot,
  CapabilityTarget,
} from '@deepseek-ai/dsh-host-capability-management/types'
export type {
  PluginDiagnosticFinding,
  PluginDiagnosticReport,
  PluginInventorySnapshot,
} from '@deepseek-ai/dsh-host-plugin-inventory/types'
export type {
  OfficialImportFailureReason,
  OfficialImportOutcome,
  OfficialImportResult,
  OfficialImportTarget,
  OfficialSessionCandidate,
  OfficialSessionFormat,
  OfficialSessionScan,
  OfficialSessionStatus,
  OfficialSessionUnreadable,
  OfficialSessionUnreadableReason,
} from '@deepseek-ai/dsh-host-official-session-import/types'
export type {} from '@deepseek-ai/dsh-commands/remote'
export type {} from '@deepseek-ai/dsh-goal/remote'
export type {} from '@deepseek-ai/dsh-file-reference/remote'
export type {} from '@deepseek-ai/dsh-host-plugin-inventory/remote'
export type {} from '@deepseek-ai/dsh-host-official-session-import/remote'
export type {
  ImportPackResult,
  PutWallpaperResult,
  SkinBackground,
  SkinColorScheme,
  SkinDefinition,
  SkinGradientLayer,
  SkinGradientStop,
  SkinLibraryLimits,
  SkinLibrarySnapshot,
  SkinName,
  SkinPackRejection,
  SkinSource,
  WallpaperEntry,
  WallpaperMime,
  WallpaperRejectionReason,
} from '@deepseek-ai/dsh-host-skin-library/types'
export type {} from '@deepseek-ai/dsh-host-skin-library/remote'
export type {} from '@deepseek-ai/dsh-host-capability-management/remote'
export type {} from '@deepseek-ai/dsh-message-feedback/remote'
export type {} from '@deepseek-ai/dsh-read-aloud/remote'
export type {} from '@deepseek-ai/dsh-plugin-reference/remote'
export type {} from '@deepseek-ai/dsh-session-reference/remote'
export type {} from '@deepseek-ai/dsh-client-session-reading/remote'
export type {} from '@deepseek-ai/dsh-workspace-file-write/remote'
export type {} from '@deepseek-ai/dsh-chat-manager/remote'
// The forwarded-event allowlist's selection seat: without it in the consumer's
// compilation face `TypertRemoteEvent` is `never` and every `$on` call fails.
export type { ApiRemoteForwardedEvent } from '../types.ts'
// The owner packages' client-safe `./types` exports supply the `Events`
// signatures `$on` hands to a listener, so a consumer reads the very
// declaration the Host emits rather than a flattened restatement of it.
export type {} from '@deepseek-ai/dsh-commands/types'
export type {} from '@deepseek-ai/dsh-cordis-host-runner/types'
export type {} from '@deepseek-ai/dsh-credentials/types'
export type {} from '@deepseek-ai/dsh-llm/types'
export type {} from '@deepseek-ai/dsh-agent-presets/types'
export type {} from '@deepseek-ai/dsh-settings/types'

/**
 * The carrier's Client-facing types, re-exported so a business package names one
 * assembly package instead of both this facade and the Connection plugin. Type-only:
 * the carrier's runtime values stay behind their own module edge.
 */
export type {
  BrowserStreamFrame,
  ClientResponse, ConfigurableProviderView, ConnectionAuthenticationSource, ConnectionHandle, ConnectionSinks, ContentBlock,
  CredentialView, DirectoryListing, DiscoveredModelView, HistoryEntry, HoldStreamFrame, HostFrame, IApiClient,
  MessageId, ModelCatalogFailure, ModelProviderGroup, ModelReasoningEffort, ModelSelection,
  ModelProfileDescriptor, ModelRouteDescriptor, ModelTarget,
  MuxFrame, PromptContentPart, QuestionResponsePayload, QueueAction, RpcError, RpcId, RpcReceipt, TerminalStreamFrame,
  MachineTarget, MachineTargetSource,
  RpcRequest, RpcResponse, RpcResult, SessionId, SessionModels, SessionSearchItem,
  SessionSummary, SessionWorkDelivery, SessionWorkStatus, SettingsNamespaceView, SettingsPathOpView, SkillEntry, StreamChunk,
  SubagentAddress, SubagentCatalog, JobView, ToolCallView, ToolEventView, ToolResultView,
  WorkspaceId, WorkspaceView,
  WorkspaceFileEntry, WorkspaceFileWatchFrame, WorkspaceGitCommit, WorkspaceGitCommitFile, WorkspaceGitCommitRef,
  WorkspaceGitStatusEntry,
} from '@deepseek-ai/dsh-client-connection/client'
export type {} from '@deepseek-ai/dsh-api-gateway/client'
export type {} from '@deepseek-ai/dsh-cordis-host-runner/remote'

// The payload vocabulary of the selected namespaces, re-exported so a Client
// contribution can name what it sends and receives without importing a Host
// package: this assembly is the one place both planes legitimately meet.
export type {
  ApprovalRequestId,
  CordisHalfState,
  CordisDynamicPackageId,
  CordisDynamicPluginId,
  CordisDynamicPluginRunId,
  CordisDynamicRunMode,
  CordisInspectMethodManifest,
  CordisInspectPlatform,
  CordisInspectProviderManifest,
  CordisInspectProviderView,
  CordisInspectQueryRequest,
  CordisInspectQueryResolution,
  CordisInspectQueryResolved,
  CordisInspectRequestId,
  CordisInspectResolveAck,
  CordisRunDiagnostic,
  CordisRunStatus,
  DynamicCordisClientSource,
  DynamicCordisHostHalfResult,
  DynamicCordisInventoryRow,
  DynamicCordisInvokeResult,
  DynamicCordisPackage,
  DynamicCordisRequestResolved,
  DynamicCordisResolveAck,
  DynamicCordisRetracted,
  DynamicCordisRunRequest,
  DynamicCordisRunResolution,
  DynamicCordisRunAttempt,
  DynamicCordisRunResponse,
  DynamicCordisStopResponse,
  DynamicCordisUndefineReceipt,
  RequestRunOutcome,
} from '@deepseek-ai/dsh-cordis-host-runner/types'
// The JSON vocabulary those payloads are built from, re-exported for the same
// reason: a Client contribution names what it sends without importing a Host
// package, and this assembly is where both planes legitimately meet.
export type { JsonValue } from '@deepseek-ai/dsh-session/types'
export type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference/types'
export type { PluginMentionCandidate } from '@deepseek-ai/dsh-plugin-reference/types'
export type { SessionReferenceMentionCandidate } from '@deepseek-ai/dsh-session-reference/types'
export type { ReadAloudStatus, ReadingPlan, ReadingTarget, SegmentAudio, SegmentRequest } from '@deepseek-ai/dsh-read-aloud/types'
export type {
  WorkspaceFileEncodingSource,
  WorkspaceFileOpenResult,
  WorkspaceFileSaveRequest,
  WorkspaceFileSaveResult,
  WorkspaceFileStatResult,
  WorkspaceFileWriteErrorCode,
  WorkspaceFileWriteFailure,
} from '@deepseek-ai/dsh-workspace-file-write/types'
export type {
  AddChatBotInput,
  ChatBotErrorCode,
  ChatBotFailure,
  ChatBotIdInput,
  ChatBotModelView,
  ChatBotSecretView,
  ChatBotSettingsPatch,
  ChatBotSettingsView,
  ChatBotState,
  ChatBotsSnapshot,
  ChatBotView,
  ChatBridgeStatus,
  ChatOwnerCode,
  ChatOwnerView,
  ChatPlatformField,
  ChatPlatformView,
  CheckChatBotResult,
  UnpairOwnerInput,
  UpdateChatBotInput,
} from '@deepseek-ai/dsh-chat-manager/types'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Generated Remote namespaces selected by this Client assembly. */
    remote: TypertClientRemote
  }
}

/** Required service: the typed Client Remote contribution mount. */
export const inject = ['remote']

/**
 * Mount the Host capabilities explicitly selected for this Client assembly.
 * @param ctx - Client Cordis root carrying the typed API service.
 * @returns disposer after every selected Remote namespace is ready.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  const disposers: Array<() => Promise<void>> = []
  try {
    for (const contribution of [
      commandsRemote,
      goalsRemote,
      dynamicRemote,
      fileReferencesRemote,
      pluginInventoryRemote,
      officialSessionImportRemote,
      skinLibraryRemote,
      capabilityManagementRemote,
      messageFeedbackRemote,
      readAloudRemote,
      pluginReferencesRemote,
      sessionReferencesRemote,
      schedulerRemote,
      sessionReadingRemote,
      governorRemote,
      queueRemote,
      remoteHostsRemote,
      peerHostRemote,
      networkAuthorityRemote,
      workspaceFileWriteRemote,
      chatBotsRemote,
      mcpUserConfigRemote,
      webRemote,
    ]) {
      disposers.push(await ctx.remote.$mount(contribution))
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) await dispose()
    throw error
  }
  // Unwound in reverse mount order, so a namespace never outlives one mounted
  // after it.
  return async () => {
    for (const dispose of disposers.reverse()) await dispose()
  }
}
