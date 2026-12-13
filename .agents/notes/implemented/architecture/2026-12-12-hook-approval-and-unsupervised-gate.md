# Agent Note: Hook approval, the unsupervised hook gate, and an executor beside the hook tools

Status: implemented

English | [中文](2026-12-12-hook-approval-and-unsupervised-gate.zh.md)

## Problem

The hook tools shipped in the `standard`, `code`, and `cordis` agent presets while the only executor stayed disabled in every shipped composition, so a hook the model installed never ran and `hook_add` still reported that it would. Only the session scope required a supervised session; the refusal told an unsupervised model to install the hook at workspace or global scope instead, where nothing stopped it from removing a user's gate or overwriting the file through any file tool. A hook file was discovered from the exact session directory only, so a subagent working one level below it saw none of the workspace hooks. The tools' descriptions also disagreed with the executor: the schema taught `pre_tool` while the command read `PreToolUse`, the text promised that every non-zero exit blocks, called a plain matcher an unanchored regex, and claimed every run is logged. Separately, an approval request refused by unsupervised mode or by the `never` policy reached the model as "the user rejected", a decision nobody made.

## Decision

- **The executor ships with the tools.** The three presets mount `@deepseek-ai/dsh-hooks-claude-code` and `@deepseek-ai/dsh-tool-hooks` in one `hooks` group behind the `hookExecutor` realm. The bridge publishes `ctx.hookExecutor` and the tools inject it, so a composition without an executor registers no hook tools.
- **A workspace hook file runs only while the user approved its bytes.** [`dsh-hook-protocol`](../../../../packages/hooks/hook-protocol/README.md) keeps a sha256 record under `$DSH_HOME/hooks/hook-approvals.json`, outside any session sandbox. The tools approve a file they rewrite when it was approved or absent before the write; the human-only `/hooks approve` command approves the file's current content, and `/hooks` reports hook counts and approval state. User, plugin, and policy sources belong to the user or the deployment and need no approval, and neither does an explicit `configPath`. Discovery walks from the session directory up to the repository root, the nearest directory holding a `.git` entry.
- **An unsupervised session is gated.** `hook_add` and `hook_remove` refuse every scope there and name the system rule. At every hook point the bridge blocks the call while a workspace hook file is present but unapproved, no longer matches its approval, or was approved and has disappeared, and whenever a hook produced no exit code. The reason is system-voiced and names `/hooks approve`; `SessionStart` and `SubagentStart` context is withheld and logged, and `Stop` steers nothing. A session with no supervision event and no supervision service counts as unsupervised.
- **Inheritance belongs to the executor.** The bridge seeds each subagent with its delegating parent's session hooks at `subagent/start`; the tools no longer do.
- **The tools' contract matches the executor.** The adapter hands the command the portable event name on stdin. Exit code 2 blocks and other non-zero exits are non-blocking errors. A plain matcher matches its subject exactly, and a `matcher` is accepted for `pre_tool`, `post_tool`, and `session_start` only. Only in-turn runs are logged.
- **A system refusal is not a user decision.** An approval request refused by unsupervised mode or by the `never` policy resolves `unavailable`, and the tool, escalation, and plan-mode consumers say the system blocked the call. `rejected` stays reserved for a person's no.

## Alternatives considered

- **Enable the bridge as it was.** It would run any `.dsh/hooks/claude-code.json` that arrives with a cloned checkout at session start and before every tool call, with no human in the loop. That risk is why the bridges were disabled by default; the approval record is what makes enabling them safe.
- **Protect hook files through the sandbox.** A read-only subpath inside the workspace needs a new policy in four confinement backends. The approval record makes tampering ineffective without one: a changed or deleted file blocks the session instead of freeing it.
- **Seal the hook set per session.** A child, or a later unattended session started after a tamper, would seal the tampered state as its own baseline. The approval record is the one baseline that only a user or the supervised tools move.
- **Keep inheritance in the tools.** A composition mounting the bridge without the tools would silently drop it.
- **A new outcome for system refusals.** It would widen the public `ApprovalOutcome` union across every consumer; `unavailable` already means that no approval could be obtained.

## Consequences

- Opening a repository that ships a project hook file no longer runs it. A supervised session shows a notice naming `/hooks approve`; an unattended session in that workspace is blocked until a user approves the file once.
- Approval binds whole files, so one hand edit anywhere in an approved file unapproves every hook in it.
- A session running without confinement can rewrite the record along with the hooks; the gate holds under a confining sandbox.
- `@deepseek-ai/dsh-hooks-codex` has no approval layer and gates nothing.
- A supervised session can install a workspace or global hook without a separate confirmation; the human sees the tool call.
- The decisions in [the tool-hooks note](../feature/2026-11-17-tool-hooks.md) and [its three-scopes note](../feature/2026-11-18-hook-scopes-session-layer.md) are partly superseded: unrestricted file scopes, tool-side seeding, and the dialect-shaped stdin contract are replaced here.

## Testing

- Unit tests through the real bridge, the real bash executor, and real agents: unapproved workspace hooks are skipped in a supervised session and reported in the prompt context; they run after approval; an unsupervised session is blocked by the system while its hooks are unapproved, changed, or gone, and when a hook cannot finish; hooks at the repository root govern a session opened below it; `/hooks` reports and approves; each subagent is seeded once; every scope refuses an unsupervised session with the system rule. A mutation that disables the gate fails five of these tests.
- Through the real `standard` preset: nothing runs before approval, `/hooks approve` makes a project hook gate `hook_list`, an unsupervised session cannot add a hook and is blocked after the file changes, and `minimal` runs no hooks.
- The approval service resolves `unavailable` for unsupervised sessions and for the `never` policy, and the tool and escalation messages name the system.
