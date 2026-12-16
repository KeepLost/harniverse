# @deepseek-ai/dsh-tool-peer

English | [中文](README.zh.md)

The model-facing `peer` tool: run one prompt on another Harniverse instance — paired, or an SSH remote host this deployment configured — and return the settled reply, or continue an existing delegated session. It owns the model-facing schema, target resolution, budgeting, and result rendering; every protocol concern — request proofs, Grant transport, direct, SSH, or coordinator-session dialing — lives in [`@deepseek-ai/dsh-peer-client`](../peer-client/README.md), so the pairing channel hardens without touching what the model sees.

## Tool surface

Registers one tool (name configurable, default `peer`) plus a usage-policy prompt section restricting it to user-named paired instances and remote hosts. Arguments: `target` (display name, the configured name of a remote host, or exact instance id; an id wins over an ambiguous name), `prompt` (at most 32768 characters, matching the accepting host's bound), optional `session` (an existing delegated session id to continue), optional `timeoutMs` (settlement budget, default and maximum 120000, clamped into 1000–120000; the transport waits five seconds longer so a turn still running at the budget reports `running`), optional `attachFiles` (absolute paths of readable local files delivered with the prompt, at most four; a longer list fails the call), and optional `fetchFiles` (workspace-relative paths on the paired instance copied back after the turn).

A call resolves its target from `peer-targets.json` under the configured home. A recorded pairing carried by a remote-hosts coordinator session, and a selector that names no pairing but a configured remote host, go through [`@deepseek-ai/dsh-remote-peers`](../remote-peers/README.md): the host is connected on demand and the pairing confirmed before the call, so the model can address a configured host by name before any pairing exists. A miss names both catalogs. The call then signs a timestamp-windowed request proof and delivers the prompt through `peer/delegate` (fresh session) or `peer/followup` (continuation). The structured output carries `sessionId`, `state`, and the settled `reply`; the rendered text always names the session id so the model can continue the conversation. A turn still running past the budget returns `state: 'running'` with continuation guidance instead of blocking the turn. A settled turn whose end reason is not `completed`, and every closed peer reason (`SESSION_NOT_FOUND`, `TRANSPORT_FAILED`, …), become tool errors naming the reason. Oversized replies truncate at the configured ceiling (default 50000 characters) with a notice. `attachFiles` stages each readable local file through the chunked upload path and references it in the delivered message; the target's own attachment limits and its surface's `artifacts` grant apply. `fetchFiles` runs after the turn: each path is read back through the bounded download Remote, lands under this home's `peer-downloads/<target-instance-id>/`, and the rendered reply lists the local copies; a failed fetch becomes a tool error naming the peer reason.

## Configuration

None beyond the tool row: `toolName`, `dshHome`, `defaultTimeoutMs`, and `maxResultChars` are ordinary plugin `Config` entries validated by the Loader. Reachability of paired targets is the pairing boundary itself — the tool dials exactly the targets the home's owner paired — and of remote hosts the Remote hosts view the owner configured; the accepting instance's surface fields still gate what each peer may do there. The optional `remotePeers` service is read through `ctx.get`; a composition without it addresses recorded pairings only.

## Events

None; the tool registers no Session events of its own. Delegated turns live in the accepting instance's session corpus with `origin: 'peer'`.

## Verification

`tests/peer-tool.spec.ts` covers the target-resolution matrix (id precedence, ambiguous and unknown names, inactive records), budget clamping at both bounds, the running/settled/error renderings, truncation, schema-level argument validation, and fiber disposal. `tests/loader-composition.spec.ts` boots the plugin through the real Loader against a scripted pairing target and asserts the model-visible result text. Assembled behavior is pinned by the ACP snapshot scenarios through [the acp-agent example](../../../examples/acp-agent/README.md), whose composition includes this tool.

## Model Experience

### Delegating to a paired instance

#### What the model sees

One `peer` tool with `target`, `prompt`, optional `session`/`timeoutMs`, and optional `attachFiles`/`fetchFiles` array parameters; the result names the delegated `sessionId` and carries the peer instance's reply text verbatim (truncated past the ceiling). A remote host the user names is connected and paired before the first call to it, which can take minutes when the runtime must be deployed. A turn still running past the budget reports `running` with continuation guidance; when the deployment composes [`@deepseek-ai/dsh-peer-outbox`](../peer-outbox/README.md), the turn is also tracked there and its settled reply later arrives as one queued user message in the calling session, so the model can keep working and address it when it lands.

#### Token effect

The tool description and parameters are part of the tool catalog on the initiating side; each call's prompt and reply enter the local log once, as one tool call. The prompt itself is delivered to — and accounted in — the delegated session on the accepting instance, not duplicated into any local session.

#### KV Cache effect

A `peer` call never extends or evokes a local cache prefix on the accepting instance: the delegated session carries its own prefix there. On the initiating side the tool call is an ordinary tool row in the local conversation.

## Known Limitations and Deferred Work

- Without the outbox service in the composition, settlement stays synchronous within the budget and a running turn returns manual re-check guidance; the ledger never queues prompts, and a target unreachable during settlement fails the watch after one immediate re-probe.
- An aborted parent step does not cancel an in-flight peer call; the per-call transport timeout bounds the wait, and live-channel cancellation is deferred with the sessioned channel.
- **A recorded remote-host pairing needs the web app's coordinator** — the transport dials an attached coordinator session and never connects one, so the headless CLI and `dsh peer run` fail such a target with `TRANSPORT_FAILED`; connect the host through the web app first.
