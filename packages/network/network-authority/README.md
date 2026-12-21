# @deepseek-ai/dsh-network-authority

English | [中文](README.zh.md)

The instance network authority as a Cordis service (`ctx.networkAuthority`): the durable root committer behind the capability-gated `network` Remote, each node's projection of the root's records, the ledger an executor settles permits in, and the control channel a node reaches its root on. One service keeps both roles: a root signs and admits, a node projects and asks. The records and transitions come from [dsh-network-governance](../network-governance/README.md); type declarations live in [the network subsystem](../../../docs/subsystems/network.md).

## Commits

A command exists once its record is durable. `apply` evaluates one signed envelope with the pure reducer, signs the resulting decision with the home's P-256 key under `harniverse-network-decision/1:`, writes it to the `decisions` table of the `network_authority` storage domain, and only then publishes `network/decision` and answers with the receipt. One queue orders every write; a replay returns the original receipt, the same operation id with other content is `OP_ID_CONFLICT`, and an older revision is `STALE_REVISION`. When a write's outcome is unknown the authority stops, reopens the medium, and lets the records decide: the caller gets the committed receipt, `STATE_CORRUPT`, or `AUTHORITY_UNAVAILABLE` with `retry: 'reconnect'`.

On open, the history is folded back from the records alone. A gap, a misnumbered record, a signature that is not the root's, or a revision below the host's watermark leaves the valid prefix readable and nothing writable: `status` reports `read-only` with the reason, `apply`, `ack`, `authorize`, and `lease` refuse, and a damaged medium is never treated as an empty network.

`command(operation, initiation?)` builds one signed command as this home, as a root or as a node: a fresh operation id, the held revision, this instance as the actor, its network as the audience, and a signature of the home's identity key. It submits through `rootPort()`, and a `STALE_REVISION` is answered once: the home syncs and submits a fresh command. Without an explicit `initiation` the value is derived inside the authority at signing and never read from the wire: while an agent run is active it is `{ entry: 'session', session: { id, seq } }` with the session log's position, otherwise `{ entry: 'caller' }`. `rootPort()` is the port an enrollment submits to: the root's own committer at a root, the control link on a node; `committed(opId)` answers the record committed under an operation id, and a transport failure of the link rejects.

## The entry log

Every command the authority signs for a local entry outside any agent run (`initiation.entry === 'caller'`) is recorded before it is signed: one `EntryRecord` in the `entries` table of the `network_authority` domain, holding the time, the network, the principal and its authentication method, the operation id the command will carry, and an `EntryRequest` — the operation's type and every member of it whose name ends in `Id`, with `parent` and `child`; never a key, a proof, a reason, or a snapshot. The principal is `initiation.caller` where the entry boundary named one, as the `dsh network` bundle does with the kernel account and `home-lease`; a caller that named none is recorded as this home's own identity under `identity-key`. `mergeSubtree` records its `subtree.join` the same way before the merge signs anything. `recordEntry(operation, initiation, opId)` is that record for a sequence that signs outside `command`, as a birth through `enrollBirth` does: the same `EntryRecord` under the operation id and initiation it is handed, the same refusal when the record cannot land, and nothing for a `session` entry. A command from an agent run (`entry === 'session'`) needs no record and is never refused on the log's account.

An append that cannot land, because the medium is full or damaged, refuses the command with `ENTRY_LOG_UNAVAILABLE` (`retry: 'never'`) and nothing is signed for it: no unrecorded local operation is left behind. The window of failed appends stays in memory for the live process; the first append that lands again writes a gap marker naming the window ahead of itself. Every append consumes its position whether or not it landed, and the marker names the last position that landed before the window opened, so the failed appends behind it are never reported as records the medium lost.

`entries(from, to)` reads one period of the log, both ends included and defaulting to the beginning of the log and the current time, and answers an `EntryLogPage`: the `entries` that landed inside the period, earliest first, and every `EntryGap` that overlaps it. A gap names its period, its cause, and a short detail: `append-failed` for a window of failed appends (still open, and reaching to the time of the read, until its marker lands), `damaged` for positions the medium lost or holds unreadably, and `unreadable` when the log itself could not be read at all, which covers the whole period. An empty page means only that nothing happened in the period: a damaged record is loaded as the medium holds it and reported, never passed as an entry and never allowed to refuse the rest of the authority, and a closed medium is reported rather than answered as history. The log records this home's entries, not the network's, so `release` and a rebinding to another network leave it in place.

## Remote

| Method | Capability | Effect |
|---|---|---|
| `network/apply` | `harniverse.network` | Submits one envelope; answers the receipt or the typed refusal. |
| `network/operation` | `harniverse.network` | The signed record and receipt committed under the viewer's operation id, or that nothing did. |
| `network/topology` | `harniverse.network` | The tree as the viewer may read it, at a committed revision. |
| `network/changes` | `harniverse.network` | One page of signed decisions and the cursor to advance to. |
| `network/ack` | `harniverse.network` | Records the viewer's highest read revision; durable and monotone. |
| `network/authorize` | `harniverse.network` | A permit, or a lease when `lease` is true, for the signing node; the same judgment and ledger writes as the local calls. |
| `network/create`, `network/status` | `harniverse.administer` | The owner registers this home as a root, or reads the authority's state. |
| `network/overview` | `harniverse.administer` | The tree with each node's last confirmation, every rule, the host's revision memory, the entry log gaps, and the operational facts of the queue and transfer services mounted. |
| `network/relation` | `harniverse.administer` | The owner submits one relation operation as this home; the receipt or the typed refusal in band. |
| `network/audit` | `harniverse.administer` | One queue's audit body, under the `queue.audit` rule this instance holds. |

Every read is bound to a registered live node through a `NetworkReadProof` over the exact method and parameters. The root reads the whole graph; a node reads its ancestor path, its own subtree, the rules those nodes hold, and the decisions that touch them, and the cursor still advances past what was hidden. `network/authorize` takes `{ proof, input, executorId?, lease? }`: the proof must cover `network/authorize` and exactly those members as the request carries them, and its viewer must be `input.actorId`, because a node asks only for itself; the root then rebuilds `input` field by field and judges it exactly as `authorize` and `lease` do, so a node can name another node as the executor and receives the same `DENIED`, `APPROVAL_REQUIRED`, or `INVALID_COMMAND` as a local caller.

## The management plane

`overview()` is what the owner's management plane shows: the status beside every node as a `NetworkNodeRow` — its relation `root`, `attached`, `withdrawn` (the edge stands, its admission closed), or `ended`, the edge and the open admission it holds, the decisions addressed to it after the last one it acknowledged, and that acknowledgement's revision and time — then the business addresses, the queue registrations, the peer links, every rule, every entry log gap, the host's revision memory against the committed revision (`host.applied`; absent where no host admission provider is bound), and, where the composition mounts them, `QueueOverview` from `ctx.get('networkQueue')` and `TransferOverview` from `ctx.get('networkTransfer')`. A read of the tree answers no audit body.

`relation(input)` submits one operation as this home for the owner: `admission.withdraw`, `admission.readmit`, `edge.detach`, `node.destroy`, `endpoint.register`, `endpoint.release`, `rule.delegate`, or `rule.revoke`. The request names the operation and only the fields it reads; a field an operation needs and the request lacks is refused as `INVALID_COMMAND` before anything is signed. The command is recorded in the entry log before it is signed under the principal `remote:network/relation` and the authentication `grant:harniverse.administer`, because the Remote boundary names no finer principal; who may commit the operation, and over what, the root then judges as it judges any command. `admission.changeMode` stays with the model tool.

`audit(input)` reads one queue's audit body through the queue service: it takes a `queue.audit` permit for this instance, so an instance that holds no such rule is refused and the capability that reaches the Remote is no audit right by itself; the broker records the read beside the page. Where no queue service is mounted the read is refused with `DENIED`.

## The control channel

A node reaches its root over HTTP with one control Grant of capability `harniverse.network`. `bindNode` gives a home its control channel when the binding names a `controlOrigin`: the node enrolls at once unless a `grantId` was handed directly, and from then on it pulls its root's decisions. A binding may also carry `admission`, the root-signed `admission.opened` decision that admitted this node, which is the credential it enrolls with; the authority refuses a binding whose admission decision is not this root's signature over this node's own admission. A managed start receives all three from its host slot.

Enrollment is the public route `POST /network/control-enroll` on the root's web server, registered as an effect of the authority wherever a web server is mounted. The body is `{ decision, proof }`: the node presents the decision that admitted it and proves possession of the key that decision pinned over `dsh-network-enroll/1:<networkId>:<instanceId>:<timestamp>:<nonce>`. The root answers `200 { grantId }` after minting the node's Grant through the authentication service, revoking the earlier Grants of the name `network-node-<instanceId>` so one live control Grant exists per node, and `200 {}` in `bypass` mode, where the node dials without a Grant. Every refusal is `403` with a short plain-text reason: a decision that is not this root's own signature over an admission of the node, a node that is not live on an open path, a proof outside the request-proof skew or carrying a nonce seen before, a body that is not one bounded JSON document, or a request the trust fence refuses. The fence is the deployment's own Host fence, read through its connection service; a request carrying a browser marker is refused outright, and no key, token, or decision reaches a log. The control Grant carries only `harniverse.network` and no lifetime bound, as a paired peer's Grant does: an autonomous node must survive reboots and idle periods without an owner at hand, and the owner revokes the Grant to cut the channel.

Business links reach the other instances of the network. `ctx.networkLinks.link(instanceId)` dials the root on its control origin and any other node on the address it registered, enrolling over `POST /network/network-enroll` with a proof of this home's key; the link stays open for the process and is built again only when it fails or the instance's address moves. The enrollment route admits any registered node of the network that is live on an open path, siblings included: endpoints then exchange directly, and each business Remote judges the permit its caller carries. A registered address is a routing clue every node reads, while a queue registration stays inside its broker's domain.

Every call of the channel is one Connection RPC envelope, `{ type: 'client-request', rpcId, method, payload: { args: { input } } }`, over `GrantAccess` signed with the home's identity key; the node's key is read from `peers/identity.pem` and never minted. Each read carries a `NetworkReadProof` over the Remote method and its exact parameters. A typed refusal of the root keeps its reason; any other failure, a root that cannot be reached or one that answers off its contract, is `AUTHORITY_UNAVAILABLE` with `retry: 'reconnect'`.

`sync()` pulls the root's decisions: it pages `network/changes` from the held revision, projects every record, acknowledges the cursor, publishes one `network/decision` per projected record, and reports the revision it holds to the host watermark; a root only reports the revision it holds. A failed pull leaves the projection untouched. A node pulls on a timer whose interval is `syncIntervalMs`, and the timer is an effect of the service. On a node `authorize` and `lease` ask the root over the channel and never throw for a root they cannot reach: they answer `AUTHORITY_UNAVAILABLE` with `retry: 'reconnect'`. A lease the root issues is stored in the node's own `leases` table with its original deadline, and `heldLease(expected, now)` finds the newest unexpired one that matches the executor, the holder, the action, and the resource digest, for a gate to fall back on while the root is unreachable; whether the lease still holds is judged where it is consumed.

## Permits, leases, and nodes

`authorize(input, options)` asks the root for a permit: the fixed order deny, individual, delegated, none decides, a permit binds the actor, the executor, the action, the resource digest, and the open admissions of both paths, and it expires within five seconds. `lease(input, options)` issues an offline lease only for a configured `offlineLeaseMaxMs` and only for a business action. `consume(token, request, run)` runs one operation at the token's executor: a permit runs exactly once and every repeat answers with the recorded result, a failed operation is replayed as `OUTCOME_UNKNOWN`, and a lease is honored only under a trusted clock, before its deadline, and while no newer decision has arrived. A node binds with `bindNode` and projects root-signed records through `ingest`, which refuses any record that is not this network's next one.

## Config

| Key | Default | Meaning |
|---|---|---|
| `dshHome` | — | Harness home holding the root's `peers/identity.pem`. |
| `offlineLeaseMaxMs` | `0` | Longest lease the root issues; `0` issues none. |
| `hostAccountId` | — | Kernel account of the root when no host admission binding supplies it. |
| `controlOrigin` | — | Bare `http:` or `https:` origin nodes reach this root's governance API on; a malformed value fails the mount. |
| `syncIntervalMs` | `15000` | How often a node pulls its root's decisions; `0` pulls only when asked. |

`status` reports the serving mode, the network and root when registered, the revision, every acknowledgement, the configured `offlineLeaseMaxMs`, the pinned `rootKey` of the network's root, and the `controlOrigin`: a root's configured origin, or the origin a node reaches its root on.

## Verification

From the repository root:

```sh
node_modules/.bin/vitest run packages/network/network-authority
```

## Model Experience

None, as this service registers no tools, prompts, or Session events; the model-facing network tools are [preset plugins of their own](../tool-network/README.md).

#### KV Cache effect

None; the package assembles no model input.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — a node projects only while every committed decision is visible to it: `network/changes` hides a decision outside the node's read domain but advances the cursor, and the projection requires the next revision, so after such a decision `sync` refuses with `INVALID_PROOF` and the projection stays where it was until the tree is rebuilt from a snapshot.
- **Consumer-visible gap** — the admission decision a node enrols with is kept in memory only; a restart that follows a refused enrollment enrols again only when the host slot hands the decision back, and in `bypass` mode the node enrols once per process because a record stores only Grants.
- **Consumer-visible gap** — a control Grant the owner revoked is not replaced: the node answers `AUTHORITY_UNAVAILABLE` until it is bound again, and a lease obtained over the channel is stored by the asking node only.
- **Consumer-visible gap** — a window of failed entry appends lives in memory alone: a process that ends before the medium takes records again leaves no marker of it, and only the damage a restart can see is reported.
- **Consumer-visible gap** — the entry log is read locally through `entries` alone; no Remote carries it to an ancestor with audit rights yet.
- **Consumer-visible gap** — a rule issued from the management plane always names the basis `root`, so on a home that is a node the root refuses the issuance; a node issues rules from an agent run under a rule it holds.
- **Consumer-visible gap** — `network/overview` counts the decisions a node has not confirmed but learns nothing of why: an unreachable node and one that merely has not pulled yet look the same until it acknowledges.
- **Maintainer constraint** — the root holds one exclusive running lease per home; two processes must never commit the same network.
