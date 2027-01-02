/**
 * Tool registry, model presentation modes, and pre/guard/around/post/result
 * execution pipeline.
 * @module @deepseek-ai/dsh-tools
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { AnonymousEntries, NamedEntries, ScopedLayers, scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import type { ScopeKey, ScopeLayer, Scoped } from '@deepseek-ai/dsh-scope'
import type { CallId, ContentBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import { assertNever, deepFreeze, HarnessError } from '@deepseek-ai/dsh-llm'
import { errorMessage } from '@deepseek-ai/dsh-error'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { snapshotJsonValue } from '@deepseek-ai/dsh-session'
import type { JsonValue, ToolResultArtifact, ToolUsage, UserMessage } from '@deepseek-ai/dsh-session'
import type { AssembleContext, PromptAssembly, ToolProviderResult } from '@deepseek-ai/dsh-system-prompt'
import type { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
// Type-only: makes `ctx.get('approval')` resolve to the ApprovalService
// augmentation. The seam stays optional at runtime — see `serviceAsk`.
import type {} from '@deepseek-ai/dsh-user-approval'
// Type-only: makes `ctx.get('sandboxPolicy')` resolve to the policy owner a
// confining PTC runtime requires.
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { ToolCallView, ToolResultView } from './presentation.ts'
import { assertSupportedJsonSchema, validateJsonSchemaValue } from './json-schema.ts'
import type { JsonSchemaNode } from './json-schema.ts'
import { assertTypescriptRuntime, createRunCodeTool, restrictedSchema, retainedEnvironmentReminder, RUN_CODE_NAME, SDK_SECTION_ORDER } from './ptc.ts'
import { PtcImage } from '@deepseek-ai/dsh-ptc-runtime'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm/content'
import { projectBindingSchema, renderToolsSdk } from './ts-types.ts'
import type { ToolSdkSchema } from './ts-types.ts'
import { readPlanSelection, resolveMembers, templateMembers } from './plan.ts'
import type { ToolPlanDraft, ToolPlanEventData, ToolPlanMember, ToolPlanMemberView, ToolPlanSelection, ToolPlanTemplate, ToolPlanView } from './plan.ts'
import { accessPath, navigation } from './navigation.ts'
import { Disclosures, observeDeclarations } from './disclosures.ts'
import { ToolArgsError } from './schema.ts'
import type { NavigationEntry, ToolNavigation } from './navigation.ts'

/**
 * Prompt order of the `code` collapse statement: after the persona and before
 * the 100-199 per-tool guidance band, so the model reads which tools it may
 * call before it reads what each one is for.
 */
const COLLAPSE_SECTION_ORDER = 99

/**
 * The model-facing statement of the `code` collapse. Names the consequence
 * (the call fails) and the route (inside the program), because a rule the
 * model can only discover by being denied is one it corrects too late.
 */
const CODE_ONLY_INSTRUCTION = `\`${RUN_CODE_NAME}\` is the only tool you can call directly — a tool call naming any other tool fails. Reach every tool the SDK declares below from inside the program.`

export {
  defineTool,
  valueSchemaSpecToJsonSchema,
  parameterSchemaSpecToJsonSchema,
  validateArgs,
  ToolArgsError,
  type ValueSchemaAnnotations,
  type StringValueSchemaSpec,
  type NumberValueSchemaSpec,
  type IntegerValueSchemaSpec,
  type BooleanValueSchemaSpec,
  type NullValueSchemaSpec,
  type ArrayValueSchemaSpec,
  type ObjectValueSchemaSpec,
  type JsonValueSchemaSpec,
  type OneOfValueSchemaSpec,
  type ValueSchemaSpec,
  type ParameterPropertySpec,
  type ParameterSchemaSpec,
  type ParameterJsonSchema,
  type InferValue,
  type InferArgs,
  type DefineToolOptions,
} from './schema.ts'

export {
  assertSupportedJsonSchema,
  assertObjectJsonSchema,
  validateJsonSchemaValue,
  JsonSchemaError,
  type JsonSchemaNode,
  type ObjectJsonSchema,
  type JsonSchemaType,
  type JsonSchemaScalar,
} from './json-schema.ts'

export type { JsonValue } from '@deepseek-ai/dsh-session'
export type { CodeDispatchEventData, CodeDispatchStartEventData } from './types.ts'

export { CodeRunFailedError, RUN_CODE_NAME } from './ptc.ts'
export { jsonSchemaToTs, renderToolsSdk } from './ts-types.ts'
export type {
  ToolMemberMode, ToolPlanDraft, ToolPlanEventData, ToolPlanMember, ToolPlanMemberView, ToolPlanSelection, ToolPlanTemplate, ToolPlanView,
} from './plan.ts'
export type { NavigationEntry, ToolNavigation } from './navigation.ts'
export { defineContentToolFixture, type ContentToolFixtureOptions } from './testing.ts'

// The render-intent vocabulary a tool declares via `presentCall`/`presentResult`
// lives in its own UI-facing module; re-export it so `@deepseek-ai/dsh-tools`
// stays the single public API for tool producers and UI adapters.
export type {
  ToolCallKind,
  FileLocation,
  FileDiff,
  ReadFileLine,
  ToolCallView,
  GenericCallView,
  TerminalCallView,
  DiffCallView,
  ToolResultView,
  GenericResultView,
  TerminalResultView,
  DiffResultView,
  SearchResultView,
  SearchMatchesResultView,
  SearchPathsResultView,
  SearchFileMatches,
  SearchLineMatch,
  ReadResultView,
  WebResultView,
  WebSearchResultView,
  WebFetchResultView,
  WebSource,
} from './presentation.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: ToolRuntime
  }

  interface Events {
    /**
     * Allow, deny, or ask before dispatch. `next()` delegates to allow; missing
     * approval support turns `ask` into denial. Async gates must observe
     * `exec.signal`; the registry rechecks cancellation after they settle but
     * never abandons their promise.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent's calls.
     * @param exec - the pending call (name, parsed arguments, caller agent).
     * @mode waterfall
     */
    'tools/pre-execute'(this: Scoped<ToolRuntime>, exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision>
    /**
     * Around-dispatch waterfall for timeout, retry, or metrics. `next()` returns
     * a normalized result; wrappers may change only `exec.signal`, while call
     * identity remains immutable. The registry re-fuses the original caller
     * signal before the body, so replacement cannot detach caller cancellation;
     * wrappers must still restore their signal and reach quiescence.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent's calls.
     * @param exec - the allowed call about to dispatch (name, parsed arguments, caller agent, signal).
     * @mode waterfall
     */
    'tools/execute'(this: Scoped<ToolRuntime>, exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult>
    /**
     * Accept, replace, enrich, or block a normalized dispatch result. `next()`
     * accepts it unchanged; thrown tools still reach this waterfall as errors. Async
     * listeners must observe `exec.signal`; after they settle, caller
     * cancellation replaces only a successful accepted outcome with the code
     * selected by whether the tool body was invoked.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent's calls.
     * @param exec - the call that just ran (name, parsed arguments, caller agent).
     * @param result - the dispatch outcome a listener may accept, replace, or block.
     * @mode waterfall
     */
    'tools/post-execute'(this: Scoped<ToolRuntime>, exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>): Promise<PostToolDecision>
    /**
     * Allow a listener to replace content in the DURABLE LOG COPY of one
     * `run_code` sub-dispatch outcome before the bridge appends its
     * `tool/code-dispatch` event. `next()` keeps the
     * content unchanged; a listener may return replacement blocks (e.g. the
     * spill policy's preview + locator for an oversized text result). Only the
     * logged copy is affected — the program already received the complete
     * value, and the model sees neither. A throwing listener is contained:
     * the bridge falls back to logging the original settled content.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent's dispatches.
     * @param dispatch - the parent execution, sub-call identity, and the settled content to log.
     * @mode waterfall
     */
    'tools/code-dispatch-log'(this: Scoped<ToolRuntime>, dispatch: CodeDispatchLog, next: () => Promise<ContentBlock[]>): Promise<ContentBlock[]>
    /**
     * Transform a complete normalized result after definition-owned
     * `finalizeContent` and before authoritative lossless materialization.
     * `next()` preserves the result. Listeners may perform asynchronous policy
     * work but must settle before `tools/result` notification.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent's calls.
     * @param exec - the execution whose result is being finalized.
     * @param result - the complete candidate outcome.
     * @mode waterfall
     */
    'tools/finalize-result'(this: Scoped<ToolRuntime>, exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult>
    /**
     * Observe the frozen, lossless-JSON final outcome. Listener failures are contained.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): keyed by `exec.agent`.
     * @param exec - the execution object that traversed the pipeline.
     * @param result - a deep-frozen snapshot of the final returned result.
     * @mode emit
     */
    'tools/result'(this: Scoped<ToolRuntime>, exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): undefined
    /**
     * A tool was registered or unregistered, or a scoped restriction changed
     * (the available tool set changed — possibly for one scope only). An
     * UNFILTERED registry-subject notification, deliberately not scope-filtered
     * dispatch: a global change concerns every agent's next assembly, so a
     * scoped listener subscribing here sees every change, not just its own
     * scope's. Every listener runs; their failures are rethrown together as
     * an `AggregateError`.
     * @mode emit
     */
    'tools/change'(): void
  }
}

/** Tool-owned canonical output contract used after the body returns a JSON value. */
export interface ToolOutputDefinition {
  /** Raw supported JSON Schema enforced against every successful canonical value. */
  readonly schema: JsonSchemaNode
  /** Pure projection from validated arguments and value to Native/model content. */
  render(args: unknown, value: JsonValue): ContentBlock[]
  /** Pure replayable presentation projection, computed only for top-level calls. */
  presentationMeta?(args: unknown, value: JsonValue): JsonValue
  /**
   * Pure report of the metered external service requests one call consumed,
   * from the validated arguments and the schema-validated canonical value.
   * The executor calls it for every successful execution, top-level and
   * `run_code` sub-calls alike, and the report rides the durable result.
   * Return `undefined` when the tool contacted no metered service; any other
   * value must be a plain `{ vendor, requests }` record whose `vendor` is a
   * non-empty string and `requests` a safe integer of at least 1 — only those
   * two fields are kept. A throw or an invalid report fails the call as a
   * {@link ToolOutputError}. The report states what was consumed and by which
   * service; pricing never belongs in it.
   */
  usage?(args: unknown, value: JsonValue): ToolUsage | undefined
}

/** A registered tool: its schema plus the execution function. */
export interface ToolDefinition extends ToolSchema {
  /** Mandatory canonical output declaration. */
  readonly output: ToolOutputDefinition
  /**
   * Run one accepted call and return only its canonical lossless-JSON value.
   * Async work must observe or forward `exec.signal` and settle only after its
   * owned work reaches quiescence. The registry preserves caller cancellation
   * through around-dispatch signal replacement and does not abandon this
   * promise, but it cannot hard-kill same-process code.
   * @param args - losslessly snapshotted, frozen model arguments.
   * @param exec - execution identity, cancellation signal, and context deferral.
   * @returns the canonical value declared by `output.schema`.
   */
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  /**
   * Synchronous last-mile transform for model-facing content. The registry
   * snapshots this callback when execution starts and invokes it exactly once
   * for every normalized outcome, including pipeline failures that bypass
   * `tools/post-execute`, immediately before lossless materialization.
   * Returning `undefined` preserves the content; every other result field
   * remains registry-owned. The callback must be total and must not throw.
   * @param exec - immutable execution identity and arguments.
   * @param result - complete normalized outcome before materialization.
   * @returns replacement content, or `undefined` to preserve it.
   */
  finalizeContent?(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): ContentBlock[] | undefined
  /**
   * Cooperative tool-call timeout budget in milliseconds. Omit for no deadline.
   * Enforced by `@deepseek-ai/dsh-tool-call-timeout-policy` (a `tools/execute` wrapper); it
   * is NEVER sent to the model — `schemas()` whitelists only name/description/
   * parameters. Declaring it asserts this tool forwards `exec.signal` to a
   * cooperative implementation that can reach quiescence when the signal aborts.
   */
  timeoutMs?: number
  /**
   * Stable provider identity across reconnects and reloads; an MCP server
   * reports `mcp:<server>`. A name rebound to another provider under a plan
   * does not inherit the previous member setting.
   */
  readonly providerId?: string
  /** Stable operation identity inside the provider (an MCP server's original tool name). */
  readonly operationId?: string
  /** The default is append-only. Replacing earlier conversation content requires a direct call. */
  readonly history?: 'rewrite'
  /** SDK navigation metadata: module path, member name, overview, guide and relations. */
  readonly sdk?: ToolNavigation
  /**
   * Pure synchronous classifier for overlap with sibling tool calls. Only
   * `true` opts in; omission, exceptions, non-`true` returns, and invalid
   * `defineTool` arguments are exclusive. This metadata is never model-visible.
   *
   * Opted-in executions must not mutate parent-owned state. Shared state must
   * tolerate concurrent dispatch; recorder races are permitted only when they
   * commute or fail closed. See the
   * [parallel-tool-call Agent Note](../../../../.agents/notes/implemented/feature/2026-07-10-parallel-tool-call-execution.md)
   * for the full contract.
   * @param args - parsed arguments; `defineTool` validates before calling.
   * @returns Whether this call may join a parallel group.
   */
  isConcurrencySafe?(args: unknown): boolean
  /**
   * Optional: how to present the PENDING state of one call in a UI, derived from
   * the call's `args` (parsed arguments, `unknown` — the tool validates/narrows
   * its own input). Returns a {@link ToolCallView} (a `card`-tagged render intent),
   * or `undefined` (or omit the method) to fall back to a generic presentation
   * (title = tool name, raw args as input). Pure and side-effect-free: a UI may
   * call it during live streaming AND a session-log replay, so it must depend
   * only on `args`.
   */
  presentCall?(args: unknown): ToolCallView | undefined
  /**
   * Optional: how to present the COMPLETED state, given the same `args` and the
   * durable result projection (`content`, failure state, and optional `meta`). Returns a
   * {@link ToolResultView}, or `undefined` (or omit the method) to keep the
   * pending title and render the raw result content. Pure and side-effect-free
   * for the same replay reason.
   */
  presentResult?(args: unknown, result: ToolResult): ToolResultView | undefined
}

/** The completed outcome handed to {@link ToolDefinition.presentResult}. */
export interface ToolResult {
  /** The final model-facing content (or the rendered error text on failure). */
  content: ContentBlock[]
  /** Whether the call failed. */
  isError: boolean
  /**
   * The tool-private presentation payload projected by its output declaration
   * and threaded verbatim from the `tool/result` event. Absent when the tool
   * declared no projector or the call was nested under a composite transport.
   */
  meta?: JsonValue
}

declare const toolExecutionTokenBrand: unique symbol

/** Opaque call identity that permits correlation without exposing mutable execution state. */
export type ToolExecutionToken = symbol & { readonly [toolExecutionTokenBrand]: true }

/**
 * Caller-supplied description of one tool call. {@link ToolRuntime.execute}
 * adds the registry-owned token to form a pipeline {@link ToolExecution};
 * callers do not choose that token.
 */
export interface ToolExecutionInput {
  readonly callId: CallId
  /**
   * Root model-requested call owning this execution tree. Callers omit it for
   * a root execution; nested dispatchers propagate the enclosing value.
   */
  readonly rootCallId?: CallId
  readonly name: string
  /** Losslessly JSON-serializable parsed arguments (tools validate their own schema). */
  readonly arguments: unknown
  /** The agent on whose behalf the call runs (set by the agent loop). */
  readonly agent?: Agent
  /**
   * Opaque token of the enclosing transport execution, when one exists. Code
   * Mode sets this on SDK sub-dispatches so commit-style observers can wait for
   * the outer `run_code` outcome without receiving its live mutable execution.
   * The token also marks the call as a transport sub-dispatch rather than a
   * model-direct call: under `mode: 'code'`, only calls WITH a parent may
   * execute a native tool name — a model-direct call (no parent) is denied as
   * `UNKNOWN_TOOL` before the policy pipeline. See {@link ToolRuntime.execute}.
   */
  readonly parent?: ToolExecutionToken
  /** Required caller-owned cancellation for this invocation. */
  readonly signal: AbortSignal
}

/**
 * Scheduling mode for one pending call. `parallel` may overlap with siblings;
 * `exclusive` runs alone and forms an ordering barrier.
 */
export type ToolExecutionMode =
  | { kind: 'parallel' }
  | { kind: 'exclusive' }

/**
 * One settled `run_code` sub-dispatch about to be logged, as seen by the
 * `tools/code-dispatch-log` waterfall: the parent execution (session owner,
 * outer call identity), the sub-call identity, and the outcome whose durable
 * copy a listener may reshape. `content` is the RENDERED result projection
 * (what a native `tool/result` would carry) — the program itself received
 * the structured `value` (or just the error message on failure); only the
 * `tool/code-dispatch` event's copy changes.
 */
export interface CodeDispatchLog {
  /** The outer `run_code` execution. */
  readonly exec: ToolExecution
  /** The calling agent (the scope routing key and the spill owner), when the outer call has one. */
  readonly agent?: Agent
  /** Deterministic sub-call id (`<parent>:code:<n>`). */
  readonly subCallId: CallId
  /** The dispatched sub-tool name. */
  readonly name: string
  /** Whether the sub-call settled as an error. */
  readonly isError: boolean
  /** The sub-call's complete model-facing content (the settle event's default payload). */
  readonly content: ContentBlock[]
}

/**
 * One pending tool call inside the registry pipeline. Parsed arguments cross
 * one lossless-JSON materialization boundary before policy and are deep-frozen;
 * call identity, the caller signal, and the registry-assigned {@link token} are
 * readonly. The registry freezes the complete object before `tools/result`
 * observers run.
 */
export interface ToolExecution extends ToolExecutionInput {
  /** Root model-requested call, resolved for every root and nested execution. */
  readonly rootCallId: CallId
  /** Registry-assigned identity shared with nested calls only as their opaque `parent` token. */
  readonly token: ToolExecutionToken
}

/**
 * Around-dispatch view of a {@link ToolExecution}. A `tools/execute` wrapper
 * may replace the signal for its delegated lifetime, but it cannot remove it.
 * The registry fuses every replacement with the captured caller signal.
 */
export interface ToolDispatchExecution extends Omit<ToolExecution, 'signal'> {
  /** Cancellation signal visible to the next wrapper or tool body. */
  signal: AbortSignal
}

/**
 * Runtime context handed to a tool implementation after the registry has
 * accepted a {@link ToolExecution}. {@link deferContext} attaches context to
 * this execution's own result — a composite tool ferries nested-dispatch
 * context back to the outer result, and a leaf tool may mint a fresh
 * plugin-sourced instruction; the loop appends it only after the
 * `tool/result`.
 */
export interface ToolRunContext extends ToolExecution {
  /**
   * Defer one context — typically a nested-dispatch context ferried by a
   * composite tool, or a fresh plugin-sourced instruction — until this tool's
   * final result reaches the agent loop. Contexts retain their individual
   * source and metadata and are emitted in call order.
   */
  deferContext(context: UserMessage): void
  /**
   * Mark a successful final result as terminal for the current agent turn.
   * The marker rides this execution's own result (`concludesTurn` exists only
   * on {@link ToolExecutionSuccess}); a composite that dispatches nested
   * calls forwards it from the nested result, exactly like
   * `additionalContexts`, so only an authoritative nested success can
   * conclude the enclosing run.
   */
  concludeTurn(): void
}

/** Registry-owned live execution object; public pipeline views stay readonly. */
type MutableToolRunContext = Omit<ToolRunContext, 'signal'> & { signal: AbortSignal }

/**
 * Scheduler-only result after ordered pre-execute and guards. A `post-result`
 * still receives post-execute; a `final-result` bypasses it.
 * @internal
 */
export type ScheduledToolPreparation =
  | { kind: 'dispatch'; exec: ToolRunContext }
  | { kind: 'post-result'; exec: ToolRunContext; result: ToolExecutionResult }
  | { kind: 'final-result'; exec: ToolRunContext; result: ToolExecutionResult }

/**
 * Scheduler-only dispatch result. A `post-result` still receives post-execute;
 * a `final-result` already matches {@link ToolRuntime.execute} failure semantics.
 * @internal
 */
export type ScheduledToolDispatch =
  | { kind: 'post-result'; result: ToolExecutionResult }
  | { kind: 'final-result'; result: ToolExecutionResult }

/**
 * Symbol-keyed scheduler view that keeps pre/post policy ordered while
 * overlapping dispatch. Ordinary callers use {@link ToolRuntime.execute};
 * this is not a plugin extension point.
 * @internal
 */
export interface ToolRuntimeScheduler {
  /** Materialize input, run the ordered pre-execute/guard gate, and decide what stage follows. */
  prepare(exec: ToolExecutionInput): Promise<ScheduledToolPreparation>
  /** Run only the around-dispatch/body stage. */
  dispatch(exec: ToolRunContext): Promise<ScheduledToolDispatch>
  /** Run post-execute and definition-owned content finalization, then materialize and notify. */
  finalize(exec: ToolRunContext, result: ToolExecutionResult): Promise<ToolExecutionResult>
  /** Run definition-owned content finalization, then materialize and notify without post-execute. */
  finish(exec: ToolRunContext, result: ToolExecutionResult): Promise<ToolExecutionResult>
}

/**
 * Scheduler entry point omitted from the generated named service API.
 * @internal
 */
export const TOOL_RUNTIME_SCHEDULER: unique symbol = Symbol('@deepseek-ai/dsh-tools.scheduler')

/** Canonical error code for cancellation after a tool body was invoked. */
export const TOOL_ABORTED = 'ABORTED'

/** Canonical error code for cancellation before a tool body was invoked. */
export const TOOL_ABORTED_BEFORE_DISPATCH = 'ABORTED_BEFORE_DISPATCH'

/** Structured error metadata for a failed tool call (alongside the model-facing text). */
export interface ToolErrorInfo {
  name: string
  code: string
}

/** Canonical failure detail; internal routing information remains optional. */
export interface ToolFailure {
  /** Human-readable failure message without the Native `Error: ` envelope. */
  message: string
  /** Internal error class/code used by policy and durable diagnostics. */
  info?: ToolErrorInfo
}

/**
 * Thrown (internally) when the model requests a tool that isn't registered.
 * Extends {@link HarnessError} (`code: 'UNKNOWN_TOOL'`) so an unknown-tool
 * failure is as routable as a tool-thrown one — retry/sandbox/replay code can
 * distinguish it from a tool body's own error.
 */
export class ToolNotFoundError extends HarnessError {
  /**
   * @param toolName - the name the caller asked for.
   * @param reachableFrom - how the model reaches this tool instead, when the
   *   name IS visible and only the presentation denies calling it directly.
   *   Omitted for a name that is registered nowhere.
   */
  constructor(toolName: string, reachableFrom?: string) {
    super(
      reachableFrom === undefined
        ? `unknown tool "${toolName}"`
        : `unknown tool "${toolName}": ${reachableFrom}`,
      'UNKNOWN_TOOL',
    )
    this.name = 'ToolNotFoundError'
  }
}

/** Thrown when a tool body lacks a service or route its contract requires. */
export class ToolContextUnavailableError extends HarnessError {
  /**
   * @param message - model-facing refusal naming what is missing and the remedy.
   */
  constructor(message: string) {
    super(message, 'TOOL_CONTEXT_UNAVAILABLE')
    this.name = 'ToolContextUnavailableError'
  }
}

/** Thrown when a tool body or post-policy value violates its declared output. */
export class ToolOutputError extends HarnessError {
  /** Schema/value violations in validation order. */
  readonly violations: string[]

  constructor(toolName: string, violations: string[]) {
    super(`tool "${toolName}" returned invalid output: ${violations.join('; ')}`, 'INVALID_TOOL_OUTPUT')
    this.name = 'ToolOutputError'
    this.violations = violations
  }
}

/** Convert one projector exception into the canonical invalid-output failure. */
function projectionError(toolName: string, projector: 'render' | 'presentationMeta' | 'usage', error: unknown): ToolOutputError {
  return new ToolOutputError(toolName, [`output.${projector} failed: ${errorMessage(error)}`])
}

/** Snapshot one projector result before later durable-result materialization. */
function snapshotProjection<T>(toolName: string, projector: 'render' | 'presentationMeta' | 'usage', candidate: T): T {
  try {
    const detached = snapshotJsonValue(candidate)
    if (detached === undefined) {
      throw new ToolOutputError(toolName, [`output.${projector} returned non-lossless JSON`])
    }
    return detached
  } catch (error: unknown) {
    if (error instanceof ToolOutputError) throw error
    throw projectionError(toolName, projector, error)
  }
}

/**
 * Report the metered external service requests of one validated call, or
 * `undefined` when the tool declares no `output.usage` projector or reports
 * none. Any other report must snapshot to a plain object whose `vendor` is a
 * non-empty string and `requests` a safe integer of at least 1; it is
 * validated after detachment, so the value that is checked is exactly the one
 * that is kept.
 */
function snapshotUsageReport(tool: ToolDefinition, args: unknown, value: JsonValue): ToolUsage | undefined {
  if (tool.output.usage === undefined) return undefined
  let reported: ToolUsage | undefined
  try {
    reported = tool.output.usage(args, value)
  } catch (error: unknown) {
    throw projectionError(tool.name, 'usage', error)
  }
  if (reported === undefined) return undefined
  const detached: unknown = snapshotProjection(tool.name, 'usage', reported)
  if (typeof detached !== 'object' || detached === null || Array.isArray(detached)) {
    throw new ToolOutputError(tool.name, ['output.usage must report undefined or a { vendor, requests } object'])
  }
  const { vendor, requests } = detached as Record<string, unknown>
  if (typeof vendor !== 'string' || vendor.length === 0
    || typeof requests !== 'number' || !Number.isSafeInteger(requests) || requests < 1) {
    throw new ToolOutputError(tool.name, ['output.usage must report a non-empty "vendor" string and a "requests" safe integer of at least 1'])
  }
  return { vendor, requests }
}

/** Snapshot one body or policy value into the canonical invalid-output failure class. */
function snapshotToolValue(toolName: string, candidate: unknown): JsonValue {
  try {
    const detached = snapshotJsonValue(candidate)
    if (detached === undefined) throw new ToolOutputError(toolName, ['value is not lossless JSON'])
    return detached as JsonValue
  } catch (error: unknown) {
    if (error instanceof ToolOutputError) throw error
    throw new ToolOutputError(toolName, [`value snapshot failed: ${errorMessage(error)}`])
  }
}

/** Successful canonical tool execution, including its Native/model projection. */
export interface ToolExecutionSuccess {
  readonly isError: false
  /** Execution-local canonical value; deliberately omitted from durable events. */
  readonly value: JsonValue
  readonly content: ContentBlock[]
  readonly error?: never
  readonly originalError?: never
  readonly meta?: JsonValue
  readonly additionalContexts?: UserMessage[]
  /** Durable locator for complete formatted text omitted from {@link content}. */
  readonly artifact?: ToolResultArtifact
  /** The metered external service requests this call consumed; absent when the tool reported none. */
  readonly usage?: ToolUsage
  /** The agent loop stops after committing this successful result batch. */
  readonly concludesTurn?: true
}

/** Failed canonical tool execution; retention failures preserve a completed operation's value. */
export interface ToolExecutionFailure {
  readonly isError: true
  readonly error: ToolFailure
  readonly value?: JsonValue
  /** Original failure when result retention itself becomes the authoritative error. */
  readonly originalError?: ToolFailure
  readonly content: ContentBlock[]
  readonly meta?: JsonValue
  readonly additionalContexts?: UserMessage[]
  /** Durable locator for complete formatted text omitted from {@link content}. */
  readonly artifact?: ToolResultArtifact
  /** A failed call publishes no usage report. */
  readonly usage?: never
  readonly concludesTurn?: true
}

/** The discriminated, execution-local outcome of one tool call. */
export type ToolExecutionResult = ToolExecutionSuccess | ToolExecutionFailure

/**
 * Pre-dispatch decision. `allow` runs the call; `deny` materializes an error;
 * `ask` runs only after an approval service returns `allowed-once` and otherwise
 * denies. Input rewriting is excluded because arguments are already logged and
 * presented.
 */
export type PreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'ask'; reason?: string }

/**
 * Post-dispatch decision: accept, replace one projection, attach context for the
 * next request, or block by turning corrective feedback into an error result.
 */
export type PostToolDecision =
  | { kind: 'accept'; content?: ContentBlock[]; value?: never; additionalContexts?: UserMessage[] }
  | { kind: 'accept'; value: JsonValue; content?: never; additionalContexts?: UserMessage[] }
  | { kind: 'block'; feedback: ContentBlock[]; additionalContexts?: UserMessage[] }

/** Derive one failure message from policy feedback without changing its rendered blocks. */
function failureMessageFromContent(content: ContentBlock[]): string {
  const text = content
    .map(block => block.type === 'text' ? block.text : `[${block.type} content]`)
    .join('\n')
  return text.length > 0 ? text : 'tool result blocked by post-execute policy'
}

/** Snapshot and freeze one durable tool-result projection or reject lossy data. */
function materializePresentation<T>(candidate: T): T {
  const detached = snapshotJsonValue(candidate)
  if (detached === undefined) {
    throw new TypeError('tool result must be losslessly JSON-serializable')
  }
  return deepFreeze(detached)
}

/** Structured `{ name, code }` for a thrown HarnessError, else undefined. */
function errorInfo(error: unknown): ToolErrorInfo | undefined {
  try {
    return error instanceof HarnessError ? { name: error.name, code: error.code } : undefined
  } catch {
    return undefined
  }
}

/** Whether a value thrown after cancellation is that cancellation and carries no identity of its own. */
function isUnclassifiedCancellation(error: unknown, signal: AbortSignal): boolean {
  if (errorInfo(error) !== undefined) return false
  try {
    return error === signal.reason || (error instanceof Error && error.name === 'AbortError')
  } catch {
    // A value whose prototype or `name` cannot be read is not a recognizable cancellation.
    return false
  }
}

/**
 * Result for a recognized cancellation: the thrown message, or the canonical
 * abort message when the thrown value is an object without a string `message`,
 * such as an `AgentCancelCause` signal reason.
 */
function cancellationErrorResult(error: unknown, bodyInvoked: boolean): ToolExecutionResult {
  if (isMessagelessObject(error)) return bodyInvoked ? toolAbortedResult() : toolAbortedBeforeDispatchResult()
  return toolErrorResult(error, { name: 'AbortError', code: bodyInvoked ? TOOL_ABORTED : TOOL_ABORTED_BEFORE_DISPATCH })
}

/** Whether a thrown value is a non-Error object whose message would print as `[object Object]`. */
function isMessagelessObject(error: unknown): boolean {
  try {
    return typeof error === 'object' && error !== null && !(error instanceof Error)
      && !('message' in error && typeof error.message === 'string')
  } catch {
    // A value whose prototype or `message` cannot be read keeps the generic message path.
    return false
  }
}

/** How the registry presents its tools to the model (see {@link Config.mode}). */
export type ToolPresentationMode = 'native' | 'code' | 'both'

/** Plugin config: how the registered tools are presented to the model. */
export interface Config {
  /**
   * Model presentation. `native` (default) sends every visible schema; `code`
   * sends only `run_code` plus a generated SDK prompt and collapses the
   * executor to the same surface (a model-direct call may only name
   * `run_code`; `run_code` SDK sub-dispatches keep every visible tool); `both`
   * sends both forms. PTC modes require a TypeScript `ctx.ptcRuntime`
   * (`@deepseek-ai/dsh-ptc-runtime-node`) and fail prompt assembly when it
   * is absent or reports another language. Under `code`, native names in
   * `toolOrder` are invalid.
   */
  mode?: ToolPresentationMode
  /**
   * Concurrency cap for a `run_code` program's overlapping sub-calls
   * (default 10, the loop scheduler's own default). Sub-calls follow the
   * native scheduling contract — only calls whose tools classify
   * concurrency-safe overlap; exclusive calls form barriers — so `1`
   * restores strictly serial dispatch. Must be a positive integer.
   */
  maxParallelSubCalls?: number
}

/**
 * Per-scope filter over inherited tools. Restrictions intersect and do not
 * affect the reserved PTC transport. A standing Profile composition may opt
 * into filtering registrations owned by that same scope; descendant-owned
 * protocol tools remain exempt.
 */
export interface ToolRestriction {
  /** Inherited tool names that stay visible; everything else is removed. */
  readonly allow?: readonly string[]
  /** Inherited tool names removed from visibility. */
  readonly deny?: readonly string[]
  /** Also filter registrations owned by the restriction's exact scope. */
  readonly includeOwn?: true
}

/** One restriction compiled at registration for repeated live-global lookup. */
interface CompiledToolRestriction {
  readonly allow?: ReadonlySet<string>
  readonly deny?: ReadonlySet<string>
  readonly includeOwn: boolean
}

/** One scope's complete registry view, derived in a single layer traversal. */
interface ToolView {
  /** Visible definitions after restrictions, scoped shadowing, the session selection, and transport insertion. */
  readonly visible: ReadonlyMap<string, ToolDefinition>
  /** Pre-restriction, pre-selection capability names used by prompt-order validation. */
  readonly knownNames: ReadonlySet<string>
  /** Current global names that a scoped restriction may name. */
  readonly restrictableNames: ReadonlySet<string>
  /** Registered definitions the scope admits before the session selection applies. */
  readonly registered: ReadonlyMap<string, ToolDefinition>
  /** The session selection in force, when the scope runs on a plan. */
  readonly selection: ToolPlanSelection | undefined
  /** Whether the scope is composed for plans: a selection, or a template declaration, is present. */
  readonly planned: boolean
}

/** One session's committed selection, held for the agent scope it belongs to. */
interface SelectionState {
  readonly selection: ToolPlanSelection
  /** The change that produced {@link selection} and its exact draft; a retry of either is idempotent. */
  readonly changeId: string
  readonly lastDraft: string
}

/** Identity a registry-minted execution token carries. */
interface TokenOwner {
  readonly agent: ScopeKey | undefined
  live: boolean
}

/**
 * A monotonic execution guard evaluated after every `tools/pre-execute`
 * listener and before the tool body. Returning a reason denies the call;
 * returning `undefined` leaves it unchanged. Because guards have no allow
 * result, listener ordering cannot turn a denial back into permission.
 * @param execution - the identity-protected call after extensible pre-execute policy completed.
 * @returns a final denial reason, or `undefined` to leave the call allowed.
 */
export type ToolGuard = (execution: Readonly<ToolExecution>) => string | undefined

/** One scope's complete tool-registry contribution. */
/**
 * How a tool's calls render: the two optional presenters of a
 * {@link ToolDefinition}, or the ones a scope declares for calls no
 * registered tool made under it.
 */
export type ToolPresenters = Pick<ToolDefinition, 'presentCall' | 'presentResult'>

class ToolLayer implements ScopeLayer {
  readonly tools: NamedEntries<ToolDefinition>
  readonly restrictions = new AnonymousEntries<CompiledToolRestriction>()
  readonly guards = new AnonymousEntries<ToolGuard>()
  /**
   * Presentation this scope's agent declared for itself, shadowing the
   * deployment default. One cell rather than an entry table: two answers to
   * "which form does the model see" is a contradiction, not a merge.
   */
  mode: ToolPresentationMode | undefined
  /** Tool plan templates this composition offers; agents under it run on a session-owned selection. */
  plans: readonly ToolPlanTemplate[] | undefined
  /**
   * Presenters for tool calls no registered tool made under this scope: the
   * ones an external agent's driver declares for the calls it logs. One cell
   * for the same reason as {@link mode}.
   */
  fallbackPresenter: ToolPresenters | undefined

  constructor(scope: ScopeKey | undefined) {
    this.tools = new NamedEntries(name => new Error(scope === undefined
      ? `tool "${name}" is already registered (for a per-agent variant, register through that agent's \`agent.ctx\` instead)`
      : `tool "${name}" is already registered in this scope`))
  }

  /** Whether every contribution table in this aggregate layer is empty. */
  isEmpty(): boolean {
    return this.tools.isEmpty() && this.restrictions.isEmpty() && this.guards.isEmpty()
      && this.mode === undefined && this.fallbackPresenter === undefined
  }

  /** Whether every applicable restriction in this layer admits a tool name. */
  admits(name: string, own: boolean): boolean {
    for (const filter of this.restrictions.values()) {
      if (own && !filter.includeOwn) continue
      if ((filter.allow !== undefined && !filter.allow.has(name))
        || (filter.deny !== undefined && filter.deny.has(name))) return false
    }
    return true
  }

  /** First monotonic denial from this layer's live guard registrations. */
  guardReason(exec: ToolExecution): string | undefined {
    for (const guard of this.guards.values()) {
      const reason = guard(exec)
      if (reason !== undefined) return reason
    }
    return undefined
  }
}

/** Approval decision plus whether the approval channel reported cancellation. */
interface ToolAskResolution {
  readonly decision: Extract<PreToolDecision, { kind: 'allow' | 'deny' }>
  readonly approvalCancelled: boolean
}

/** Caller cancellation and dispatch state kept outside the around-wrapper view. */
interface ToolCancellationState {
  readonly callerSignal: AbortSignal
  bodyInvoked: boolean
}

/** One dispatch-scoped fused signal plus listener cleanup after the body settles. */
interface FusedToolSignal {
  readonly signal: AbortSignal
  dispose(): void
}

/** Resolve the run_code overlap cap at the owning config boundary (direct construction bypasses the Loader schema). */
function resolveMaxParallelSubCalls(value: number | undefined): number {
  const maxParallelSubCalls = value ?? 10
  if (!Number.isInteger(maxParallelSubCalls) || maxParallelSubCalls < 1) {
    throw new Error('maxParallelSubCalls must be a positive integer')
  }
  return maxParallelSubCalls
}

/**
 * Tool registry and execution pipeline. Scoped registrations shadow globals;
 * one visibility resolver feeds presentation, lookup, and dispatch.
 */
export class ToolRuntime extends Service {
  private readonly declarations: ReturnType<typeof observeDeclarations>
  static inject = ['systemPrompt']

  static Config: z<Config> = z.object({
    mode: z.union(['native', 'code', 'both'] as const).default('native'),
    maxParallelSubCalls: z.natural().min(1).default(10),
  })

  /** Internal staged view consumed by `dsh-agent-loop`'s parallel scheduler. */
  readonly [TOOL_RUNTIME_SCHEDULER]: ToolRuntimeScheduler = {
    prepare: exec => this.prepareScheduledExecution(exec),
    dispatch: exec => this.dispatchScheduledExecution(exec),
    finalize: (exec, result) => this.finalizeScheduledExecution(exec, result),
    finish: (exec, result) => this.finishScheduledExecution(exec, result),
  }

  /** Context deferred by a running tool body, keyed by its scheduler-owned execution. */
  private deferredContexts = new WeakMap<ToolRunContext, UserMessage[]>()
  /** Executions whose tool body declared the current turn complete. */
  private concludingExecutions = new WeakSet<ToolExecution>()
  /** Original caller cancellation, kept outside the wrapper-mutable execution object. */
  private cancellationStates = new WeakMap<ToolRunContext, ToolCancellationState>()
  /** Definition-owned final content transform snapshotted before policy begins. */
  private contentFinalizers = new WeakMap<ToolRunContext, ToolDefinition['finalizeContent']>()
  private readonly layers = new ScopedLayers(
    scope => new ToolLayer(scope),
    () => { this.ctx.emit('tools/change') },
  )
  /** Presentation for scopes that declare none; {@link presentAs} shadows it per scope. */
  private readonly defaultMode: ToolPresentationMode
  private readonly maxParallelSubCalls: number
  /**
   * Reserved presentation transport, kept outside the filterable registration
   * layers. Built on first need rather than at construction: which agents run
   * PTC is no longer known when the service is constructed, and the
   * transport is stateless beyond its closures over `this`.
   */
  private codeTransport: ToolDefinition | undefined
  /** Session selections by agent scope; a selection keeps gating its scope after the template declaration unloads. */
  private readonly selections = new WeakMap<ScopeKey, SelectionState>()
  /** Registry-minted execution tokens and the agent each was issued for. */
  private readonly tokenOwners = new WeakMap<ToolExecutionToken, TokenOwner>()
  /** Registration generation by definition object, rewritten on every registration; readers compare numbers, never object identity. */
  private readonly generations = new WeakMap<ToolDefinition, number>()
  private nextGeneration = 1
  /** Tool executions in flight per agent scope. */
  private readonly inFlight = new WeakMap<ScopeKey, number>()
  /** What each prepared execution was admitted against: the registration generation and the selection revision. */
  private readonly admissions = new WeakMap<ToolExecution, { generation: number; revision: number | undefined }>()
  /** The nested-call decision per prepared execution, taken from one read of the caller's `parent`. */
  private readonly nestedCalls = new WeakMap<ToolExecution, boolean>()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'tools')
    this.declarations = observeDeclarations(ctx)
    // The schema already defaulted an omitted mode; the ?? narrows the
    // optional-input type for direct (non-Loader) construction in tests.
    this.defaultMode = config.mode ?? 'native'
    this.maxParallelSubCalls = resolveMaxParallelSubCalls(config.maxParallelSubCalls)
    ctx.systemPrompt.tools(context => this.wireSchemas(context.scope))
    ctx.on('system-prompt/assemble', (assembly, context, next) => this.gateToolGuidance(assembly, context, next))
    if (this.defaultMode !== 'native') {
      ctx.systemPrompt.section(this.collapseSection())
      ctx.systemPrompt.section(this.sdkSection())
    }
    ctx.on('agent/pre-step', retainedEnvironmentReminder(this, () => this.ctx.get('ptcRuntime')))
    ctx.on('agent/created', ({ agent }) => {
      // A session composed under tool plan templates gets its selection before
      // it is published and before anything can run: the one its log records,
      // or the default template. A throw here vetoes publication.
      if (this.plans(agent) === undefined || this.selections.has(agent)) return
      this.initializeToolPlan(agent)
    })
  }

  /**
   * The prompt statement of the `code` executor collapse, registered wherever
   * {@link sdkSection} is and rendering empty outside an effective `code`.
   *
   * Every tool contributes its own guidance section naming its tool, none of
   * them qualify how that tool is reached, and they all render before the SDK
   * (orders 100-199 against {@link SDK_SECTION_ORDER}). Without this the model
   * reads a catalog of tools it is told to use and no statement that only
   * `run_code` may be called, so it emits a native call, receives
   * `UNKNOWN_TOOL` for a tool the prompt just declared, and concludes the
   * deployment is inconsistent. {@link COLLAPSE_SECTION_ORDER} places the rule
   * before that guidance rather than after it.
   *
   * `both` renders empty: native calls do execute there, so the rule is false.
   * @returns the section registration.
   */
  private collapseSection(): { name: string; order: number; text: (context: { scope?: ScopeKey }) => string } {
    return {
      name: 'tools:code-only',
      order: COLLAPSE_SECTION_ORDER,
      // The SAME predicate the executor denies by, so the prompt cannot state
      // a rule the registry does not enforce (see `collapses`).
      text: context => this.modeFor(context.scope) === 'code' ? CODE_ONLY_INSTRUCTION : '',
    }
  }

  /**
   * The generated-SDK prompt section, registered globally by a PTC
   * deployment and per scope by {@link presentAs}.
   *
   * The body regenerates from the CALLING scope, and renders empty for an
   * agent presenting natively — an agent that opted out under a PTC
   * deployment still sees the global registration, and an empty section is
   * dropped from the rendered prompt.
   * @returns the section registration.
   */
  private sdkSection(): { name: string; order: number; text: (context: { scope?: ScopeKey }) => string } {
    return {
      name: 'tools:sdk',
      order: SDK_SECTION_ORDER,
      // Regenerate from the calling scope's visible tools in stable order.
      text: (context) => {
        const mode = this.modeFor(context.scope)
        if (mode === 'native' || this.view(context.scope).planned) return ''
        const runtime = this.requirePtcRuntime(mode)
        return renderToolsSdk(this.sdkSchemas(context.scope, runtime.sandboxMode !== undefined), runtime.programFormat)
      },
    }
  }

  /**
   * The presentation one scope's agent sees: its own declaration, else the
   * deployment default.
   * @param scope - the calling agent, or undefined for the global view.
   * @returns the resolved presentation mode.
   */
  private modeFor(scope?: ScopeKey): ToolPresentationMode {
    // Nearest scope wins along the chain: a preset's standing declaration
    // covers every agent parented under it, and an agent's own (were one ever
    // declared) would override its preset's. The mode decides what the model
    // SEES, which is exactly the class of fact the chain inherits.
    const layers = this.layers.chainLayers(scope)
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      const mode = layers[index]?.mode
      if (mode !== undefined) return mode
    }
    return this.defaultMode
  }

  /**
   * The reserved `run_code` transport, built on first need.
   *
   * It never enters the global layer: per-agent restrictions must not remove
   * it, and a scoped registration must not shadow it. The visibility resolver
   * appends it after resolving the filterable global/scoped capability layers,
   * and only for scopes whose mode actually presents it.
   * @returns the shared transport definition.
   */
  private requireCodeTransport(): ToolDefinition {
    this.codeTransport ??= createRunCodeTool(this, {
      disclosures: agent => this.disclosures(agent),
      requireRuntime: () => this.requirePtcRuntime(this.defaultMode),
      // The form-aware description/parameters getters read the runtime
      // without demanding one, so a native-default process can still project
      // the transport for an agent that chose code.
      peekRuntime: () => this.ctx.get('ptcRuntime'),
      requireSandboxPolicy: () => {
        const policy = this.ctx.get('sandboxPolicy')
        if (policy === undefined) throw new ToolContextUnavailableError('dsh-tools: confined PTC runtime requires sandboxPolicy')
        return policy
      },
      peekApproval: () => this.ctx.get('approval'),
      maxParallel: this.maxParallelSubCalls,
      shapeDispatchLog: dispatch => this.shapeDispatchLog(dispatch),
      programImage: (ref) => {
        const attachments = this.ctx.get('attachments')
        const fs: FileSystem | undefined = this.ctx.get('fs')
        const access = attachments === undefined || fs === undefined ? undefined
          : resolveImageAttachmentAccess(attachments, path => fs.processPathFromHostPath(path), ref)
        return access === undefined ? undefined : new PtcImage(access.readonlyPath, ref)
      },
    })
    return this.codeTransport
  }

  /**
   * Present the calling scope's tools in `mode` instead of the deployment
   * default. Nearest scope on the chain wins, so a preset's standing
   * declaration covers every agent joined under it.
   *
   * Scoped only, and one declaration per scope: this is how an agent preset
   * composes PTC agents beside native ones in the same process, and a
   * process-global override would be the `mode` config field instead.
   * @param mode - the presentation the covered agents' models see.
   * @returns the exact disposer that restores the deployment default.
   */
  presentAs(mode: ToolPresentationMode): () => void {
    const ctx = this.ctx
    if (scopeOf(ctx) === undefined) {
      throw new Error('tools.presentAs() requires a scoped context (agent.ctx): a context-global presentation is the `mode` config field on the tools row')
    }
    const dispose = ctx.effect(function* (this: ToolRuntime) {
      yield this.layers.effect(
        ctx,
        (layer) => {
          if (layer.mode !== undefined) {
            throw new Error(`tools.presentAs("${mode}") conflicts with "${layer.mode}" already declared for this scope; one composition selects one presentation`)
          }
          layer.mode = mode
          return () => { layer.mode = undefined }
        },
        { label: 'tools.presentAs()' },
      )
      // The SDK and collapse sections are per scope for the same reason the
      // mode is. Under a deployment that already defaults to PTC this
      // shadows the global registration with an identical body, which costs
      // nothing and keeps one rule instead of a case analysis.
      if (mode !== 'native') {
        yield ctx.systemPrompt.section(this.collapseSection())
        yield ctx.systemPrompt.section(this.sdkSection())
      }
    }.bind(this), 'tools.presentAs()')
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous composite teardown; direct return preserves disposer identity
    return dispose
  }

  /**
   * Offer tool plan templates to every agent composed under the calling scope
   * and project planned scopes into the `tools` SDK: the `tools:sdk` section and
   * the `tools:sdk-navigation` runtime context render per scope. A session
   * copies a template at import and thereafter runs on its own selection;
   * until a selection exists, no tool of a planned scope is reachable. One
   * declaration per scope; the nearest one on a scope chain wins.
   * @param templates - the templates to offer, copied at declaration.
   * @returns the disposer that withdraws the declaration; existing selections keep gating.
   * @throws from an unscoped context, for an empty list, or for duplicate ids.
   */
  presentPlans(templates: readonly ToolPlanTemplate[]): () => void {
    const ctx = this.ctx
    if (scopeOf(ctx) === undefined) {
      throw new Error('tools.presentPlans() requires a scoped context (a preset\'s standing scope): a context-global declaration would plan every agent')
    }
    const ids = templates.map(template => template.id)
    if (ids.length === 0 || new Set(ids).size !== ids.length) {
      throw new Error(`tools.presentPlans() needs at least one template with unique ids; got ${ids.length === 0 ? 'none' : ids.join(', ')}`)
    }
    const offered = Object.freeze(templates.map(template => Object.freeze({ ...template })))
    const dispose = ctx.effect(function* (this: ToolRuntime) {
      yield this.layers.effect(
        ctx,
        (layer) => {
          if (layer.plans !== undefined) {
            throw new Error('tools.presentPlans() conflicts with the templates already declared for this scope; one composition declares one set')
          }
          layer.plans = offered
          return () => { layer.plans = undefined }
        },
        { label: 'tools.presentPlans()' },
      )
      // The registry owns the `tools` projection of every planned scope under this
      // declaration: the stable SDK section and the module listing as runtime
      // context. Both render empty for a scope that is not on a plan.
      const projection = (scope: ScopeKey | undefined, part: 'system' | 'context'): string => {
        const agent = scope as Agent | undefined
        if (agent === undefined || this.selections.get(agent) === undefined) return ''
        // A plan that enables nothing offers no entry either: no usage rule
        // for an SDK the model cannot reach.
        const entries = this.entries(agent)
        const direct = this.wireSchemas(agent).schemas.map(tool => tool.name).filter(name => name !== RUN_CODE_NAME)
        if (!entries.length && !direct.length) return ''
        return this.disclosures(agent).project(part, entries, navigation(entries, direct))
      }
      yield ctx.systemPrompt.section({ name: 'tools:sdk', order: SDK_SECTION_ORDER, interpolate: false, text: context => projection(context.scope, 'system') })
      yield ctx.systemPrompt.context({
        name: 'tools:sdk-navigation',
        order: SDK_SECTION_ORDER,
        // External descriptions and origins keep their braces and never gain
        // system-instruction standing: this is runtime context, not a section.
        interpolate: false,
        text: context => projection(context.scope, 'context'),
      })
    }.bind(this), 'tools.presentPlans()')
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous composite teardown; direct return preserves disposer identity
    return dispose
  }

  /**
   * Read the tool plan templates a scope chain offers.
   * @param scope - the viewing scope; omitted reads the global chain alone.
   * @returns the nearest declared templates on the chain, or `undefined` where no composition declared any.
   */
  plans(scope?: ScopeKey): readonly ToolPlanTemplate[] | undefined {
    const layers = this.layers.chainLayers(scope)
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      const plans = layers[index]?.plans
      if (plans !== undefined) return plans
    }
    return undefined
  }

  /**
   * The enabled, registered tools of one planned agent as the SDK presents
   * them, in selection order. Direct-only members have no SDK binding.
   * @param agent - the agent whose selection to project.
   * @returns one entry per enabled registered member; empty without a plan.
   */
  entries(agent: Agent): NavigationEntry[] {
    const view = this.view(agent)
    const selection = view.selection
    if (selection === undefined) return []
    const entries: NavigationEntry[] = []
    const confined = this.ctx.get('ptcRuntime')?.sandboxMode !== undefined
    for (const member of selection.members) {
      if (member.mode === 'disabled' || member.native) continue
      const definition = view.visible.get(member.name)
      if (definition === undefined || definition.history === 'rewrite') continue
      entries.push({
        definition,
        module: definition.sdk?.module ?? '',
        resident: member.mode === 'resident',
        confined,
      })
    }
    return entries
  }

  /**
   * Keep each tool-dependent prompt contribution for the scope that can act
   * on it as written. The contributions speak of tools the model calls
   * directly ("use the read tool"), so a scope that cannot reach any named
   * tool reads neither the contribution nor the tool, and a session on a tool
   * plan reads one only when a named tool also accepts direct calls: a member
   * the SDK alone reaches is presented by its declaration and guide instead.
   * Only the waterfall's value is filtered, so contributions other listeners add are gated the same way.
   * @param _assembly - the assembly the providers built; superseded by the waterfall's value.
   * @param context - the assembly's scope.
   * @param next - the rest of the waterfall, whose value this gate filters.
   * @returns the waterfall's assembly with the unreachable contributions removed.
   */
  private async gateToolGuidance(
    _assembly: PromptAssembly,
    context: AssembleContext,
    next: () => Promise<PromptAssembly>,
  ): Promise<PromptAssembly> {
    const result = await next()
    const view = this.view(context.scope)
    const kept = (names: readonly string[]): boolean => names.some((name) => {
      if (!view.visible.has(name)) return false
      if (!view.planned) return true
      const member = view.selection?.members.find(candidate => candidate.name === name)
      return member !== undefined && member.native
    })
    return {
      ...result,
      sections: result.sections.filter(section => section.tools === undefined || kept(section.tools)),
      contexts: result.contexts.filter(entry => entry.tools === undefined || kept(entry.tools)),
    }
  }

  /**
   * Read the committed tool plan selection of one agent.
   * @param agent - the agent whose selection to read.
   * @returns the selection, or `undefined` when the agent runs without a plan.
   */
  selection(agent: Agent): ToolPlanSelection | undefined {
    return this.selections.get(agent)?.selection
  }

  /**
   * Give an agent its session-owned selection before publication: restore the
   * selection its log records, or copy a template into a fresh session. A
   * restored selection is never re-appended and creation arguments never
   * override it.
   * @param agent - the agent being set up, composed under a scope that declares templates.
   * @param template - the template a fresh session copies; omitted takes the declared default. `{ copyFrom }` copies
   *   another agent's committed selection instead, so a child that inherits its parent's composition starts on the parent's tools.
   * @throws when the scope declares no templates, when a fresh session names no offered template,
   *   when the template needs a restricted runtime the deployment lacks, when the agent to copy from runs without a plan,
   *   or when the recorded event is unreadable.
   * @returns Nothing; the selection is recorded in the session log and enforced from here on.
   */
  initializeToolPlan(
    agent: Agent,
    template?: string | { readonly copyFrom: Agent },
  ): void {
    if (this.selections.has(agent)) return
    const plans = this.plans(agent)
    if (plans === undefined) {
      throw new Error('tools: this agent is composed without tool plan templates; initializeToolPlan needs a preset that declares them')
    }
    const recorded = agent.session.latestEvent(['tools/plan'])
    if (recorded !== undefined) {
      const selection = readPlanSelection(recorded.data)
      if (selection === undefined) throw new Error(`tools: session "${agent.session.id}" records a tools/plan event this version cannot read`)
      // Older selections may still place a history operation inside the SDK.
      // Project the safe route on restore without modifying the durable record.
      const registered = this.view(agent).registered
      const members = selection.members.map(member => member.mode !== 'disabled' && registered.get(member.name)?.history === 'rewrite'
        ? { ...member, native: true, mode: 'resident' as const } : member)
      this.selections.set(agent, { selection: { ...selection, members }, changeId: (recorded.data as ToolPlanEventData).changeId, lastDraft: '' })
      return
    }
    if (typeof template !== 'string' && template !== undefined) {
      const inherited = this.selections.get(template.copyFrom)?.selection
      if (inherited === undefined) {
        throw new Error(`tools: agent ${JSON.stringify(String(template.copyFrom.id))} runs without a tool plan to copy`)
      }
      // A copy is the child's own: later changes on either side never reach the other.
      this.commitSelection(agent, 1, inherited.template, `inherit:${inherited.template}`, '', inherited.members.map(member => ({ ...member })))
      return
    }
    const chosen = this.templateOf(plans, template)
    // A template that enables tools is reached only through restricted
    // programs: without a runtime that runs them the session is refused here,
    // at creation, rather than at its first failing program.
    if (chosen.requiresRuntime !== false && this.ctx.get('ptcRuntime')?.supportsRestricted !== true) {
      throw new Error(`tools: tool plan ${JSON.stringify(chosen.id)} needs a PTC runtime with a restricted evaluation unit; this deployment composes none (load @deepseek-ai/dsh-ptc-runtime-node) — choose a plan that enables no tool instead`)
    }
    this.commitSelection(agent, 1, chosen.id, `import:${chosen.id}`, `{"template":${JSON.stringify(chosen.id)}}`, templateMembers(chosen))
  }

  /**
   * Preview a session's tool plan: the committed state, or what a draft would
   * produce. Nothing is appended and nothing is enforced differently.
   * @param agent - the agent whose plan to read.
   * @param draft - the proposed change; omitted reads the committed state.
   * @returns the preview, or `undefined` when the agent runs without a plan.
   * @throws when the draft names no offered template.
   */
  toolPlan(agent: Agent, draft?: ToolPlanDraft): ToolPlanView | undefined {
    const state = this.selections.get(agent)
    if (state === undefined) return undefined
    const registered = this.view(agent).registered
    const plans = this.plans(agent) ?? []
    const template = draft === undefined || draft.template === '' ? state.selection.template : draft.template
    const base = draft === undefined || draft.template === '' ? state.selection.members : templateMembers(this.templateOf(plans, draft.template))
    const members = draft === undefined ? state.selection.members : resolveMembers(base, draft.overrides)
    if (draft !== undefined) this.validateRoutes(members, registered)
    const preview: ToolPlanSelection = {
      revision: draft === undefined ? state.selection.revision : state.selection.revision + 1,
      template,
      members,
    }
    // A registered tool the selection does not name is disabled, and the
    // management view is where it becomes visible; the transport is reached
    // through the presentation and is never a member.
    const listed = new Set(members.map(member => member.name))
    const unlisted = [...registered.keys()].filter(name => !listed.has(name) && name !== RUN_CODE_NAME)
    return {
      revision: preview.revision,
      catalog: this.catalogOf(registered),
      template,
      templates: plans.map(candidate => candidate.id),
      members: [...members.map(member => this.memberView(member, registered)),
        ...unlisted.map(name => this.memberView({ name, mode: 'disabled', native: false }, registered))],
      bytes: this.headerBytes(preview, registered),
      headerChanged: draft !== undefined && !this.sameHeader(state.selection, preview, registered),
      running: (this.inFlight.get(agent) ?? 0) > 0,
    }
  }

  /**
   * Commit a previewed draft as the session's next selection. The event is the
   * record; calls prepared under the earlier revision or against a replaced
   * registration are refused at dispatch. Retrying the committed draft returns
   * the committed state without appending again.
   * @param agent - the agent whose selection changes.
   * @param draft - the previewed change.
   * @returns the committed state.
   * @throws a conflict when the revision or the registered catalog moved, the change id was committed with other content,
   *   or the template is unknown.
   * @returns The committed state.
   */
  applyToolPlan(agent: Agent, draft: ToolPlanDraft): ToolPlanView {
    const state = this.selections.get(agent)
    if (state === undefined) throw new Error(`tools: session "${agent.session.id}" runs without a tool plan`)
    const conflict = (reason: string): Error => new Error(`tools: tool plan change ${JSON.stringify(draft.changeId)} conflicts: ${reason}; preview again`)
    if (draft.changeId === state.changeId) {
      if (JSON.stringify(draft) !== state.lastDraft) throw conflict('this change id was already committed with other content')
      const committed = this.toolPlan(agent)
      /* v8 ignore next -- a selection is present, so the view is defined */
      if (committed === undefined) throw new Error('tool registry scheduler invariant violated: selection without a view')
      return committed
    }
    if (draft.revision !== state.selection.revision) throw conflict(`revision ${draft.revision} was previewed, ${state.selection.revision} is committed`)
    const registered = this.view(agent).registered
    if (draft.catalog !== this.catalogOf(registered)) throw conflict('the registered tools changed')
    const plans = this.plans(agent) ?? []
    const template = draft.template === '' ? state.selection.template : draft.template
    const base = draft.template === '' ? state.selection.members : templateMembers(this.templateOf(plans, draft.template))
    this.commitSelection(
      agent, state.selection.revision + 1, template, draft.changeId, JSON.stringify(draft), resolveMembers(base, draft.overrides),
    )
    const committed = this.toolPlan(agent)
    /* v8 ignore next -- the selection was just committed */
    if (committed === undefined) throw new Error('tool registry scheduler invariant violated: selection without a view')
    return committed
  }

  private disclosures(agent: Agent): Disclosures {
    const session = agent.session
    let state = this.declarations.get(session)
    if (!state) {
      state = new Disclosures(session)
      this.declarations.set(session, state)
    }
    return state
  }

  private templateOf(plans: readonly ToolPlanTemplate[], template: string | undefined): ToolPlanTemplate {
    const chosen = template === undefined
      ? plans.find(candidate => candidate.default === true) ?? plans[0]
      : plans.find(candidate => candidate.id === template)
    if (chosen === undefined) {
      throw new Error(`tools: no tool plan template ${JSON.stringify(template)}; offered: ${plans.map(candidate => candidate.id).join(', ') || 'none'}`)
    }
    return chosen
  }

  private validateRoutes(members: readonly ToolPlanMember[], registered: ReadonlyMap<string, ToolDefinition>): void {
    for (const member of members) {
      if (!member.native && member.mode !== 'disabled' && registered.get(member.name)?.history === 'rewrite') {
        throw new Error(`tools: ${member.name} can replace conversation history; select Native or disable it`)
      }
    }
  }

  private commitSelection(
    agent: Agent, revision: number, template: string, changeId: string, lastDraft: string, members: readonly ToolPlanMember[],
  ): void {
    this.validateRoutes(members, this.view(agent).registered)
    const copied = members.map(member => ({ ...member }))
    agent.session.append('tools/plan', { revision, template, changeId, members: copied } satisfies ToolPlanEventData)
    this.selections.set(agent, { selection: { revision, template, members: copied }, changeId, lastDraft })
    this.ctx.emit('tools/change')
  }

  private memberView(member: ToolPlanMember, registered: ReadonlyMap<string, ToolDefinition>): ToolPlanMemberView {
    const definition = registered.get(member.name)
    const provider = definition?.providerId ?? 'builtin'
    return {
      id: member.name,
      name: member.native ? member.name : definition?.sdk?.name ?? member.name,
      module: definition?.sdk?.module ?? '',
      provider,
      mode: member.mode,
      native: member.native,
      available: definition !== undefined,
      external: provider.startsWith('mcp:'),
    }
  }

  /** Identity of a set of registered definitions: names with their registration generations. */
  private catalogOf(registered: ReadonlyMap<string, ToolDefinition>): string {
    return [...registered].map(([name, definition]) => `${name}@${this.generations.get(definition)}`).sort().join(',')
  }

  /** Serialized bytes of the request header a selection produces: the transport plus its directly callable members. */
  private headerBytes(selection: ToolPlanSelection, registered: ReadonlyMap<string, ToolDefinition>): number {
    const enabled = selection.members.filter(member => member.mode !== 'disabled' && registered.has(member.name))
    if (enabled.length === 0) return 0
    const native = enabled.filter(member => member.native).map(member => registered.get(member.name))
    const schemas = this.planSchemas(native, true)
    return JSON.stringify(schemas).length
  }

  private planSchemas(native: (ToolDefinition | undefined)[], transport: boolean): ToolSchema[] {
    const schemas = native.filter((definition): definition is ToolDefinition => definition !== undefined)
      .map(definition => this.schemaOf(definition, false))
    if (transport) schemas.unshift(restrictedSchema(this.ctx.get('ptcRuntime')))
    return schemas
  }

  /** Whether two selections produce the same request header against the same registrations. */
  private sameHeader(a: ToolPlanSelection, b: ToolPlanSelection, registered: ReadonlyMap<string, ToolDefinition>): boolean {
    const key = (selection: ToolPlanSelection): string => selection.members
      .filter(member => member.mode !== 'disabled' && registered.has(member.name))
      .map(member => `${member.name}:${member.native ? 'native' : 'sdk'}`).sort().join(',')
    return key(a) === key(b)
  }

  /**
   * Present the tool calls no registered tool made under the calling scope
   * through `presenters`: the calls an external agent's driver logs under a
   * name this registry does not know. Nearest scope on the chain wins, and a
   * registered tool's own presenters always outrank the fallback.
   *
   * One declaration per scope: the driver of a preset declares it where that
   * preset stands, and a row mounted at the deployment root declares it there.
   * A fallback claims only calls no registered tool made, and a driver's
   * presenter reads what that driver recorded, so another driver's calls draw
   * as they did.
   *
   * @param presenters - the call-time and result-time presenters.
   * @returns the exact disposer that removes the declaration.
   */
  presentWith(presenters: ToolPresenters): () => void {
    const ctx = this.ctx
    const dispose = ctx.effect(function* (this: ToolRuntime) {
      yield this.layers.effect(
        ctx,
        (layer) => {
          if (layer.fallbackPresenter !== undefined) {
            throw new Error('tools.presentWith() conflicts with the presenter already declared for this scope; one scope declares one')
          }
          layer.fallbackPresenter = presenters
          return () => { layer.fallbackPresenter = undefined }
        },
        { label: 'tools.presentWith()' },
      )
    }.bind(this), 'tools.presentWith()')
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous composite teardown; direct return preserves disposer identity
    return dispose
  }

  /**
   * The presenters that draw one tool call's events: the registered tool's
   * own, else the nearest fallback declared on the scope's chain or at the
   * deployment root, else none.
   * @param name - the tool name as logged.
   * @param scope - the scope the call was made under; omitted = the global view.
   * @returns the presenters, or `undefined` when nothing presents that name.
   */
  presenterFor(name: string, scope?: ScopeKey): ToolPresenters | undefined {
    const registered = this.view(scope).visible.get(name)
    if (registered !== undefined) return registered
    const layers = this.layers.chainLayers(scope)
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      const presenter = layers[index]?.fallbackPresenter
      if (presenter !== undefined) return presenter
    }
    return this.layers.global.fallbackPresenter
  }

  /**
   * Build one scope's wire schemas and names for prompt-order validation.
   * Restrictions do not make known tools invalid, but a mode collapse does.
   */
  private wireSchemas(scope?: ScopeKey): ToolProviderResult {
    const view = this.view(scope)
    if (view.planned) {
      const selection = view.selection
      if (selection === undefined) return { schemas: [], knownNames: [] }
      const native = selection.members
        .filter(member => member.native && member.mode !== 'disabled')
        .map(member => view.visible.get(member.name))
      const schemas = this.planSchemas(native, view.visible.has(RUN_CODE_NAME))
      return { schemas, knownNames: [...view.knownNames] }
    }
    const mode = this.modeFor(scope)
    if (mode === 'native') {
      const schemas = [...view.visible.values()].map(definition => this.schemaOf(definition, false))
      return { schemas, knownNames: [...view.knownNames] }
    }
    // Validate the runtime BEFORE projecting schemas: schemaOf reads
    // run_code's form-aware description/parameters getters, so this keeps the
    // missing-runtime and non-TypeScript rejections the canonical
    // assembly-time errors.
    this.requirePtcRuntime(mode)
    const schemas = [...view.visible.values()].map(definition => this.schemaOf(definition, false))
    if (mode === 'code') {
      return {
        schemas: schemas.filter(schema => schema.name === RUN_CODE_NAME),
        knownNames: [RUN_CODE_NAME],
      }
    }
    return { schemas, knownNames: [...view.knownNames, RUN_CODE_NAME] }
  }

  /**
   * Resolve the code runtime or throw the actionable misconfiguration error.
   * Read at use time (assembly / run_code execution), NOT via static
   * `inject`: an inject entry would hold `ctx.tools` — and every tool plugin
   * behind it — hostage to a code runtime existing even under `mode:
   * 'native'` (the loop's optional-backend idiom, same as
   * `sessionPersistence`). Only a TypeScript runtime is presentable; the
   * decision is recorded in the
   * [TypeScript-only PTC note](../../../../.agents/notes/implemented/simplification/2026-12-29-typescript-only-ptc.md).
   */
  private requirePtcRuntime(mode: ToolPresentationMode): PtcRuntime {
    const runtime = this.ctx.get('ptcRuntime')
    if (!runtime) {
      throw new Error(`dsh-tools: mode "${mode}" requires a PTC runtime — load a ctx.ptcRuntime implementation (e.g. @deepseek-ai/dsh-ptc-runtime-node) or set tools mode to "native"`)
    }
    assertTypescriptRuntime(runtime)
    return runtime
  }

  /**
   * Register globally or in the calling agent scope. Scoped tools shadow
   * globals; duplicates within one layer and the reserved `run_code` name fail.
   * @param definition - tool schema, execution, and optional finalization/presentation callbacks.
   * @returns the exact disposer that unregisters the tool.
   */
  register(definition: ToolDefinition): () => void {
    const name = definition.name
    const output = (definition as Partial<ToolDefinition>).output
    if (output === undefined || typeof output !== 'object'
      || typeof output.render !== 'function'
      || (output.presentationMeta !== undefined && typeof output.presentationMeta !== 'function')
      || (output.usage !== undefined && typeof output.usage !== 'function')) {
      throw new TypeError(`tool "${name}" must declare output { schema, render, presentationMeta?, usage? }`)
    }
    assertSupportedJsonSchema(output.schema)
    const timeoutMs = definition.timeoutMs
    if (timeoutMs !== undefined
      && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new TypeError(`tool "${name}" timeoutMs must be a positive finite number`)
    }
    // Reserved unconditionally: any agent may select PTC for itself,
    // so a name free to take under the deployment default would become a
    // collision the moment a preset mounted.
    if (name === RUN_CODE_NAME) {
      throw new Error(`tool name "${RUN_CODE_NAME}" is reserved for the PTC presentation transport and cannot be registered or shadowed`)
    }
    // Each registration gets its own generation: a call prepared against one
    // and dispatched after the name was rebound — even to the same definition
    // object — is refused, never run on the replacement.
    this.generations.set(definition, this.nextGeneration++)
    return this.layers.effect(
      this.ctx,
      layer => layer.tools.insert(name, definition),
      { label: 'tools.register()' },
    )
  }

  /**
   * Restrict global tools for the calling agent scope. Empty filters, unknown
   * names, scope-local names, and reserved transport names fail. Restrictions
   * intersect; scoped registrations remain visible.
   * @param filter - global-tool mask: `allow` (keep only) and/or `deny` (remove).
   * @returns the exact disposer that lifts this restriction.
   */
  restrict(filter: ToolRestriction): () => void {
    const scope = scopeOf(this.ctx)
    if (scope === undefined) {
      throw new Error('tools.restrict() requires a scoped context (agent.ctx): a context-global restriction would mask every agent — deny the tool for the intended agent instead')
    }
    const allow = filter.allow
    const deny = filter.deny
    if (allow === undefined && deny === undefined) {
      throw new Error('tools.restrict({}) is a no-op: pass `allow` and/or `deny` (an empty filter is almost always a materialized-empty-config bug)')
    }
    const compiled: CompiledToolRestriction = {
      ...allow !== undefined ? { allow: new Set(allow) } : {},
      ...deny !== undefined ? { deny: new Set(deny) } : {},
      includeOwn: filter.includeOwn === true,
    }
    if ([...allow ?? [], ...deny ?? []].includes(RUN_CODE_NAME)) {
      throw new Error(`tools.restrict() cannot name reserved PTC presentation transport "${RUN_CODE_NAME}"; restrict end-capability tools instead`)
    }
    const view = this.view(scope)
    const known = filter.includeOwn === true ? view.knownNames : view.restrictableNames
    const unknown = [...allow ?? [], ...deny ?? []].filter(name => !known.has(name))
    if (unknown.length > 0) {
      const surface = filter.includeOwn === true ? 'tool' : 'global tool'
      const knownSurface = filter.includeOwn === true ? 'known tools' : 'known global tools'
      throw new Error(`tools.restrict() names unknown ${surface}${unknown.length > 1 ? 's' : ''} ${unknown.map(n => `"${n}"`).join(', ')}; ${knownSurface}: ${[...known].sort().join(', ') || '(none)'}`)
    }
    return this.layers.effect(
      this.ctx,
      layer => layer.restrictions.append(compiled),
      { label: 'tools.restrict()' },
    )
  }

  /**
   * Register a monotonic guard after the extensible `tools/pre-execute`
   * waterfall. A plain-context guard applies globally; one registered through
   * `agent.ctx` applies only to that agent. Any matching guard may deny by
   * returning a reason, while no guard can force-allow a call another guard
   * denied. The exact effect disposer is returned for ordered ownership and
   * HMR cleanup.
   * @param guard - synchronous check; a returned string denies the execution.
   * @returns the exact disposer that unregisters the guard.
   */
  guard(guard: ToolGuard): () => void {
    return this.layers.effect(
      this.ctx,
      layer => layer.guards.append(guard),
      { label: 'tools.guard()', notify: false },
    )
  }

  /** First monotonic denial from the global then the scope chain's guard layers, farthest first. */
  private guardReason(exec: ToolExecution): string | undefined {
    const globalReason = this.layers.global.guardReason(exec)
    if (globalReason !== undefined) return globalReason
    if (exec.agent === undefined) return undefined
    for (const layer of this.layers.chainLayers(exec.agent)) {
      const reason = layer.guardReason(exec)
      if (reason !== undefined) return reason
    }
    return undefined
  }

  /**
   * Resolve every registry fact one scope needs in one layer traversal. The
   * visible map applies restrictions to the INHERITED surface, then the
   * scope's own registrations and the reserved presentation transport; the
   * other sets retain the pre-restriction facts needed by restriction and
   * prompt-order validation.
   *
   * A restriction filters what a scope inherits — the global layer and every
   * ancestor layer on its chain — and never what its OWN layer registers.
   * That exemption is what a per-child capability filter has to keep intact:
   * the delegation runtime registers a child's reporting and structured-output
   * tools into the child's own layer, and a filter naming the capabilities the
   * child may use must not strip the machinery it answers through.
   *
   * Reading the exempt set as "the global layer" instead of "not mine" held
   * only while every model-facing tool sat in the host composition. Once
   * presets moved them onto the agent plane they became an ANCESTOR
   * contribution, so a child's filter silently stopped constraining anything
   * it was given.
   * @param scope - the viewing scope (the agent), or undefined for the global view.
   * @returns the complete derived view for that scope.
   */
  private view(scope?: ScopeKey): ToolView {
    // Scope-chain layers, farthest ancestor first, the exact scope last.
    const layers = this.layers.chainLayers(scope)
    // Chain-blind on purpose: this is the ONE layer whose registrations the
    // scope owns rather than inherits, and it is absent until the scope
    // contributes something.
    const own = this.layers.peek(scope)
    // Inherited surface, nearest ancestor last: a nearer scope's same-name
    // entry shadows a farther one, and the global layer is the farthest.
    const inherited = new Map<string, ToolDefinition>(this.layers.global.tools.entries())
    for (const layer of layers) {
      if (layer === own) continue
      for (const [name, definition] of layer.tools.entries()) inherited.set(name, definition)
    }
    const visible = new Map<string, ToolDefinition>()
    const knownNames = new Set<string>()
    const restrictableNames = new Set<string>()
    for (const [name, definition] of inherited) {
      knownNames.add(name)
      restrictableNames.add(name)
      // Restrictions intersect across the whole chain: any scope on it may
      // mask an inherited name for everything nested inside it.
      if (layers.every(layer => layer.admits(name, false))) visible.set(name, definition)
    }
    // The scope's own registrations last, shadowing an inherited name and
    // outside the filter above.
    if (own !== undefined) {
      for (const [name, definition] of own.tools.entries()) {
        knownNames.add(name)
        if (own.admits(name, true)) visible.set(name, definition)
      }
    }
    const registered = new Map(visible)
    const plans = this.plans(scope)
    const selection = scope === undefined ? undefined : this.selections.get(scope)?.selection
    const planned = plans !== undefined || selection !== undefined
    if (selection !== undefined) {
      const enabled = new Set(selection.members.filter(member => member.mode !== 'disabled').map(member => member.name))
      for (const name of [...visible.keys()]) {
        if (!enabled.has(name)) visible.delete(name)
      }
    } else if (plans !== undefined) {
      visible.clear()
    }
    // Presentation infrastructure is resolved last and outside capability
    // filtering. Registration rejects this reserved name, so the insertion is
    // an invariant assertion as well as protection against future layer
    // changes. Per scope: a native agent must not find `run_code` in its
    // dispatch table because some other agent in the process presents it.
    if (planned ? visible.size > 0 : this.modeFor(scope) !== 'native') {
      visible.set(RUN_CODE_NAME, this.requireCodeTransport())
    }
    return { visible, knownNames, restrictableNames, registered, selection, planned }
  }

  /**
   * Look up a tool as one scope sees it (scoped
   * shadows global; a restricted-away global reads as absent). Presenters pass
   * the calling agent so the rendered card matches the definition that
   * actually executed.
   * @param name - the tool name as registered.
   * @param scope - the viewing scope (the agent); omitted = the global view.
   * @returns the definition the scope resolves, or undefined when none is visible.
   */
  get(name: string, scope?: ScopeKey): ToolDefinition | undefined {
    return this.view(scope).visible.get(name)
  }

  /**
   * Resolve the definition that MAY EXECUTE for a call, applying the mode
   * collapse at the operation boundary that owns it. The registry view
   * (`get`) is presentation-agnostic; here a MODEL-DIRECT call under `code`
   * may only name the reserved `run_code` transport, while a nested
   * sub-dispatch (a `parent` token set — the `run_code` SDK calling a tool
   * it bound) may call any visible tool. Denial surfaces as `UNKNOWN_TOOL`
   * through the executor, matching an absent definition.
   * @param name - the tool name as registered.
   * @param scope - the viewing scope (the agent); omitted = the global view.
   * @param nested - whether the call is a transport sub-dispatch, not a model-direct call.
   * @returns the definition that may run, or undefined when the call must be rejected.
   */
  private resolveExecution(name: string, scope: ScopeKey | undefined, nested: boolean): ToolDefinition | undefined {
    const view = this.view(scope)
    const tool = view.visible.get(name)
    if (tool === undefined) return undefined
    if (view.selection !== undefined) {
      // The transport itself is directly callable whenever it is visible.
      if (name === RUN_CODE_NAME) return nested ? undefined : tool
      // A planned session reaches a non-Native member only from inside a
      // transport program carrying a live registry token of the same agent.
      const member = view.selection.members.find(candidate => candidate.name === name)
      if (nested && tool.history === 'rewrite') return undefined
      return member?.native === !nested ? tool : undefined
    }
    if (this.collapses(name, scope, nested)) return undefined
    return tool
  }

  /**
   * Whether a call is a transport sub-dispatch: its parent token was minted by
   * this registry for a still-running execution of the same agent. A caller
   * cannot declare itself nested by supplying any other value.
   */
  private isNestedCall(exec: Readonly<ToolExecutionInput>): boolean {
    const decided = this.nestedCalls.get(exec as ToolExecution)
    if (decided !== undefined) return decided
    const parent = exec.parent
    return parent !== undefined && this.isLiveToken(parent, exec.agent)
  }

  /** Whether a token was minted by this registry for a still-running execution of the agent. */
  private isLiveToken(parent: ToolExecutionToken, agent: ScopeKey | undefined): boolean {
    const owner = this.tokenOwners.get(parent)
    return owner !== undefined && owner.live && owner.agent === agent
  }

  /**
   * Project visible definitions onto the allowlisted model-facing schema fields,
   * excluding execution and presentation callbacks.
   * @param scope - the viewing scope (the agent); omitted = the global view.
   * @returns one deep-cloned schema per visible tool.
   */
  schemas(scope?: ScopeKey): ToolSchema[] {
    return [...this.view(scope).visible.values()].map(definition => this.schemaOf(definition, true))
  }

  /**
   * Whether one tool name is registered anywhere on a scope's chain,
   * regardless of restrictions. Capability gating that hides a registered
   * tool per scope (for example the session shell selector) checks this
   * before naming the tool in a {@link restrict} filter, which rejects
   * unknown names.
   * @param name - tool name to look up.
   * @param scope - the viewing scope (the agent); omitted = the global view.
   * @returns whether the name is known to that scope.
   */
  has(name: string, scope?: ScopeKey): boolean {
    return this.view(scope).knownNames.has(name)
  }

  /**
   * Project visible callable tools onto the generated PTC SDK contract.
   * @param scope - The viewing scope (the agent); omitted = the global view.
   * @param confine - Whether the PTC runtime confines execution, in which case the per-call escalation pair is omitted.
   * @returns One projected schema per visible tool other than `run_code`.
   */
  private sdkSchemas(scope?: ScopeKey, confine = false): ToolSdkSchema[] {
    return [...this.view(scope).visible.values()]
      .filter(definition => definition.name !== RUN_CODE_NAME)
      .map((definition): ToolSdkSchema => {
        const output = snapshotJsonValue(definition.output.schema)
        /* v8 ignore next -- registration already validated and retained this schema as lossless JSON. */
        if (output === undefined) {
          throw new Error(`tool "${definition.name}" output schema must be lossless JSON before SDK projection`)
        }
        return {
          ...projectBindingSchema(this.schemaOf(definition, true), confine),
          output,
        }
      })
  }

  /** Project one definition onto the model-facing schema fields. */
  private schemaOf(definition: ToolDefinition, detachParameters: boolean): ToolSchema {
    const { name, description, parameters } = definition
    const detached = detachParameters ? snapshotJsonValue(parameters) : parameters
    if (detached === undefined) {
      throw new Error(`tool "${name}" parameters must be lossless JSON before schema projection`)
    }
    return {
      name,
      description,
      parameters: detached,
    }
  }

  /**
   * Classify a pending call through the caller's visible tool definition. Only
   * an exact `true` is parallel; unknown, hidden, undeclared, invalid, or
   * throwing classifiers are exclusive.
   * @param exec - call name, parsed arguments, and optional agent scope.
   * @returns the fail-closed scheduling mode.
   */
  executionMode(exec: ToolExecutionInput): ToolExecutionMode {
    const tool = this.resolveExecution(exec.name, exec.agent, this.isNestedCall(exec))
    if (!tool?.isConcurrencySafe) return { kind: 'exclusive' }
    try {
      const concurrencySafe: unknown = tool.isConcurrencySafe(exec.arguments)
      return concurrencySafe === true ? { kind: 'parallel' } : { kind: 'exclusive' }
    } catch {
      return { kind: 'exclusive' }
    }
  }

  /**
   * Run the `tools/code-dispatch-log` waterfall over one settled sub-dispatch
   * and return the content the bridge should log on `tool/code-dispatch`.
   * Contained: when a listener throws, the method logs the original settled
   * content; that failure must not fail the dispatch or omit the settle event. Private:
   * the ONE consumer is the `run_code` bridge this registry constructs, which
   * receives it as a capability parameter (the `requireRuntime` idiom) — the
   * waterfall, not this invoker, is the public extension point.
   */
  private async shapeDispatchLog(dispatch: CodeDispatchLog): Promise<ContentBlock[]> {
    try {
      return await this.ctx.waterfall(
        scopeTarget(this, dispatch.agent), 'tools/code-dispatch-log', dispatch,
        () => Promise.resolve(dispatch.content),
      )
    } catch (error: unknown) {
      this.ctx.logger.warn(`tools: code-dispatch-log listener failed for ${dispatch.name}: ${errorMessage(error)}; logging the original settled content`)
      return dispatch.content
    }
  }

  /**
   * Whether the `code` mode collapse denies a model-direct call: only the
   * reserved `run_code` transport may be named. Nested sub-dispatches (a
   * `parent` token set) bypass the collapse. One home for the
   * security-relevant predicate, shared by {@link resolveExecution} and
   * {@link createExecution} so the two can never drift apart.
   *
   * Resolved through {@link modeFor}, NOT `defaultMode`: an agent given `code`
   * by an agent preset under a native deployment is the composition
   * `dsh-agent-tool-presentation` exists for, and reading the deployment default would
   * leave exactly that agent uncollapsed — announcing one surface while
   * executing another, which is the bypass this collapse closes.
   * @param name - the tool name as registered.
   * @param scope - the viewing scope whose effective presentation mode applies.
   * @param nested - whether the call is a transport sub-dispatch, not a model-direct call.
   */
  private collapses(name: string, scope: ScopeKey | undefined, nested: boolean): boolean {
    return !nested && this.modeFor(scope) === 'code' && name !== RUN_CODE_NAME
  }

  /**
   * Execute through pre-policy, guards, around-dispatch, post-policy,
   * definition-owned content finalization, and final notification. Tool and
   * listener failures resolve as materialized error results; an invisible tool
   * reports `UNKNOWN_TOOL`. The returned outcome is the same lossless, frozen
   * snapshot final observers receive. Cancellation
   * arriving after entry and before final result materialization skips a
   * not-yet-started body with `ABORTED_BEFORE_DISPATCH` or replaces a
   * successful started outcome with `ABORTED`; already-started work is still
   * drained and may retain a tool-owned structured error.
   * @param exec - the typed same-process call input. The registry assigns its
   *   correlation token before policy begins.
   * @returns the materialized final result.
   */
  async execute(exec: ToolExecutionInput): Promise<ToolExecutionResult> {
    return this.prepareExecution(exec, prepared => this.completeScheduledExecution(prepared))
  }

  private async completeScheduledExecution(prepared: ScheduledToolPreparation): Promise<ToolExecutionResult> {
    switch (prepared.kind) {
      case 'dispatch': {
        const dispatched = await this.dispatchScheduledExecution(prepared.exec)
        return dispatched.kind === 'post-result'
          ? await this.finalizeScheduledExecution(prepared.exec, dispatched.result)
          : await this.finishScheduledExecution(prepared.exec, dispatched.result)
      }
      case 'post-result':
        return await this.finalizeScheduledExecution(prepared.exec, prepared.result)
      case 'final-result':
        return await this.finishScheduledExecution(prepared.exec, prepared.result)
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        return assertNever(prepared, 'scheduled tool preparation')
    }
  }

  private createExecution(exec: ToolExecutionInput): ScheduledToolPreparation | { kind: 'ready'; exec: MutableToolRunContext } {
    const deferredContexts: UserMessage[] = []
    const token = createExecutionToken()
    const callId = exec.callId
    const rootCallId = exec.rootCallId ?? callId
    const name = exec.name
    const agent = exec.agent
    const parent = exec.parent
    const signal = exec.signal
    const nested = parent !== undefined && this.isLiveToken(parent, agent)
    this.tokenOwners.set(token, { agent, live: true })
    if (parent === undefined && agent !== undefined) {
      this.inFlight.set(agent, (this.inFlight.get(agent) ?? 0) + 1)
    }
    // Distinguish a deterministically denied call from a genuinely unknown
    // tool. Under a session tool plan every unreachable name — disabled, not
    // directly callable, or absent — is denied here; outside a plan only a
    // mode-collapsed call is. A denied call terminates BEFORE the extensible
    // policy pipeline: pre-execute listeners, approval `ask`, and guards must
    // never observe — or worse, approve — a call that can only fail. An
    // unknown tool keeps the historical dispatch-stage `UNKNOWN_TOOL` path so
    // policy listeners still see every name that reaches the registry.
    const view = this.view(agent)
    const visible = view.visible.get(name)
    const admitted = this.resolveExecution(name, agent, nested)
    const denied = view.planned ? admitted === undefined : visible !== undefined && this.collapses(name, agent, nested)
    const admission = admitted === undefined
      ? undefined
      : { generation: this.generations.get(admitted) ?? 0, revision: view.selection?.revision }
    const concludingExecutions = this.concludingExecutions
    const base = {
      token,
      callId,
      rootCallId,
      name,
      signal,
      ...agent !== undefined ? { agent } : {},
      ...parent !== undefined ? { parent } : {},
      deferContext(context: UserMessage): void {
        deferredContexts.push(context)
      },
      concludeTurn(): void {
        concludingExecutions.add(this as unknown as ToolExecution)
      },
    }
    // Capture the finalizer BEFORE argument materialization: the
    // `finalizeContent` contract snapshots the callback when the call starts,
    // and an arguments getter can replace or clear the registered callback
    // during `snapshotJsonValue`. The collapse only decides whether the
    // CAPTURED callback is retained: the pre-dispatch abort path keeps it
    // (the cancellation contract routes aborted results through it — a getter
    // that aborts mid-materialization before an invalid-args failure lands in
    // the same retained path), while the `UNKNOWN_TOOL` denial and the
    // invalid-args failure of a NON-ABORTED collapsed call drop it (the call
    // could never execute).
    const capturedFinalizer = visible?.finalizeContent?.bind(visible)
    const finalizerFor = (): ToolDefinition['finalizeContent'] | undefined =>
      denied && !signal.aborted ? undefined : capturedFinalizer
    try {
      const detached = snapshotJsonValue(exec.arguments)
      if (detached === undefined) {
        throw new TypeError('tool execution arguments must be losslessly JSON-serializable')
      }
      const execution: MutableToolRunContext = { ...base, arguments: deepFreeze(detached) }
      this.nestedCalls.set(execution, nested)
      if (admission !== undefined) this.admissions.set(execution, admission)
      this.deferredContexts.set(execution, deferredContexts)
      this.contentFinalizers.set(execution, finalizerFor())
      this.cancellationStates.set(execution, {
        callerSignal: signal,
        bodyInvoked: false,
      })
      if (denied) {
        // The denial lands before the policy pipeline, but a pre-dispatch
        // abort still keeps the established cancellation contract: `prepare`'s
        // caller-cancellation check is skipped for final-results, so honor the
        // abort here instead of surfacing `UNKNOWN_TOOL` on an already-
        // cancelled call.
        if (signal.aborted) {
          return { kind: 'final-result', exec: execution, result: toolAbortedBeforeDispatchResult() }
        }
        // A name the session enables without direct calls carries the route
        // the model must take instead; a name it does not enable reads as
        // absent. Without the route the model reads a bare `unknown tool` for
        // a tool the prompt just declared and concludes the deployment is
        // broken rather than correcting itself.
        const reachable = !nested && visible !== undefined && (view.selection === undefined
          || view.selection.members.some(member => member.name === name && member.mode !== 'disabled'))
        return {
          kind: 'final-result',
          exec: execution,
          result: toolErrorResult(reachable
            ? new ToolNotFoundError(name, view.planned && view.selection !== undefined
              ? `it is enabled for this session through the SDK only — call \`${accessPath(visible.sdk?.module ?? '', visible.sdk?.name ?? name)}\` from inside a \`${RUN_CODE_NAME}\` program instead`
              : `only \`${RUN_CODE_NAME}\` is callable directly — call \`${name}\` from inside a \`${RUN_CODE_NAME}\` program instead`)
            : new ToolNotFoundError(name)),
        }
      }
      if (nested && agent && view.selection && admitted && !signal.aborted) {
        const module = admitted.sdk?.module ?? ''
        const confined = this.ctx.get('ptcRuntime')?.sandboxMode !== undefined
        if (!this.disclosures(agent).knows({ definition: admitted, module, confined, resident: false })) {
          const path = accessPath(module, admitted.sdk?.name ?? name)
          return { kind: 'final-result', exec: execution, result: toolErrorResult(new HarnessError(
            `Read the current declaration for ${path} before calling. This call did not run.`, 'DECLARATION_REQUIRED')) }
        }
        const errors = validateJsonSchemaValue(projectBindingSchema(admitted, confined).parameters, detached, '')
        if (errors.length) return { kind: 'final-result', exec: execution, result: toolErrorResult(new ToolArgsError([...errors, 'This call did not run.'])) }
      }
      return { kind: 'ready', exec: execution }
    } catch (error: unknown) {
      const execution: MutableToolRunContext = { ...base, arguments: undefined }
      this.nestedCalls.set(execution, nested)
      this.contentFinalizers.set(execution, finalizerFor())
      return { kind: 'final-result', exec: execution, result: toolErrorResult(error) }
    }
  }

  /**
   * Run the ordered pre-execute and monotonic guard stages for the scheduler.
   * @param input - the caller-supplied execution input.
   * @returns the prepared execution plus the next scheduler stage.
   * @internal
   */
  private async prepareScheduledExecution(input: ToolExecutionInput): Promise<ScheduledToolPreparation> {
    return this.prepareExecution(input, prepared => prepared)
  }

  private async prepareExecution<T>(
    input: ToolExecutionInput,
    next: (prepared: ScheduledToolPreparation) => T | PromiseLike<T>,
  ): Promise<T> {
    const created = this.createExecution(input)
    if (created.kind !== 'ready') return next(created)
    const exec = created.exec
    if (this.callerCancelled(exec)) {
      return next({ kind: 'final-result', exec, result: toolAbortedBeforeDispatchResult() })
    }
    try {
      const carrier = scopeTarget(this, exec.agent)
      const gate = await this.ctx.waterfall(
        carrier, 'tools/pre-execute', exec,
        () => Promise.resolve<PreToolDecision>({ kind: 'allow' }),
      )
      const askResolution: ToolAskResolution = gate.kind === 'ask'
        ? await this.serviceAsk(exec, gate)
        : { decision: gate, approvalCancelled: false }
      const { decision } = askResolution
      if (this.callerCancelled(exec) && askResolution.approvalCancelled) {
        return await next({ kind: 'post-result', exec, result: toolAbortedBeforeDispatchResult() })
      }
      const denialReason = decision.kind === 'allow'
        ? this.guardReason(exec)
        : decision.reason
      if (denialReason !== undefined) {
        return await next({
          kind: 'post-result',
          exec,
          result: this.materializeFinalResult({
            content: [{ type: 'text', text: `Error: ${denialReason}` }],
            isError: true,
            error: { message: denialReason },
          }),
        })
      }
      if (this.callerCancelled(exec)) {
        return await next({ kind: 'post-result', exec, result: toolAbortedBeforeDispatchResult() })
      }
      return await next({ kind: 'dispatch', exec })
    } catch (error: unknown) {
      return next({ kind: 'final-result', exec, result: toolErrorResult(error) })
    }
  }

  /** Whether the original caller signal is currently aborted. */
  private callerCancelled(exec: ToolRunContext): boolean {
    const state = this.cancellationStates.get(exec)
    /* v8 ignore next -- only registry-minted executions reach the staged scheduler methods */
    if (state === undefined) throw new Error('tool registry scheduler invariant violated: missing cancellation state')
    return state.callerSignal.aborted
  }

  /** Canonical cancellation outcome selected by whether the tool body started. */
  private cancellationResult(exec: ToolRunContext, prior?: ToolExecutionResult): ToolExecutionResult {
    const state = this.cancellationStates.get(exec)
    /* v8 ignore next -- only registry-minted executions reach the staged scheduler methods */
    if (state === undefined) throw new Error('tool registry scheduler invariant violated: missing cancellation state')
    return state.bodyInvoked
      ? toolAbortedResult(prior)
      : toolAbortedBeforeDispatchResult(prior)
  }

  /**
   * Dispatch the registered body with the original caller signal fused back
   * into any around-wrapper replacement. Cancellation never abandons the body:
   * a started promise reaches quiescence before its outcome becomes `ABORTED`.
   * After cancellation, a thrown signal reason or `AbortError` without
   * `HarnessError` identity keeps its message, or the canonical abort
   * message for a messageless reason object, and gains the `ABORTED`
   * identity; a thrown `HarnessError` and any other failure stay unchanged.
   */
  private async dispatchToolBody(exec: MutableToolRunContext): Promise<ToolExecutionResult> {
    const state = this.cancellationStates.get(exec)
    /* v8 ignore next -- only registry-minted executions reach the staged scheduler methods */
    if (state === undefined) throw new Error('tool registry scheduler invariant violated: missing cancellation state')
    const wrapperSignal = exec.signal
    const fused = fuseToolSignals(state.callerSignal, wrapperSignal)
    const signal = fused.signal

    if (isAborted(signal)) {
      fused.dispose()
      return toolAbortedBeforeDispatchResult()
    }
    exec.signal = signal
    try {
      const tool = this.resolveExecution(exec.name, exec.agent, this.isNestedCall(exec))
      if (!tool) throw new ToolNotFoundError(exec.name)
      // Re-check what the call was admitted against: a definition rebound or a
      // session tool plan changed while the call waited for approval, queue
      // room, or a connection must not run the old call on the new target.
      const admission = this.admissions.get(exec)
      if (admission !== undefined && (admission.generation !== (this.generations.get(tool) ?? 0)
        || admission.revision !== this.view(exec.agent).selection?.revision)) {
        throw new ToolNotFoundError(exec.name, 'its definition or this session\'s tool plan changed while the call was pending; submit it again')
      }
      state.bodyInvoked = true
      const returned = await tool.execute(exec.arguments, exec)
      const result = this.createSuccessResult(exec, tool, returned)
      return isAborted(signal)
        ? toolAbortedResult(result)
        : result
    } catch (error: unknown) {
      return isAborted(signal) && isUnclassifiedCancellation(error, signal)
        ? cancellationErrorResult(error, true)
        : toolErrorResult(error)
    } finally {
      fused.dispose()
      exec.signal = wrapperSignal
    }
  }

  /**
   * Run around-dispatch and the tool body. Tool and unknown-tool failures still
   * receive post-execute; pipeline failures are already final. Started bodies
   * drain on cancellation before a successful outcome becomes `ABORTED`. After
   * caller cancellation, a wrapper that throws the caller signal's reason or an
   * `Error` named `AbortError` without `HarnessError` identity keeps its message,
   * or the canonical abort message for a messageless reason object, and gains
   * `ABORTED`, or `ABORTED_BEFORE_DISPATCH` when the body never started; a
   * wrapper's `HarnessError` and other failures stay unchanged.
   * @param exec - the prepared execution.
   * @returns whether the result still needs post-execute.
   * @internal
   */
  private async dispatchScheduledExecution(exec: ToolRunContext): Promise<ScheduledToolDispatch> {
    try {
      const mutableExec = exec as MutableToolRunContext
      const carrier = scopeTarget(this, exec.agent)
      const result = await this.ctx.waterfall(
        carrier, 'tools/execute', mutableExec,
        () => this.dispatchToolBody(mutableExec),
      )
      const normalized = this.normalizeDispatchResult(exec, result)
      const deferredContexts = this.deferredContexts.get(exec)
      /* v8 ignore next -- dispatch only receives executions minted by this registry's prepare stage */
      if (deferredContexts === undefined) throw new Error('tool registry scheduler invariant violated: unprepared execution')
      const resultWithDeferredContexts: ToolExecutionResult = deferredContexts.length === 0
        ? normalized
        : this.markCanonical(exec, {
          ...normalized,
          additionalContexts: [
            ...deferredContexts,
            ...normalized.additionalContexts ?? [],
          ],
        })
      return {
        kind: 'post-result',
        result: this.callerCancelled(exec) && !resultWithDeferredContexts.isError
          ? this.cancellationResult(exec, resultWithDeferredContexts)
          : resultWithDeferredContexts,
      }
    } catch (error: unknown) {
      return { kind: 'final-result', result: this.wrapperFailureResult(exec, error) }
    }
  }

  /** Classify a failure thrown around dispatch; see {@link dispatchScheduledExecution}. */
  private wrapperFailureResult(exec: ToolRunContext, error: unknown): ToolExecutionResult {
    const state = this.cancellationStates.get(exec)
    /* v8 ignore next -- only registry-minted executions reach the staged scheduler methods */
    if (state === undefined) throw new Error('tool registry scheduler invariant violated: missing cancellation state')
    if (!isAborted(state.callerSignal) || !isUnclassifiedCancellation(error, state.callerSignal)) return toolErrorResult(error)
    return cancellationErrorResult(error, state.bodyInvoked)
  }

  /**
   * Run ordered post-execute, then apply definition-owned content finalization,
   * materialize, and notify the final outcome.
   * @param exec - the prepared execution.
   * @param result - dispatch/pre result that still needs post-execute.
   * @returns the materialized final result.
   * @internal
   */
  private async finalizeScheduledExecution(exec: ToolRunContext, result: ToolExecutionResult): Promise<ToolExecutionResult> {
    try {
      const postResult = await this.postExecute(exec, result)
      return await this.finishScheduledExecution(
        exec,
        this.callerCancelled(exec) && !postResult.isError
          ? this.cancellationResult(exec, postResult)
          : postResult,
      )
    } catch (error: unknown) {
      return this.finishScheduledExecution(exec, toolErrorResult(error))
    }
  }

  /**
   * Materialize the candidate, apply definition-owned content finalization and
   * asynchronous final-result policy, then materialize and notify the
   * authoritative result.
   * @param exec - the prepared execution.
   * @param result - final result.
   * @returns the materialized final result.
   * @internal
   */
  private async finishScheduledExecution(exec: ToolRunContext, result: ToolExecutionResult): Promise<ToolExecutionResult> {
    let materializedResult: ToolExecutionResult
    try {
      materializedResult = this.materializeFinalResult(result)
    } catch (error: unknown) {
      materializedResult = this.materializeFinalResult(toolErrorResult(error))
    }
    let finalResult: ToolExecutionResult
    try {
      const contentFinalized = this.applyFinalContent(exec, materializedResult)
      finalResult = await this.ctx.waterfall(
        scopeTarget(this, exec.agent), 'tools/finalize-result', exec, contentFinalized,
        () => Promise.resolve(contentFinalized),
      )
    } catch (error: unknown) {
      finalResult = toolErrorResult(error)
    }
    let authoritativeResult: ToolExecutionResult
    try {
      authoritativeResult = this.materializeFinalResult(finalResult)
    } catch (error: unknown) {
      authoritativeResult = this.materializeFinalResult(toolErrorResult(error))
    }
    this.notifyResult(exec, authoritativeResult)
    return authoritativeResult
  }

  /** Apply the snapshotted tool-owned content transform without exposing other result fields. */
  private applyFinalContent(exec: ToolRunContext, result: ToolExecutionResult): ToolExecutionResult {
    const finalizeContent = this.contentFinalizers.get(exec)
    if (finalizeContent === undefined) return result
    const content = finalizeContent(exec, result)
    return content === undefined ? result : { ...result, content }
  }

  /** Notify observers without exposing a mutation or error channel into the outcome. */
  private notifyResult(exec: ToolExecution, result: ToolExecutionResult): void {
    // Freeze the registry's live object before observers receive its readonly
    // WeakMap-keyable view.
    Object.freeze(exec)
    // Every notified execution carries a registry-minted token and, when it is a root call, its in-flight count.
    const owner = this.tokenOwners.get(exec.token)
    /* v8 ignore next */
    if (owner !== undefined) owner.live = false
    if (exec.parent === undefined && exec.agent !== undefined) {
      /* v8 ignore next */
      this.inFlight.set(exec.agent, Math.max(0, (this.inFlight.get(exec.agent) ?? 1) - 1))
    }
    const { name: toolName, callId } = exec
    const reportFailure = (error: unknown): void => {
      this.ctx.logger.warn(`tool "${toolName}" (${callId}): tools/result observer failed: ${errorMessage(error)}`)
    }
    const callbacks = this.ctx.events.dispatch('emit', [
      scopeTarget(this, exec.agent), 'tools/result', exec, result,
    ])
    for (const callback of callbacks) {
      try {
        const returned: unknown = callback(exec, result)
        void Promise.resolve(returned).catch(reportFailure)
      } catch (error: unknown) {
        reportFailure(error)
      }
    }
  }

  /**
   * Resolve an `ask` decision to allow/deny through the approval seam. The
   * seam is consumed opportunistically with `ctx.get('approval')` — a
   * deployment that composes no ApprovalService keeps the historical degrade
   * to deny, and an unmount mid-session degrades the same way on the next ask.
   * An agent-less execution also degrades: without an agent there is no
   * session to audit to and no UI to route to. Otherwise the outcome maps
   * one-to-one — `allowed-once` proceeds; the three non-grants deny with
   * distinct reasons so the model can tell a human "no" from an absent
   * approval channel.
   */
  private async serviceAsk(
    exec: ToolExecution,
    ask: Extract<PreToolDecision, { kind: 'ask' }>,
  ): Promise<ToolAskResolution> {
    const approval = this.ctx.get('approval')
    if (approval === undefined) {
      return {
        decision: { kind: 'deny', reason: ask.reason ?? `tool "${exec.name}" was blocked by the system: it requires approval, but no approval service is composed` },
        approvalCancelled: false,
      }
    }
    if (exec.agent === undefined) {
      return {
        decision: { kind: 'deny', reason: `tool "${exec.name}" was blocked by the system: it requires approval, but the call has no agent to route it through` },
        approvalCancelled: false,
      }
    }
    const outcome = await approval.request({
      agent: exec.agent,
      toolName: exec.name,
      callId: exec.callId,
      ...ask.reason !== undefined ? { reason: ask.reason } : {},
      signal: exec.signal,
    })
    switch (outcome) {
      case 'allowed-once': return { decision: { kind: 'allow' }, approvalCancelled: false }
      case 'rejected': return {
        decision: { kind: 'deny', reason: `the user rejected tool "${exec.name}"` },
        approvalCancelled: false,
      }
      case 'cancelled': return {
        decision: { kind: 'deny', reason: `approval for tool "${exec.name}" was cancelled` },
        approvalCancelled: true,
      }
      // No person decided this: an unsupervised session, the "never" policy, or a missing channel refused.
      case 'unavailable': return {
        decision: { kind: 'deny', reason: `tool "${exec.name}" was blocked by the system: it requires approval, and this session cannot obtain one (an unsupervised session, the "never" approval policy, or a missing approval channel each refuse without asking a user)` },
        approvalCancelled: false,
      }
      default: return assertNever(outcome, 'ApprovalOutcome')
    }
  }

  /**
   * Run the `tools/post-execute` waterfall over a dispatched `result` and apply
   * its {@link PostToolDecision}: `accept` keeps the call successful (replacing
   * `content` when given), `block` turns it into an `isError` whose content is
   * the corrective `feedback`. Either decision may attach `additionalContexts`,
   * which are ferried on the returned result for the loop's active-batch FIFO.
   * Context deferred by the tool body survives an accepted result but is
   * discarded when the outer call is blocked; a block exposes only context the
   * blocking decision explicitly supplied.
   * Runs inside `execute`'s outer try/catch (a throwing listener → isError).
   */
  private async postExecute(exec: ToolExecution, result: ToolExecutionResult): Promise<ToolExecutionResult> {
    const decision = await this.ctx.waterfall(
      scopeTarget(this, exec.agent), 'tools/post-execute', exec, result,
      () => Promise.resolve<PostToolDecision>({ kind: 'accept' }),
    )
    const decisionContexts = decision.additionalContexts ?? []
    if (decision.kind === 'block') {
      const message = failureMessageFromContent(decision.feedback)
      return this.markCanonical(exec, {
        content: decision.feedback,
        isError: true,
        error: { message },
        ...decisionContexts.length > 0 ? { additionalContexts: decisionContexts } : {},
      })
    }
    if (Object.hasOwn(decision, 'content') && Object.hasOwn(decision, 'value')) {
      throw new TypeError('tools/post-execute accept decision cannot replace both value and content')
    }
    const additionalContexts = [
      ...result.additionalContexts ?? [],
      ...decisionContexts,
    ]
    if (Object.hasOwn(decision, 'value')) {
      if (result.isError) {
        throw new TypeError('tools/post-execute cannot replace the value of a failed result')
      }
      const tool = this.resolveExecution(exec.name, exec.agent, this.isNestedCall(exec))
      if (tool === undefined) throw new ToolNotFoundError(exec.name)
      const replaced = this.createSuccessResult(exec, tool, decision.value)
      return this.markCanonical(exec, {
        ...replaced,
        ...additionalContexts.length > 0 ? { additionalContexts } : {},
      })
    }
    return this.markCanonical(exec, {
      ...result,
      ...decision.content !== undefined ? { content: decision.content } : {},
      ...additionalContexts.length > 0 ? { additionalContexts } : {},
    })
  }

  /** Registry-normalized results and the exact dispatch that validated each value. */
  private readonly canonicalResults = new WeakMap<object, ToolExecutionToken>()

  /** Mark one registry-normalized result as canonical only for its owning dispatch. */
  private markCanonical<T extends ToolExecutionResult>(exec: ToolExecution, result: T): T {
    this.canonicalResults.set(result, exec.token)
    return result
  }

  /** Snapshot, validate, render, and optionally project one successful body value. */
  private createSuccessResult(exec: ToolExecution, tool: ToolDefinition, candidate: unknown): ToolExecutionSuccess {
    const detached = snapshotToolValue(tool.name, candidate)
    const violations = validateJsonSchemaValue(tool.output.schema, detached, 'value')
    if (violations.length > 0) throw new ToolOutputError(tool.name, violations)
    const value = deepFreeze(detached)
    if (typeof detached === 'object' && detached !== null) frozenValues.add(detached)
    let rendered: ContentBlock[]
    try {
      rendered = tool.output.render(exec.arguments, value)
    } catch (error: unknown) {
      throw projectionError(tool.name, 'render', error)
    }
    const content = snapshotProjection(tool.name, 'render', rendered)
    let meta: JsonValue | undefined
    if (!this.isNestedCall(exec) && tool.output.presentationMeta !== undefined) {
      let projected: JsonValue
      try {
        projected = tool.output.presentationMeta(exec.arguments, value)
      } catch (error: unknown) {
        throw projectionError(tool.name, 'presentationMeta', error)
      }
      meta = snapshotProjection(tool.name, 'presentationMeta', projected)
    }
    const usage = snapshotUsageReport(tool, exec.arguments, value)
    const concludesTurn = this.concludingExecutions.has(exec)
    return this.markCanonical(exec, this.materializeFinalResult({
      isError: false,
      value,
      content,
      ...meta !== undefined ? { meta } : {},
      ...usage !== undefined ? { usage } : {},
      ...concludesTurn ? { concludesTurn: true as const } : {},
    }) as ToolExecutionSuccess)
  }

  /** Normalize an around-dispatch wrapper's authored result through the owning output contract. */
  private normalizeDispatchResult(exec: ToolExecution, result: ToolExecutionResult): ToolExecutionResult {
    if (this.canonicalResults.get(result) === exec.token) return result
    if (result.isError) {
      return this.markCanonical(exec, {
        isError: true,
        error: result.error,
        content: result.content,
        ...result.meta !== undefined ? { meta: result.meta } : {},
        ...result.additionalContexts !== undefined ? { additionalContexts: result.additionalContexts } : {},
      })
    }
    const tool = this.resolveExecution(exec.name, exec.agent, this.isNestedCall(exec))
    if (tool === undefined) throw new ToolNotFoundError(exec.name)
    const normalized = this.createSuccessResult(exec, tool, result.value)
    return this.markCanonical(exec, {
      ...normalized,
      ...result.additionalContexts !== undefined ? { additionalContexts: result.additionalContexts } : {},
    })
  }

  /** Materialize the authoritative commit outcome once, immediately before `tools/result`. */
  private materializeFinalResult(result: ToolExecutionResult): ToolExecutionResult {
    const presentation = {
      content: result.content,
      ...result.meta !== undefined ? { meta: result.meta } : {},
      ...result.additionalContexts !== undefined ? { additionalContexts: result.additionalContexts } : {},
      ...result.artifact !== undefined ? { artifact: result.artifact } : {},
    }
    if (result.isError) {
      return materializePresentation({
        isError: true as const,
        error: result.error,
        ...result.originalError !== undefined ? { originalError: result.originalError } : {},
        ...result.value !== undefined ? { value: result.value } : {},
        ...result.concludesTurn === true ? { concludesTurn: true as const } : {},
        ...presentation,
      })
    }
    const detached = materializePresentation({
      isError: false as const,
      ...presentation,
      ...result.usage !== undefined ? { usage: result.usage } : {},
      ...result.concludesTurn === true ? { concludesTurn: true as const } : {},
    })
    // The presentation (`detached`) is deeply frozen by materialization. A
    // value the registry froze and validated itself is walked no further: a
    // large structured result is materialized several times on its way to
    // the final result, and each walk costs the value's whole size.
    const merged = { ...detached, value: result.value }
    return isDeeplyFrozen(result.value) ? Object.freeze(merged) : deepFreeze(merged)
  }
}

/**
 * Values {@link ToolRuntime.createSuccessResult} deeply froze after
 * validating them; only the registry adds to it, for an object it froze itself.
 */
const frozenValues = new WeakSet<object>()

/** Whether a result value is already deeply frozen by the registry (or is a scalar, which needs no freezing). */
function isDeeplyFrozen(value: unknown): boolean {
  return typeof value !== 'object' || value === null || frozenValues.has(value)
}

/** Mint a same-process correlation token whose identity is its value. */
function createExecutionToken(): ToolExecutionToken {
  return Symbol('dsh.tool.execution') as ToolExecutionToken
}

function toolErrorResult(error: unknown, info: ToolErrorInfo | undefined = errorInfo(error)): ToolExecutionResult {
  const message = errorMessage(error)
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
    error: { message, ...info ? { info } : {} },
  }
}

/** Read live abort state across an await without treating it as synchronously immutable. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

/**
 * Fuse caller and wrapper cancellation without nesting `AbortSignal.any`.
 * Keeping the relay dispatch-scoped also removes listeners when work settles.
 */
function fuseToolSignals(caller: AbortSignal, wrapper: AbortSignal): FusedToolSignal {
  if (caller === wrapper) return { signal: caller, dispose() {} }

  const controller = new AbortController()
  let listening = false
  const dispose = (): void => {
    if (!listening) return
    listening = false
    caller.removeEventListener('abort', abortFromCaller)
    wrapper.removeEventListener('abort', abortFromWrapper)
  }
  const abortFrom = (source: AbortSignal): void => {
    const reason: unknown = source.reason
    controller.abort(reason)
    dispose()
  }
  const abortFromCaller = (): void => { abortFrom(caller) }
  const abortFromWrapper = (): void => { abortFrom(wrapper) }

  if (wrapper.aborted) abortFromWrapper()
  else if (caller.aborted) abortFromCaller()
  else {
    listening = true
    caller.addEventListener('abort', abortFromCaller, { once: true })
    wrapper.addEventListener('abort', abortFromWrapper, { once: true })
  }
  return { signal: controller.signal, dispose }
}

/** Canonical result when cancellation supersedes success after body invocation. */
function toolAbortedResult(prior?: ToolExecutionResult): ToolExecutionResult {
  const additionalContexts = prior?.additionalContexts ?? []
  return {
    content: [{ type: 'text', text: 'Error: tool call aborted' }],
    isError: true,
    error: {
      message: 'tool call aborted',
      info: { name: 'AbortError', code: TOOL_ABORTED },
    },
    ...additionalContexts.length > 0 ? { additionalContexts } : {},
  }
}

/** Canonical result when cancellation prevents tool body invocation. */
function toolAbortedBeforeDispatchResult(prior?: ToolExecutionResult): ToolExecutionResult {
  const additionalContexts = prior?.additionalContexts ?? []
  return {
    content: [{ type: 'text', text: 'Error: tool call aborted before dispatch' }],
    isError: true,
    error: {
      message: 'tool call aborted before dispatch',
      info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH },
    },
    ...additionalContexts.length > 0 ? { additionalContexts } : {},
  }
}

export default ToolRuntime
