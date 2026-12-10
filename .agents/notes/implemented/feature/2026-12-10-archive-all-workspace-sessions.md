# Agent Note: Archive every Session of one Workspace in one action

Status: implemented

English | [中文](2026-12-10-archive-all-workspace-sessions.zh.md)

## Problem

Tidying a finished Workspace meant either repeating the row-menu archive for each Session or opening the sidebar batch-archive picker and selecting that Workspace's members by hand. The picker works across the live account rather than per Workspace, and a Workspace whose Sessions were all archived already still offered the same route.

Upstream `deepseek-harness` closed the gap with a Workspace-scoped one-write archive (`81f3269159`, named `archiveAllSessions` by `e4600a14ff`; this tree pins `da0d984253`). Its follow-up `941b9add0b` moved the per-Session cleanup behind a `workspace/session-archived` event this tree does not carry.

## Decision

- **Registry.** `ctx.workspaceRegistry.archiveAllSessions(workspaceId)` archives every unarchived Session the Workspace accounts in one durable write that also drops those Sessions' pins. Archived members, the Workspace, and every accounting slot stay as they are, so each Session can be unarchived individually back to its position. The `workspace/session-activity` waterfall is asked once per candidate; any active member rejects the whole call with `WorkspaceActiveSessionsError` (the Workspace, every active member with its activity) before anything is written. The call answers the newly archived ids in Workspace order (empty when none remained) or `undefined` for an unknown Workspace.
- **Wire.** `workspace.archiveAllSessions({ workspaceId })` (capability `harniverse.operate`, effect `mutate`) answers `{ archivedSessionIds, newlyArchivedSessionIds }`. The refusal is the typed error code `workspace/sessions-active` carrying `{ workspaceId, sessions: [{ sessionId, activity }] }`; an unknown Workspace answers `workspace-not-found`, and a storage failure answers `internal` without archiving anything.
- **Host lifecycle.** After the one write, the idle Agents of the archived Sessions close through the archived-Agent sweep that `workspace.list` already runs, so the rows go cold together. A Session that starts running between the activity check and that sweep stays archived and attached until the sweep closes it at idle — the state the stop-and-archive path already produces.
- **Client runtime.** `WorkspaceRuntime.archiveAllSessions(workspaceId)` installs the returned archive set and drops the archived members' pins from the unary echo; the projection sweep clears a current Session that was archived, exactly as for one Session. A refusal throws `WorkspaceSessionsActiveError` naming every active member.
- **Menu.** The Workspace row menu carries **Archive all sessions** between Rename and the destructive Delete. The item disables once every member the Workspace accounts is archived. Success needs no notice because the rows leave on the archive-set echo; a refusal surfaces as the browser's inline alert with the count of active members, and any other rejection shows its message. The action never stops work: stopping stays the row menu's per-Session confirmation.

## Alternatives considered

**Call the existing `workspace.archiveSession` once per member from the menu.** N writes leave a window between them: a Session that starts running mid-loop leaves the Workspace half archived, and the client would report a partial outcome the Host never chose.

**Roll a member back when its Agent cannot close.** The single-Session path rolls its marker back in that case, but one Workspace write covers many Sessions, and a partial rollback would need lineage decisions — a rolled-back parent whose descendants stay archived blocks its own continuation. The archived-Agent watcher already owns attached archived Sessions.

**Reuse the picker's per-Session active report.** The picker names Session titles because it acts on the live account. For a Workspace-wide call the Host's answer is the set of active Sessions, and the running rows stay visible in place, so the alert reports how many members are active.

**A toast with the success count (upstream's shape).** This tree's browser reports archive outcomes through rows leaving and one inline alert; it carries no sidebar toast system, and adding one for a single action is a new surface.

## Consequences

- One Host write replaces N round trips for a Workspace, and the refusal is all-or-nothing: a single running Session keeps every member visible, so the user never finds a Workspace half archived.
- The trade-off is the race above: a Session that starts running after the check is archived while it runs, and its turn is held by the archive gate until the Session is unarchived from the archive viewer.
- Verification: three registry cases (one write with pins dropped and accounting kept, a refusal naming every active member without a write, an unknown Workspace); the Host contract over the real composition in `packages/host/apiproxy/tests/api-proxy-workspace.spec.ts` (one write, one frame, pins dropped, idle Agents closed, the refusal, an unknown Workspace, a storage failure); the runtime echo, pin drop, cleared selection, and typed refusal in `packages/client/runtime/tests/workspaces-service.client.spec.ts`; the `TestWorkspaces` mirror; the row-menu order, the disabled row, the counted alert, and the verbatim rejection in the `ui-workspace` component specs; and the web e2e scenario in `apps/web/tests/workspace-management.e2e.ts` (row menu to RPC to durable set to disabled item) with zero model calls.
- `workspace.archiveAllSessions` is listed in `docs/api-catalog.json` and the Cordis runtime catalog; `workspace/sessions-active` joins the closed error-code vocabulary.
- Relationship: the row-menu archive with its stop-and-archive confirmation and the archive viewer stay as the [session archive lifecycle](../architecture/2026-08-24-session-archive-lifecycle.md) records them, and the sidebar picker keeps its cross-Workspace select-all ([sidebar batch-archive picker](2026-11-01-sidebar-batch-archive-picker.md)). The `gen-cordis-inspect-catalog` client copy of the runtime catalog is stale by an existing generator defect and was left alone.
