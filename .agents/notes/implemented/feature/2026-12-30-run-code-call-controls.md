# Agent Note: `run_code` per-program call controls

Status: implemented

English | [中文](2026-12-30-run-code-call-controls.zh.md)

## Problem

Under the `code` preset the model reaches every tool through one `run_code` program, yet the program itself accepted only `code` and `description`. A program that needs more time than the runtime default could not ask for it, and a program confined by the file sandbox could not be widened: the model's only route was to re-request each nested tool call with that tool's own escalation, which prompts once per call and still leaves the program's direct filesystem access confined. Upstream DeepSeek Harness carries three optional `run_code` parameters for this; the [PTC line absorption](../architecture/2026-11-08-ptc-line-absorption.md) left them out while the Node runtime README already described them as open.

## Decision

`run_code` keeps `code` and `description` required and accepts three optional controls. Each is advertised in the model-facing schema only when the mounted `PtcRuntime` reports the matching descriptor, while the static parameter spec accepts all three so an unsupported one reaches `execute` and fails there as `INVALID_ARGS` before anything runs.

- `timeoutMs` (advertised under `runtime.timeout`, with the default and cap in its description) is the program's positive deadline in milliseconds, including nested tool and approval waits. Omitted, the runtime default applies; a value above the runtime maximum is capped by the runtime resolver, never rejected; `0`, negative, or non-finite values are argument errors.
- `sandbox_permissions` + `justification` (advertised under `runtime.sandboxMode`) request `workspace-write` or `danger-full-access` for this one execution. The pair is validated by `validateEscalationArgs` (a requested mode without a non-empty reason is an argument error; a reason alone is ignored) and resolved by the existing `approveEscalation` exactly once against the session's standing policy: allowed runs the program under the wider mode; `rejected`, `cancelled`, or `unavailable` (the `never` approval policy, a suspended or unsupervised session) leaves the program unrun and the error with the model; a target that is not wider is a no-op that never prompts.

The scope of a grant is one program plus the `tools.*` calls it makes. `SandboxPolicyService.registerExecutionMode(token, mode)` holds the approved mode under the outer execution's token for the life of the run; every nested call already carries that token as `parent`, and bash, pwsh, `write`, and `edit` pass it into `sandboxPolicy.resolve({ session, parent })`, whose precedence is an explicit approved `mode`, then the enclosing execution's mode, then the session's `sandbox/mode` fold, then the deployment default, all capped by the active instance limit (`limitMode`). The grant never appends a `sandbox/mode` event, so the session's standing mode, other sessions, later programs, and subagents are untouched, and the disposer removes it when the run settles for any reason.

A confining runtime now receives the calling session's resolved policy on every `run_code` call, escalated or not, so the mode the approval was judged against is the mode the program runs under and its working directory is the session's. An escalated program passes no `stateOwner`: the Node runtime starts a temporary process that neither reads nor writes the retained environment's variables and is destroyed afterwards; a non-escalated program keeps the retained owner. Under a confining runtime the generated SDK omits the per-tool escalation pair from inner tool schemas (`projectBindingSchema`), and the tool description carries the one-execution escalation guidance. A caller stop surfaces through the aborted-tool convention (`AbortError` / `ABORTED`), keeping the runtime's abort detail only when the runtime retains state; an abort the caller did not request stays `CODE_RUN_FAILED`.

No browser scenario drives the approval panel for an escalated program: its replay fixture must be recorded against a real model, and the per-call controls are pinned at the executor in unit specs instead. Recording that scenario is deferred work.

## Alternatives considered

**Configure budgets on the runtime plugin only, as the absorption did.** A deployment-wide default cannot express one long program, and it offers no route to a wider file policy at all.

**Copy the approval choreography into `dsh-tools`.** `approveEscalation` is the one home for the widening ladder, the verbatim refusal texts, and the fail-closed ordering that bash and fs already share; a second copy drifts.

**Pass the session policy only for an escalated program.** The approval compares against the session's standing mode while an unescalated program would run under the deployment default resolved without a session, so a session switched to full access could never widen a program and a narrower session would prompt for a mode the runtime already grants.

**Match canonical escalation fields by deep equality in the SDK omission, as upstream does.** Harniverse's bash, pwsh, and fs tools each write their own retry texts rather than a shared constant, so the pair is recognized by its constraint — a `sandbox_permissions` string whose enum is a non-empty subset of the closed target vocabulary beside a `justification` string — and a lone reason or a foreign enum stays untouched.

**Keep a user stop as `CODE_RUN_FAILED`.** Every other tool reports a caller stop as `ABORTED`, and the loop keys stopped presentation off that code; a program the user stopped is not a failure the model corrects from.

**Switch the session's standing mode for the duration of the program.** A `sandbox/mode` event is durable, replayed, and visible to the model as the policy context; a one-execution grant belongs to the execution token, never to the log.

**Rely on per-tool escalations inside the program.** Each nested call would prompt on its own, the program's direct filesystem access would stay confined, and the model would have to know which calls need widening before running anything.

## Consequences

The model gains a one-execution route to a longer deadline and a wider file policy, at the cost of two more optional schema fields and one guidance sentence under a confining Node runtime; the ACP `code-mode-turn`, `both-mode-turn`, and `advanced-toolchain` tool-schema snapshots and the generated tool catalog pin the exact schema text. `dsh-tools` now depends on `dsh-sandbox` and `dsh-sandbox-policy`, and `sandboxPolicy.resolve` reads one more map per call. The grant is capped twice — by the instance limit at registration and again when a nested leaf resolves it — so under `limitMode` a grant can collapse back to the standing mode; the program then runs unescalated with its retained owner, and the approval it consumed is not refunded. A program's working directory follows its session's effective directory under a confining runtime, where it previously fell back to the deployment root. The browser scenario under `apps/web/tests/snapshots/run-code-controls/` and the unit specs in `dsh-tools`, `dsh-sandbox`, `dsh-sandbox-policy`, `tool-bash`, `tool-pwsh`, and `tool-fs` pin the behaviors above; the Headless composition keeps refusing every escalation because it suspends approvals.
