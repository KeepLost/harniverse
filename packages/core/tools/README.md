# dsh-tools

English | [中文](README.zh.md)

Tool registry and execution pipeline. Tool plugins register their schemas and executors; the agent loop executes each call through `tools/pre-execute` (the extensible allow/deny gate) → monotonic registered guards → `tools/execute` (an around-dispatch wrapper for timeout/retry/metrics plugins) → `tools/post-execute` (inspect/replace the result, attach context) → the definition-owned `finalizeContent` boundary → `tools/finalize-result` (asynchronous final-result policy) → the observe-only `tools/result` notification. The registry also owns HOW its tools are presented to the model — its `mode` config selects native function calling, [PTC](#ptc), or both, and one agent shadows that default for itself with `presentAs`.

## Service: `ToolRuntime` (ctx key: `tools`)

### Config

```yaml
tools:
  mode: native                 # native (default) | code | both
```

`native` contributes visible tools as function definitions. `code` contributes the reserved `run_code` transport, the generated `tools:sdk` section, and the `tools:code-only` rule stating that only `run_code` may be called directly — which the executor then enforces, resolving a model-direct call naming any other tool to `UNKNOWN_TOOL` before policy runs; `both` contributes both forms and states no such rule, because its native calls do execute. This is the default for agents that declare none of their own — an agent preset selects its own with [`dsh-agent-tool-presentation`](../agent-tool-presentation/README.md). The reserved transport cannot be registered, shadowed, restricted, or removed, and its name is reserved whatever the configured mode, because any agent may select PTC. Non-native modes require a TypeScript `ctx.ptcRuntime` — [`dsh-ptc-runtime-node`](../../ptc-runtime/ptc-runtime-node/README.md); PTC is TypeScript-only, and a runtime that reports another language fails prompt assembly loudly, and a `systemPrompt.toolOrder` entry for a tool the mode does not contribute rejects prompt assembly. A `system-prompt/assemble` listener may replace the registry's contributions; its returned assembly is authoritative, so that listener owns preserving a usable PTC protocol.

### Public API

- `ctx.tools.register(definition: ToolDefinition): () => void` Register a trusted typed same-process definition with a mandatory canonical `output` declaration. The layer is the calling context's scope: a plain plugin context registers globally; an agent's `agent.ctx` registers for that agent alone, shadowing a same-named global tool there. Duplicate names within one layer throw; non-native modes also reject the reserved `run_code` transport name. Missing or unsupported output declarations and a non-positive or non-finite `timeoutMs` fail at registration. The optional synchronous `finalizeContent` callback is snapshotted when a call starts and may replace only final model-facing content after every pipeline outcome is normalized, including an error discovered while materializing another result field. Disposed with the calling fiber.
- `ctx.tools.presentAs(mode: ToolPresentationMode): () => void` selects this agent's model-facing presentation, shadowing the `mode` config for that agent alone; it throws from a plain context (a process-wide presentation is the config field) and from a second declaration in the same scope. PTC also registers that agent's own `tools:sdk` section. The catalog is unchanged — `schemas(agent)` still reports the agent's capabilities; only the assembly's tools collapse. Disposed with the calling fiber.
- `ctx.tools.presentWith(presenters): () => void` declares, for the scope it is called in and everything under it — or for the whole deployment from a plain context — the presenters of tool calls no registered tool made: the calls an external agent's driver logs under names this registry does not know. `ctx.tools.presenterFor(name, scope)` returns a registered tool's own presenters, else the nearest such declaration, else none; a UI bridge reads it where it read the definition's. One declaration per scope.
- `ctx.tools.restrict(filter)` applies an agent-scoped allow/deny mask to inherited tools and throws from a plain context. The filter is snapshotted at registration; multiple masks intersect. Scope-local tools merge afterwards unless `includeOwn: true` explicitly filters the exact standing Profile layer while leaving descendant-owned protocol tools intact. Deny masks admit later unnamed tools, while allow masks exclude later names. Unknown or reserved names and empty filters reject. This is live visibility composition, not an authority boundary; see the [scope security non-goal](../../../.agents/notes/implemented/architecture/2026-07-08-agent-scope-contexts.md#security-and-authority-are-non-goals).
- `ctx.tools.get(name: string, scope?: ScopeKey): ToolDefinition | undefined` Resolution as one scope sees it (shadowing applied; a restricted-away global reads as absent) — presenters pass the calling agent so the card matches what executed.
- `ctx.tools.schemas(scope?: ScopeKey): ToolSchema[]` Schemas of everything the scope can see (without the `execute` functions). The shipped tools' schemas are catalogued in [docs/tool-catalog.md](../../../docs/tool-catalog.md), generated by booting each tool plugin and harvesting this method (see [the tool-schema-catalog Agent Note](../../../.agents/notes/implemented/process/2026-07-02-tool-schema-catalog.md)).
- `ctx.tools.guard(guard: ToolGuard): () => void` Register a monotonic synchronous execution guard after `tools/pre-execute`: returning a reason denies the call, while `undefined` leaves it unchanged. A plain-context guard applies globally; an `agent.ctx` guard applies only to that agent. Later waterfall listeners cannot turn a guard denial back into permission. Disposed with the calling fiber.
- `ctx.tools.execute(exec)` losslessly snapshots and freezes arguments, assigns an opaque token, runs the complete policy/dispatch/result pipeline, applies `finalizeContent` and `tools/finalize-result`, and independently snapshots the authoritative outcome before final observation. Invalid arguments use the same result path without reaching policy or the body. Around wrappers may replace only `signal`; the registry re-fuses the original caller signal immediately before the body.
- `ctx.tools.executionMode(exec)` returns `parallel` only when the visible definition's `isConcurrencySafe(exec.arguments)` classifier returns exactly `true`; unknown, hidden, undeclared, invalid, or throwing classifications are exclusive.

### Injected services

`SystemPrompt` — the registry automatically feeds its tool schemas into the system-prompt assembly via `ctx.systemPrompt.tools()`. The approval seam is consumed opportunistically instead (`ctx.get('approval')`, no static inject): a deployment without it keeps the ask→deny degrade, and the registry stays active either way.

### Session tool plans and the `tools` SDK

A composition may declare tool plan templates for its scope with `ctx.tools.presentPlans(templates)`; from then on every agent under that scope runs on a session-owned selection and nothing else is reachable for it. `initializeToolPlan(agent, template?)` gives an agent its selection before publication — the latest `tools/plan` event a resumed or forked session records, a copy of another agent's selection (`{ copyFrom }`), or a template copied into a fresh session — and refuses a template that enables tools when `ctx.ptcRuntime` has no restricted evaluation unit. The registry applies it on `agent/created` for an agent that got none, so a throw there vetoes publication. `selection(agent)` reads the committed selection, `toolPlan(agent, draft?)` previews the committed state or a draft without appending anything, `applyToolPlan(agent, draft)` commits a draft as a serial compare-and-set on the previewed revision and registered catalog (idempotent per `changeId`), and `entries(agent)` lists the enabled, registered tools for the SDK projection. A member is `disabled`, `demand` (reachable through the SDK), or `resident` (declared up front), with a `native` flag selecting direct calls only; a tool no template names is disabled.

For an agent with a selection, `get`, `schemas`, and the assembly show only the enabled members plus `run_code`, and the request header carries `run_code` and the `native` members alone. A call is nested only when its `parent` is a token this registry minted for a still-running execution of the same agent. A nested call to a native member, a direct call to a non-native member, a call naming a disabled or absent tool, and a forged nested call resolve to `UNKNOWN_TOOL` before `tools/pre-execute`, approval, and guards. At dispatch the registry re-checks the registration generation and the selection revision a call was admitted against, so a call that waited through an approval is refused when the tool was rebound or the plan changed. Every registration gets a new generation; `ToolDefinition` carries optional `providerId` and `operationId` (the stable identity a member setting keys on — an MCP server reports `mcp:<server>` and its own tool name) and optional `sdk` navigation metadata. The `tools/plan` event is log-only and additive.

Providers set `sdk.module` and `sdk.name`, defaulting to the root and the registered name. `overview` identifies when to use a module and what it achieves. `guide` describes the function and pitfalls, falling back to the tool description. `parameters` changes field descriptions only; the input and output schemas supply the types. `relations` links reachable members. Authorization, dispatch and persistence use registered names.

`navigation(entries)` projects the enabled tools from one sorted catalog. The `tools` root initializer builds the SDK tree and registers identities for `inspect`. Its lazy ambient declaration uses the same signatures, including on-demand functions. Restricted calls return the declared JSON values, including image metadata. Type checking grants no access. The system section includes usage and resident in-process declarations. External modules and their resident declarations appear in runtime context with `interpolate: false`. Unreachable relations are omitted.

The SDK section always documents `inspect` on plans with an active SDK. Before calling a function whose full signature has yet to reach the model, display its declaration with `inspect(fn)` or inspect its module and read the result in the next step. Names, stored declarations and printed JSON cannot establish disclosure. `const d = inspect(fn)` privately obtains a declaration. `inspect(d)` displays it. `d.to_json()` returns a fresh object with `kind`, `path`, `description`, effective input and output under `schema`, and optional `relations`. Module `members` contain direct functions and child module summaries. Each displayed signature consumes result budget; silent reads consume none.

On a [tool plan](../../../.agents/notes/implemented/architecture/2026-12-31-session-tool-plans-and-restricted-ptc.md), `run_code` requires restricted evaluation with no retained state or sandbox escalation. The registry keeps tool-specific direct-call guidance only for reachable Native tools. SDK functions use their declaration and guide. An empty plan renders no SDK usage rule.

`tools/disclosures` records delivered contract versions after successful requests. System residents, external snapshots and complete results referenced by the restricted bootstrap count. The version covers provider, operation, path, effective input and output and `sdk.revision`; bump the latter for default behavior changes. Missing declarations and invalid structures fail before approval with complete declarations within budget. Compaction, resume and same-contract reload preserve receipts. Authorization still applies to every call.

### Cancellation

Cancellation is cooperative and quiescent. Every typed invocation supplies a caller-owned `AbortSignal`; tool bodies receive it as required readonly `exec.signal`, while only `tools/execute` wrappers may temporarily replace the required signal. The registry preserves caller cancellation through replacement and never races away from a started same-process promise. Cancellation before body invocation is `ABORTED_BEFORE_DISPATCH`; cancellation after invocation can replace only a successful outcome with `ABORTED`. A started body or a `tools/execute` wrapper that, after caller cancellation, throws the signal's reason or an `Error` named `AbortError` without `HarnessError` identity keeps that message and carries `ABORTED`, or `ABORTED_BEFORE_DISPATCH` when the body never started; a thrown reason object without a string `message`, such as an Agent cancellation cause, reports the canonical `tool call aborted` message, or `tool call aborted before dispatch` when the body never started. A denial, other wrapper failure, tool failure, post-policy failure, or timeout-owned `TOOL_TIMEOUT` remains more specific. A pre-aborted entry materializes and freezes arguments, then skips every policy and dispatch phase and publishes one result. Every async tool must observe or forward the signal and settle only after owned work stops. The [tool-cancellation Agent Note](../../../.agents/notes/implemented/architecture/2026-07-19-cooperative-tool-cancellation.md) owns the full contract and hard-termination limit.

### Live events

The live registry pipeline has three dispatch waterfalls, the definition-owned content finalizer, the asynchronous `tools/finalize-result` waterfall, then the observe-only `tools/result` event; registry changes are deliberately unfiltered shared-state notifications. Exact signatures, dispatch modes, scope filtering, and failure containment contracts live in the generated region of [tools.md](../../../docs/subsystems/tools.md#cordis-surface), while the complete ordering is visualized in the generated [tool execution pipeline](../../../docs/tool-execution-pipeline.md). `tools/result` is live; the similarly named `tool/result` is the durable session event the agent loop appends afterwards.

### Key types

- `ToolDefinition` — `ToolSchema` + mandatory `output { schema, render, presentationMeta?, usage? }` + `execute(args, exec)`, optional final-content and presentation callbacks, cooperative `timeoutMs`, and optional per-call `isConcurrencySafe(args)` classification. A body returns only the canonical JSON value declared by the output schema and cooperatively stops through `exec.signal`. `finalizeContent(exec, result)` runs exactly once for every normalized result, including failures that bypass post-policy, and can replace only `content`; it must be synchronous and total.
- `ToolExecutionInput` — the caller-supplied call description: `{ callId, name, arguments, signal, agent?, parent? }`; `signal` is required and readonly, callers may pass an enclosing execution's opaque token as `parent`, and callers never choose the new execution's own token.
- `ToolExecutionToken` — a fresh branded `Symbol` assigned by the registry. It supports equality correlation only and never crosses a model, log, or worker boundary.
- `ToolExecution` — the readonly pipeline view: immutable `{ token, callId, name, arguments, signal, agent?, parent? }`; the registry separately retains and re-fuses the original caller signal. `ToolDispatchExecution` is the `tools/execute`-only view whose required signal is mutable, so a wrapper may replace and restore it but cannot delete it. A nested call's `parent` is a `ToolExecutionToken`, not an execution object.
- `ToolRunContext` — the execution passed to a tool body, extending `ToolExecution` with `deferContext(context)`. It defers one context until the tool's final result reaches the loop — typically a nested-dispatch context ferried by a composite tool, or a fresh plugin-sourced instruction minted by a leaf tool (`tool-goal`'s wrap-up) — even when the tool later throws or cancellation wins; it never injects immediately.
- `ToolExecutionResult` — discriminated execution-local outcome. Success is `{ isError:false, value:JsonValue, content, meta?, usage?, additionalContexts?, artifact? }`; failure is `{ isError:true, error:{ message, info? }, content, meta?, additionalContexts?, artifact? }` and has neither a value nor a usage report. Call identity stays on the immutable `ToolExecution`. The registry snapshots, validates, and freezes the canonical value before rendering, then materializes the durable presentation fields before final observation. `ToolFailure.info` carries an internal `{ name, code }` for a `HarnessError`; `additionalContexts` preserves every deferred or post-execute identified `UserMessage` for the loop's post-result FIFO. Final-result Consumers may transform presentation fields while canonical `value`, structured `error`, `meta`, non-text blocks, and `additionalContexts` remain separate fields.
- `ToolResultArtifact` — durable `{ kind: 'full-result', locator, bytes }` reference to complete finalized text omitted from bounded inline content. `bytes` is its exact UTF-8 length, and `artifact_read` accepts the opaque locator to recover it in bounded pages.
- `PreToolDecision` — `{kind:'allow'}` | `{kind:'deny', reason}` | `{kind:'ask', reason?}`. Input rewrite is deliberately not offered; `ask` is serviced by [`ctx.approval`](../../interaction/user-approval/README.md) when mounted and otherwise degrades to deny.
- `PostToolDecision` — accept may replace `content` or `value`, never both, and may attach `additionalContexts`; block turns feedback into a valueless failure. Content replacement preserves the canonical value and metadata. Value replacement is revalidated and rerenders content/metadata. Accept preserves tool-deferred contexts before decision contexts; block discards tool-deferred contexts and exposes only contexts explicitly supplied by the blocking decision.
- `ToolGuard` — `(execution) => string | undefined`; the returned string is a final monotonic denial reason evaluated after the reorderable pre-execute waterfall and before dispatch.
- `ToolCallView` / `ToolResultView` — provider-neutral `card`-tagged render intents a tool returns from `presentCall` / `presentResult` to own how a UI renders ITS calls (see "Tool-owned UI presentation").

### Extension points

- Tool plugins call `ctx.tools.register()` — schemas flow into the assembly automatically.
- `tools/pre-execute` is the reorderable allow/deny/ask gate; `ctx.tools.guard()` adds monotonic owner policy after it.
- `tools/execute` wraps normalized canonical dispatch for timeout, retry, or metrics. Wrappers may replace only the operational signal; a wrapper-authored success is normalized through the resolved tool's output declaration. Each canonical result belongs to one immutable dispatch token, so a cached result from another call or tool is revalidated under the active declaration.
- `tools/post-execute` may replace presentation content, replace the canonical value, block with feedback, or attach ordered contexts. A definition's optional `finalizeContent` then owns its last synchronous content-only invariant across normal results and outer pipeline failures. `tools/finalize-result` is the asynchronous extension point for complete-result policy such as [`dsh-tool-result-artifacts`](../../spill/tool-result-artifacts/README.md); `tools/result` observes the immutable final outcome. Content replacement is not a confidentiality boundary: block or replace the value when programmatic consumers must not receive it.
- Exact signatures and ordering live in the generated region of [tools.md](../../../docs/subsystems/tools.md#cordis-surface) and [pipeline](../../../docs/tool-execution-pipeline.md).
- MCP servers: one plugin per server, discover tools, call `ctx.tools.register()` with the server's schemas.

### Typed tool parameter schemas

First-party plugin authors can use the `defineTool()` helper (exported from this package) for typed tool parameter schemas:

```ts
import { readFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

declare const ctx: Context

ctx.tools.register(defineTool({
  name: 'read_file',
  description: 'Read a file from disk.',
  parameters: {
    path: { type: 'string', required: true, description: 'Absolute file path' },
    offset: { type: 'number' },
    limit: { type: 'number' },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  async execute(args, exec) {
    // args is typed: { path: string; offset?: number; limit?: number }
    return readFile(args.path, { encoding: 'utf8', signal: exec.signal })
  },
}))
```

The unified schema DSL uses `ParameterSchemaSpec` for the implicit open parameter object and `ValueSchemaSpec` for any JSON-value root. It supports `string`, `number`, `integer`, `boolean`, `null`, `array`, `object`, author-only `json`, and exact-one `oneOf`; scalar `enum`/`const` values are type-correct. Every explicit DSL object declares `additionalProperties: true | false`, while the implicit parameter root and raw JSON Schema keep the standard open default. Schema records accept only own enumerable string keys, and schema arrays must be dense ordinary arrays. Compilation, validation, registry detachment, and schema-to-TypeScript rendering use explicit work stacks, so runtime processing of valid deep schemas is memory-bounded rather than call-stack-bounded; `InferValue` preserves exact types through 16 container levels and then falls back to `JsonValue` so TypeScript itself remains stack-safe.

A `defineTool` definition validates model arguments before execution and turns missing required values, wrong primitives, invalid enum members, and nested violations into `ToolArgsError` (`INVALID_ARGS`) for the normal error-result path. It also infers the body return and pure output projectors from `output.schema`; the registry snapshots and validates the returned lossless JSON before presentation. The implicit parameter root is open, so an undeclared top-level argument never fails the call: the body runs without it and the result ends with a note naming each ignored argument; an explicit object accepts extra keys only with `additionalProperties: true`, and a closed object with no declared properties accepts only `{}`. Raw JSON Schema objects remain open unless they explicitly set `additionalProperties: false`. Defaults are not applied; open objects without `properties` and arrays without `items` receive only a container type check. Raw-registered tools own input validation but still declare and receive registry-enforced output.

See `defineTool`, `validateArgs`, `ToolArgsError`, `ValueSchemaSpec`, `ParameterSchemaSpec`, `InferValue`, `InferArgs`, `valueSchemaSpecToJsonSchema`, and `parameterSchemaSpecToJsonSchema` in the public API for details.

Optional `timeoutMs` must be positive and finite; it is policy metadata, not model-visible schema.

Optional `isConcurrencySafe(args)` receives typed, softly validated arguments. Exact `true` permits concurrent dispatch/body execution; invalid input and all other outcomes remain exclusive. Opted-in bodies do not mutate parent-owned state, and shared-state races must commute or fail closed. The [parallel tool-call Agent Note](../../../.agents/notes/implemented/feature/2026-07-10-parallel-tool-call-execution.md) owns the full safety contract.

### Enforced raw JSON Schema subset

`JsonSchemaNode` is the raw counterpart shared by tool outputs, PTC generation, subagents, and workflows. It permits any JSON root, an annotation-only unconstrained JSON node, and exact-one `oneOf`; annotations must remain lossless JSON. `assertSupportedJsonSchema()` rejects unsupported constructs, while `validateJsonSchemaValue()` returns path-qualified violations. Subagents and workflows retain their caller-defined object-root requirement through `assertObjectJsonSchema()` and `ObjectJsonSchema`, not through a limitation in the shared vocabulary.

### Tool-owned UI presentation

Tools optionally own pure `presentCall()` and `presentResult()` render intents, so UIs do not special-case tool names:

- Call views are `{ card: 'generic', title, kind?, rawInput?, content?, locations? }`, `{ card: 'terminal', title, description?, cwd? }`, or `{ card: 'diff', title, diffs, locations? }`.
- Result views are `{ card: 'generic', title?, content? }`, `{ card: 'terminal', title?, output?, exitCode?, signal? }`, `{ card: 'diff', title?, diffs }`, `{ card: 'search', shape, title?, truncated, total, … }` (a completed discovery search — grouped-by-file matches for `shape: 'matches'` (grep) or a flat path list for `shape: 'paths'` (glob), with `truncated`/`total` so a UI never presents a capped result as complete; the view carries no result text and a search has no `card: 'search'` call-time analogue), `{ card: 'read', title?, path, offset, lines, totalLines, lang?, content? }` (a completed file read → a line-numbered, optionally syntax-highlighted code view; `offset` is the 1-based first line the window requested, kept even when `lines` is empty; `lines` is `{ number, text }[]` keeping each file line number, and `content` is the envelope-stripped text a UI without read support falls back to), or `{ card: 'web', kind: 'search' | 'fetch', title?, … }` (a completed web retrieval; the `kind` arms carry the structured search sources or the fetch summary, and a UI without the `web` capability falls back to the raw result content).

Returning `undefined` selects generic fallback. Presenters depend only on their arguments and the durable result because UIs call them during live streaming and log replay. `output.presentationMeta(args, value)` derives JSON metadata for direct top-level calls; that metadata persists with `tool/result` and returns to `presentResult`, while the canonical value itself remains execution-local and is never replayed. Nested Code dispatches do not compute metadata. `defineTool` soft-validates older logged arguments and falls back instead of crashing replay. `dsh-tool-bash` and `dsh-tool-fs` are the reference implementations; the [canonical-output Agent Note](../../../.agents/notes/implemented/architecture/2026-07-20-canonical-tool-output-contract.md) owns the value/presentation split and the [render-intent Agent Note](../../../.agents/notes/implemented/architecture/2026-07-02-tool-render-intent-union.md) owns card vocabulary.

`output.usage(args, value)` is the third output projector and reports rather than renders: a tool that contacts a metered external service returns `{ vendor, requests }` — the stable id of the service that served the requests and how many it served (a safe integer of at least 1) — and every other tool declares nothing or returns `undefined`. The registry calls it for every successful execution after schema validation, `run_code` sub-calls included; a throw or a report that is not a plain object with those two fields fails the call as `ToolOutputError` (`INVALID_TOOL_OUTPUT`). The snapshotted report rides the success result as `usage` into the durable `tool/result` event and, for a sub-call, its `tool/code-dispatch` event, while a failed or cancelled call publishes none. The report states what was consumed and by which service; what it costs is the consumer's business and never rides here.

### PTC

Under `code` or `both`, the registry exposes the reserved `run_code` transport and a deterministic TypeScript SDK for the current scope (the SDK below), generated for the loaded runtime's evaluation form. Only the program's outer logs and return value re-enter model context. The SDK declares exact per-tool argument and canonical-output types for every visible tool (`ToolArgsMap`/`ToolOutputMap`), and each binding resolves to the tool's canonical JSON value. Each lossless-JSON binding call re-enters the complete tool pipeline under the native scheduling contract (concurrency-safe calls may overlap up to `maxParallelSubCalls`; exclusive calls run alone as ordering barriers) with logged correlation to the outer call. Denials and other failed results reject with the real program-visible `ToolCallError` carrying only `toolName` and `message`; Native content and internal error codes stay outside the PTC contract. Ordinary side effects are not rolled back, and sub-call `additionalContexts` are deferred through the parent result to preserve call/result adjacency. Run settlement aborts and drains outstanding bindings; runtime failures surface as `CodeRunFailedError`. When the runtime reports losing an Agent's retained environment (`ptc-runtime/state-lost`), the next `agent/pre-step` that offers `run_code` to that Agent proposes one `<system-reminder>` telling the model to recreate variables and object handles and to check files and completed external actions before repeating work; the reminder stays pending across rejected steps until its message enters Session history. An Agent that starts with history (a resumed or forked Session) receives the same reminder on its first step that offers `run_code`, because its new state owner starts empty.

Under `code` — not `both` — the transport is also the only entry the model may use: a model-direct call naming any other visible tool resolves to `UNKNOWN_TOOL` at execution creation, before `tools/pre-execute`, approval `ask`, and guards, so nothing observes or approves a call that can only fail. The denial names the route back (`only \`run_code\` is callable directly — call \`<name>\` from inside a \`run_code\` program instead`), because the same prompt declares that tool and a bare `unknown tool` reads as a broken deployment. SDK sub-dispatches carry the outer execution's `parent` token and are exempt, so programs keep every binding the SDK declared. See the [executor-collapse note](../../../.agents/notes/implemented/bug-fix/2026-08-07-code-mode-executor-collapse.md), the [PTC foundation](../../../.agents/notes/implemented/feature/2026-06-15-code-mode.md), [typed-return contract](../../../.agents/notes/implemented/feature/2026-07-20-code-mode-typed-tool-returns.md), and [PTC runtime seam](../../ptc-runtime/README.md). Try `pnpm run demo:ptc`.

- **The SDK section** (`tools:sdk`, order 150): a lazy prompt section regenerating the SDK text at each assembly. It emits `JsonValue`, exact `ToolArgsMap` / `ToolOutputMap`, `ToolName`, the `ToolCallError` declaration, and a mapped `tools` namespace for the calling scope's visible end capabilities (exotic names via quoted keys), plus fixed usage instructions. Deterministic — lexicographic tool order, byte-identical text for an unchanged tool set (prefix-cache-friendly). The codegen is exported and never throws during prompt assembly: `jsonSchemaToTs` handles every unified schema construct and degrades unsupported raw constructs to `unknown`.
- **The dispatch bridge** (`run_code`'s execute): every binding call is snapshotted as lossless JSON before dispatch (`undefined`, `BigInt`, cycles, sparse arrays, `-0`, and exotic objects reject that one call), scheduled through a per-run pool that reuses the native concurrency contract — calls start strictly in submission order, consecutive `isConcurrencySafe` calls overlap up to the validated `maxParallelSubCalls` config (default 10; `1` restores serial dispatch), and an exclusive-classified call drains the pool, runs alone, and bars later calls — given the outer execution's opaque token as `parent`, and run through the complete pre-execute → guards → execute → post-execute → result pipeline. A success returns the final canonical value after policy; a failure reaches the worker as one message and becomes `ToolCallError(toolName, message)`. Each started sub-call logs a `tool/code-dispatch-start` event (deterministic id `<parent>:code:<n>`, numbered by submission) at pipeline entry and settles with one `tool/code-dispatch` event carrying the complete model-facing `content`/`isError` outcome plus the sub-call's `usage` report when its tool made one (the `tool/result` vocabulary, so UIs render sub-calls through the native path — the pair's `time` fields carry per-sub-call timing); a queued call abandoned by run settlement logs neither. `deriveMessages()` surfaces neither event nor persists the canonical value. Token correlation lets commit-style observers defer an inner success until the final `run_code` result without exposing the live outer execution; ordinary tool side effects are not rolled back. Every sub-call `additionalContexts` entry is deferred through the outer `ToolRunContext` in dispatch order; the loop appends those contexts only after the parent `run_code` result, preserving adjacency and retaining each source/meta even when the program later fails.
- **Settlement discipline**: the bridge owns a run-scoped abort that follows the outer signal in and fires when the run settles for any reason, so a budget expiry aborts an in-flight sub-tool instead of orphaning it; the bridge then drains its queue BEFORE returning, so every `tool/code-dispatch` lands inside the open turn. A failed run throws `CodeRunFailedError` (`code: 'CODE_RUN_FAILED'`, message = the failure kind + captured logs), which the pipeline converts to a structured `isError` the model self-corrects from.
- **Per-program controls**: beside `code` and `description`, `run_code` accepts three optional arguments, each advertised only when the loaded runtime reports its descriptor. `timeoutMs` (under `timeout`) is a positive per-program deadline in milliseconds including nested tool and approval waits: omitted uses the runtime default, values above the runtime maximum are capped by the runtime, and `0`, negative, or non-finite values fail before anything runs. `sandbox_permissions` + `justification` (under `sandboxMode`) request `workspace-write` or `danger-full-access` for this one execution: a target wider than the session's standing policy resolves through `approveEscalation` exactly once (allowed → the program runs under the wider policy; rejected, cancelled, or unavailable → the program does not run and the model receives the error), a target that is not wider is a no-op, and `sandbox_permissions` without a non-empty `justification` fails as an argument error. An approved grant covers only this program and the `tools.*` calls it makes — nested leaf tools resolve it through the parent execution token until the run settles — never the session's standing mode, a later program, or a subagent; instance limits (`sandboxPolicy.limitMode`) still cap it. An escalated program runs without a state owner, in a temporary environment that neither reads nor writes the retained one's variables. Under a confining runtime the SDK omits the per-tool escalation pair from inner tool schemas, and the tool description carries the one-execution escalation guidance. A caller stop surfaces as an aborted tool call (`AbortError`/`ABORTED`), not a program failure.
- **Result size**: intermediate binding values cross the worker process whole and have no per-binding byte cap. `run_code` returns canonical `{ logs: string[], result?: JsonValue }`; strings render raw, every other present JSON root renders through a stack-safe pretty JSON traversal whose total indentation is capped at ten characters (deeper subtrees stay compact), `null` remains explicit, and absent `result` means the program returned `undefined`. The worker's configurable `maxOutputBytes` (default 64 MiB) applies only to the combined serialized outer log-array, completion-value, or failure-message payloads; fixed result-envelope syntax and presentation whitespace are outside that limit. Invalid and over-limit completions fail explicitly, and only this outer result is eligible for ordinary spill.

### Parallel execution

The agent loop groups consecutive `parallel` calls into a bounded rolling pool and treats each `exclusive` call as an ordering barrier. Only dispatch/body overlaps; policy, durable results, and context retain model order. PTC bindings reuse the same classification through the bridge's own pool. The [parallel tool-call Agent Note](../../../.agents/notes/implemented/feature/2026-07-10-parallel-tool-call-execution.md) owns the shipped declarations and rationale.

## Model Experience

### Normal tool schemas

#### What the model sees

In normal mode the model sees each visible definition's exact name, description, and JSON schema; the shipped definitions are recorded in the generated [tool package map and schema sections](../../../docs/tool-catalog.md#tool-package-map). Agent-scoped restrictions, shadows, and extension registrations change that agent's end-tool set.

#### Token effect

Fixed per-request cost proportional to the visible definitions. Restrictions that hide tools remove their entire schema cost for that agent.

#### KV Cache effect

Prefix-stable while visible definitions and their order are unchanged. Registration, disposal, or scoped restriction may invalidate reuse from the first changed schema token.

### PTC schema and system prompt

#### What the model sees

PTC exposes the generated [`run_code` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tools), the SDK instructions below, and the generated exact TypeScript SDK block (the `declare const tools` block). `both` exposes normal schemas and this PTC API. Under `code` the prompt also carries the `tools:code-only` rule, ordered ahead of the per-tool guidance band so the model reads which tools it may call before it reads what each one is for; `both` renders it empty. PTC is TypeScript-only; the version served by [`dsh-ptc-runtime-node`](../../ptc-runtime/ptc-runtime-node/README.md) is shown below.

##### PTC SDK instructions

```markdown
## Writing code for run_code

`run_code` takes two required arguments: `code` — the body of an async TypeScript function (erasable syntax only — no `enum` or namespaces; type annotations are advisory, the code runs type-stripped) — and `description`, a short summary of what the program does. Inside the program:

- Call tools as `await tools.name(args)` — quoted access for exotic names: `tools["my-tool"](args)`. Every call resolves to the tool's typed canonical JSON value. Tool arguments must be lossless JSON.
- A FAILED tool call rejects with `ToolCallError`, whose `toolName` identifies the failed tool and whose `message` is human-readable — `try/catch` it to handle and continue.
- Independent read-only calls MAY overlap under `Promise.all` (safe calls run concurrently; mutating calls run alone, in submission order). Sequence dependent work with `await`.
- Emit results with `return` and/or `console.log(...)`. ONLY what you print or return comes back to you — intermediate tool results never enter the conversation, so extract just what you need.

The available tools:
```

#### Token effect

Fixed per-request cost proportional to the visible definitions. PTC trades end-tool schemas for generated SDK text plus one transport schema rather than promising a universal reduction.

#### KV Cache effect

Prefix-stable while the PTC selection, generated SDK, transport schema, and visible tool set are unchanged. Mode or filter changes may invalidate reuse from the first changed prompt or schema token.

### Session tool plans

#### What the model sees

The model calls `run_code` and Native tools directly. `tools:sdk` contains usage rules, resident declarations and a built-in module directory. `tools:sdk-navigation` carries only external modules and their resident declarations. `inspect` reveals on-demand functions. Programs may only append content. Tools that replace history must declare `history: 'rewrite'` and be direct-only or disabled. Restore projects enabled history tools from older selections as Native without rewriting the log.

#### Token effect

Proportional to the resident declarations and directory. A member with a guide reads the guide in place of the description, and the direct-call guidance about it is not sent at all.

#### KV Cache effect

Prefix-stable while the selection and the registered definitions are unchanged. A plan change or a re-registered tool invalidates reuse from the first changed declaration.

### Tool-call history and results

#### What the model sees

The loop retains model-emitted arguments and the registry's final content after every composed policy. Any thrown or denied call becomes exactly `Error: <message>`. PTC returns only the outer program's printed lines and rendered return value, `(run_code completed with no output)` when both are empty, or `Error: code run failed (<kind>): <message>` followed conditionally by `Captured output:` and the captured lines; a run the caller stopped becomes `Error: tool call aborted` (`ABORTED`). Inner dispatch events stay log-only; post-execute listeners may append source-attributed context after the result.

#### Token effect

Arguments, result text, and additional context are data-dependent and resent until compaction. Composed final-result Consumers may bound that text before it reaches the model. Restrictions that hide tools also remove their schemas before the model can call them.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **Concurrency policy is not an event gate** — `executionMode()` reads the resolved tool definition directly; plugins can only declare a classifier on definitions they own.
- **`tools/pre-execute` deliberately cannot rewrite `exec.arguments`** — logged and rendered args would desync from what ran; the rewrite design is [a proposed Agent Note](../../../.agents/notes/proposed/feature/2026-06-30-pre-tool-input-rewrite.md).
- **Caller-defined subagent and workflow structured outputs remain object-rooted** — this is a consumer-level guard; the shared schema vocabulary and tool outputs support every JSON root.
- **`timeoutMs` on a definition is declarative only** — the registry never enforces deadlines; enforcement requires the `@deepseek-ai/dsh-tool-call-timeout-policy` wrapper.
- **PTC's SDK is TypeScript, and a presentation is per agent rather than per tool** — `mode: code`/`both` rejects prompt assembly unless a TypeScript `ctx.ptcRuntime` is mounted; scoped restrictions/shadows and `presentAs` choose each agent's visible bindings and their form, but within one agent no tool can be native-only while another is code-only.
- **PTC intermediate values are execution-local and unbounded by bytes** — the canonical typed values cannot be reconstructed from session replay and may exhaust process memory; only the outer `run_code` output has the runtime's configurable hard cap. The durable log copy of each sub-call IS bounded: the `tools/code-dispatch-log` waterfall lets the spill policy replace an oversized `tool/code-dispatch` content with a preview + locator ([rationale](../../../.agents/notes/implemented/feature/2026-07-26-code-dispatch-log-spill.md)).
- **`run_code` state is fresh per run** — a persistent REPL-style kernel is rejected for the MVP (cross-call state would be invisible to the log); see [the PTC Agent Note](../../../.agents/notes/implemented/feature/2026-06-15-code-mode.md).
