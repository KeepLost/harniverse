# `@deepseek-ai/dsh-network-app`

English | [中文](README.zh.md)

The network maintenance bundle. `dsh network` boots this profile under the home's exclusive lease: it mounts no web server, authentication provider, or agent and listens on no port, and it composes the home's [network authority](../../network/network-authority/README.md) over the same `storages` records the web composition serves. Web must therefore not be running on that home; a second owner is refused before the profile is written.

`network-startup` parses the remaining arguments and publishes `networkStartup`. Every operation mounts the same rows: the storage rows, `network-authority`, and `network-runner`, which performs the operation, prints exactly one JSON document on stdout, and requests a bounded exit through `ctx.appExit`. A bare `dsh network` reports the status. Every command the runner asks the authority to sign is a local entry outside any agent run: the authority records it in the home's [entry log](../../network/network-authority/README.md#the-entry-log) before signing, under the kernel account this process runs as and the `home-lease` the profile holds, and refuses it with `ENTRY_LOG_UNAVAILABLE` when the log cannot hold the record.

| Command | Document on stdout |
|---|---|
| `status` (the default) | What the authority's `status` answers: `mode` (`none`, `normal`, or `read-only`), `revision`, `offlineLeaseMaxMs`, and `acks`, and once a network is registered its `networkId`, `rootId`, `rootKey`, and `controlOrigin`, with `successor` while it is frozen for or handed over to another network. A home bound to no network prints `mode: "none"`. |
| `create [--control-origin <url>] [--host <account>=<key>]...` | The status after `create` registers this home as the root of a new network. Each `--host` names a host admission service whose reservations the root honors, by kernel account and P-256 public key; `--control-origin` is the bare `http:` or `https:` origin nodes reach this root's governance API on, normalized the way the authority's own `controlOrigin` takes it. An already-registered home prints its status and changes nothing. |
| `topology` | `{ networkId, rootId, asOfRevision, nodes, endpoints, registrations }` cut at the revision this home holds: each node with its `nodeId`, the `parentId` of its attached edge (`null` for the root and for a node whose edge ended), its `life`, its `hostAccountId`, and its `admission`: `attached` under an open admission, `withdrawn` when the edge stands but its admission closed, else `none`. |
| `hand-over <networkId> <rootId> <rootKey> [--ttl-ms <n>]` | The handover the joining parent builds its merge from: the frozen `networkId`, `rootId`, and `rootKey`, the tree `digest` and `snapshot`, the `opId` the target commits or seals the merge under, the `expiresAt` of the consent (ten minutes, or `--ttl-ms`), and the root's signed `consent`. From the freeze on nothing commits in this network but the merge's end. |
| `resolve` | `{ "kind": ... }`: how the frozen root stands after its settlement: `idle` when this home is not a frozen root, `moved` when it moved to the taking network, `restored` with the `record` that unfroze it, or `waiting` with the `reason` while its host admission service holds neither a confirmed slot nor a sealed termination. |
| `follow` | `{ moved, status }`: whether applying what this home's projection says about itself moved it (leave, promotion, or following its host slot), with the status that stands afterwards. |
| `entries [--from <time>] [--to <time>]` | The home's entry log over one period, both ends included: `{ from, to, entries, gaps }`. Each entry carries its `seq`, `at`, `networkId`, `principal`, `auth`, `opId`, and `request` (the operation `type` and its ids); each gap names the `from` and `to` it accounts for, its `cause` (`append-failed`, `damaged`, or `unreadable`), and a `detail`. `<time>` is an ISO 8601 time or Unix milliseconds; `--from` defaults to the beginning of the log and `--to` to the current time. An empty `entries` with no `gaps` means only that nothing happened in the period. |
| `endpoint register <endpointId> [--instance <nodeId>]` | The receipt of the `endpoint.register` decision: `opId`, `revision`, and `affectedIds`. The endpoint is the origin this home serves business routes on, or `instance:<uuid>` for a runtime outside the network; `--instance` names the registered node that serves an origin and defaults to this home. |
| `endpoint release <endpointId> --reason <text>` | The receipt of the `endpoint.release` decision; the endpoint keeps its record and carries no traffic. |

It exits `0` with the document. It exits `2` when the authority refused, printing `{ "reason": ..., "detail": ... }` on stderr: a `hand-over` from a home that is not a root or on a network already frozen, a `create` whose kernel account nothing names or whose host key is not an EC public key, an endpoint the root refuses. It exits `1` for a usage failure, for `topology` on a home bound to no network (`dsh network: this home is bound to no network`), and for any other failure, each as one `dsh network: <message>` line on stderr. Nothing else reaches stdout.

The authority takes its home from `$DSH_HOME`. `--control-origin` configures the authority of that invocation alone; the origin a root keeps between invocations is the one its profile patch configures. The kernel account a root runs under comes from the host binding of a start the host admission service admitted, or from `hostAccountId` on the authority row: to set it, edit the profile patch (`$DSH_HOME/profiles/network/patch.yml`), which replaces a row's whole config:

```yaml
- id: network-authority
  config:
    dshHome: !!js process.env.DSH_HOME
    hostAccountId: uid:1000
    controlOrigin: !!js ctx.networkStartup.controlOrigin
```

A start admitted as `managed` has the launcher configure the authority row in place with the resolved home alone and layer the restricted host admission client beside it; `resolve` and `follow` read the host slot through that client, so on an unmanaged start a frozen root waits and nothing follows.

Its manifest declares no `dsh.bundle.homeOwnership`, so the profile takes the exclusive home lease ([profile ownership](../../boot/app-boot/README.md#profiles)).

## Model Experience

None, as this bundle only prints what the home's network authority answers and never creates an Agent or contributes model context itself.

#### KV Cache effect

None; the bundle performs no model request.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — `--control-origin` reaches the authority row of unmanaged starts alone: the launcher configures that row in place for a `managed` start, so a governed home names its control origin through its host slot or the profile patch.
- **Consumer-visible gap** — the authority settles itself once when it mounts, so `resolve` and `follow` may report `idle` or `moved: false` for a move that settlement already performed; the `status` printed beside `moved` names where the home stands.
