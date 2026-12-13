# Agent Note: Tool descriptions, schemas, and results state what the tools do

Status: implemented

English | [中文](2026-12-13-tool-contracts-state-what-the-tools-do.zh.md)

## Problem

An audit compared the registered description and schema of every tool in the shipped presets, and of the tools shipped beside them but not mounted, with what `execute` does. The model was told things the code does not do in more than twenty places, and in eight places the code was the side that was wrong.

- **Text that misled.** `workflow` said a run executes in the foreground while `run_in_background` was registered, and its README still described three parameters and no background API. `peer` accepted "home-relative paths" it reads as given and asked the model to judge a deployment fact, whether an outbox is composed. `cordis_run` offered "rollback" although `mode: "run"` is refused for any Package other than the current one; `cordis_inspect_self` promised "the latest Run" and returns the state derived from it; the sandbox's `require` redirect named a service key that does not exist (`bash`), a startup error named a tool that does not exist (`cordis_runtime_inspect`), and the cordis-plugin-development skill repeated both version claims.
- **Facts the model needed and did not get.** `read` states its `limit` is also the maximum; `job_output` states its wait default and cap; `schedule_create` states its two defaults; `session_create` states a subagent cannot call it; `queue-topic` states which of `topic` and `session` wins and what happens with neither; `queue-publish` states the payload is an object; `apply_patch` states absolute paths are accepted; `subagent_oar` states it is synchronous; `subagent_history` states the page cursor is `next_before_seq`; `send_message` states it reaches direct children only; `ralph` states its round cap; `compaction_history_inspect` states who caps a value and names the cause of a truncation.
- **Behavior that contradicted the contract.** `cordis_inspect_query` promised "structured contract and referenced types" and always returned an empty closure: the generated `referencedTypeClosure` built its word pattern from a template literal, where `\b` is the backspace escape. `resource-quota` computed the live usage and never rendered it. `present` stated "at most 4" whatever `maxFiles` was. `peer` read four attachments and dropped the rest without a word. The `workflow` schema declared `meta` and `meta.phases[]` open while the engine rejects their unknown fields after the run has started.

## Decision

- **Every description, parameter text, error text, and README states the behavior the code has.** The wording comes from the implementation, and each package README carries the same fact.
- **The generated word pattern is a word pattern.** The generator emits `\\b` into the catalogs, so an exact Service or Event contract returns the catalogued type shapes its signatures reference, directly or through another returned type. The Client catalog mirrors the same generated line.
- **`resource-quota` renders the current sampled usage** beside the effective limit and the global budget, and states that a raise is admitted at or above 64MiB while a lower quota has no minimum.
- **`present` states `maxFiles`** as the plugin was configured, with the plural following the number.
- **`peer` refuses more than four attachments** before any upload.
- **`workflow` closes `meta` and each `meta.phases[]` entry**, so an unknown field fails argument validation before a run starts. The parameter root stays open like every first-party tool.
- **`child_profile_define` declares its two supervision modes as an enum** and `subagent` offers `sync` only when background runs are disabled. Both execute-time refusals are removed: the registry validates arguments first, so nothing could reach them.
- **`compaction_history_inspect` names what cut an expansion**: the maximum depth, the token cap, or both.
- **The `tool:workflow` and `tool:peer` prompt sections keep only what their descriptions do not say.** The usage policy stays a prompt section; the restatement of the tool is gone.

## Alternatives considered

- **Fix the behavior and leave the text for later.** The text was the larger defect: a model that reads "rollback" or "home-relative" acts on it and loses a turn, and no test could have caught it. Both halves ship together.
- **Close every parameter root.** Unknown optional arguments are ignored everywhere, so a misspelled `query` silently lists sessions. That is an upstream decision with its own test and stays open for the owner; this change closes only the two nested objects whose engine already rejects unknown fields.
- **Keep the execute-time refusals as defense in depth.** They were unreachable once the schema rejects the value, and the coverage gate would need an ignore marker to keep dead lines. The schema is the single gate for both tools.
- **Interpolate the defaults of `compaction_history_inspect` from the tool configuration.** The effective bound is the history service's own ceiling, which the tool cannot see. The text names that instead of a number that may not hold.
- **Delete the two prompt sections and move their policy into the descriptions.** The convention that usage policy ships as a prompt section stays; removing the duplicated clauses costs less than relocating the Ralph recipe.
- **Regenerate the Client catalog with `gen-cordis-inspect-catalog`.** The script stops in the TypeScript analyzer before rendering, at `getSymbolLinks` on an undefined symbol in the client-face walk, on the base commit as well. The Client catalog takes the host boilerplate verbatim, so the one generated line was mirrored by hand and the shared tail of both files was diffed equal.

## Consequences

- An exact `cordis_inspect_query` contract is larger than it was: the widest Service, `subagents`, renders about 47 KB with its 110 type shapes, against 17 KB with an empty closure; the median Service is about 10 KB. The package README records this. No cap was added.
- A call that passes an unknown `meta` field, an unknown supervision mode, or `async` on a `sync`-only instance now fails as `INVALID_ARGS` with the validator's message, not with the message the old execute-time check produced.
- `gen-cordis-inspect-catalog` still stops in the analyzer; the Client catalog must be mirrored by hand until that is fixed.
- The Web tool tables still carry the names of tools that no longer exist (`cordis_runtime_inspect`, `cordis_package_inspect`, `session_event_search`), and the three `cordis_inspect_*` tools render as generic rows. Only `session_find` was removed here; the rest is inherited client code and a separate decision.
- The settlement budget of `peer` is unchanged: a single request is still cut at 120 seconds whatever `timeoutMs` says above that.

## Testing

- Each behavior fix has a test that failed before it: the referenced-type closure is asserted as a closure property on a Service and an Event of each catalog; the quota text names the sampled usage; `present` with `maxFiles: 1` states one file; five attachments fail before any upload; an unknown `meta` field never reaches the engine; the supervision mode and the `sync`-only enum are read from the registered schema; a depth-cut expansion names the depth, alone and together with the token cap.
- The changed tool texts ride the keyless snapshots of the real presets.
