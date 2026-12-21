# `@deepseek-ai/dsh-client-ui-network-admin`

English | [中文](README.zh.md)

The Web management page of the instance network. It contributes the dashboard 实例网络 tab over the generated `network` Remote contract's owner-administered verbs — `overview`, `relation`, `audit`, and `create`, each behind the `harniverse.administer` capability — refreshed live by the forwarded `network/decision` and `network/ack` host events.

The tab shows the authority's status (serving mode with its recovery reason when it serves read-only, network id, root id, control origin, committed revision, offline lease term, successor network, and the host's revision memory), every node of the tree with its relation, life, edge kind, parent, host account, the decider of its open admission, and its confirmation state, the registered endpoints, the queue registrations beside the queue and transfer figures, the entry-log gaps, and the peer links. The owner withdraws an open admission, re-admits a withdrawn edge under the root basis, detaches a joined edge, or destroys a live node other than the root — each through a reason the owner types and an inline confirm step — and registers or releases endpoints. A home bound to no network offers one action: creating the network on this home, behind a confirm step.

Queue audit is a separate right. Picking a registration and naming why the log is read asks the broker that keeps the queue for its audit body, and the broker takes a `queue.audit` permit for this instance; the administer capability that reaches the Remote is no audit right by itself, so a home that holds no such rule is refused.

Rules are the delegation surface. The owner issues one by naming a live node as its holder, ticking the closed network actions it covers (at least one), and setting how many days it stays effective, optionally letting the holder issue rules of its own under it; the form issues it in `delegated` mode, leaves the targets to the host's default (the holder's own node), and rests the issuance on `root`. The table lists every rule the network holds — holder, issuer, basis, effect, mode, actions, targets, and validity — and the owner revokes a rule in force through a typed reason and the same inline confirm step the node rows use.

Closed network reasons — the governance kernel's set from `INVALID_COMMAND` to `ENTRY_LOG_UNAVAILABLE`, plus the wider host-admission and peer vocabulary (`HOST_NOT_ENFORCED`, `FREE_INSTANCE_CONFLICT`, `HOST_STATE_CHANGED`, `PEER_LINK_CLOSED`, `PEER_LINK_OPEN`, `IDENTITY_MISMATCH`, `LOCAL_CREDENTIALS_LOCKED`) — surface as localized copy naming the next step their retry class implies: refresh, reconnect, or wait for an approval. An in-band refusal appends the host's detail in parentheses, and a reason outside the vocabulary keeps the wire message.

## Composition

- Contributes one `dashboard.center.tab` entry (id `network`, ordered after the queue tab).
- `inject`: `slots`, `locale`, `remote`, `remote.network`.

## Model Experience

None, as this browser-side management surface only exposes authenticated operator actions and registers no model context, tools, events, or request fields.

#### KV Cache effect

No direct effect. The tab does not change model request prefixes.

## Known Limitations and Deferred Work

- A re-admission's typed reason travels on the request but the governance operation names none, so the root's decision record does not carry it.
- The issue form always names `root` as the basis, which only the root home holds: on a node home the root refuses the issuance, and issuing under a rule the node holds is not offered yet.
- The audit panel lists only registered queues; a queue whose registration the root does not hold cannot be picked, although its log stays readable at its broker.
- Figures are a snapshot per refresh: the tab does not poll, so a change the host announces through no forwarded event shows on the next manual refresh.
