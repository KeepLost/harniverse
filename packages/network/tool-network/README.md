# @deepseek-ai/dsh-tool-network

English | [中文](README.zh.md)

The model-facing network tools. `network_topology` reads the tree of instances this home's network shows it — who stands under whom, which relations were withdrawn, and which business addresses and queues are registered. `network_relation` submits one explicit relation operation as this home and reports what the root's committer decided. The tools own the model-facing schema and rendering only: every decision stays with the root's committer in [`@deepseek-ai/dsh-network-authority`](../network-authority/README.md), which refuses what the caller holds no basis for whether or not a tool is mounted. The operations and their vocabulary are [`@deepseek-ai/dsh-network-governance`](../network-governance/README.md)'s.

## Tool surface

| Tool | Naming config | Arguments | Behavior |
|---|---|---|---|
| `network_topology` | `topologyToolName` | optional `nodeId` | Reads the tree this home's projection holds at its revision: the whole tree, or with `nodeId` the node and everything attached under it. It reads only and changes nothing. |
| `network_relation` | `relationToolName` | `operation` plus the fields that operation reads | Submits one relation operation as this home through `networkAuthority.command` and reports the root's receipt or refusal as it stands. |

A topology reading lists nodes depth-first from the root with two-space indentation per level and marks the root. Each line names the node, its life, its relation — nothing under an open admission, `relation withdrawn` on a relation whose admission closed, `no relation` for the root, a detached node, or a destroyed one — and the live business addresses the node registered; a released address drops out. The header names the network, its revision, and whether this home is its root. Registered queues follow with their broker and `closed` where they were closed, or `No queue is registered.` A tree larger than `maxTopologyNodes` is cut with `Listed <n> of <total> nodes; pass nodeId to read one subtree.` A node that joined again after a detach is read through the relation that now holds, never through the ended one it keeps for provenance.

`network_relation` takes one `operation`: `admission.withdraw` (`admissionId`, `reason`), `admission.changeMode` (`rule`, `basis`, `reason`, optional `existing`), `admission.readmit` (`edgeId`, `basis`), `edge.detach` (`edgeId`, `reason`), `node.destroy` (`nodeId`, `reason`), `endpoint.register` (`endpointId`, optional `instanceId`), or `endpoint.release` (`endpointId`, `reason`). The tool validates only what the model can get wrong by omission: a field an operation needs that is missing or empty fails the call naming it, before anything is submitted. `admission.readmit` mints a fresh admission id and carries no approvals; `admission.changeMode` issues an `allow` rule and takes the listed open admissions over as their decider. The structured outcome is `{ committed, operation, opId, revision, affectedIds }`, or the refusal `{ committed: false, operation, reason, detail, retry }`. A refusal is a successful call reporting the root's answer. A refusal the authority raises itself becomes a tool error naming the reason, and any other failure propagates unchanged.

Each tool also registers a usage-policy prompt section named `tool:<name>` — order 118 for the topology tool and 119 for the relation tool — restricting the relation tool to an explicit user request and telling the model to report a refusal instead of working around it.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `topologyToolName` | `network_topology` | The model-facing name of the topology tool; its policy section is named and worded with it. |
| `relationToolName` | `network_relation` | The model-facing name of the relation tool; its policy section is named and worded with it. |
| `maxTopologyNodes` | `200` | The most nodes one topology reading lists; a larger tree is cut with a notice. At least 1. |

These are ordinary plugin `Config` entries validated by the Loader. Rename a tool only to keep its name free in a composition; nothing else reads the name.

## Where the authority comes from

The tools read the optional `networkAuthority` service through `ctx.get` and provide nothing themselves. Presets mount no authority: an app layers it, as a start the host admission service admits as `managed` composes the `network-authority` row above every other layer ([`@deepseek-ai/dsh-app-boot`](../../../packages/boot/app-boot/README.md)). Where no authority is composed, or the home is bound to no network, both tools answer `Error: <tool>: this instance is bound to no network` and submit nothing; a reading that names a node the network never registered fails naming it. The composition stays whole.

## Usage in presets

The `standard`, `code`, and `orchestrator` agent presets mount the plugin as one `tool-network` row with the default names and node limit, so an agent composed from one of them carries both tools and both policy sections. To take them away, copy the preset and disable that row in the copy.

## Events

None; the tools register no Session events of their own. A committed operation is the authority's decision and is logged where the authority records it.

## Verification

`tests/network-tool.spec.ts` drives both tools against a scripted authority: the multi-level tree, a focused subtree, the node limit and its default, queues, the reading home as root or node, a node that joined again, every relation operation's exact submission and every missing-field error, the refusal and commitment renderings, the raised-refusal mapping, and the policy sections with their orders. `tests/loader-composition.spec.ts` boots the plugin through the real Loader: both tools and sections registered, an error result rather than a crash where no authority is composed, the row config, and unloading with its row. The assembled behavior of a preset that mounts it is pinned by the agent-preset composition test of `apps/cli`.

## Model Experience

### Reading and changing network relations

#### What the model sees

Two tools. `network_topology` takes an optional `nodeId` and returns the indented tree behind the header `Network <id> at revision <n>; this instance is <node> (its root).` or `(a node)`. `network_relation` takes an `operation` and that operation's fields and returns `Committed <operation> as revision <n> (operation <opId>); affected: <ids>.` or `The root refused <operation>: <REASON> — <detail>.`, followed by `Retry advice: <retry>.` only when the root gives advice other than `never`.

#### Token effect

Fixed for the catalog: both descriptions and their parameters enter the tool catalog once, and the two policy sections add one short paragraph each to the system prompt. Per call, a reading costs one line per listed node, capped at `maxTopologyNodes`; a relation outcome is one sentence.

#### KV Cache effect

Prefix-stable: the catalog entries and policy sections are static for a composition, so mounting the tools changes the cached prefix once and never per turn. A result is an ordinary tool row appended to the conversation; it evicts nothing.

### The usage policies in the system prompt

#### What the model sees

Under the default names:

##### Topology tool policy

```markdown
Use the network_topology tool when the user asks who is in this instance's network, how the instances stand under one another, or which business addresses are registered. It reads the tree only.
```

##### Relation tool policy

```markdown
Use the network_relation tool ONLY when the user explicitly asks to change a relation in this instance's network: withdraw or readmit an admission, change who decides admissions, detach a relation, destroy a node, or register or release a business address. Name the node, admission, relation, or address the user named, and report a refusal as it stands instead of working around it.
```

#### Token effect

Fixed and short: the two paragraphs above, worded with the tool names this composition configured.

#### KV Cache effect

Stable: the sections read the same on every turn of a session.

## Known Limitations and Deferred Work

- **No approvals from the model** — `admission.readmit` under an `individual` rule needs approvals this tool cannot obtain, and the root refuses with `APPROVAL_REQUIRED`; `admission.changeMode` issues `allow` rules only.
- **A reading is one home's projection** — a node's whole-tree read lists its ancestor path and its own subtree, as its read domain showed it, and never more. A `nodeId` read lists only what is attached under the node, so a relation that ended under it is left out of that read while the whole-tree read still shows it.
- **A detached node keeps its former place in the listing** — a node whose relation ended is listed under its former parent with `no relation`, and its `parentId` names that former parent rather than `null`.
