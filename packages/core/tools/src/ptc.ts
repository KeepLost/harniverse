/**
 * PTC `run_code` transport. Programs call the registry's agent-visible
 * tools through nested executions scheduled under the native concurrency
 * contract; each sub-dispatch is logged for reconstruction, while only the
 * outer curated result enters model history.
 * @module @deepseek-ai/dsh-tools/src/ptc
 */

import { symbols } from '@deepseek-ai/cordis'
import { CallId, createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, MessageId, ToolSchema, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { PtcImage, PtcInspectableValue } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcJsonValue, PtcOutput, PtcBindingFunction, PtcRunResult, PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { isDeepStrictEqual } from 'node:util'
import { snapshotJsonValue } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-session'
import { ESCALATION_SCHEMA_FIELDS, approveEscalation, validateEscalationArgs } from '@deepseek-ai/dsh-sandbox'
import type { EscalationApprover, SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool, parameterSchemaSpecToJsonSchema } from './schema.ts'
import type { ParameterSchemaSpec } from './schema.ts'
import { navigation } from './navigation.ts'
import type { Disclosures } from './disclosures.ts'
import { TOOL_ABORTED, TOOL_RUNTIME_SCHEDULER, ToolArgsError, ToolContextUnavailableError } from './index.ts'
import type { CodeDispatchLog, ToolDefinition, ToolExecution, ToolExecutionFailure, ToolExecutionResult, ToolRuntime, ToolRunContext } from './index.ts'
import type {} from './types.ts'

/** The model-facing name of the PTC tool. */
export const RUN_CODE_NAME = 'run_code'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** A model-visible notice about the PTC program environment. */
    'ptc-mode': { readonly kind: 'ptc-mode' }
  }
}

/** The `tools:sdk` section order: inside the 100–199 tool-guidance band, after per-tool guidance sections. */
export const SDK_SECTION_ORDER = 150

/**
 * The `run_code` schema text: the tool `description` and its `code`
 * parameter description, kept together so the two model-facing strings
 * share one source of truth. One language (TypeScript) ships; the pair
 * varies only by the loaded runtime's `programFormat`.
 */
interface RunCodeFlavor {
  /** The tool `description` the model sees for this evaluation form. */
  readonly description: string
  /** The `code` parameter's description for this evaluation form. */
  readonly codeDescription: string
}

/**
 * The TypeScript function-body flavor: the body of an async function, top-level
 * `await` and `return`, matching {@link ./ts-types.ts}'s function-body SDK
 * instructions.
 */
const TYPESCRIPT_FUNCTION_FLAVOR: RunCodeFlavor = {
  description:
    'Execute a TypeScript program against the available tools. Takes two required '
    + 'arguments: `code`, the BODY of an async function (erasable syntax only; top-level '
    + '`await` and `return` work), and `description`, a short summary of what the program '
    + 'does. Call tools as `await tools.name(args)` per the declarations in the system '
    + 'prompt. Show selected text and images with `inspect(...values)`.',
  codeDescription: 'The program: the body of an async TypeScript function.',
}

/**
 * The TypeScript program flavor for script and REPL evaluation forms: whole
 * programs with top-level declarations and a final expression, no top-level
 * `return`; output is what the program emits.
 */
const TYPESCRIPT_PROGRAM_FLAVOR: RunCodeFlavor = {
  description:
    'Execute a TypeScript program against the available tools. Takes two required '
    + 'arguments: `code`, the program to execute, and `description`, a short summary of '
    + 'what the program does. Call tools as `await tools.name(args)` per the declarations '
    + 'in the system prompt. Follow the execution instructions for this runtime; only '
    + 'emitted program output comes back — curate it.',
  codeDescription: 'The program: follow the execution instructions in the system prompt.',
}

/**
 * Reject a runtime `dsh-tools` cannot present: PTC ships one TypeScript
 * presentation (the SDK section and the `run_code` schema), so a mounted
 * runtime that reports another language fails prompt assembly and
 * `run_code` execution instead of receiving TypeScript text for a program
 * it would evaluate under another language.
 * @param runtime - The mounted `ctx.ptcRuntime`.
 * @throws When `runtime.language` is not `'typescript'`.
 */
export function assertTypescriptRuntime(runtime: PtcRuntime): void {
  if (runtime.language !== 'typescript') {
    throw new Error(`dsh-tools: PTC supports TypeScript runtimes only; the mounted ctx.ptcRuntime reports language ${JSON.stringify(runtime.language)} (load @deepseek-ai/dsh-ptc-runtime-node or set tools mode to "native")`)
  }
}

/**
 * The `description` parameter's model-facing description: independent of the
 * evaluation form, shared between the static spec and the form-aware
 * `parameters` getter so the two emissions can never drift.
 */
const RUN_CODE_DESCRIPTION_PARAM_DESCRIPTION
  = 'Clear, concise description of what this program does in active voice, '
    + '5-10 words (shown in the UI). Examples: "Count TODO markers across packages"; '
    + '"Read failing test and its fixture"; "Rename config key in every cordis.yml".'

/**
 * The per-program controls `run_code` accepts. Argument validation keys off
 * this static spec, so a control reaches `execute` whatever the mounted
 * runtime reports; the lazy `parameters` getter advertises each one only when
 * the runtime reports the matching descriptor.
 */
const RUN_CODE_CONTROLS = {
  timeoutMs: { type: 'number', description: 'Positive elapsed-time budget in milliseconds, capped by the deployment maximum.' },
  sandbox_permissions: { ...ESCALATION_SCHEMA_FIELDS.program.sandbox_permissions },
  justification: { ...ESCALATION_SCHEMA_FIELDS.program.justification },
} as const

/**
 * The controls the model may use with this runtime: `timeoutMs` only under a
 * `timeout` descriptor, the escalation pair only under a `sandboxMode`.
 * @param runtime - The loaded `ctx.ptcRuntime`.
 * @returns The advertised subset of {@link RUN_CODE_CONTROLS}.
 */
function controlParameters(runtime: PtcRuntime, restricted = false): ParameterSchemaSpec {
  return {
    ...runtime.timeout === undefined ? {} : {
      timeoutMs: {
        ...RUN_CODE_CONTROLS.timeoutMs,
        description: `Positive elapsed-time budget in milliseconds, including nested tool and approval waits. Default ${runtime.timeout.defaultMs}; capped at ${runtime.timeout.maxMs}. Zero does not disable the deadline.`,
      },
    },
    ...restricted || runtime.sandboxMode === undefined ? {} : {
      sandbox_permissions: RUN_CODE_CONTROLS.sandbox_permissions,
      justification: RUN_CODE_CONTROLS.justification,
    },
  }
}

/**
 * Describe the fresh function-body guest used by tool plans. It has a deadline
 * but never accepts the general runtime's escalation controls.
 * @param runtime - The mounted program runtime, if available.
 * @returns The direct `run_code` contract for a session on a plan.
 */
export function restrictedSchema(runtime: PtcRuntime | undefined): ToolSchema {
  return {
    name: RUN_CODE_NAME,
    description: 'Run an async TypeScript function body in a fresh environment. Use `await tools.<module>.<member>(args)` and `inspect(...values)` to show selected text or images. Call other top-level tools directly, outside the program.',
    parameters: { ...parameterSchemaSpecToJsonSchema({
      code: { type: 'string', required: true, description: 'Function body with erasable types. Top-level await and return work.' },
      description: { type: 'string', required: true, description: 'Summarize the program in 5–10 words.' },
      ...runtime === undefined ? {} : controlParameters(runtime, true),
    }) },
  }
}

/** The escalation sentence appended to the tool description under a confining runtime. */
function escalationGuidance(mode: PtcRuntime['sandboxMode']): string {
  return mode === undefined ? ''
    : ' A sandbox escalation approves this complete program and its nested tool calls for one execution only. Request wider access only after evidence of a denial. Earlier effects may already have completed: inspect them before explicitly retrying. Programs are never replayed automatically.'
}

/**
 * Resolve the {@link RunCodeFlavor} for the loaded runtime's evaluation form,
 * read at schema-emission time so the model-visible `run_code` schema always
 * matches the SDK section's instructions. The evaluation form is part of the
 * schema contract: a function-body runtime promises top-level `return`;
 * script and REPL forms do not.
 * @param runtime - The loaded runtime, or `undefined` when none is mounted.
 * @returns The function-body flavor when no runtime is mounted or the runtime evaluates function bodies, else the program flavor.
 */
function resolveFlavor(runtime: PtcRuntime | undefined): RunCodeFlavor {
  // No runtime mounted: reached by definition readers and `schemas()`, of
  // which the doc-catalog harvest is the only shipped one. None feeds a
  // model — `wireSchemas` calls `requirePtcRuntime` before projecting, so
  // the assembly path never arrives here. Degrade to the TS function-body
  // default.
  if (runtime === undefined || runtime.programFormat === 'function-body') return TYPESCRIPT_FUNCTION_FLAVOR
  return TYPESCRIPT_PROGRAM_FLAVOR
}

/**
 * Thrown by `run_code` when the program run itself failed — a program
 * exception, a budget expiry, an abort, or substrate death. Extends
 * {@link HarnessError} (`code: 'CODE_RUN_FAILED'`); the registry's execution
 * pipeline converts it into a structured `isError` result whose text carries
 * the failure kind plus the captured logs, so the model can self-correct.
 */
export class CodeRunFailedError extends HarnessError {
  constructor(message: string) {
    super(message, 'CODE_RUN_FAILED')
    this.name = 'CodeRunFailedError'
  }
}

/**
 * The failure of a run the caller stopped, in the aborted-tool convention
 * (`AbortError` / `ABORTED`). A runtime that retains an environment reports
 * whether its variables survived, so its abort detail stays in the message.
 * @param detail - The runtime's abort message.
 * @param truncated - Whether captured output was cut to fit the request budget.
 * @param retainsState - Whether the runtime keeps an environment across runs.
 * @returns the error the registry reports as an aborted tool call.
 */
function abortedFailure(detail: string, truncated: boolean, retainsState: boolean): HarnessError {
  const error = new HarnessError(
    (retainsState ? `tool call aborted: ${detail}` : 'tool call aborted') + (truncated ? '\nOutput was truncated.' : ''),
    TOOL_ABORTED,
  )
  error.name = 'AbortError'
  return error
}

/**
 * Snapshot one binding call's argument as lossless JSON, then snapshot that
 * detached value again so dispatch and logging stay independent without
 * reintroducing structured-clone's platform-specific nesting limit.
 */
function jsonNormalizeArgs(value: unknown): { dispatched: unknown; logged: unknown } {
  let snapshot: JsonValue | undefined
  try {
    snapshot = snapshotJsonValue(value) as JsonValue | undefined
  } catch (error: unknown) {
    throw new Error(`tool arguments must be lossless JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (snapshot === undefined) {
    throw new Error('tool arguments must be lossless JSON (call the tool with an arguments object, e.g. `{}`)')
  }
  const logged = snapshotJsonValue(snapshot)
  /* v8 ignore next -- snapshot is already a detached lossless JSON value. */
  if (logged === undefined) {
    throw new Error('tool arguments could not be detached for durable logging')
  }
  return { dispatched: snapshot, logged }
}

const TRUNCATION_NOTICE = '[output truncated: later captured output was discarded to fit the request budget; execution was not canceled — inspect current state instead of replaying]'

/** Canonical value returned by the outer PTC transport. */
type RunCodeOutput = { logs: string[]; outputTruncated?: boolean }

/** Render captured text, selected images, and the truncation notice in emission order. */
function renderRunOutput(value: RunCodeOutput, output: PtcOutput[], toolName: string): ContentBlock[] {
  const content: ContentBlock[] = []
  const appendText = (text: string): void => { if (text.length > 0) content.push({ type: 'text', text }) }
  const remaining: string[] = []
  for (const block of output) {
    if (block.type === 'text') remaining.push(block.text)
    else {
      appendText(remaining.join(''))
      remaining.length = 0
      content.push({ type: 'image', attachment: block.attachment })
    }
  }
  if (value.outputTruncated === true) remaining.push(remaining.length > 0 ? `\n${TRUNCATION_NOTICE}` : TRUNCATION_NOTICE)
  appendText(remaining.join(''))
  /* v8 ignore next -- finalize only runs for image-carrying output, so content is never empty here. */
  return content.length > 0 ? content : [{ type: 'text', text: `(${toolName} completed with no output)` }]
}

/**
 * The `agent/pre-step` listener that tells a model when its retained `run_code` environment is fresh: after
 * the runtime reported losing it, or when an Agent with history starts, because its new state owner starts
 * empty. The reminder stays pending until its message enters Session history.
 * @param registry - The owning registry.
 * @param peekRuntime - Reads `ctx.ptcRuntime` without throwing: `undefined` when none is mounted.
 * @returns The listener for the registry's context to register.
 */
export function retainedEnvironmentReminder(
  registry: ToolRuntime, peekRuntime: () => PtcRuntime | undefined,
): (payload: { agent: Agent }, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision> {
  return async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const state = (agent as ProgramOwner)[retainedPrograms]?.get(RUN_CODE_NAME)
    const pending = state?.pending ?? agent.session.firstLiveSeq > 0
    // A session on a tool plan runs every program in a fresh restricted guest, so it never has retained state to be reminded of.
    const offersRetained = registry.get(RUN_CODE_NAME, agent) !== undefined && peekRuntime()?.retainsState === true
    if (!pending || registry.selection(agent) !== undefined || !offersRetained) return decision
    const message = stateResetMessage(agent, RUN_CODE_NAME)
    retainedProgram(agent, RUN_CODE_NAME, true).proposed = message.id
    return { ...decision, messages: [...decision.messages, message] }
  }
}

/**
 * Registry-private capabilities the bridge receives at construction — the
 * `requireRuntime` idiom: operations only the owning registry can mint stay
 * off its public service API and flow here as closures instead.
 */
export interface RunCodeBridgeOptions {
  /** Resolves `ctx.ptcRuntime` or throws the loud misconfiguration error (shared with the registry's assembly-time checks). */
  requireRuntime: () => PtcRuntime
  /**
   * Reads `ctx.ptcRuntime` without throwing: `undefined` when none is mounted.
   * Schema emission degrades to the TypeScript function-body default when no
   * runtime is mounted ({@link resolveFlavor}'s readers never feed a model);
   * the runtime's language is checked by {@link assertTypescriptRuntime}.
   */
  peekRuntime: () => PtcRuntime | undefined
  /**
   * Resolves `ctx.sandboxPolicy` or throws the loud misconfiguration error:
   * a confining runtime's effective mode, approved grants and nested-call
   * inheritance all route through the policy owner.
   */
  requireSandboxPolicy: () => SandboxPolicyService
  /**
   * Reads `ctx.approval` without throwing: `undefined` when no approval
   * service is composed, in which case a widening request fails closed.
   */
  peekApproval: () => EscalationApprover<Agent, CallId> | undefined
  disclosures: (agent: Agent) => Disclosures
  /** The run's overlap cap for parallel-classified sub-calls (the registry passes its validated `maxParallelSubCalls`). */
  maxParallel: number
  /** Runs the contained `tools/code-dispatch-log` waterfall over one settled sub-dispatch (the registry's private invoker). */
  shapeDispatchLog: (dispatch: CodeDispatchLog) => Promise<ContentBlock[]>
  /**
   * Builds the program value for one durable image reference, or returns
   * undefined when no attachment store or readable path mapping is mounted.
   */
  programImage: (ref: Extract<ContentBlock, { type: 'image' }>['attachment']) => PtcImage | undefined
}

/**
 * One Agent's retained `run_code` environment, as the registry tracks it:
 * retained state is best-effort process memory tied to one provider.
 */
interface RetainedProgram {
  /** The original provider instances whose environments this Agent may reference. */
  readonly runtimes: WeakSet<PtcRuntime>
  /** Whether the next entered model step is told that the environment is fresh. */
  pending: boolean
  /** The reminder proposed for the next step; its entry into Session history clears `pending`. */
  proposed?: MessageId
}

// A program can be unregistered and replaced while its Agent is still alive.
const retainedPrograms = Symbol('PTC retained programs')
type ProgramOwner = Agent & { [retainedPrograms]?: Map<string, RetainedProgram> }

/**
 * Track one Agent's retained environment for one program entry, registering its listeners once.
 * @param agent - Agent that owns the environment.
 * @param name - Model-facing program entry.
 * @param initiallyPending - Whether the environment is known to start fresh.
 * @returns The tracked state.
 */
function retainedProgram(agent: ProgramOwner, name: string, initiallyPending: boolean): RetainedProgram {
  let programs = agent[retainedPrograms]
  if (programs === undefined) {
    programs = new Map()
    agent[retainedPrograms] = programs
  }
  const existing = programs.get(name)
  if (existing !== undefined) return existing
  const state: RetainedProgram = { runtimes: new WeakSet(), pending: initiallyPending }
  programs.set(name, state)
  agent.ctx.on('ptc-runtime/state-lost', ({ runtime, owner }) => {
    if (owner === agent && state.runtimes.has(runtime)) state.pending = true
  })
  // The session store dispatches `session/event` through the session's carrier, which admits untagged
  // listeners only; a Session resumed into this Agent was not created under its scope.
  agent.ctx.on('session/event', (session, event) => {
    if (session !== agent.session || event.type !== 'user/message' || event.data.id !== state.proposed) return
    state.pending = false
    delete state.proposed
  }, { global: true })
  return state
}

/**
 * Recovery instructions for an Agent whose retained environment is empty.
 * @param agent - Agent whose environment is fresh.
 * @param name - Model-facing program entry.
 * @returns A model-visible message for the owning Agent.
 */
function stateResetMessage(agent: Agent, name: string): UserMessage {
  const text = `This session has a fresh persistent PTC environment for \`${name}\`. Recreate variables and object handles before using them. Check files and completed external actions before repeating work.`
    + (agent.session.header.parentSession !== undefined ? ' The parent session has its own environment.' : '')
  return createUserMessage({
    content: [{ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }],
    source: { kind: 'ptc-mode' },
  })
}

/**
 * Build the `run_code` {@link ToolDefinition}: required `code` and
 * `description` parameters plus the per-program controls the mounted runtime
 * supports, executed through the dispatch bridge described above. The
 * registry reserves it as presentation infrastructure under non-native modes,
 * outside the filterable global/scoped capability layers.
 * @param registry - the owning registry (sub-calls go through its `execute`,
 *   bindings cover its registered tools).
 * @param options - the registry-private capabilities described above.
 * @returns the registry-ready definition.
 */
export function createRunCodeTool(registry: ToolRuntime, options: RunCodeBridgeOptions): ToolDefinition {
  const { requireRuntime, peekRuntime, requireSandboxPolicy, peekApproval, maxParallel, shapeDispatchLog } = options

  type ImageRef = Extract<ContentBlock, { type: 'image' }>['attachment']
  /** Per-run interleaved output retained for the completion-time content projection. */
  const inspections = new WeakMap<ToolExecution, {
    value?: RunCodeOutput
    failure?: Pick<ToolExecutionFailure, 'error' | 'content'>
    output: PtcOutput[]
  }>()
  const programImage = (ref: ImageRef): PtcImage => {
    const image = options.programImage(ref)
    if (image === undefined) throw new Error('Image storage must expose a readable path in the program filesystem')
    return image
  }

  const definition = defineTool({
    name: RUN_CODE_NAME,
    // The description and `code` parameter description are placeholders here:
    // the form-aware getters installed below replace both, resolving the
    // loaded runtime's flavor at schema-emission time so the schema the MODEL
    // sees matches the SDK section's instructions. Argument VALIDATION still
    // keys off this static spec (defineTool closes over it), which is
    // form-independent (one required string `code`) and accepts every
    // control, advertised or not, so `execute` can reject an unsupported one
    // by name.
    description: TYPESCRIPT_FUNCTION_FLAVOR.description,
    parameters: {
      code: { type: 'string', required: true, description: TYPESCRIPT_FUNCTION_FLAVOR.codeDescription },
      description: {
        type: 'string',
        required: true,
        description: RUN_CODE_DESCRIPTION_PARAM_DESCRIPTION,
      },
      ...RUN_CODE_CONTROLS,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          logs: { type: 'array', required: true, items: { type: 'string' } },
          outputTruncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.logs.length > 0 ? value.logs.join('') : '(run_code completed with no output)' }],
    },
    async execute(args, exec): Promise<RunCodeOutput> {
      if (args.description.trim().length === 0) {
        throw new Error('invalid description: expected a non-empty string')
      }
      const runtime = requireRuntime()
      // A session on a tool plan reaches its tools only through the SDK inside
      // a restricted guest: no retained state, no sandbox escalation, and no
      // fallback to general execution when the runtime has no such unit.
      const planAgent = exec.agent
      const restricted = planAgent !== undefined && registry.selection(planAgent) !== undefined
      if (restricted && !runtime.supportsRestricted) {
        throw new ToolContextUnavailableError('dsh-tools: this session runs on a tool plan, which needs a PTC runtime with a restricted evaluation unit (load @deepseek-ai/dsh-ptc-runtime-node)')
      }
      // The schema omits a control without its runtime descriptor; reject it
      // before any pairing check, approval, or program runs.
      const asksEscalation = args.sandbox_permissions !== undefined || args.justification !== undefined
      if ((runtime.sandboxMode === undefined || restricted) && asksEscalation) {
        throw new ToolArgsError([restricted
          ? 'sandbox_permissions and justification are not available to a session on a tool plan: the program runs in a restricted guest with exactly the tools the session enables'
          : 'sandbox_permissions and justification are not available for this PTC runtime'])
      }
      validateEscalationArgs(args.sandbox_permissions, args.justification)
      if (args.timeoutMs !== undefined && runtime.timeout === undefined) {
        throw new ToolArgsError(['timeoutMs is not available for this PTC runtime'])
      }
      if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
        throw new ToolArgsError(['invalid timeoutMs: expected a positive finite number'])
      }
      // The policy this program runs under: the calling session's standing
      // policy under a confining runtime, widened to the approved mode when
      // the model asked. The resolver caps an approved grant at any active
      // instance limit, so a grant cut back to the standing mode is no
      // escalation.
      let policy: SandboxExecutionPolicy | undefined
      let releaseExecutionMode: (() => void) | undefined
      const sandboxPolicy = runtime.sandboxMode === undefined || restricted ? undefined : requireSandboxPolicy()
      if (sandboxPolicy !== undefined) {
        const session = exec.agent === undefined ? {} : { session: exec.agent.session }
        const standing = sandboxPolicy.resolve(session)
        policy = args.sandbox_permissions !== undefined && args.justification !== undefined
          ? sandboxPolicy.resolve({
            ...session,
            mode: await approveEscalation(
              { requestedMode: args.sandbox_permissions, justification: args.justification, effectiveMode: standing.mode, subject: 'program' },
              { approver: peekApproval(), agent: exec.agent, callId: exec.callId, toolName: RUN_CODE_NAME, signal: exec.signal },
            ),
          })
          : standing
        if (policy.mode !== standing.mode) {
          // Nested `tools.*` calls resolve this mode through the parent token
          // until the run settles; the session's standing mode never changes.
          releaseExecutionMode = sandboxPolicy.registerExecutionMode(exec.token, policy.mode)
        }
      }
      const escalated = releaseExecutionMode !== undefined

      // The run-scoped abort: follows the outer signal in, and fires when the
      // run settles for ANY reason, so an in-flight sub-dispatch is aborted
      // (its executor kills on this signal) instead of orphaned, and
      // queued-unstarted dispatches are abandoned.
      const runController = new AbortController()
      const onOuterAbort = (): void => { runController.abort(exec.signal.reason) }
      exec.signal.addEventListener('abort', onOuterAbort, { once: true })

      let dispatches = 0
      const references = new Set<string>()
      // The per-run scheduler uses the registry's staged interface and follows
      // the same concurrency rules as the native loop. It also follows the
      // native loop's SEQUENCING: every ordered stage (the dispatch-start
      // append, prepare = pre-execute/guards, finalize/finish = post-execute,
      // context deferral, the settle append) runs inside ONE driver lane, so
      // ordered policy stages never overlap each other and only the
      // around-dispatch/body stage runs concurrently. Starts are strictly
      // submission-ordered; results commit in submission order through the
      // head-of-line cursor. Consecutive parallel-classified calls overlap up
      // to maxParallel; an exclusive call waits for the pool to drain, runs
      // alone, and holds its barrier until its COMMIT (post-execute included)
      // completes, exactly like a native exclusive group. Classification is
      // re-read via executionMode() immediately before each start (a registry
      // mutation while queued can flip a call exclusive), matching the native
      // scheduler's lazy reclassification.
      interface PendingDispatch {
        /** Ordered stage: append the start event, await prepare (pre-execute/guards), launch the body into `flight`. */
        start(): Promise<void>
        classify(): 'parallel' | 'exclusive'
        abandon(): void
        /** Ordered stage: post-execute + context deferral + settle event, in submission order. */
        commit(): Promise<void>
        /** The launched around-dispatch/body stage; resolved until start() replaces it. */
        flight: Promise<void>
        /** True once the dispatch stage parked its outcome; the commit cursor waits on it. */
        settled: boolean
        /** The classification this entry started under; an exclusive holds its barrier through commit(). */
        mode?: 'parallel' | 'exclusive'
      }
      const pendingQueue: PendingDispatch[] = []
      const inFlight = new Set<Promise<void>>()
      /** Tracked settle-event side work (log-content listener + append), drained at run settlement. */
      const logWork = new Set<Promise<void>>()
      const commitQueue: PendingDispatch[] = []
      let exclusiveActive = false
      let driving = false
      let driverRun: Promise<void> = Promise.resolve()
      let wake: (() => void) | undefined
      const wakeup = (): void => {
        const release = wake
        wake = undefined
        release?.()
      }
      /**
       * The single ordered lane. Each pass commits the head-of-line settled
       * dispatch (ordered post-execute), then starts the next queued entry if
       * its slot is free (ordered pre-execute), and otherwise sleeps until a
       * body settles or a new submission arrives. One run reaching the
       * empty-queues/empty-pool state is quiescence.
       */
      const drive = (): Promise<void> => {
        if (driving) return driverRun
        driving = true
        driverRun = (async () => {
          try {
            for (;;) {
              // Create the wakeup promise before inspecting state so a settle or submission arriving
              // between the checks and the await below cannot be lost.
              const signal = new Promise<void>((resolve) => { wake = resolve })
              const commitHead = commitQueue[0]
              if (commitHead !== undefined && commitHead.settled) {
                commitQueue.shift()
                await commitHead.commit()
                // The barrier covers post-execute: later starts wait for the
                // exclusive call's full pipeline, as under the native loop.
                if (commitHead.mode === 'exclusive') exclusiveActive = false
                continue
              }
              const head = pendingQueue[0]
              if (head !== undefined) {
                if (runController.signal.aborted) {
                  pendingQueue.shift()
                  head.abandon()
                  continue
                }
                // Reclassify at start time (fail-closed on registry changes).
                const mode = head.classify()
                const capacity = !exclusiveActive
                  && (mode === 'exclusive' ? inFlight.size === 0 : inFlight.size < maxParallel)
                if (capacity) {
                  if (mode === 'exclusive') exclusiveActive = true
                  head.mode = mode
                  pendingQueue.shift()
                  // Joined before start() so the commit cursor sees submission
                  // order; nothing commits it until `settled` flips.
                  commitQueue.push(head)
                  await head.start()
                  const flight: Promise<void> = head.flight.finally(() => {
                    inFlight.delete(flight)
                    wakeup()
                  })
                  inFlight.add(flight)
                  continue
                }
              }
              if (pendingQueue.length === 0 && commitQueue.length === 0 && inFlight.size === 0) return
              await signal
            }
          } finally {
            driving = false
            wake = undefined
          }
        })()
        return driverRun
      }
      /** Every dispatch settled AND committed; nothing can start (the run is aborted at call time). */
      const drainDispatches = async (): Promise<void> => {
        // The abort already fired: the driver abandons queued-unstarted
        // entries, awaits the live pool, and drains the ordered commit lane —
        // including a commit already in progress when the program returned.
        await drive()
        // Every settle event is appended inside the open run_code turn
        // (tasks self-remove on settlement).
        while (logWork.size > 0) await Promise.allSettled([...logWork])
      }

      // Read through a call, not a bare property: the abort state genuinely
      // changes across awaits, and a direct `.aborted` re-check after one
      // would be narrowed away by control flow analysis.
      const runOver = (): boolean => runController.signal.aborted

      const binding = (name: string): PtcBindingFunction => async (rawArgs: unknown): Promise<PtcJsonValue> => {
        if (runOver()) {
          throw new Error(`run_code run is over (${String(runController.signal.reason)}); ${name} not dispatched`)
        }
        const normalized = jsonNormalizeArgs(rawArgs)
        const n = ++dispatches
        const subCallId = CallId(`${String(exec.callId)}:code:${n}`)
        const input = {
          callId: subCallId,
          rootCallId: exec.rootCallId,
          name,
          arguments: normalized.dispatched,
          ...exec.agent ? { agent: exec.agent } : {},
          parent: exec.token,
          signal: runController.signal,
        }
        type DispatchOutcome = { isError: true; message: string } | { isError: false; value: JsonValue; content: readonly ContentBlock[] }
        const scheduler = registry[TOOL_RUNTIME_SCHEDULER]
        const outcome = await new Promise<DispatchOutcome>((resolve, reject) => {
          // Set by the dispatch stage (or start() for a pre-settled result): what commit() finalizes in submission order.
          let parked:
            | { kind: 'post-result' | 'final-result'; exec: ToolRunContext; result: ToolExecutionResult }
            | undefined
          const settle = (result: ToolExecutionResult): void => {
            if (restricted && result.isError) {
              const code = result.error.info?.code
              if (code === 'DECLARATION_REQUIRED' || code === 'INVALID_ARGS') references.add(name)
            }
            // The program gets its value NOW: the log-content listener (for
            // example, a spill backend) must never delay the binding or occupy
            // a dispatch slot. The event append is tracked side work; the run's
            // settlement drains logWork so every settle event is still appended
            // inside the open turn (shapeDispatchLog is contained, so this
            // chain cannot reject).
            resolve(result.isError
              ? { isError: true, message: result.error.message }
              : { isError: false, value: result.value, content: result.content })
            const agent = exec.agent
            if (agent === undefined) return
            const task: Promise<void> = (async () => {
              // The listener may replace the durable copy with a preview and
              // locator; the program's value and model-visible result are
              // untouched.
              const logged = await shapeDispatchLog({
                exec, agent, subCallId, name, isError: result.isError,
                // The registry deep-froze this projection at result
                // finalization; append snapshots the final copy again, so
                // the log stays detached.
                content: result.content,
              })
              agent.session.append('tool/code-dispatch', {
                rootCallId: exec.rootCallId,
                parentCallId: exec.callId,
                subCallId,
                name,
                // The SIBLING parse of the dispatched value: byte-identical JSON,
                // but a separate object — a tool mutating its args cannot desync
                // this record from what it actually received.
                arguments: normalized.logged,
                isError: result.isError,
                content: logged,
                ...result.usage !== undefined ? { usage: result.usage } : {},
              })
            })().finally(() => { logWork.delete(task) })
            logWork.add(task)
          }
          pendingQueue.push({
            flight: Promise.resolve(),
            settled: false,
            // Re-read per driver pass against the same agent view the SDK
            // declared; fail-closed exclusive when undeclared/invalid.
            classify: () => registry.executionMode(input).kind,
            abandon: () => {
              reject(new Error(`run_code run is over (${String(runController.signal.reason)}); ${name} tool call abandoned`))
            },
            async start(): Promise<void> {
              exec.agent?.session.append('tool/code-dispatch-start', {
                rootCallId: exec.rootCallId,
                parentCallId: exec.callId,
                subCallId,
                name,
                arguments: normalized.logged,
              })
              // Ordered prepare runs INSIDE the driver lane: the next entry's
              // pre-execute waits for this resolution, as under the native
              // scheduler. Only the launched body below overlaps.
              const prepared = await scheduler.prepare(input)
              if (prepared.kind === 'dispatch') {
                this.flight = scheduler.dispatch(prepared.exec).then((dispatchOutcome) => {
                  parked = { kind: dispatchOutcome.kind, exec: prepared.exec, result: dispatchOutcome.result }
                  this.settled = true
                })
                return
              }
              parked = { kind: prepared.kind, exec: prepared.exec, result: prepared.result }
              this.settled = true
            },
            async commit(): Promise<void> {
              /* v8 ignore next -- commit() runs only after `settled` flipped, which set parked. */
              if (parked === undefined) return
              const result = parked.kind === 'post-result'
                ? await scheduler.finalize(parked.exec, parked.result)
                : await scheduler.finish(parked.exec, parked.result)
              for (const context of result.additionalContexts ?? []) {
                exec.deferContext(context)
              }
              // The composite forwards `additionalContexts` above and
              // `concludesTurn` here from the nested result. Only a successful
              // nested result can carry the terminal marker
              // (ToolExecutionFailure types it never), so a policy-converted
              // failure cannot stop the turn through a recovering program.
              if (result.concludesTurn) exec.concludeTurn()
              settle(result)
              // Backpressure on pending event-append tasks: each task retains
              // a full result while a slow backend stores it, so the pool cap
              // bounds their count. Beyond the cap, the
              // ordered lane waits, so later sub-calls cannot start and
              // pending I/O/memory cannot grow without bound.
              /* v8 ignore next -- the parked arm is exercised by the slow-append test; the remapped resumption range double-counts it. */
              while (logWork.size > maxParallel) await Promise.race(logWork)
            },
          })
          wakeup()
          void drive()
        })
        // A budget expiry or outer cancel that occurs while this call was in
        // flight already aborted the dispatch; stop the program now rather
        // than hand it a result from a run that is over.
        if (runOver()) {
          throw new Error(`run_code run is over (${String(runController.signal.reason)}); ${name} result discarded`)
        }
        // The worker turns a binding rejection into ToolCallError and adds
        // only the binding name. Native content and internal error metadata
        // stay outside the program-facing failure contract.
        if (outcome.isError) throw new Error(outcome.message)
        // Restricted SDK declarations describe the canonical JSON result, including image metadata.
        if (restricted) return outcome.value
        // FIXME: Let image-producing tools declare their program result adaptation.
        const usesProgramImage = name === 'read_image'
        if (usesProgramImage) {
          const images = outcome.content.filter(block => block.type === 'image')
          const first = images[0]
          if (first !== undefined && images.length === 1) return programImage(first.attachment)
          throw new Error('Image-producing tools must return exactly one image')
        }
        if (outcome.value !== null && typeof outcome.value === 'object'
          && outcome.content.every(block => block.type === 'text')) {
          return new PtcInspectableValue(outcome.value, outcome.content.map(block => block.text).join('\n'))
        }
        return outcome.value
      }

      // Null-prototype + defineProperty, mirroring the worker-side namespace
      // build: a registered tool named `__proto__` must become an ordinary
      // own key (a plain-object assignment would hit the prototype setter,
      // silently dropping the binding), and the runtime host resolves
      // binding names as own properties only.
      const functions: Record<string, PtcBindingFunction> = Object.create(null) as Record<string, PtcBindingFunction>
      // Enumerate the CALLING AGENT's visible set (scoped tools join,
      // restricted globals vanish) — the same view the SDK section declared,
      // so a program can bind exactly what its prompt promised; sub-dispatch
      // re-resolves per call through the same view (exec.agent threads down).
      const entries = restricted ? registry.entries(planAgent) : undefined
      const sdk = entries && navigation(entries)
      for (const schema of entries?.map(entry => entry.definition) ?? registry.schemas(exec.agent)) {
        if (schema.name === RUN_CODE_NAME) continue
        Object.defineProperty(functions, schema.name, { enumerable: true, value: binding(schema.name) })
      }

      try {
        let result: PtcRunResult
        try {
          // An escalated program runs in a separate temporary environment: it
          // neither reads nor writes the retained one's variables.
          if (!restricted && runtime.retainsState && exec.agent !== undefined && !escalated) {
            const agent = exec.agent
            const state = retainedProgram(agent, RUN_CODE_NAME, false)
            // Cordis can wrap service returns repeatedly; cleanup belongs to the original provider.
            let provider: PtcRuntime = runtime
            for (;;) {
              const original = (provider as PtcRuntime & { [symbols.original]?: PtcRuntime })[symbols.original]
              if (original === undefined) break
              provider = original
            }
            if (!state.runtimes.has(provider)) {
              agent.ctx.effect(() => () => { void runtime.release(agent) }, 'PTC retained environment')
              state.runtimes.add(provider)
            }
          }
          result = await runtime.run(runtime.resolve({
            program: args.code,
            discardCompletion: true,
            ...(runtime.retainsState && exec.agent !== undefined && !escalated ? { stateOwner: exec.agent } : {}),
            ...sdk !== undefined ? {
              restricted: { roots: [{ global: 'tools', setup: sdk.setup, get declaration() { return sdk.declaration }, onReference: key => references.add(key) }] },
            } : {},
            bindings: [{
              global: 'tools',
              functions,
              errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
            }],
            signal: runController.signal,
            ...policy !== undefined ? { sandboxPolicy: policy } : {},
            ...args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs }
              : restricted && runtime.timeout !== undefined ? { timeoutMs: runtime.timeout.defaultMs } : {},
          }))
        } finally {
          // Abort sub-dispatches and drain every in-flight dispatch before
          // closing the turn (queued-unstarted ones are abandoned unlogged).
          // Binding failures remain observable through their individual promises.
          runController.abort('run_code settled')
          try {
            await drainDispatches()
          } finally {
            releaseExecutionMode?.()
          }
        }

        if (restricted && references.size) {
          const current = registry.entries(planAgent)
          const used = result.output.reduce((sum, block) => sum + (block.type === 'text' ? Buffer.byteLength(block.text) : 0), 0)
          const docs = options.disclosures(planAgent).render(exec.callId, current, navigation(current), references, 48_000 - used)
          if (docs) result = { ...result, output: [...result.output, { type: 'text', text: docs }] }
        }
        const logs = result.output.flatMap(block => block.type === 'text' ? [block.text] : [])
        const hasImages = result.output.some(block => block.type === 'image')
        if (result.error) {
          const logsText = logs.length > 0 && !hasImages ? `\nCaptured output:\n${logs.join('')}` : ''
          const truncatedText = result.outputTruncated === true ? `\n${TRUNCATION_NOTICE}` : ''
          const failure = result.error.kind === 'abort' && exec.signal.aborted
            ? abortedFailure(result.error.message, result.outputTruncated === true, runtime.retainsState)
            : new CodeRunFailedError(`code run failed (${result.error.kind}): ${result.error.message}${logsText}${truncatedText}`)
          if (hasImages) inspections.set(exec, {
            failure: { error: { message: failure.message, info: { name: failure.name, code: failure.code } }, content: [{ type: 'text', text: `Error: ${failure.message}` }] },
            output: result.output,
          })
          throw failure
        }
        const value: RunCodeOutput = {
          logs: result.outputTruncated === true ? [...logs, logs.length > 0 ? `\n${TRUNCATION_NOTICE}` : TRUNCATION_NOTICE] : logs,
          ...result.outputTruncated === true ? { outputTruncated: true } : {},
        }
        if (hasImages) inspections.set(exec, { value, output: result.output })
        return value
      } finally {
        exec.signal.removeEventListener('abort', onOuterAbort)
      }
    },
    // The model-authored description is the call's always-visible UI label
    // (the bash `description` precedent); the program itself rides rawInput.
    presentCall: args => ({
      card: 'generic',
      title: args.description,
      kind: 'execute',
      rawInput: args.code,
    }),
    // Deliberately no presentResult: the generic card fallback keeps this
    // title and reads durable result content without duplicating a large raw
    // result into the host view payload.
    finalizeContent(exec, result) {
      const selected = inspections.get(exec)
      inspections.delete(exec)
      if (selected === undefined) return undefined
      if (result.isError) {
        if (!isDeepStrictEqual(selected.failure, { error: result.error, content: result.content })) return undefined
        return [...result.content, ...renderRunOutput({ logs: [] }, selected.output, RUN_CODE_NAME)]
      }
      if (selected.value === undefined || !isDeepStrictEqual(selected.value, result.value)) return undefined
      return renderRunOutput(selected.value, selected.output, RUN_CODE_NAME)
    },
  })
  // Resolve the flavor lazily, at the moment the registry projects the
  // schema (`schemaOf` destructures `description`/`parameters`). The definition
  // is minted once at registration, before a runtime is known; deferring here
  // is the least invasive point that still emits the loaded runtime's form.
  Object.defineProperty(definition, 'description', {
    enumerable: true,
    get: () => {
      const runtime = peekRuntime()
      return resolveFlavor(runtime).description + escalationGuidance(runtime?.sandboxMode)
    },
  })
  Object.defineProperty(definition, 'parameters', {
    enumerable: true,
    // Recompile through the same spec→schema projection defineTool used, so
    // the emitted schema always matches the validated specification. Without a
    // mounted runtime no control is advertised (the doc-catalog harvest).
    get: () => {
      const runtime = peekRuntime()
      return parameterSchemaSpecToJsonSchema({
        code: { type: 'string', required: true, description: resolveFlavor(runtime).codeDescription },
        description: { type: 'string', required: true, description: RUN_CODE_DESCRIPTION_PARAM_DESCRIPTION },
        ...runtime === undefined ? {} : controlParameters(runtime),
      })
    },
  })
  return definition
}
