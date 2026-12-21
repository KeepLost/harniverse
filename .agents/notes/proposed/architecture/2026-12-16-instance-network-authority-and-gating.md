# Agent Note: Instance network authority, host admission, and gating

Status: proposed

English | [中文](2026-12-16-instance-network-authority-and-gating.zh.md)

## Problem

Configured machines can each run a Harniverse instance, yet the instances cannot act as one agent network. [Instance pairing](../../implemented/feature/2026-11-18-peer-instance-pairing.md) connects two homes and [remote hosts](../../implemented/feature/2026-12-16-remote-host-peer-delegation.md) delegate over SSH, but neither records who created an instance, who may withdraw it, or which permission a cross-instance request rests on. Four gaps follow:

- A parent cannot create a subordinate on another machine, see the subtree it answers for, or take back what it granted; a joined subordinate cannot leave on its own terms.
- Nothing stops an account that hosts a managed instance from starting a second free instance under another `DSH_HOME`, and an SSH-attached runtime exits once its owner's heartbeat stops.
- A grant's capability is checked at the gateway ([authentication](../../implemented/architecture/2026-08-17-public-key-grant-authentication.md)); no later decision denies the same operation consistently at the tool, the CLI, a forwarded Remote, and an outbound subprocess.
- Instances exchange no audited messages or large files without trading login credentials.

The owner's constraints shape the answer. Peers are equals that consent twice and may leave alone. Born subordinates are created by their parent and never change parent; when the parent is destroyed they survive or fall with it by their birth terms. The root sees the whole tree, may take an admission over point by point, and the direct parent always learns of a decision over its children. The network keeps no task objects, boards, or role directories: how work is organized stays with the agents.

## Proposal

### Three structures and one writer per tree

Subordination is a rooted tree, peers form a bilateral graph, and work organization is left to agents. Each tree has one root whose governance service commits every topology fact as an immutable `NetworkDecision`; the root's model never approves items one by one. A node that creates a child inside a delegated rule signs the decision itself and the root only validates and records it, so the root always reads the complete committed tree without polling its nodes. The root sits on no data path for messages or files.

The pure half of this model — the records, the signed command envelope, rule evaluation, and the state transitions — ships as [dsh-network-governance](../../../../packages/network/network-governance/README.md); its types are documented in [the network subsystem](../../../../docs/subsystems/network.md).

### Records and commands

| Record | Owner and constraint |
|---|---|
| `Network(networkId, rootId, rootKey)` | Created once by its owner's host; the root identity never transfers. |
| `Node(instanceId, identityKey, hostAccountId, life)` | Registered by a host confirmation; a destroyed identity is a tombstone and its id is never born twice. |
| `ParentEdge(edgeId, parentId, childId, kind, parentDeath, evidence, state)` | `born` carries its survival term, `joined` always ends by detach; a child has at most one attached edge. |
| `Admission(admissionId, edgeId, deciderId, basis, openedRevision)` | Belongs to the network; one open admission per edge; a re-admission mints a new id. |
| `Rule(ruleId, issuer, holder, effect, scope, mode, limits, validUntil)` | Narrows the rule it was delegated under; `individual` needs the issuer's approval per item. |
| `HostSlot` | Owned by the host service of each machine, never by the root database or a self-reported pid. |

Every change is one command — `{ v, networkId, opId, expectedRevision, actorId, audience, operation }` — signed with the instance's existing P-256 key over the base64url SHA-256 of its canonical JSON under the `harniverse-network-command/1:` label. Approvals, consents, host reservations, and root decisions use their own labels over the same digest, so a signature made for one purpose never verifies for another. The root checks the operation id before the revision: identical bytes return the original receipt, a reused id with other content is `OP_ID_CONFLICT`, and an older revision returns `STALE_REVISION` with the current one. Unknown fields, enums, and versions are rejected without a retry.

The root persists its history as one immutable record per revision in a `storageDomain` decisions table behind one serial write queue; a write returns only after the durable put, and the operation index, relations, and notification queue are rebuilt from the records. A write of unknown outcome freezes new writes until the medium is reopened and the outcome read back; a truncated, gapped, or mis-signed history opens read-only.

### Withdrawal is five operations

| Operation | Who signs, and what persists |
|---|---|
| `withdrawAdmission` | The admission's current `deciderId`; closes the admission and every access path that contains it, and leaves the edge, the subtree, and the home untouched. |
| `changeMode` | A node naming a scope and the existing admissions it takes over; empty means future only, and anything outside the scope rejects the whole command. |
| `readmit` | The parent under the policy in force; mints a new admission and revives no queued delivery, transfer, or delegation. |
| `detach` | Either endpoint of a `joined` edge, without the other's consent; a `born` edge answers `BIRTH_IMMUTABLE`. |
| `destroyIdentity` | The instance itself or its born creator; applies each child edge's term in one decision and is idempotent per id. |

A withdrawn node that is still a subordinate keeps a narrow governance channel — it reads decisions about itself, acknowledges them, reports liveness, and may detach — and the topology shows it as attached and withdrawn rather than dropping it from view.

### Host admission

The unit of enforcement is the pair of a host installation key and a kernel account identifier. An admission provider that the managed account cannot rewrite records every Harniverse start on the machine, including free instances, and binds each slot to a canonical home, a filesystem identity, and a process generation; a bare pid is never enough. On Linux the first deployment is a system-level supervisor with dedicated no-login accounts, one restricted execution domain per instance, and writable directories and outbound paths limited per domain. A platform without such a backend refuses to enroll a managed node and leaves free instances untouched.

The boot order becomes host verdict, home and profile leases, identity check, required governance providers, then tools, sessions, and listeners; a failure releases in reverse and never deletes a durable slot. `prepareJoin` and `admitStart` share one serialized transaction: every free instance already running on the account must appear in the same approval, or the join or start is refused without killing anything. A later free start needs a fresh one-shot approval from the managed instance's direct parent.

A managed node picks its independent service mode at birth, dials the registered governance endpoint itself, and unlocks from its own local credential service; an owner's SSH heartbeat is no longer its exit condition, and the coordinator's credentials are never its permanent identity.

### Gating

A managed request runs only when the caller passed the existing authentication with the Remote's declared capability, every admission from the root down to the executing node is open, the rule chain allows this action, the resource owner's local policy allows it, and the bound parameters match. The governance layer only narrows: an allow can never supply a capability the grant lacks. Rule evaluation is fixed as deny, then individual, then delegated, then default deny, and an individual match requires every named approver.

Denial is enforced in the operation that performs it — the peer host before accepting a delegation, the remote-hosts transport before a forward, the outbound transport before a request leaves — never by hiding a tool or filtering a schema. The same checks run at reconnect, queue consumption, and outbox retry, so a withdrawn decision is never inherited. New network side effects take a one-time permit from the root bound to the request and at most five seconds long; when the root is unreachable the answer is `AUTHORITY_UNAVAILABLE` and local authorized work continues. An offline lease for existing business capabilities is explicit, bounded in time, and bound to the admission path; v1 configures none.

### Messages, files, and assembly

The root is the default message broker and keeps message bodies for audit; a subtree may run its own broker that registers queue ids with the root and answers an authorized ancestor's audited read instead of copying every body. A message is `accepted` once its durable append lands and is deduplicated per `(queueId, offset, recipientId)`; delivery expires, the audit body does not. Large files move directly between two endpoints under a capability ticket signed by their nearest common ancestor, who never carries the data and never holds either endpoint's login credentials.

`network.*` Remotes, cross-instance queues, and transfers declare one new capability, `harniverse.network`, and verify the signed command again inside; the grant alone opens nothing. Model tools (`network_topology`, `network_relation`, `network_queue`, `network_transfer`) are preset plugins beside the host-layer services, following the split [remote peers](../../implemented/feature/2026-12-16-remote-host-peer-delegation.md) already uses.

### Delivery order

| Batch | Outcome | Layers |
|---|---|---|
| B1 | The pure governance library: records, signed commands, evaluation, transitions | unit |
| B2 | The root committer: decisions journal, recovery, the `network.*` Remotes, the new capability | unit, composition |
| B3 | Host admission: the Linux supervisor, boot-time verdict, account slots | process, account boundary |
| B4 | Birth and join over a real host reservation | composition, process |
| B5 | Gating at every execution point and the bilateral peer link | composition, account boundary |
| B6 | Withdrawal, mode change, detach, destroy, subtree split and merge | composition |
| B7 | Instance messages and audit | composition |
| B8 | Large-file transfer | process, account boundary |
| B9 | Web management plane, rollout, and the three-machine end-to-end scenario | account boundary |

B1 and B2 precede B4 and B5; B3's contract precedes B4 while its enforcement backend may land beside B6; B6, B7, and B8 are independent of one another.

## Delivery record

Batches B1 to B8 have landed; B9 remains proposed. Implementation settled the parts the proposal left open:

- **Records over snapshots.** One immutable, root-signed `NetworkDecision` per revision is the only durable fact; every projection is folded back from the records. A gap, a misnumbered record, a signature that is not the root's, or a revision below the host's watermark leaves the valid prefix readable and nothing writable — a damaged medium is never read as an empty network.
- **The identity a birth registers travels inside its decision**, so a node survives on the records alone; the network itself is a seed, not a decision.
- **Permits and leases are signed tokens.** A permit binds one request, its executor, and both admission paths, and runs exactly once; a lease exists only for a configured term and a business action, and any newer decision voids it. An operation whose result could not be recorded is `OUTCOME_UNKNOWN`, never guessed or re-run.
- **`harniverse.network` is the entry capability** of every `network/*` Remote; the grant alone authorizes no business action, since each call still needs a registered node's signature.
- **Host admission is a separate system process.** It holds each account's slot, reservations, and free-start tickets, answers each account over a socket directory only that account can enter, and is asked by every entry before the home lease. On Linux a governed start re-runs itself inside a Landlock execution domain before any plugin mounts; outbound network access is not confined, which is recorded as the gap it is. A platform without an enforcing backend refuses to manage an account and leaves free instances untouched. A Linux CI lane proves the account boundary with two real unprivileged uids.
- **A birth commits in two places against a host reservation.** The root honors a reservation ticket only from a host admission service it knows: the owner registers host keys when the network is created (`network.create` takes `{ hosts }`), and the root binds or rotates one later through the root-only `host.bind` operation. The ticket travels beside the `child.create` command, outside the signed command, and must be the bound key's signature over exactly that command. The host's `activate` requires the root-signed birth decision, and `reserve` and `activate` both check that every live free instance is among the operation's `freeExceptions`.
- **An operation id can be sealed, and a join slot must be confirmed.** `op.abort` reuses the operation id of the operation it terminates; whichever commits first makes the other `OP_ID_CONFLICT`. A placed join slot remembers its operation id and is confirmed by `host.confirmJoin` against the root's decision; a root-signed abort decision releases an unconfirmed slot, so a refused join never leaves an account governed with nowhere to belong.
- **Decisions carry a commit time and commands an initiation record.** `NetworkDecision.committedAt` is the root's clock at commit: a fact for audit, never an order, because the revision orders the history. `NetworkCommand.initiation` records only how the command entered its signing instance, the instance's own agent run with the session id and the log position at signing or a local caller, taken from the trusted entry and never from the caller. The network labels no human and no agent; audit reconstructs who acted from the record and the session log.
- **Enrollment is a pure sequence over injected ports.** `enrollBirth` and `enrollJoin` in [dsh-network-governance](../../../../packages/network/network-governance/README.md) own the order and the recovery: an unknown outcome releases nothing, a stale revision releases the reservation, and a refusal seals the operation id first. `RemoteHosts.createChild` is the explicit birth path; SSH is only the carrier that runs `dsh host-slot` under the target account, and an upgrade, a `connect`, or a Grant bootstrap never creates an edge.
- **A managed start is a governed instance that serves on its own.** A start the host admits as `managed` publishes `networkHost.launch = 'managed'` with the slot it was admitted against, and the network authority binds that home as a node of the slot's network. `RemoteRuntime` then runs as a managed service: no ownerless watchdog, unlocked from `DSH_REMOTE_LOCAL_KEY_FILE`, and `LOCAL_CREDENTIALS_LOCKED` when it cannot. A managed start of any profile composes the governance rows and the storage rows they inject, and `assertGovernanceComposed` accepts no disabled governance row.
- **Coverage belongs to the platform that can run the file.** The Windows coverage lane leaves the socket-only files of the host admission package to the Linux lane; the pure registry suite stays on the Windows lane.
- **A governed home gates business use where it executes.** A set `networkAuthority.self` is what "governed" means. The [network gate](../../../../packages/network/network-gate/README.md), mounted beside the authority, installs the process-wide outbound policy of [dsh-http-proxy](../../../../packages/util/http-proxy/README.md) — every hop of the process `fetch`, the proxy dispatcher, a `WebSocket` upgrade, the direct path of the web fetcher, and a local micro-VM's egress relay ask it — beside the peer call gate and a gateway reviewer, which admits a coordinator's forwarded business call only with a root-signed permit carried in `x-dsh-network-permit` and spends it with that invocation. Loopback that is not a forward and the root's own egress pass; everything else needs a `rest.call` permit.
- **A peer link is signed on both ends.** One link id that both endpoints sign: a hello proposes it and the accepting side countersigns; either end's revoke leaves a tombstone, so the old carrier is refused without a new remote session and only a new link both sign restores the peer. On a governed instance every peer use rides an open link and carries a root permit for exactly that use; a pairing between two free instances stores its link locally and invents no topology.
- **A node reaches its root over one control channel and nothing else.** The root announces a `controlOrigin`; a node enrols once per process with its admission decision and a proof of possession of its own key, pulls history from an acknowledged cursor that may step over a decision a read domain hid, and asks the root for every permit, lease, and command. A lease is bounded by `offlineLeaseMaxMs`, holds for one object, expires on its clock, and no restart extends it. B6 added the endpoints a governed node may forward to outside its network, registered as `instance:<uuid>` and executed at the owner that registered them.
- **The gate and the authority read a package above them by service name, and no pairing row reads a config expression.** Project references stay acyclic, so `dsh-peer-host` takes none to `dsh-network-authority` and `dsh-network-authority` none to `dsh-client-connection`: each reads the service through `ctx.get` against a structural type it owns. The web composition gives the peer host row and the gate row no `!!js` config, because both inject nothing and the help route mounts them where `dshHomePath()` is not readable; each resolves its home from `$DSH_HOME` at mount, as the authority does.

- **Withdrawal ends a relation, never an identity.** [dsh-network-governance](../../../../packages/network/network-governance/README.md) carries the splits that `edge.detach` and `node.destroy` cause: every surviving node with attached children becomes the root of a new network whose id is derived from the split, its genesis a `subtree.adopted` that the old root's signed record seeds, and `EdgeEvidence.origin` keeps where an edge came from. A node reacts to its own ending through its host: `host.release` unbinds it, a split root founds its network, and a node named in a `subtree.succeeded` rebinds to the successor. A root takes a subtree in three signed steps: `subtree.freeze`, during which everything else is `NETWORK_FROZEN`; `resolveMerge()`, which reads the account's host slot and commits `subtree.succeed` on a confirmed successor record or `subtree.restore` on a released slot that carries a termination record; and `subtree.join` in the new domain, which validates the whole snapshot and derives a fresh admission for every carried edge. Before a root destroys itself it hands its disposal list to the host (`host.custody`), and `host.rebind` moves an account's members to the successor domain on the strength of both roots' signatures.
- **Addresses are routing clues, and siblings reach each other directly.** An endpoint is a registered origin, or `instance:<uuid>` for a runtime outside the network; the whole network reads it, while a queue registration stays inside its broker's domain. The business enrollment route admits any registered node that is live on an open path, siblings included, because each business Remote judges the permit its caller carries. [The authority](../../../../packages/network/network-authority/README.md) enrolls a link once per process and builds it again only when it fails or the instance's address moves; a caller's abort signal rides beside the link's own timeout. The outbound policy lets the enrollment, queue, transfer, and chunk routes to registered endpoints ride free of `rest.call`.
- **Messages name their sender, never their publisher.** [dsh-network-queue](../../../../packages/network/network-queue/README.md) brokers queues per instance: a non-root broker registers with `queue.create`, a push is the broker's act with the recipient as executor, and the recipient consumes the carried token at its commit bound to the broker the envelope names, so a forged publisher changes nothing. An offline broker (`BROKER_UNAVAILABLE`), a retention gap (`RETENTION_GAP`), and a full disk (`BROKER_FULL`) are three answers, never an empty history, and an ancestor audits a sub-broker's queue while the root copies no body. A delivered message rides into the session as `source.network { sender, queueRef, messageId }` on one provenance header, so the run's inputs are reconstructable from the log.
- **Every local entry is recorded before it signs.** A command from outside an agent run is appended to the authority's `entries` table before signing, holding the principal and authentication the entry boundary named and the operation's key ids, never a key, a proof, or a snapshot. A medium that cannot hold the record refuses with `ENTRY_LOG_UNAVAILABLE` and nothing is signed, while a run's own commands are untouched. `entries(from, to)` reports `append-failed`, `damaged`, and `unreadable` gaps beside the records it holds, never an empty history, and `enrollBirth`/`enrollJoin` take a `record` hook so a birth leaves the same trace. An ancestor's remote read of another node's entry log is not built.
- **Large files move between endpoints under a ticket.** [dsh-network-transfer](../../../../packages/network/network-transfer/README.md) has the nearest common ancestor sign a ticket over a prepared export, reserves the destination name, and lets the destination pull chunks straight from the source's own route on Grants minted by enrollment; the root is no party unless it is that ancestor. Resume follows the manifest's acknowledged offset, a publication lands exactly once (sidecar first, object rename last), cancel and commit linearize at the destination, and a withdrawn ticket starts nothing and commits nothing in another collection. The size seam `DSH_TRANSFER_LARGE_BYTES` lets the composition lane run the large-file path on small files; a real 1 GiB stream and a cross-machine split restart wait for the E lane.
- **The model meets the network through four tools.** `network_topology`, `network_relation`, `network_queue`, and `network_transfer` ([tool-network](../../../../packages/network/tool-network/README.md), [tool-network-queue](../../../../packages/network/tool-network-queue/README.md), [tool-network-transfer](../../../../packages/network/tool-network-transfer/README.md)) are preset plugins beside the services; they read a service through `ctx.get` and answer an error result where a composition mounts none. The `dsh network` CLI (profile `network`) drives status, create, topology, hand-over, resolve, follow, endpoint register and release, and the entry log.
## Alternatives considered

- **The root's model approves every request** — rejected: it makes the root a bottleneck and a single point of failure for routine work, and the tree would be complete only if every node reported to the model. A service that validates and registers what a node already decided keeps the root's view complete without polling.
- **A peer record or an SSH deployment as birth evidence** — rejected: `pairedVia: 'coordinator'`, a grant, an alias, or a deployed release says how a channel was opened, not who consented to a subordinate. Birth needs a host reservation and a root decision.
- **The home lease as account admission** — rejected: [home ownership](../../implemented/architecture/2026-09-27-profile-home-ownership.md) excludes a second process per home or profile, and a different `DSH_HOME` sidesteps it. Admission has to bind the kernel account and be enforced outside the account's own write reach.
- **Principal visibility at the Remote boundary instead of signed commands** — deferred: the Typert Remote boundary does not expose the authenticated principal to service methods, which [pairing](../../implemented/feature/2026-11-18-peer-instance-pairing.md) already records as its open gap. A command that carries its actor's signature binds the identity, the operation, the audience, and the content without changing the gateway.
- **One capability per governance action** — rejected: the capability vocabulary is closed and mirrored across the generator, loader, registry, and desktop validator. One `harniverse.network` capability admits a caller to the control surface; the signed command decides the action.
- **Relaying large files through the coordinator over SSH** — rejected: the relay reads every byte and holds credentials that belong to the endpoints. A ticket from the nearest common ancestor lets the endpoints move the data themselves.
- **Network task objects, a board, or a role directory** — rejected by the owner: they add business state the mechanism would have to keep consistent. Agents organize work; the network records only relations, permissions, messages, and transfers.
- **Another prefix than `network`** — considered and set aside: `network` already names the outbound proxy (`dsh-network-proxy`) and `governance` the resource governor, but the package, capability, and Remote names stay readable in context and a rename is cheap before the first stable release.

## Acceptance criteria

| Requirement | Observable result |
|---|---|
| Peer communication | Two free instances pair only after both consent; either side's withdrawal stops its own sending and accepting, and an old link never reconnects. |
| Subordination and lifecycle | Single parent, no cycle, different evidence for birth and join; disconnect changes nothing and destroy applies each birth term once. |
| Topology governance | One root per tree sees every node; withdrawal, mode change, and re-admission each name a decider that can be checked, and the parent learns of decisions over its children. |
| Account admission | A managed account cannot start a free instance under another home or profile without a one-shot approval, and a reverse join refuses while an unapproved instance runs. |
| Instance-level gating | The same denied action has no target-side effect through a tool, the CLI, the Web, a direct Remote, an SSH forward, or a subprocess, and an unreachable root grants no new side effect. |
| Messages and audit | The root keeps bodies by default, a subtree broker answers an ancestor's audited read, and a re-admission revives no backlog. |
| File transfer | A stream larger than 1 GiB moves between two endpoints while the coordinator carries zero data bytes, and the two ends see one receipt. |
| Coexistence and autonomy | Unmanaged installs behave as before; a managed node survives an owner's lost heartbeat and cannot return to free mode by reinstalling, deleting records, unloading a plugin, or replacing its identity. |

B1 is pinned by deterministic state-machine tests; every later batch adds a real composition through the Loader, each platform claim runs on that platform's native lane, and the Windows coverage lane leaves the socket-only files of the host admission package to the Linux lane at the full bar.

## Risks

- **Withdrawal keeps the relation.** A withdrawn subordinate still occupies its account slot and needs a separate destroy; an owner who expects "withdraw" to free the machine will be surprised, so the management plane must show attached-and-withdrawn explicitly.
- **The root is a single writer.** When it is offline no relation can be created or widened; the trade buys a single parent and a complete tree, and messages and files do not depend on it.
- **Managed is a promise the host must keep.** Without an execution boundary the managed account can enforce nothing; such platforms refuse enrollment rather than over-promise, and the old SSH deployment remains useful but never becomes a birth record.
- **The account boundary is proved on Linux only.** The lane that proves it runs two real unprivileged uids on a Linux runner, and the Windows coverage lane leaves the socket-only files of the host admission package to the Linux lane, so those files carry no Windows coverage evidence.
- **A gateway that cannot see its caller.** Signed commands work around the missing principal today; if the boundary later exposes principals, the proof format should be revisited rather than carried by habit.
