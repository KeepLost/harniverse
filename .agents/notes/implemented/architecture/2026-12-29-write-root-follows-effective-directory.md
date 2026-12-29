# Agent Note: The sandbox write root follows the session's effective directory

Status: implemented

English | [中文](2026-12-29-write-root-follows-effective-directory.zh.md)

## Problem

Two decisions fixed a session's `workspace-write` root to its header cwd. The [working-directory service](2026-10-27-session-working-directory.md) kept persistence layout, workspace attachment, and the sandbox policy root on the header so a directory change never widened the writable surface, and the [removal of the model-facing directory tool](2026-11-23-remove-working-directory-tool.md) restated the header as the immutable sandbox root. The effective directory therefore told the model one thing (`working-directory:current`) while enforcement followed another, and nothing could move a session's writable boundary short of a new session. Sessions created without a directory also landed in the Host process's launch directory, which for a desktop launch is wherever the launcher started.

## Decision

**One workspace per session, and it is the effective directory.** `SandboxPolicyService.resolve()` derives the `workspace-write` root from the session's effective working directory — its last logged `working-directory/change`, else its header cwd — read through `WorkingDirectoryService.directoryOf()` at each resolution. A committed change moves the writable boundary for the next resolution; operations and processes that already resolved keep their policy. Without the service composed, the header cwd alone rules, as before.

**The header stays the identity.** Persistence layout, workspace attachment, and the `{{cwd}}` persona variable keep deriving from `SessionHeader.cwd`; only the policy root moved.

**A session without a directory takes the OS user home.** `session.create` with neither a workspace nor a cwd uses `os.homedir()`, root included, and `host.describe` reports the same value so the Web client's default project matches where such a session lands. The deployment defaults — `working-directory.defaultDirectory` and `sandbox-policy.workspaceRoot` — still serve cwd-less legacy sessions and agentless calls.

**Which control switches a normal session's directory stays open.** The model keeps no `working_directory` tool and `set()` keeps no production caller; this note fixes where the boundary follows, not who moves it.

## Alternatives considered

**Keep the header as the sandbox root.** The model reads one directory and writes land in another the moment a change is recorded. Rejected.

**Rewrite the header cwd on change.** Storage keys, workspace membership, and persistence layout key on the header, as the working-directory decision records. Rejected again.

**A second writable root beside the header root.** It splits one policy home into two roots that every enforcing backend must reconcile. Rejected.

**Default new sessions to the process cwd or a configured directory.** The process cwd is launcher-dependent — a desktop app starts in its bundle or `/` — and a configuration knob has no requesting consumer. Rejected.

## Consequences

A recorded `working-directory/change` now moves the writable surface, so whoever calls `set()` holds that authority; the call remains without a production caller. Subagent admission derives the parent's workspace from the same resolved policy, so the delegation rule and enforcement read one number. The Web e2e scaffold pins `HOME` and `USERPROFILE` to its temp workspace, so the blank session lands there and no scenario touches the developer's real home.

## Testing

`packages/sandbox/sandbox-policy/tests/policy.spec.ts` proves the root follows a logged change while the header keeps the original project, and that a cwd-less session still falls to the configured root. `packages/session/working-directory/tests/working-directory.spec.ts` proves `directoryOf()` names only the logged directory and never the deployment default. `packages/host/apiproxy/tests` cover the gateway; `apps/web/tests/scaffold.ts` owns the pinned home.
