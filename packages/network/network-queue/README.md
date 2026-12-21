# @deepseek-ai/dsh-network-queue

English | [中文](README.zh.md)

The instance network queue as a Cordis service (`ctx.networkQueue`): the broker log of the queues one instance keeps, the instance inbox, queue registration at the [network authority](../network-authority/README.md), audit reading, and the delivery loop between brokers and recipients. The service keeps no governance state of its own: it reads the authority's committed snapshot, asks the authority for a permit before every gated operation, and consumes that permit where the operation runs. A sender, a subscriber, a reader, or an auditor is whoever the root's verified permit names, never a field a caller wrote. A home bound to no network can neither broker nor receive.

## Durable state

One storage domain, `network_queue`, holds everything:

| Table | Key | Record |
|---|---|---|
| `queues` | `<networkId>/<brokerId>/<queueId>` | the delivery window, the commit pointer `nextOffset`, and the UTF-8 size of the bodies kept |
| `messages` | `<queue key>#<offset>` | the message and, inside it, one delivery record per recipient |
| `message_ids` | `<queue key>@<sender>@<messageId>` | the offset a sender's message id was committed at, with its content digest |
| `inbox` | `<queue key>#<offset>@<recipient>` | one message as it landed in this instance's inbox |
| `subscriptions` | `<queue key>@<subscriber>` | the subscriber's open admissions when it subscribed, and the home's own session id |
| `cursors` | `<queue key>@<reader>` | the reader's acknowledgement cursor |
| `audits` | the arrival number | every audit read this broker served or refused |

Every record is rebuilt through its boundary parser when the domain opens; a record that does not parse refuses the open rather than reading as an empty domain. One chain orders every write of the broker and one chain every inbox append; the domain's own write chain makes each single record durable before anything is answered. A publish writes its message record, then its sender id entry, then the queue record whose `nextOffset` is the commit pointer: an interrupted publish leaves at most one message at or beyond the pointer, which the next open removes together with every sender id entry that resolves to nothing. Arrival numbers of the inbox and the audit trail are recovered from the records at open.

## Queues

`createQueue(queueId, { deliverMs?, basis? })` makes this instance the broker of one queue. It asks the authority for a `queue.create` permit for itself over `{ via: 'network-queue', action: 'create', queue: { networkId, brokerId, queueId } }`, and inside that permit's consumption commits `queue.register` through `authority.command`: the root rests on `basis: 'root'`, any other instance names the rule id its registration rests on, and a refusal is the root's own answer. A node then pulls its root's decisions so its snapshot holds its registration, and the queue is usable once its local record is durable. `deliverMs` defaults to `defaultDeliverMs`. A queue this instance already brokers under an open registration is returned as it is, and one the root registered but this home did not record is recorded; the id of a closed queue is refused `INVALID_COMMAND`, because its log is kept. `brokerId` is always this instance.

`closeQueue(queueRef, reason)` commits `queue.close` for a queue this instance brokers: publishing to it stops, and the log and every audit record stay. Only the broker signs it here, because the operation names the queue id alone and the root resolves it under the signing instance; any other instance is refused `DENIED` before anything is signed.

The root itself holds no rule unless its owner issues one: to broker, publish, read its inbox, subscribe, or audit, the root needs a rule covering those `queue.*` actions on itself, exactly as any other instance does on its own targets. Receiving a push is the broker's business: the recipient consumes the token the broker obtained, so a subscriber holds no rule of its own for the copies a broker delivers to it.

## Publishing

`publish(queueRef, { messageId, target?, body, deliverUntil? })` sends one message as this instance; `sender` is always `authority.self`. The broker is resolved through the registration in this home's snapshot: an unregistered queue is `NOT_FOUND`, a closed one `DENIED`. When this instance brokers the queue the message is committed in-process; otherwise the service obtains a `queue.publish` permit from the authority with `executorId` the broker, `targets` the broker and this instance, and the resource `{ via: 'network-queue', action: 'publish', queue, messageId, digest: <sha256 of the body, base64url>, target }`, and calls `networkQueue/publish` on the broker through the link port with `{ token, envelope }`.

`networkQueue/publish` is the commit point, and it treats every parameter as untrusted. The sender is the permit's actor, never a field of the envelope: a sender that is this broker authorizes itself here, any other sender presents a permit bound to exactly that sender and that message, and a forged `sender` fails as `INVALID_PROOF` or `DENIED`. The broker sets `deliverUntil` from the queue's window when the publisher left it out, refuses a deadline at or before the commit, an envelope over 262144 serialized bytes, a target instance the network never registered (`NOT_FOUND`), and a body total past `diskBudgetBytes` (`BROKER_FULL`, nothing is ever evicted to make room). The recipient set is frozen at commit: the one target instance, or every subscriber the broker knows, each with the open admissions of its path at that moment; the sender's path is recorded beside them. Publishing the same `(queueId, sender, messageId)` with the same content answers the original offset; the content digest covers the message id, the sender, the target, and the body but not the deadline, so a retried publish whose default deadline moved is still the same message. Other content under a spent id is `OP_ID_CONFLICT`. The answer `{ offset }` comes only once the queue record advanced.

## Delivery and the inbox

Every recipient's copy starts `pending` inside the message. A timer runs one delivery pass every `deliverIntervalMs` (unref'd, cleared with the service; `0` disables it), and `flush()` forces a pass; passes never overlap. For each pending copy the broker asks the authority for a `queue.read` permit whose actor is the broker itself, because a permit is issued only to the instance that asks for it, whose executor is the recipient, and whose resource is `{ via: 'network-queue', action: 'read', queue, offset, recipient }`, then calls `networkQueue/deliver` on the recipient: in-process when the recipient is this instance, otherwise through the authority's link. A refused permit, an instance no registered address reaches, a link that cannot be made, a call that fails, and a recipient's own refusal all leave the copy pending for the next pass; a copy at or past `deliverUntil` is marked `skipped: expired` for good. A copy the recipient answered is `delivered` and is not sent again. Every attempt that leaves a copy pending is counted on the copy as `failures`, made durable before the pass goes on; the field is absent while no attempt failed and stays on the copy once it is delivered or skipped.

`networkQueue/deliver` takes `{ token, envelope, offset, paths }`, where `paths` are the sender's and the recipient's open admissions as the broker recorded them at commit. The recipient consumes the permit the broker obtained for it, a token that names the broker as its actor and this instance as its executor, then appends to its inbox on the inbox chain, keyed by queue, offset, and recipient: a repeated delivery answers the entry already held, whatever its state, so a delivery the broker repeats after a lost answer lands once. A message is refused with a reason and recorded as `skipped` with it: `expired` at or past `deliverUntil`, `unsubscribed` for a broadcast this instance is not subscribed to, and `path-closed` when the recipient's or the sender's open admissions in this home's snapshot differ from the recorded ones. A targeted message needs no subscription. When this home's subscription names a `sessionId` and the session queue service is mounted, a taken message is also handed to it: `ctx.queue.publish('network:<brokerId>:<queueId>', { text: body, sender, messageId, queueRef }, { 'dsh-queue-network': <JSON of `{ sender, queueRef, messageId }`> }, deliverUntil − receivedAt, 'network-queue')`, and the entry is `injected`; without a session or without the service it stays `pending`. [dsh-queue](../../queue/queue/README.md) lifts that header onto the source of the `user/message` it delivers, so the session log names the external message as `source.network = { sender, queueRef, messageId }` beside the `queue` plugin source and never only by its text. Whether the session wakes is the session queue's own relation on that topic, which this package does not create. A failed hand-off fails the pass and leaves the copy pending.

## Reading the inbox

`readInbox({ after?, limit? })` returns this instance's inbox entries in arrival order, those with a `seq` greater than `after` (`0` by default), at most `limit` of them (`50` by default, `500` at most). Reading marks nothing: an entry stays as it landed until retention removes it. The authority's `queue.read` permit over `{ via: 'network-queue', action: 'inbox', networkId }` is consumed here, with this instance as the executor.

`subscribe(queueRef, { sessionId? })` and `unsubscribe(queueRef)` are durable here and at the broker. Both ask for a `queue.subscribe` permit with the broker as executor, over `{ via: 'network-queue', action: 'subscribe' | 'unsubscribe', queue }`; the broker records or removes the subscriber with the open admissions of its path as its own snapshot holds them now, and the home records its own subscription with the session id. A queue this instance brokers and is not subscribed to is left as it is by `unsubscribe`.

An instance a broker cannot push to pulls instead. `pull(queueRef, after)` asks for a `queue.read` permit over `{ via: 'network-queue', action: 'pull', queue, after }` and calls `networkQueue/pull`; `after` is the first offset still wanted, `0` for a fresh reader. The broker answers the messages addressed to the reader that are neither skipped nor acknowledged nor expired, at most 64 of them, with `through`, the `after` the next pull passes; every entry of the page then lands in the inbox exactly as a pushed one does. `ack(queueRef, through)` advances the reader's cursor over `{ via: 'network-queue', action: 'ack', queue, through }`: `through` is the first offset the reader has not accounted for, the cursor never moves backwards, and the broker stops delivering anything below it.

## Audit

`auditRead(queueRef, { fromOffset, toOffset?, reason })` reads one inclusive range of the log, at most 64 offsets, for a reason of one line up to 1024 characters. An absent `toOffset` ends the range 64 offsets after `fromOffset`, so one call reads one page from wherever it starts. It asks for a `queue.audit` permit with the broker as executor over `{ via: 'network-queue', action: 'audit', queue, fromOffset, toOffset }`, the end being the one the range names or the page supplies, and calls `networkQueue/audit`, in-process or through the link port. Only the broker and its ancestors may audit, judged against the broker's own snapshot. The outcomes never collapse into an empty page: a range that starts past the end of the log is `INVALID_COMMAND`, `toOffset` beyond the end is cut to the last offset, a range with a missing offset is `RETENTION_GAP`, an unregistered or closed queue is `NOT_FOUND`, and a caller that holds the registration without the right is `DENIED`. Every read is written durably before the page or the refusal leaves: caller, queue, requested range, reason, time, outcome (`granted`, `denied`, or `retention-gap`), and count. The answer is `{ entries: [{ offset, sender, messageId, target, body, acceptedAt, deliverUntil }], audit: { caller, reason, at, fromOffset, toOffset, count } }`.

## Remote names and the link port

| Remote | Method | Answer |
|---|---|---|
| `networkQueue/publish` | `publishOverLink` | `{ offset }` |
| `networkQueue/deliver` | `deliver` | `{ state: 'pending' \| 'injected' }` or `{ state: 'skipped', skipReason }` |
| `networkQueue/pull` | `pullOverLink` | `{ entries: [{ envelope, offset, paths }], through }` |
| `networkQueue/ack` | `ackOverLink` | `{ through }` |
| `networkQueue/subscribe` | `subscribeOverLink` | nothing |
| `networkQueue/unsubscribe` | `unsubscribeOverLink` | nothing |
| `networkQueue/audit` | `auditOverLink` | the page and the record of the read |

Every Remote requires the `harniverse.network` capability, rebuilds its parameter object field by field, and carries a refusal onto the wire as `RemoteError('network-failed', …)` with the `NetworkError` reason and retry class in its details. The actor of `pull`, `ack`, `subscribe`, `unsubscribe`, and `audit` is the permit's `actorId`, trusted once the authority has verified the root's signature over the whole token; anything that is not a permit is `INVALID_PROOF`, and offline leases are not accepted. [dsh-network-authority](../network-authority/README.md) owns the permit.

The cross-instance transport is the network authority's business channel. The service reads `ctx.get('networkLinks')`, the `NetworkLinks` that [dsh-network-authority](../network-authority/README.md) provides wherever it is mounted: `link(instanceId)` enrolls at the target instance, on the root's control origin for the root or on the address another node registered, and answers a link whose `invoke(method, params)` calls one Remote, with `method` the full Remote name. A refusal of `invoke` that carries a `NetworkError` is the peer's refusal and keeps its reason; an instance the link cannot enroll at or reach, the link's own `AUTHORITY_UNAVAILABLE`, a call that fails for any other reason, and a composition that provides no link service at all are `BROKER_UNAVAILABLE` for the caller, and an answer that does not parse is `INVALID_COMMAND`.

## Retention and the disk budget

`retentionMs`, when set, bounds how long the broker keeps a message after it was accepted. Every delivery pass sweeps first: messages accepted `retentionMs` or more ago are deleted with their sender id entries, which releases their ids and their share of the disk budget, and inbox entries received that long ago are deleted on the same pass. Absent, nothing is ever deleted. A message is no longer deliverable once a pass finds it past `deliverUntil`, and no longer auditable once the sweep removed it.

## Operational facts

`overview()` answers the facts a management page shows of this instance's queues, read from the store as it stands: nothing is authorized, nothing is written, and no Remote carries it. The answer is `{ queues: [{ queueId, nextOffset, pendingDeliveries, redeliveries, skipped: { expired, unsubscribed, pathClosed } }], inboxPending, inboxEntries, retentionGaps, keptBytes, diskBudgetBytes }`. `queues` holds one entry per queue this instance keeps a log for, by queue id: `nextOffset` is the commit pointer, `pendingDeliveries` the copies its log still holds as pending, `redeliveries` the failed attempts summed over its copies, delivered and skipped copies included, and `skipped` the copies skipped for good, by reason. `inboxPending` counts the inbox entries no session has taken and `inboxEntries` every entry, skipped ones included; `retentionGaps` counts the audit reads answered `RETENTION_GAP`; and `keptBytes` is the UTF-8 size of the bodies kept, against `diskBudgetBytes`.

## Config

| Key | Default | Meaning |
|---|---|---|
| `defaultDeliverMs` | `86400000` | The delivery window of a queue created without `deliverMs`. |
| `retentionMs` | — | How long the broker keeps a message after it was accepted, in milliseconds; absent keeps messages forever. |
| `diskBudgetBytes` | `268435456` | The total UTF-8 size of the message bodies the broker keeps; a publish beyond it is refused `BROKER_FULL` and nothing is evicted. |
| `deliverIntervalMs` | `5000` | How often pending deliveries are retried, in milliseconds; `0` disables the timer and leaves `flush()` as the only pass. |

## Acceptance coverage

Two acceptance rows of the instance network specification run on lane C in this suite: the real authority, the real queue service, and homes of their own reached over loopback through the authority's link, with a controllable clock and a carrier that can lose one answer or take a home offline. A node learns what its root committed by pulling, so a test pulls for it instead of waiting for the sync timer.

| Row | Clause | Test |
|---|---|---|
| T15 | the endpoint with no session lands one entry, loses the acknowledgement, and is not delivered twice; the entry reads back later | `t15-broadcast.spec.ts`: lands once at the endpoint that has no session and loses the acknowledgement, reads back later, and expires for the endpoint that left |
| T15 | the endpoint offline past the delivery window gets an expiry skip and no late delivery | the same test |
| T15 | the same message id with another body is refused; the original body is auditable | `t15-broadcast.spec.ts`: refuses the same message id with another body and keeps the original body auditable |
| T15 | a forged publisher does not change the authenticated sender | `t15-broadcast.spec.ts`: commits the sender a verified permit names, whatever a forged publisher wrote |
| T16 | the sibling is refused at every read | `t16-private-queue.spec.ts`: refuses the sibling at every read, and hands the root the body and the audit trail through the sub-broker while the root copies no body |
| T16 | the root gets the body and the audit trail through the sub-broker and copies no body itself | the same test |
| T16 | broker offline, retention gap, and disk full are three distinct answers, never an empty history | `t16-private-queue.spec.ts`: answers an offline broker, a retention gap, and a full disk as three distinct results, never an empty history |

## Verification

From the repository root:

```sh
node_modules/.bin/vitest run packages/network/network-queue
```

## Model Experience

### A network message handed to a subscribed session

#### What the model sees

Only a message that landed in the inbox while this instance was subscribed with a `sessionId`: the `text` of the session queue delivery is the `body` the sender published, as UTF-8 text, and the delivery's payload carries `sender`, `messageId`, and `queueRef` beside it. [dsh-queue](../../queue/queue/README.md) renders that delivery in its own envelope, and its `user/message` source carries the same three as `network`, so the session log tells an external message from a local prompt without reading its text. A message that only sits in the inbox reaches the model solely through the tool or Remote a consumer reads it with.

#### Token effect

Conditional: one session queue delivery per landed message, sized by the sender's `body`, which is bounded by the 262144 serialized bytes of its envelope. Nothing while no message lands, and nothing for a message refused as `expired`, `unsubscribed`, or `path-closed`.

#### KV Cache effect

Append-only, like any other session queue delivery: the delivery joins the session log at the tail, a running session takes it at its next step boundary, and no earlier prefix changes. A message that stays in the inbox without a session alters no request.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — the root needs a rule covering the `queue.*` actions on itself before it can broker, publish, read its inbox, subscribe, or audit; a network whose owner issued none answers `DENIED` at the first permit, because the authority issues nothing without a matching rule.
- **Consumer-visible gap** — `sessionId` hands a landed message to the session queue but does not subscribe the session to the topic `network:<brokerId>:<queueId>`; a session wakes only while it holds that relation in dsh-queue.
- **Consumer-visible gap** — `auditRead` on a closed queue answers `NOT_FOUND` although its log and audit records are kept; no operation of this service reads that log again.
- **Consumer-visible gap** — a sibling's `auditRead` answers `NOT_FOUND` rather than `DENIED`: the sibling's read domain does not hold the registration, so the queue cannot be resolved before the broker is asked. `DENIED` is recorded only for a caller that holds the registration without the right, such as a descendant.
- **Consumer-visible gap** — the root cannot close another broker's queue through `closeQueue`, because `queue.close` names the queue id alone and the root resolves it under the signing instance.
- **Maintainer constraint** — an unreachable recipient is retried on every interval with no backoff, and each retry costs one `queue.read` permit at the root; compose `deliverIntervalMs` for the slowest recipient a network expects.
- **Maintainer constraint** — compose one queue row per home: the storage domain is single-open, and a second row fails to mount.
- **Maintainer constraint** — the header `dsh-queue-network` is a contract with dsh-queue, which lifts it onto the delivered user message's source; the field rides there beside the typed plugin source and is read back through dsh-queue's `networkProvenanceOf`.
