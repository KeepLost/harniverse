/**
 * Shared, non-plugin hook protocol library: matching, command execution and
 * decoding, restrictive outcome merging, durable event helpers, and detached
 * run quiescence. Claude Code and Codex bridges own their distinct payloads,
 * environment rules, matcher mode, and typed extension-point mappings.
 * @module @deepseek-ai/dsh-hook-protocol
 */

export type {
  CommandHook,
  HookDialect,
  HookOutput,
  MatcherGroup,
  MatcherMode,
  HookConfigDiscovery,
  HookConfigLayer,
  HookConfigSnapshot,
  HookConfigSource,
  HookConfigSourceFailure,
} from './types.ts'
export { discoverHookConfigSources, projectHookDirs, readHookConfigSnapshot } from './discovery.ts'
export { matcherDiagnostic, matchesMatcher } from './matcher.ts'
export { parseHookOutput } from './codec.ts'
export { DEFAULT_HOOK_TIMEOUT_MS, runHook } from './runner.ts'
export type { RunHookOptions, RunHookResult } from './runner.ts'
export { mergeHookOutputs } from './merge.ts'
export type { MergedDecision, MergedHookOutcome } from './merge.ts'
export { appendHookInvoked, appendHookResult, DEFAULT_STDERR_SUMMARY_MAX_CHARS, summarizeStderr } from './events.ts'
export type { HookInvocation, HookResultRecord } from './events.ts'
export {
  claudeCodeSessionGroups,
  foldSessionHooks,
  homeHookAdapterPath,
  HOME_ADAPTER_FILENAME,
  inlineAdapterCommand,
  MATCHER_EVENTS as SESSION_MATCHER_EVENTS,
  PORTABLE_TO_CLAUDE_CODE,
  quoteHookCommandArgument,
  sessionHooks,
} from './session-layer.ts'
export type { PortableHookEvent, SessionHookSpec } from './session-layer.ts'
export { createDetachedRuns } from './detached.ts'
export { approveHookFile, HOOK_APPROVALS_FILENAME, hookFileDigest, isHookFileApproved, readHookApprovals } from './approval.ts'
export type { HookApprovals } from './approval.ts'
export { HookExecutor } from './executor.ts'
export type { DetachedRuns } from './detached.ts'
