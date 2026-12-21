# @deepseek-ai/dsh-network-governance

English | [中文](README.zh.md)

Instance network authority as a pure library: the signed command envelope, the topology records, the rule evaluation, and the state transitions every governed tree applies. It mounts no plugin, declares no Config, and holds no storage; the root committer and the node projections that persist and expose these functions build on it. Type declarations live in [the network subsystem](../../../docs/subsystems/network.md) and design rationale in [the instance network Agent Note](../../../.agents/notes/implemented/architecture/2026-12-16-instance-network-authority-and-gating.md).

## State and commands

A `NetworkState` is one tree: its `Network`, its `NetworkNode`, `ParentEdge`, `Admission`, and `NetworkRule` lists, and the append-only `NetworkDecision` history. `createNetwork(seed)` returns the state holding only the live root; the revision is the number of committed decisions, so the first command expects `0`. Nothing is stored twice: ancestors, subtrees, the open admission of an edge, and the admission path are derived by the functions of [the network subsystem](../../../docs/subsystems/network.md#derived-views) on every call.

Every change is one `NetworkCommand` — `{ v, networkId, opId, expectedRevision, actorId, audience, operation }` — submitted inside a `NetworkEnvelope` beside the actor's detached signature. `applyNetworkCommand(state, envelope, now)` handles one submission:

1. It rebuilds the command from untrusted JSON; an unknown field, enum, version, or malformed value is `INVALID_COMMAND`, and so is a command naming another network.
2. It verifies that the actor is a live registered node, that the audience is this network, and that the signature covers `commandMessage(command)`; any mismatch is `INVALID_PROOF`.
3. It checks the operation id before the revision. An id is scoped to its actor: the same bytes resubmitted return the original receipt with `replayed: true`, the same id with other content is `OP_ID_CONFLICT`, and a command authored against an older revision is `STALE_REVISION` carrying `observedRevision` and `retry: 'refresh'`.
4. It applies the operation and appends one `NetworkDecision`, or rejects without touching the state.

Every rejection is a `NetworkRejection`: a closed `NetworkErrorReason`, a non-secret `detail`, the `opId` once the command parsed, and a `retry` class of `never`, `refresh`, or `afterApproval`.

The `initiation` is part of the signed command and of the decision that commits it. A `session` entry names the run's session and log position; a `caller` entry may carry a `CallerEntry`, the principal an entry boundary authenticated and how, such as `{ principal: 'uid:1000', auth: 'home-lease' }`. The parser takes both as bounded names of visible ASCII, and refuses a `caller` on a session entry as `INVALID_COMMAND`. The committer that records each local entry before signing refuses one its entry log cannot hold with `ENTRY_LOG_UNAVAILABLE`, so that nothing is ever signed for an unrecorded local operation. An enrollment plan carries that record as its optional `record` hook: `enrollBirth`, `enrollJoin`, and `enrollMerge` hand it the derived operation under the plan's operation id before they sign anything, and its rejection ends the sequence before any slot is held.

## Signatures

`signMessage(privateKeyPem, message)` signs with an instance's P-256 key as base64url IEEE-P1363 ECDSA/SHA-256, the same key [dsh-peer-protocol](../../peer/peer-protocol/README.md) pins for pairing; verification reuses that package's `verifyPeerSignature`. The command message is the `harniverse-network-command/1:` domain label followed by `commandDigest(command)`, the base64url SHA-256 of the command's canonical JSON.

Approvals and join consents are `ApprovalProof` values over `approvalMessage(networkId, operation, role, expiresAt)`: the `harniverse-network-approval/1:` domain label, the digest of the network plus the operation's proposal fields, the role, and the deadline. The digest never covers the proofs carried beside a proposal, so one approval is bound to one exact request: another host, another birth term, or another audience fails verification and leaves the approval unused for its own request. A proof is stale once `now >= expiresAt`.

## Operations

| Operation | Effect | Main refusals |
|---|---|---|
| `child.create` | Registers a new identity under the signing parent with a born edge and an open admission. | `EXISTING_IDENTITY`, `DENIED`, `APPROVAL_REQUIRED`, `QUOTA_EXCEEDED` |
| `child.join` | Registers or re-attaches an identity under a parent; the endpoint that did not sign consents. | `PARENT_CONFLICT`, `CYCLE`, `HAS_SUBTREE`, `INVALID_PROOF` |
| `admission.readmit` | Opens a new admission on an attached edge whose upstream path is open. | `DENIED`, `NOT_FOUND`, `INVALID_COMMAND` |
| `admission.withdraw` | Closes one open admission; the edge and every record stay. | `NOT_DECIDER`, `ADMISSION_CLOSED` |
| `admission.changeMode` | Issues the rule that governs future admissions in a scope and hands the listed admissions to the actor. | `SCOPE_VIOLATION`, `ADMISSION_CLOSED`, `NOT_FOUND` |
| `rule.delegate` | Issues a rule inside the issuer's subtree and inside its basis rule's scope, lifetime, and limits. | `DENIED`, `SCOPE_VIOLATION`, `EXPIRED` |
| `rule.revoke` | Stamps the issuer's rule as revoked; rules resting on it stop counting. | `NOT_DECIDER`, `NOT_FOUND` |
| `edge.detach` | Ends a joined edge when either endpoint asks and closes its admissions. | `BIRTH_IMMUTABLE`, `DENIED` |
| `node.destroy` | Turns an identity into a tombstone and applies each child edge's birth term: `cascade` destroys, `survive` and `detach` leave the child live. | `DENIED`, `ALREADY_DESTROYED`, `NOT_FOUND` |

Who may do what follows from the records, never from the caller's claim. The actor of a birth must be the parent; a non-root actor must rest on an allow rule it holds that matches the action and one of the typed targets; a withdrawal is signed by the admission's current `deciderId`; a mode change over an admission is signed by its decider or one of its ancestors.

## Admission decisions

`authorize(state, request)` evaluates the effective rules one actor holds for one action and set of targets and answers with a verdict: `deny` when a deny rule matches or the actor's admission path is closed, `individual` when an `individual` allow matches — the verdict names every issuer whose approval the request needs, nearest to the root first — `delegated` when only `delegated` allows match, and `none` when nothing matches. A rule is effective while it is unrevoked, unexpired, issued by a node with an open admission path, and resting on an effective basis.

An admission opened under an `individual` match records the nearest issuer as its `deciderId` and every issuer under `approvers`; each must sign exactly once, and an approval nobody required is `INVALID_PROOF`. `targetCovers` decides scope membership — a subtree target covers every node inside it, a node or host target only itself — and `scopeWithin` applies it to delegation, so a delegated rule can only narrow.

## Verification

From the repository root:

```sh
node_modules/.bin/vitest run packages/network/network-governance
node_modules/.bin/tsc -p packages/network/network-governance/tsconfig.json --noEmit --incremental false --composite false
node_modules/.bin/oxlint --config .oxlintrc.json packages/network/network-governance
```

## Model Experience

None, as this library registers no tools, prompts, or Session events; network tools and Remotes belong to the packages built on it.

#### KV Cache effect

None; the package assembles no model input.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — the state keeps every decision in memory and writes nothing; the root committer that persists the journal and recovers from a lost write is a separate package.
- **Consumer-visible gap** — host reservations, peer links, subtree merges, and offline leases are not modelled; each lands with the component that can verify it.
- **Maintainer constraint** — canonical JSON accepts strings, booleans, null, and safe integers only; a field that needs another number or a nested value outside that subset changes every signature's digest.
