# Agent Note: ACP approvals as the agent offers them, recorded agent behavior, and recoveries a transcript can see

Status: implemented

English | [中文](2026-12-04-acp-approvals-as-offered-and-recorded-agent-behavior.zh.md)

## Problem

[ACP mode](../architecture/2026-11-27-acp-client-core-and-acp-mode.md) put an external agent's permission request through the harness's own one-shot approval and answered with the agent's first allowing option, so the person never saw the options the agent offered and could not pick "always allow" — and a one-time approval would have granted "always" had the agent listed it first. The client's profile seam existed but nothing was recorded in it. A recorded external session that the agent refused to resume for a reason of its own failed every later turn of that transcript. A failed start or a lost connection said only that the connection closed. The diff an agent sent with a tool result was dropped, a report it sent after its turn ended vanished, and an agent's own failure notice ended the turn as a completed answer. No real adapter could be run where the work was done, so [the last batch](2026-11-28-acp-content-passage-and-several-agents.md) knew image, accounting, and tool behavior only from the protocol schema.

## Decision

**A permission request is put to the person as the agent offered it.** [`dsh-user-approval`](../../../../packages/interaction/user-approval/README.md) grows `choose(req, choices)`: the requester's options travel on the request to every answerer and on `approval/asked`; a decision on one of them settles as `{ outcome: 'allowed-once', choice }` and `approval/decided` records the pick. The harness still grants the one requested action alone — what the choice means later is the requester's to keep. The [API proxy](../../../../packages/host/apiproxy/README.md) carries `choices` on the `approval/requested` frame and a picked `choice` on the answer, refusing one the frame did not offer, and [the approval panel](../../../../packages/client/ui-conversation/README.md) renders the options in their order and words in place of its two buttons. [`dsh-agent-acp`](../../../../packages/acp/agent-acp/README.md) maps both ways; an answerer that shows no options — a chat bridge's buttons — grants the agent's `allow_once` option and never one it would remember.

**A profile carries what was recorded of a real agent.** [`AcpAgentProfile`](../../../../packages/acp/acp-client/README.md) gains hooks with one consumer each: a permission request that is really a question, a reply that is the agent's own failure notice, a chunk that is its retry notice, a withheld command, and a value it cannot serve. The first profile is Google Antigravity's, from the wire behavior another ACP client recorded against it: it asks without forms through permission requests, so such a request is never auto-approved; its failure and quota notices end the turn as errors; its retry notices stay out of the reply; its `logout` is withheld; its internal model placeholders are refused.

**A transcript is not left failing the same way.** Any refusal of a recorded resume other than a broken connection or an uncompleted sign-in opens a fresh external session with a notice that says why. A failed start and a lost connection carry the agent's last diagnostics after a moment's wait for the line that explains them. A tool call the agent finishes after its turn ended, and a notice it publishes then, reach the person in a turn of their own. The retries a profile read are said once.

**A diff is kept and drawn.** The driver records what the agent said of a finished call on the result's `meta`, and declares in its scope the presenters of calls no registered tool made through the registry's new `presentWith`; a UI bridge reads them with `presenterFor` where it read a definition's. An agent-reported diff draws as the diff card; the log keeps only the agent's report, never a view.

**Recorded wire traffic is the evidence.** Ten captures of real agents that the Orca desktop client recorded and published under MIT are vendored as test fixtures, and a replay harness drives them through the real binding: every answer this client gives is held against the one the recording client gave, and an agent's extension method is refused without ending the turn.

## Alternatives considered

**Route permission requests through the questions seam.** It already offers choices and needs no seam change, but it loses the approval audit pair and the session's approval policy, and the person is answering a permission, not a survey.

**Widen `request()`'s outcome with an object.** Every consumer that switches on the closed outcome vocabulary would change for one caller. A sibling entry point keeps `request()` as it was and adds the pick only where options were offered.

**Let the panel grant a remembered option itself.** The seam documents that only one-shot grants exist; a relayed pick is recorded and not enforced, and saying so is smaller and truer than a grant store.

**Put the render intent on the tool event.** The web layer is pure presentation and a view is computed per delivery, never persisted. The report is persisted in `meta`, as the write and edit tools already do, and the presenter stays code.

**Register a presenter per tool name.** An external agent's names are not known when the composition is written; a scope declares one presenter for every call no registered tool made under it, and it draws only what the driver recorded.

**Port the other client's whole dialect table.** Some sixty hooks serve its product; each hook here has one recorded consumer, and the next agent that shows a deviation adds the next hook.

**Wait for a real adapter run.** The accounts the agents need were not available; recorded traffic of the same agents is the next best evidence, and the on-demand run stays the way to cover what no capture holds.

## Consequences

An external agent's approval shows what the agent asked, the pick goes back as made, and the audit says which option was chosen; an `allow_always` the person picks is the agent's own memory, which the harness records and does not revoke. Antigravity sessions no longer auto-answer a question, end a failed turn as failed, or offer a logout of the shared account. A refused resume costs one notice instead of a dead transcript. The person reads why an agent died, sees a late tool report, and reads a diff the agent sent.

`approval/asked.choices` and `approval/decided.choice` are additive fields under the additive-only policy: `SESSION_FORMAT_VERSION` stays `0`, and the persistence catalog and the session-contract digest were regenerated for them. An answerer that predates choices keeps working: its bare grant maps to the agent's one-time option. Prose an agent streams after its turn ended is still dropped, a running external call shows only its name and input, and only one agent has a profile.

## Required verification

The seam covers a picked choice, a pick the request did not offer, a rogue return, a bare grant, and the `never` policy, with the audit pair asserted. The proxy covers the frame's `choices`, a malformed answer, a picked answer, and a bare grant. The panel covers the options in their order and words, the three kinds of answer, Enter on the one-time option, and the unchanged two buttons. The client core covers each profile hook, the diagnostics tail on a failed start and a lost connection, and the late-update hook, and replays the recorded captures: OpenCode's permitted and refused calls, its provider error, the write it asks the client for and the diff it reports, Grok's extension methods, oh-my-pi's titles and commands, and Antigravity's handshake, options, retries, and usage. The driver covers the choices as offered, the bare grant, the refused resume and the broken one, the diff on the result, the late reports, and the retry notice through a real child process. The registry and the proxy cover a call no registered tool made, drawn through the presenter of its scope.
