# @deepseek-ai/dsh-tool-network-queue

English | [中文](README.zh.md)

The model-facing `network_queue` tool over the [instance network queue](../network-queue/README.md) service (`ctx.networkQueue`): it registers a queue this instance brokers, closes one, publishes a message as this instance, reads the inbox, acknowledges what this instance accounted for, and audits one range of a queue's log. The tool owns the model-facing schema and rendering only; every permit, commit, and refusal stays with the network authority and the queue service, which refuse what this instance holds no basis for whether or not the tool is mounted.

## Tool surface

Registers one tool (name configurable, default `network_queue`) plus a usage-policy prompt section at order 120, after the `network_topology` and `network_relation` tools, restricting it to queues the user explicitly named.

| Operation | Arguments | Answer |
|---|---|---|
| `create` | `queueId`; optional `deliverMs`, `basis` | the registered queue: `networkId`, `brokerId`, `queueId` |
| `close` | `networkId`, `brokerId`, `queueId`, `reason` | the queue |
| `publish` | `networkId`, `brokerId`, `queueId`, `messageId`, `body`; optional `target`, `deliverUntil` | the queue, the `messageId`, and the `offset` the message was committed at |
| `readInbox` | optional `after`, `limit` | `inbox`: the messages this instance received, each with its queue, arrival number, state, and skip reason |
| `ack` | `networkId`, `brokerId`, `queueId`, `through` | the queue and the cursor now in force, `through` |
| `audit` | `networkId`, `brokerId`, `queueId`, `fromOffset`, `toOffset`, `reason` | `entries`: one page of the log, and `audit`: the record of the read |

Every operation is one call of the service method that carries the same meaning: `createQueue`, `closeQueue`, `publish`, `readInbox`, `ack`, and `auditRead`. The output is one flat JSON object per operation, told apart by `operation`; the rendered text is a compact summary, one line per inbox message or log entry with the message body under it. A field an operation needs and the model left out fails the call before anything is sent, naming the field. A refusal of the network is reported as `network_queue: <reason> — <detail>`, for example `NOT_FOUND — unknown queue` or `DENIED — the queue is closed`. `readInbox` returns the entries whose arrival number is greater than `after` (`0` by default), at most `limit` of them (`50` by default, `500` at most); `audit` reads one inclusive range of at most 64 offsets. The service's link-side methods and its delivery loop (`*OverLink`, `deliver`, `flush`), and its subscription and pull operations, are not exposed: the transport and the owner drive those.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `toolName` | `network_queue` | The model-facing name of the tool. |

The queue service is not part of this package. The application mounts [`@deepseek-ai/dsh-network-queue`](../network-queue/README.md) beside the network authority and the storage it keeps, and the tool reads the service optionally through `ctx.get`. A composition that mounts none registers the tool all the same, and every call answers an error result naming the missing service; nothing escapes the tool registry. A home bound to no network answers the network's own refusal, `AUTHORITY_UNAVAILABLE`, and the root needs a rule covering the `queue.*` actions on itself before it can broker, publish, receive, or audit, exactly as the service's README says.

## Events

None; the tool registers no Session events of its own. Every call is an ordinary tool row in the session log.

## Verification

`tests/queue-tool.spec.ts` drives every operation over a scripted queue service: the call each operation makes, the canonical value and the rendered text, the missing-field errors, a composition without the service, the refusals of the network beside a defect of the service, schema-level argument validation, the usage-policy section at its order, and fiber disposal. `tests/loader-composition.spec.ts` boots the tool through the real Loader beside the real storage, authority, and queue service, drives a queue through its life as the model sees it, takes the tool's name from the row, unloads it with its row, and reads the durable records the run left. `tests/invariant.spec.ts` registers the package's empty invariant companion.

## Model Experience

### Operating the queues of the network

#### What the model sees

One `network_queue` tool whose `operation` selects what it does: `create`, `close`, `publish`, `readInbox`, `ack`, or `audit`, each reading the fields its description names. The result is a compact summary: the registered queue, the offset a message was committed at, the messages of the inbox with their sender, state, and body, the acknowledgement cursor, or one audited range of the log with the record of the read. A refusal names the reason of the network, such as `DENIED` or `NOT_FOUND`, with the root's short detail. The usage policy restricts the tool to queues the user explicitly asked about.

#### Token effect

The tool description and its sixteen parameters are part of the tool catalog on every request where the tool is visible, and the usage policy is one short system-prompt section. Each call enters the log once, as one tool row whose rendered text carries the message bodies it read or audited, bounded by the page sizes of the service (`500` inbox entries, `64` log entries).

#### KV Cache effect

Append-only: the result of a call joins the session log at the tail and no earlier prefix changes. Mounting the tool changes the tool catalog and the system prompt of the next request, which starts a new cache prefix once.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — `subscribe`, `unsubscribe`, and `pull` are not operations of the tool: a session is subscribed through the service or its owner, and an instance a broker cannot push to pulls through the service. Upgrade trigger: a model-facing need to hand a landed message to a session, or to drain a queue the broker cannot reach.
- **Consumer-visible gap** — the rendered text carries every body of the page it read; a page of large messages is bounded by the envelope size and the page sizes of the service, not by the tool. Upgrade trigger: a composition without the tool-result retention consumer reporting oversized results.
- **Maintainer constraint** — the parameter descriptions state the bounds of the service (`500` inbox entries, `64` audit offsets, `1024` reason characters) as literals; the constants of the service are not imported, so a bound that changes there is a description and README change here.
