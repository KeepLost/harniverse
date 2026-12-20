# @deepseek-ai/dsh-tool-network-transfer

English | [中文](README.zh.md)

The model-facing `network_transfer` tool over the instance network transfer service ([`@deepseek-ai/dsh-network-transfer`](../network-transfer/README.md), `ctx.networkTransfer`): request the transfer of one file between two instances of this instance's network, then read, cancel, withdraw, or re-authorize it by its id. The tool owns the model-facing schema and rendering only; every permit, pin, ticket, and chunk stays with the service and the root's committer, which refuse what this home holds no basis for whether or not the tool is mounted. A model never sees or names the coordinator's ticket: it names a transfer by its id, and the service is handed the ticket it holds itself.

## Tool

| Tool | Contract |
|---|---|
| `network_transfer` | One call submits one `operation`. `request` asks for one transfer as its coordinator, the instance nearest above both ends, an end included (`sourceId`, `exportCollection`, `exportPath`, `destId`, `importCollection`, `name`); the call returns once both ends authorized, and the bytes copy in the background. `status` reads a transfer's state, the bytes the destination holds, why a copy waits, or why it ended. `cancel` ends a live transfer from any party. `withdraw` ends one as its coordinator after an admission was withdrawn. `reauthorize` issues a fresh ticket for a copy waiting on an expired one. Every operation but `request` takes the `transferId` a request answered. |

The result is one flat object naming the transfer, its state (`authorized`, `copying`, `committed`, `cancelled`, `failed`), both ends, and the object's id, size, and SHA-256; where the operation answers the record it also names the collections and file names and the ticket's expiry, and `status` adds the bytes received. A copy that waits reports its pause reason and a transfer that did not commit its terminal reason, each with the service's short detail. A refusal of the service is a tool error naming the closed network reason with that detail: for example `DENIED` where this instance is not the nearest common ancestor, `NOT_FOUND` for a transfer this home is no party of, `DEST_EXISTS` where another object holds the destination name, and `AUTHORITY_UNAVAILABLE` where no network is registered here.

## Configuration

| Aspect | Behavior |
|---|---|
| `toolName` | The model-facing name of the tool (default `network_transfer`); the usage-policy section and every failure name it. |
| Injection | Requires `tools` and `systemPrompt`. |
| Transfer service | Not injected: the service comes from the app, which mounts [`@deepseek-ai/dsh-network-transfer`](../network-transfer/README.md). The tool reads it through `ctx.get`; a composition without it answers a tool error naming the missing service and changes nothing. |
| Presets | A preset row for this package decides whether its agent can call the tool; the service stays on the host plane. |
| Prompt | Registers the usage policy as a prompt section at order 121, restricting the tool to transfers the user explicitly named. |

## Verification

`tests/transfer-tool.spec.ts` covers every operation over a scripted service: the arguments submitted, missing-field and missing-service errors, the service's refusals, the flat value, rendering, presentation, and the policy section. `tests/loader-composition.spec.ts` boots the plugin through the real Loader, alone and beside the app's transfer rows, and asserts the model-visible output and the row's disposal. `tests/invariant.spec.ts` registers the package's invariant companion.

## Model Experience

### Moving a file between two instances

#### What the model sees

One `network_transfer` tool whose `operation` selects `request`, `status`, `cancel`, `withdraw`, or `reauthorize`; a call renders one or two sentences naming the transfer id, both ends, the state, the bytes received, and why a copy waits or a transfer ended. The coordinator's ticket never appears: the model names a transfer by the `transferId` its request answered and reads progress by calling `status` again.

#### Token effect

The tool description and parameters are a fixed part of the tool catalog and the usage policy is one fixed prompt section; each call adds its arguments and one short result block to the Session log.

#### KV Cache effect

The catalog entry and the policy section are static text at a stable position, so they keep an already-reusable prefix; each call appends its own row and rewrites no earlier token.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — the tool exposes no operation that drives a copy by hand: the destination starts its copy once it authorized the ticket and the service's own pass resumes a paused one, so a model can request, read, re-authorize, cancel, and withdraw only.
- **Consumer-visible gap** — a withdrawal reads the record for the ticket the service holds; a ticket re-issued between that read and the withdrawal is refused as `INVALID_PROOF`, and the call must be repeated.
