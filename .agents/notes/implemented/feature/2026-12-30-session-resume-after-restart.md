# Agent Note: Per-session resume after a Host restart

Status: implemented

English | [中文](2026-12-30-session-resume-after-restart.zh.md)

## Problem

A Host restart stops every running Turn. The persistence repair closes the orphaned Turn and answers its unfinished tool calls when the session next loads, but nothing tells the model to continue, so work the user left running silently stops until they reopen each session and notice. Upstream DeepSeek Harness ships an experimental plugin with a deployment-wide policy (`resume`, `ask`, `off`) switched by a Host-wide settle timer. A global switch lets one choice resume every session after a restart, including ones the user never meant to run unattended, and the settle timer measures the whole Host rather than the user's intent for any session.

## Decision

The choice is per session and has no global setting. `/resume` replies with the current mode, `/resume off|ask|on` records the log-only `resume/mode` event (latest wins; no event means `off`), and an unknown mode is a local error reply. The Web client adds a `popupSelect` decoration over the bare `/resume` invocation and reads the mode from the `resume` Session projection, the way `/permission` reads the permissions projection.

Interruption is decided by the session's latest Turn boundary after the log is repaired: an open Turn, a `turn/end` with reason `interrupted`, or an `aborted` Turn cancelled by Agent disposal counts; a Turn that completed, failed, was blocked, or was stopped by the user does not. The `session_resume` storage domain holds one `running` marker per ordinary session whose latest Turn opened under mode `ask` or `on`; any other `turn/end` removes it. The scan runs in the background at plugin start and reads markers, never logs, so a browser refresh or a dropped connection while the Host keeps running triggers nothing and no client needs to be connected.

For each marker the scan resolves the session (a live Agent, or `ctx.agents.resume` inside `ctx.agents.withoutInitiator` with the recorded Agent Profile and model) and applies the mode: `on` queues one `user/message` with source `session-resume` whose text tells the model about the restart, asks it to check the outcome of interrupted tool calls before repeating them, and names the interrupted subagents; `ask` records a log-only `resume/asked` and sends nothing; `off` drops the marker. The question is durable and survives further restarts through the projection fold (`pending` from `resume/asked` to `resume/decided` or the next `turn/start`). The browser card submits `/resume continue` or `/resume dismiss`; the host records a `resume/decided` and re-checks that the session is still interrupted and idle before the same followup. Subagent sessions are never marked or resumed. At most two sessions restore at once; one session's failure is logged and drops its marker, a session another Host process owns (`SessionAlreadyOwnedError`) keeps its marker, and the marker of a missing session is dropped.

The capability ships as two packages. `packages/session/session-resume` (`@deepseek-ai/dsh-session-resume`) is the Host plugin behind the Web bundle's `session-resume` row: the `resume/*` events, the `resume` projection, the `/resume` command, the running markers, and the startup scan, with the client-safe vocabulary behind its `./types` export. `packages/client/ui-session-resume` (`@deepseek-ai/dsh-client-ui-session-resume`) is the browser plugin behind the `ui-session-resume` row next to the other `ui-*` client rows: the picker and the card, registered in `tsconfig.client.json`, the Web bundle's dependencies, and the module graph like every other client package. The Web bundle serves a browser half only from a `dsh-client-*` package mounted as its own row; a Host row's `dsh.client` declaration has no serving path.

### Durable format

`SESSION_FORMAT_VERSION` stays `0`. The three log-only event types `resume/mode`, `resume/asked` and `resume/decided` are additive under the permanent additive-only policy: a reader that does not know them refuses the log by the existing required-on-read rule, exactly as for every other session event, and no existing event, header field or fold changes. `pnpm run gen-session-contract-digest` refreshes the additive baseline in `docs/session-contract-digest.json`; `pnpm run verify-session-contract-digest` passes against it.

## Alternatives considered

**Port the upstream global policy, settle timer, run reports, and selection-limit card.** The product decision fixes a per-session choice with no global setting; the settle timer cannot tell a deliberate restart from a crash loop for any one session, and run reports and a multi-session card serve a policy the product does not have.

**Detect interruption at resume time by scanning the log instead of a durable marker.** Every start would load every session log to classify its latest Turn; a marker keyed by session id keeps the start proportional to the number of possibly interrupted sessions.

**Write a marker for every session's Turn regardless of mode.** The default mode is `off`, so nearly every write would be discarded at the next start; markers are written only for sessions whose mode is `ask` or `on`, and a mode change while a Turn stands open writes one.

**Expose the decision through a Typert Remote namespace.** A new Remote needs a generated `/remote` contribution mounted by the `api/remotes` client assembly and a built artifact before the browser can call it; the `commands` Remote already reaches the host with the session identity, and `/permission` and `/plan` use the same channel, so the card and the picker submit `/resume <argument>` lines.

**Register the question card in the `conversation.composer` takeover chain.** A chain selector is pure over the owner's `interactions` and `ConversationSnapshot`, which carry no projection; a projection-driven takeover could not re-evaluate when the `resume/asked` projection frame lands after the event frame. `conversation.input.dock` is the strip for a line of its own above the composer and renders through `useProjection`, which re-renders on the projection frame.

**One dual-face package whose Host row serves the browser half through a `dsh.client` declaration, split into Host and Client compiler leaves like `client/connection`.** One package keeps the event vocabulary, the projection, the command, and the two browser surfaces under one README, but nothing serves a Host row's browser half: the Web bundle loads browser plugins only from `dsh-client-*` packages mounted as their own rows, so the real browser kept the `/resume` command while the picker and the card never loaded and the keyless Web scenario timed out waiting for the picker.

**Keep the marker while a question is pending and re-ask at every start.** A dismissed question would be asked again at the next restart; the question lives in the log and the projection shows it until answered, so the marker is dropped once the question is recorded.

## Consequences

A user who opts a session into `on` gets its work continued after a restart without opening it, at the cost of one storage write per Turn of such a session and one model request per resumed session; `ask` costs one card instead. An external operation the interrupted Turn started may already have succeeded, and only the continuation text asks the model to check before repeating it. A Turn that starts moments before a crash may have no durable marker yet and is not resumed; a failed restoration is not retried; a cold-resumed session stays live after its continuation ends. The continuation text is model-visible and pinned by the package's Model Experience section. The unit specs in `packages/session/session-resume/tests` cover the command, the marker rules, every scan outcome, and the invariant; the specs in `packages/client/ui-session-resume/tests` cover both browser surfaces and the client package's invariant companion; `tests/composition.spec.ts` composes the shipped rows through a real Loader across two Host runs with the production agent loop and asserts that the second run's request carries the continuation text after the first Turn ends `interrupted`; the keyless Web scenario `apps/web/tests/session-resume.e2e.ts` covers the picker, the argued line, and the card.
