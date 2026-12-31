/**
 * RPC method registry and signature-derived generics. The map
 * registers only client-request methods (respond is a client-response, so it is absent);
 * map keys are the wire path segments (POST /api/session.list).
 */

import type { SessionsApi } from './sessions.ts'
import type { HostApi } from './host.ts'
import type { WorkspaceApi } from './workspace.ts'
import type { AgentPresetsApi } from './agent-presets.ts'
import type { ToolsApi } from './tools.ts'
import type { SkillsApi } from './skills.ts'
import type { GoalsApi } from './goals.ts'
import type { SettingsApi } from './settings.ts'
import type { CredentialsApi } from './credentials.ts'
import type { LlmApi } from './llm.ts'
import type { SubagentsApi } from './subagents.ts'
import type { RpcResponse } from './rpc.ts'
import type { AuthenticationCapability } from '@deepseek-ai/dsh-authentication'
import type { ApiApi } from './contract.ts'
import type { ApiMethodDescription } from './contract.ts'
import type { OperationsApi } from './operations.ts'
import type { JobsApi } from './jobs.ts'
import type { SpeechApi } from './speech.ts'
import type { GlobalRulesApi } from './global-rules.ts'
import type { WorkspaceFilesApi } from './workspace-files.ts'
import type { EventsApi } from './events.ts'
import type { WorkspaceGitApi } from './workspace-git.ts'
import type { UsageApi } from './usage.ts'
import type { ArtifactsApi } from './artifacts.ts'

/**
 * Method name → method signature. Signatures are the single source of truth; payload/value
 * types are always derived from here. A method may declare a trailing AbortSignal after the
 * request (command.execute): the carrier passes its request signal, never a wire field.
 */
export interface RpcMethodMap {
  'api.describe': ApiApi['describe']
  'operation.get': OperationsApi['get']
  'jobs.follow': JobsApi['follow']
  'jobs.kill': JobsApi['kill']
  'jobs.output.read': JobsApi['readOutput']
  'artifacts.read': ArtifactsApi['read']
  'speech.transcribe': SpeechApi['transcribe']
  'speech.prepare': SpeechApi['prepare']
  'globalRules.read': GlobalRulesApi['read']
  'globalRules.write': GlobalRulesApi['write']
  'session.list': SessionsApi['list']
  'session.search': SessionsApi['search']
  'session.create': SessionsApi['create']
  'session.history': SessionsApi['history']
  'session.status': SessionsApi['status']
  'session.workStatus': SessionsApi['workStatus']
  'session.models': SessionsApi['models']
  'session.selectModel': SessionsApi['selectModel']
  'session.selectModelTarget': NonNullable<SessionsApi['selectModelTarget']>
  'session.selectModelProfile': NonNullable<SessionsApi['selectModelProfile']>
  'session.shell': NonNullable<SessionsApi['shell']>
  'session.switchShell': NonNullable<SessionsApi['switchShell']>
  'session.rename': SessionsApi['rename']
  'session.fork': SessionsApi['fork']
  'session.continueArchive': NonNullable<SessionsApi['continueArchive']>
  'session.prompt': SessionsApi['prompt']
  'session.attachment': SessionsApi['attachment']
  'session.updateQueue': SessionsApi['updateQueue']
  'session.cancel': SessionsApi['cancel']
  'session.close': SessionsApi['close']
  'session.delete': SessionsApi['delete']
  'subagent.list': SubagentsApi['list']
  'subagent.profiles': SubagentsApi['profiles']
  'subagent.history': SubagentsApi['history']
  'subagent.prompt': SubagentsApi['prompt']
  'subagent.interrupt': SubagentsApi['interrupt']
  'host.describe': HostApi['describe']
  'host.pickDirectory': HostApi['pickDirectory']
  'host.listDirectory': HostApi['listDirectory']
  'host.createDirectory': HostApi['createDirectory']
  'host.openPath': HostApi['openPath']
  'workspace.list': WorkspaceApi['list']
  'workspace.create': WorkspaceApi['create']
  'workspace.rename': WorkspaceApi['rename']
  'workspace.delete': WorkspaceApi['delete']
  'workspace.insertBefore': WorkspaceApi['insertBefore']
  'workspace.insertSessionBefore': WorkspaceApi['insertSessionBefore']
  'workspace.archiveSession': WorkspaceApi['archiveSession']
  'workspace.unarchiveSession': WorkspaceApi['unarchiveSession']
  'workspace.archiveAllSessions': WorkspaceApi['archiveAllSessions']
  'workspace.pinSession': WorkspaceApi['pinSession']
  'workspace.unpinSession': WorkspaceApi['unpinSession']
  'workspace.files.list': WorkspaceFilesApi['list']
  'workspace.files.search': WorkspaceFilesApi['search']
  'workspace.files.read': WorkspaceFilesApi['read']
  'workspace.files.stat': WorkspaceFilesApi['stat']
  'workspace.files.readBytes': WorkspaceFilesApi['readBytes']
  'workspace.files.readBinary': WorkspaceFilesApi['readBinary']
  'workspace.git.status': WorkspaceGitApi['status']
  'workspace.git.commits': WorkspaceGitApi['commits']
  'workspace.git.diff': WorkspaceGitApi['diff']
  'workspace.git.commitFiles': WorkspaceGitApi['commitFiles']
  'workspace.git.commitDiff': WorkspaceGitApi['commitDiff']
  'skill.list': SkillsApi['list']
  'agentPreset.list': AgentPresetsApi['list']
  'agentPreset.read': AgentPresetsApi['read']
  'agentPreset.copy': AgentPresetsApi['copy']
  'agentPreset.openDocument': AgentPresetsApi['openDocument']
  'agentPreset.remove': AgentPresetsApi['remove']
  'agentPreset.choices': AgentPresetsApi['choices']
  'tools.plan': ToolsApi['plan']
  'tools.applyPlan': ToolsApi['applyPlan']
  'goal.create': GoalsApi['create']
  'goal.edit': GoalsApi['edit']
  'goal.pause': GoalsApi['pause']
  'goal.resume': GoalsApi['resume']
  'goal.complete': GoalsApi['complete']
  'goal.clear': GoalsApi['clear']
  'settings.describe': SettingsApi['describe']
  'settings.openDocument': SettingsApi['openDocument']
  'settings.update': SettingsApi['update']
  'settings.replace': SettingsApi['replace']
  'settings.mutate': SettingsApi['mutate']
  'credentials.describe': CredentialsApi['describe']
  'credentials.set': CredentialsApi['set']
  'credentials.unset': CredentialsApi['unset']
  'llm.providers': LlmApi['providers']
  'llm.models': LlmApi['models']
  'llm.modelProfiles': LlmApi['modelProfiles']
  'llm.discoverModels': LlmApi['discoverModels']
  'events.adopt': EventsApi['adopt']
  'events.streams.open': EventsApi['streamsOpen']
  'events.streams.close': EventsApi['streamsClose']
  'usage.read': UsageApi['read']
  'usage.summary': UsageApi['summarize']
}

/** Required effect capability for every legacy unary endpoint. */
export const RPC_METHOD_CAPABILITIES: { readonly [K in keyof RpcMethodMap]: AuthenticationCapability } = {
  'api.describe': 'harniverse.observe',
  'operation.get': 'harniverse.observe',
  'jobs.follow': 'harniverse.operate',
  'jobs.kill': 'harniverse.operate',
  'jobs.output.read': 'harniverse.operate',
  'artifacts.read': 'harniverse.observe',
  'speech.transcribe': 'harniverse.operate',
  'speech.prepare': 'harniverse.operate',
  'globalRules.read': 'harniverse.observe',
  'globalRules.write': 'harniverse.operate',
  'session.list': 'harniverse.observe',
  'session.search': 'harniverse.observe',
  'session.create': 'harniverse.operate',
  'session.history': 'harniverse.observe',
  'session.status': 'harniverse.observe',
  'session.workStatus': 'harniverse.observe',
  'session.models': 'harniverse.observe',
  'session.selectModel': 'harniverse.operate',
  'session.selectModelTarget': 'harniverse.operate',
  'session.selectModelProfile': 'harniverse.operate',
  'session.shell': 'harniverse.observe',
  'session.switchShell': 'harniverse.operate',
  'session.rename': 'harniverse.operate',
  'session.fork': 'harniverse.operate',
  'session.continueArchive': 'harniverse.operate',
  'session.prompt': 'harniverse.operate',
  'session.attachment': 'harniverse.operate',
  'session.updateQueue': 'harniverse.operate',
  'session.cancel': 'harniverse.operate',
  'session.close': 'harniverse.operate',
  'session.delete': 'harniverse.operate',
  'subagent.list': 'harniverse.observe',
  'subagent.profiles': 'harniverse.observe',
  'subagent.history': 'harniverse.observe',
  'subagent.prompt': 'harniverse.operate',
  'subagent.interrupt': 'harniverse.operate',
  'host.describe': 'harniverse.observe',
  'host.pickDirectory': 'harniverse.administer',
  'host.listDirectory': 'harniverse.administer',
  'host.createDirectory': 'harniverse.administer',
  'host.openPath': 'harniverse.administer',
  'workspace.list': 'harniverse.observe',
  'workspace.create': 'harniverse.operate',
  'workspace.rename': 'harniverse.operate',
  'workspace.delete': 'harniverse.operate',
  'workspace.insertBefore': 'harniverse.operate',
  'workspace.insertSessionBefore': 'harniverse.operate',
  'workspace.archiveSession': 'harniverse.operate',
  'workspace.unarchiveSession': 'harniverse.operate',
  'workspace.archiveAllSessions': 'harniverse.operate',
  'workspace.pinSession': 'harniverse.operate',
  'workspace.unpinSession': 'harniverse.operate',
  'workspace.files.list': 'harniverse.observe',
  'workspace.files.search': 'harniverse.observe',
  'workspace.files.read': 'harniverse.observe',
  'workspace.files.stat': 'harniverse.observe',
  'workspace.files.readBytes': 'harniverse.observe',
  'workspace.files.readBinary': 'harniverse.observe',
  'workspace.git.status': 'harniverse.observe',
  'workspace.git.commits': 'harniverse.observe',
  'workspace.git.diff': 'harniverse.observe',
  'workspace.git.commitFiles': 'harniverse.observe',
  'workspace.git.commitDiff': 'harniverse.observe',
  'skill.list': 'harniverse.observe',
  'agentPreset.list': 'harniverse.observe',
  'agentPreset.read': 'harniverse.administer',
  'agentPreset.copy': 'harniverse.administer',
  'agentPreset.openDocument': 'harniverse.administer',
  'agentPreset.remove': 'harniverse.administer',
  'agentPreset.choices': 'harniverse.observe',
  'tools.plan': 'harniverse.observe',
  'tools.applyPlan': 'harniverse.operate',
  'goal.create': 'harniverse.operate',
  'goal.edit': 'harniverse.operate',
  'goal.pause': 'harniverse.operate',
  'goal.resume': 'harniverse.operate',
  'goal.complete': 'harniverse.operate',
  'goal.clear': 'harniverse.operate',
  'settings.describe': 'harniverse.administer',
  'settings.openDocument': 'harniverse.administer',
  'settings.update': 'harniverse.administer',
  'settings.replace': 'harniverse.administer',
  'settings.mutate': 'harniverse.administer',
  'credentials.describe': 'harniverse.administer',
  'credentials.set': 'harniverse.administer',
  'credentials.unset': 'harniverse.administer',
  'llm.providers': 'harniverse.observe',
  'llm.models': 'harniverse.observe',
  'llm.modelProfiles': 'harniverse.observe',
  'llm.discoverModels': 'harniverse.administer',
  'events.adopt': 'harniverse.observe',
  'events.streams.open': 'harniverse.observe',
  'events.streams.close': 'harniverse.observe',
  'usage.read': 'harniverse.observe',
  'usage.summary': 'harniverse.observe',
}

/** Whether each unary method mutates Host or durable application state. */
export const RPC_METHOD_EFFECTS: { readonly [K in keyof RpcMethodMap]: 'read' | 'mutate' } = {
  'api.describe': 'read',
  'operation.get': 'read',
  'jobs.follow': 'read',
  'jobs.kill': 'mutate',
  'jobs.output.read': 'read',
  'artifacts.read': 'read',
  'speech.transcribe': 'mutate',
  'speech.prepare': 'mutate',
  'globalRules.read': 'read',
  'globalRules.write': 'mutate',
  'session.list': 'read',
  'session.search': 'read',
  'session.create': 'mutate',
  'session.history': 'read',
  'session.status': 'read',
  'session.workStatus': 'read',
  'session.models': 'read',
  'session.selectModel': 'mutate',
  'session.selectModelTarget': 'mutate',
  'session.selectModelProfile': 'mutate',
  'session.shell': 'read',
  'session.switchShell': 'mutate',
  'session.rename': 'mutate',
  'session.fork': 'mutate',
  'session.continueArchive': 'mutate',
  'session.prompt': 'mutate',
  'session.attachment': 'read',
  'session.updateQueue': 'mutate',
  'session.cancel': 'mutate',
  'session.close': 'mutate',
  'session.delete': 'mutate',
  'subagent.list': 'read',
  'subagent.profiles': 'read',
  'subagent.history': 'read',
  'subagent.prompt': 'mutate',
  'subagent.interrupt': 'mutate',
  'host.describe': 'read',
  'host.pickDirectory': 'read',
  'host.listDirectory': 'read',
  'host.createDirectory': 'mutate',
  'host.openPath': 'read',
  'workspace.list': 'read',
  'workspace.create': 'mutate',
  'workspace.rename': 'mutate',
  'workspace.delete': 'mutate',
  'workspace.insertBefore': 'mutate',
  'workspace.insertSessionBefore': 'mutate',
  'workspace.archiveSession': 'mutate',
  'workspace.unarchiveSession': 'mutate',
  'workspace.archiveAllSessions': 'mutate',
  'workspace.pinSession': 'mutate',
  'workspace.unpinSession': 'mutate',
  'workspace.files.list': 'read',
  'workspace.files.search': 'read',
  'workspace.files.read': 'read',
  'workspace.files.stat': 'read',
  'workspace.files.readBytes': 'read',
  'workspace.files.readBinary': 'read',
  'workspace.git.status': 'read',
  'workspace.git.commits': 'read',
  'workspace.git.diff': 'read',
  'workspace.git.commitFiles': 'read',
  'workspace.git.commitDiff': 'read',
  'skill.list': 'read',
  'agentPreset.list': 'read',
  'agentPreset.read': 'read',
  'agentPreset.copy': 'mutate',
  'agentPreset.openDocument': 'read',
  'agentPreset.remove': 'mutate',
  'agentPreset.choices': 'read',
  'tools.plan': 'read',
  'tools.applyPlan': 'mutate',
  'goal.create': 'mutate',
  'goal.edit': 'mutate',
  'goal.pause': 'mutate',
  'goal.resume': 'mutate',
  'goal.complete': 'mutate',
  'goal.clear': 'mutate',
  'settings.describe': 'read',
  'settings.openDocument': 'mutate',
  'settings.update': 'mutate',
  'settings.replace': 'mutate',
  'settings.mutate': 'mutate',
  'credentials.describe': 'read',
  'credentials.set': 'mutate',
  'credentials.unset': 'mutate',
  'llm.providers': 'read',
  'llm.models': 'read',
  'llm.modelProfiles': 'read',
  'llm.discoverModels': 'mutate',
  'events.adopt': 'read',
  'events.streams.open': 'read',
  'events.streams.close': 'read',
  'usage.read': 'read',
  'usage.summary': 'read',
}

/**
 * Required effect capability for the carrier-owned endpoints that are not
 * unary methods: the SSE streams, the GET session-log ZIP and Markdown
 * downloads, and the client-response carrier. `connection.authenticated`
 * precedes authentication and is therefore absent (it is transport control,
 * not a business surface).
 */
export const CARRIER_ENDPOINT_CAPABILITIES: Readonly<Record<string, AuthenticationCapability>> = {
  'events.mux': 'harniverse.observe',
  'events.host': 'harniverse.observe',
  'events.streams': 'harniverse.observe',
  'events.terminal': 'harniverse.observe',
  'events.hold': 'harniverse.observe',
  'events.browser': 'harniverse.observe',
  'workspace.files.watch': 'harniverse.observe',
  'session.export': 'harniverse.observe',
  'session.markdown': 'harniverse.observe',
  'plugin.export': 'harniverse.administer',
  'respond': 'harniverse.operate',
}

/**
 * Test whether one unary method requires an expected-principal precondition.
 * @param method - unary method name.
 * @returns whether the method mutates Host or durable application state.
 */
export function isMutatingRpcMethod(method: keyof RpcMethodMap): boolean {
  return RPC_METHOD_EFFECTS[method] === 'mutate'
}

/**
 * Resolve the required capability for one legacy API endpoint.
 * @param endpoint - channel-relative endpoint.
 * @returns the declared capability, or undefined for an unknown endpoint.
 */
export function legacyRpcCapability(endpoint: string): AuthenticationCapability | undefined {
  if (Object.hasOwn(RPC_METHOD_CAPABILITIES, endpoint)) {
    return RPC_METHOD_CAPABILITIES[endpoint as keyof RpcMethodMap]
  }
  return CARRIER_ENDPOINT_CAPABILITIES[endpoint]
}

/** Public metadata for contract discovery, kept derived from the two policy maps above. */
export const RPC_METHOD_METADATA: readonly ApiMethodDescription[] = Object.keys(RPC_METHOD_CAPABILITIES).map((method) => {
  const stability = method === 'settings.update' ? 'deprecated' as const : 'stable' as const
  return {
    method,
    requiredCapability: RPC_METHOD_CAPABILITIES[method as keyof RpcMethodMap],
    effect: RPC_METHOD_EFFECTS[method as keyof RpcMethodMap],
    stability,
    ...(method === 'settings.update' ? { replacement: 'settings.mutate' } : {}),
  }
})

/** Business request payload of method K (reaches through the RpcRequest narrow form to payload). */
export type RequestPayload<K extends keyof RpcMethodMap> = Parameters<RpcMethodMap[K]>[0]['payload']

/** Business return value of method K (reaches through the RpcResponse narrow form to infer the ok value of result). */
export type ResponseValue<K extends keyof RpcMethodMap> =
  Awaited<ReturnType<RpcMethodMap[K]>> extends RpcResponse<infer T> ? T : never
