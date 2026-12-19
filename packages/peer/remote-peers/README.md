# @deepseek-ai/dsh-remote-peers

English | [中文](README.zh.md)

The remote-peer pairing service and the tool that manages its hosts. `RemotePeers` is the `Service` at `ctx.remotePeers`, its Service Definition is `RemotePeersProvider`, the [`peer` tool](../tool-peer/README.md) is its delegation Consumer, and `./tool` is the `tool-remote-host` function plugin agent presets mount to register the `remote_host` tool. The service composes in the web app beside the coordinator and is disabled in a VM execution world with the rest of the pairing surface.

## Pairing

`resolve(selector)` names a configured remote host by exact id or unique exact name, connects it through the coordinator when its session is not live, and pairs this home with the runtime that session reaches. Pairing needs no invitation: the coordinator session is the trust anchor, an SSH host-key pin and a runtime the coordinator deployed itself. The service bootstraps this home's peer Grant on the runtime through `remoteHosts.grant` — the `peer-<instanceId>` name and `harniverse.peer` capability the invitation flow would have produced — runs the challenge/hello exchange through the coordinator's forward, and records the runtime in `peer-targets.json` as a `remote-host` target named after the host. The hello declares the coordinator admission, which the accepting instance records as `pairedVia: 'coordinator'` on a first pairing.

Each resolution confirms the pairing again, so a runtime that forgot the peer or its Grant heals on the next call: a forgotten Grant is bootstrapped once more, and a runtime whose home was reset — its identity changed under the same SSH host — replaces the stale record. One Grant bootstrap serves one coordinator session; a reconnect bootstraps again. Concurrent resolutions of one host share one connect and one hello.

Before anything dials, the service reads the host's active pairing: one whose record holds a closed link refuses `resolve` and `connect` with `PEER_LINK_CLOSED` before any SSH dial, deployment, Grant bootstrap, or hello, because a closed link never reopens and only a new link both endpoints sign restores the pairing — never a side effect of a connect. The open link of a pinned pairing is resumed by the hello under its own id, and a governed home without one proposes a link once the pairing is pinned. A runtime whose identity changed keeps its behaviour: the stale record is dropped and nothing of its link is inherited. `disconnect` is no dial toward the runtime and stays allowed.

## Management surface

`list()` projects every remote-hosts record to a secret-free view carrying the connection state and the identity of the active pairing. `connect(selector)` resolves one host and reports the connected view. `disconnect(selector)` closes the coordinator session; the remote runtime exits once it is idle. `aliases()` lists the operator's OpenSSH client configuration. `adopt(alias, name?)` — only with `allowAdopt` — runs the coordinator's connectivity test with the alias's first identity file and saves a key-login host record pinning the host key that connection presented; an alias that relies on an agent alone is added through the Remote hosts view.

## Tool surface

`@deepseek-ai/dsh-remote-peers/tool` registers one tool (name configurable, default `remote_host`) plus a usage-policy prompt section restricting it to hosts the user asks about; it injects `remotePeers`, so it mounts only where the service does. `action` is a closed choice:

| Action | Subject | Effect |
| --- | --- | --- |
| `list` | none | Every configured remote host with its connection state, fixed diagnosis, and whether this instance is paired with its runtime. |
| `connect` | `host` | Brings the host's runtime up and pairs this instance with it; the first connection to a machine deploys the runtime. |
| `disconnect` | `host` | Closes this instance's session with the host; its runtime exits once it is idle. |
| `add` | `alias`, optional `name` | Adopts one alias of this machine's OpenSSH client configuration as a new host record, pinning the host key that connection presented. |

`host` is a remote-hosts record's configured name or exact id. The canonical value carries the affected hosts — every configured one for `list`, otherwise exactly one — with `id`, `name`, `platform`, `architecture`, `state`, an optional `error`, and the paired `instanceId`; the rendered text narrates the action. `connect` and `disconnect` without `host`, and `add` without `alias`, fail the call. The closed failures of the pairing service become recovery guidance — an unknown or ambiguous selector, a missing alias, an alias without an identity file, a composition without a coordinator, or a disabled adoption that tells the model to ask the user — while a coordinator failure passes through naming the host and the coordinator's reason, and so does a closed link as `PeerError` `PEER_LINK_CLOSED`.

## Coordinator and availability

The service declares no injection: the coordinator resolves per call, so the service is available from the first tick of a composition and a preset that mounts the tool never waits on it. A composition without a coordinator answers every call with `COORDINATOR_UNAVAILABLE`. The model-facing catalog belongs to an agent: the shipped compositions mount the tool through agent presets, and only a composition without presets sets `registerTool`, which registers the tool at host scope in the scope that holds the tool registry and the system prompt. Once a coordinator is reachable — at startup, and again after a coordinator reload — the service names every recorded companion Grant for it again through `remoteHosts.companions`, so a `revoke` in a later process forgets the Grants an earlier one bootstrapped.

## Configuration

`dshHome` overrides the home holding the identity, the signing key, and the target store; otherwise standard `DSH_HOME` resolution applies. `registerTool` (default false) registers the tool at host scope for a composition without agent presets; `toolName` names that tool and its `tool:<name>` prompt section (default `remote_host`). `allowAdopt` (default false) lets the tool adopt OpenSSH client aliases as remote hosts. `pairTimeoutMs` (default 30000) bounds each pairing call; it is a natural number between 1000 and 120000.

## Events

None; the service registers no events of its own.

## Verification

From the repository root:

```sh
node_modules/.bin/vitest run --config packages/peer/vitest.config.ts packages/peer/remote-peers
```

`tests/service.spec.ts` covers on-demand connect, the Grant bootstrap, the pairing retries, and adoption against a real Loader-composed accepting stack, and the closed-link refusal before any dial against a scripted coordinator. `tests/tool.spec.ts` covers the preset plugin's argument contracts, narration, failure recovery, cards, and disposal. `tests/composition.spec.ts` boots the service and the `peer` tool through the real Loader over the remote-hosts fixture: a `peer` call addressed by host name deploys and starts a real runtime, pairs, delegates, and reads the durable state back from both homes. The assembled request header is the `remote-host-tools` keyless scenario of the [acp-agent example](../../../examples/acp-agent/README.md), whose composition has no presets and sets `registerTool`.

## Model Experience

### Managing remote hosts

#### What the model sees

One `remote_host` tool with a closed `action` (`list`, `connect`, `disconnect`, `add`), an optional `host`, an optional `alias`, and an optional `name`; its schema is catalogued in the generated [tool catalog](../../../docs/tool-catalog.md). A usage-policy prompt section ships beside it, and each result is the narration of one action: the list of hosts with their states, or one sentence for a connect, a disconnect, or an adoption.

##### Verbatim text for this field

```markdown
Use the remote_host tool only when the user asks about, connects to, or names a remote host. Never adopt a host the user did not name, and never disconnect a host the user is still working on.
```

#### Token effect

Fixed: the tool schema and the policy section enter every request. Each call adds one tool row whose result names at most the configured hosts.

#### KV Cache effect

Append-only: the schema and the policy section sit in the stable request prefix, and each result appends after the call that produced it. Renaming the tool through Config changes the prefix at the next composition mount.

## Known Limitations and Deferred Work

- **A host disconnected while a turn is watched fails the outbox entry** — the settlement ledger dials an attached coordinator session and never connects one; connect the host again before the turn settles, or read its result after connecting.
- **Adoption needs an identity file** — the coordinator's connectivity test takes an explicit key file, so an alias that relies on an agent alone is added through the Remote hosts view.
- **The tool exists only where a preset mounts it over the service** — the web app carries this package and its presets mount the tool; a headless composition mounts neither the service nor the tool, and the model there sees no remote hosts.
