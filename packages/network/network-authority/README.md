# @deepseek-ai/dsh-network-authority

English | [中文](README.zh.md)

The instance network authority as a Cordis service (`ctx.networkAuthority`): the durable root committer behind the capability-gated `network` Remote, each node's projection of the root's records, and the ledger an executor settles permits in. The records and transitions come from [dsh-network-governance](../network-governance/README.md); type declarations live in [the network subsystem](../../../docs/subsystems/network.md).

## Commits

A command exists once its record is durable. `apply` evaluates one signed envelope with the pure reducer, signs the resulting decision with the home's P-256 key under `harniverse-network-decision/1:`, writes it to the `decisions` table of the `network_authority` storage domain, and only then publishes `network/decision` and answers with the receipt. One queue orders every write; a replay returns the original receipt, the same operation id with other content is `OP_ID_CONFLICT`, and an older revision is `STALE_REVISION`. When a write's outcome is unknown the authority stops, reopens the medium, and lets the records decide: the caller gets the committed receipt, `STATE_CORRUPT`, or `AUTHORITY_UNAVAILABLE` with `retry: 'reconnect'`.

On open, the history is folded back from the records alone. A gap, a misnumbered record, a signature that is not the root's, or a revision below the host's watermark leaves the valid prefix readable and nothing writable: `status` reports `read-only` with the reason, `apply`, `ack`, `authorize`, and `lease` refuse, and a damaged medium is never treated as an empty network.

## Remote

| Method | Capability | Effect |
|---|---|---|
| `network/apply` | `harniverse.network` | Submits one envelope; answers the receipt or the typed refusal. |
| `network/operation` | `harniverse.network` | Reports whether the viewer's operation id committed. |
| `network/topology` | `harniverse.network` | The tree as the viewer may read it, at a committed revision. |
| `network/changes` | `harniverse.network` | One page of signed decisions and the cursor to advance to. |
| `network/ack` | `harniverse.network` | Records the viewer's highest read revision; durable and monotone. |
| `network/create`, `network/status` | `harniverse.administer` | The owner registers this home as a root, or reads the authority's state. |

Every read is bound to a registered live node through a `NetworkReadProof` over the exact method and parameters. The root reads the whole graph; a node reads its ancestor path, its own subtree, the rules those nodes hold, and the decisions that touch them, and the cursor still advances past what was hidden.

## Permits, leases, and nodes

`authorize(input, options)` asks the root for a permit: the fixed order deny, individual, delegated, none decides, a permit binds the actor, the executor, the action, the resource digest, and the open admissions of both paths, and it expires within five seconds. `lease(input, options)` issues an offline lease only for a configured `offlineLeaseMaxMs` and only for a business action. `consume(token, request, run)` runs one operation at the token's executor: a permit runs exactly once and every repeat answers with the recorded result, a failed operation is replayed as `OUTCOME_UNKNOWN`, and a lease is honored only under a trusted clock, before its deadline, and while no newer decision has arrived. A node binds with `bindNode` and projects root-signed records through `ingest`.

## Config

| Key | Default | Meaning |
|---|---|---|
| `dshHome` | — | Harness home holding the root's `peers/identity.pem`. |
| `offlineLeaseMaxMs` | `0` | Longest lease the root issues; `0` issues none. |
| `hostAccountId` | — | Kernel account of the root when no host admission binding supplies it. |

## Verification

From the repository root:

```sh
node_modules/.bin/vitest run packages/network/network-authority
```

## Model Experience

None, as this service registers no tools, prompts, or Session events; the model-facing network tools are a later batch.

#### KV Cache effect

None; the package assembles no model input.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — no transport carries envelopes, decisions, or tokens between instances yet; birth, join, and the execution-point checks arrive with their batches.
- **Maintainer constraint** — the root holds one exclusive running lease per home; two processes must never commit the same network.
