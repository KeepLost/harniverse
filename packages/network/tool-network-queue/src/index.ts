/**
 * The model-facing `network_queue` tool over the instance network queue service (`ctx.networkQueue`, mounted by
 * `@deepseek-ai/dsh-network-queue`): register a queue this instance brokers, close one, publish a message as this
 * instance, read the inbox, acknowledge what this instance accounted for, and audit one range of a queue's log.
 * The tool owns the model-facing schema and rendering only: every permit, commit, and refusal stays with the network
 * authority and the queue service, which refuse what this instance holds no basis for whether or not the tool is
 * mounted. The service is read optionally; a composition that mounts none answers an error naming it.
 * @module @deepseek-ai/dsh-tool-network-queue
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { NetworkError, type NetworkId, type NetworkNodeId, type NetworkRuleId } from '@deepseek-ai/dsh-network-governance'
import type {
  InboxEntry,
  NetworkQueue,
  QueueAuditEntry,
  QueueAuditSummary,
  QueueCreateOptions,
  QueueInboxQuery,
  QueuePublishInput,
  QueueRef,
  QueueSkipReason,
} from '@deepseek-ai/dsh-network-queue'
// Declaration merge only: types the optional network queue service the tool calls.
import type {} from '@deepseek-ai/dsh-network-queue'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
// Declaration merge only: makes ctx.systemPrompt visible for the section registration.
import type {} from '@deepseek-ai/dsh-system-prompt'
import z from '@deepseek-ai/schemastery'

/** Stable Cordis plugin name. */
export const name = 'tool-network-queue'

/** Tool registration plus the usage-policy prompt section. */
export const inject = ['tools', 'systemPrompt']

/** Network queue tool configuration. */
export interface Config {
  /** The model-facing name of the queue tool (default `network_queue`). */
  toolName?: string
}

/** Loader validation for the tool row. */
export const Config: z<Config> = z.object({
  toolName: z.string().default('network_queue'),
})

type ResolvedConfig = Required<Config>

/** The operations the queue tool submits, each named as the queue service names its method. */
const OPERATIONS = ['create', 'close', 'publish', 'readInbox', 'ack', 'audit'] as const

/** The operations that name one registered queue. */
type QueueOperation = Exclude<(typeof OPERATIONS)[number], 'create' | 'readInbox'>

/** The model-facing contract of the queue tool, embedded in its description. */
const DESCRIPTION = `Operate the message queues of this instance's network, as this instance: register a queue this instance brokers, close one it brokers, publish a message, read what this instance received, acknowledge it, and audit a queue's log. Every operation is judged by the network's root against what this instance holds, and a refusal is reported as it stands.

- \`create\`: register a queue this instance brokers (\`queueId\`, optional \`deliverMs\`, and \`basis\` when this instance is not the root). Answers the queue's \`networkId\`, \`brokerId\`, and \`queueId\`, which every other operation names.
- \`close\`: stop publishing to a queue this instance brokers; its log and audit records stay (\`networkId\`, \`brokerId\`, \`queueId\`, \`reason\`).
- \`publish\`: send one message as this instance (\`networkId\`, \`brokerId\`, \`queueId\`, \`messageId\`, \`body\`; optional \`target\` for one instance, \`deliverUntil\`). Answers the offset the message was committed at.
- \`readInbox\`: read the messages this instance received, in arrival order (optional \`after\`, \`limit\`). Reading marks nothing.
- \`ack\`: tell the broker that this instance accounted for everything below \`through\` on one queue, so it is not delivered again (\`networkId\`, \`brokerId\`, \`queueId\`, \`through\`).
- \`audit\`: read one range of a queue's log, for a reason the broker records (\`networkId\`, \`brokerId\`, \`queueId\`, \`fromOffset\`, \`toOffset\`, \`reason\`).

Failures name the closed network reason (for example NOT_FOUND, DENIED, INVALID_COMMAND, BROKER_UNAVAILABLE) with the root's short detail.`

/** Arguments of the queue tool; each operation reads its own fields. */
interface QueueArgs {
  operation: (typeof OPERATIONS)[number]
  queueId?: string | undefined
  networkId?: string | undefined
  brokerId?: string | undefined
  deliverMs?: number | undefined
  basis?: string | undefined
  reason?: string | undefined
  messageId?: string | undefined
  body?: string | undefined
  target?: string | undefined
  deliverUntil?: number | undefined
  after?: number | undefined
  limit?: number | undefined
  through?: number | undefined
  fromOffset?: number | undefined
  toOffset?: number | undefined
}

/** The three fields that name one queue, as every operation but `readInbox` reports it. */
interface QueueFields {
  networkId: string
  brokerId: string
  queueId: string
}

/** One message as it sits in this instance's inbox, its queue flattened into its fields. */
interface InboxEntryValue extends QueueFields {
  seq: number
  offset: number
  messageId: string
  sender: string
  body: string
  receivedAt: number
  state: InboxEntry['state']
  /** Why the message was not taken; present only on a skipped entry. */
  skipReason?: QueueSkipReason
}

/** One message of a queue's log, as one audit page lists it. */
interface AuditEntryValue {
  offset: number
  messageId: string
  sender: string
  /** `subscribers`, or the node id of the one instance the message is for. */
  target: string
  body: string
  acceptedAt: number
  deliverUntil: number
}

/** The structured outcome of one queue operation. */
type QueueValue =
  | ({ operation: 'create' } & QueueFields)
  | ({ operation: 'close' } & QueueFields)
  | ({ operation: 'publish'; messageId: string; offset: number } & QueueFields)
  | { operation: 'readInbox'; inbox: InboxEntryValue[] }
  | ({ operation: 'ack'; through: number } & QueueFields)
  | ({ operation: 'audit'; entries: AuditEntryValue[]; audit: QueueAuditSummary } & QueueFields)

/** The schema of the three fields that name one queue. */
const QUEUE_FIELDS = {
  networkId: { type: 'string', required: true, description: 'The network the queue belongs to.' },
  brokerId: { type: 'string', required: true, description: 'The instance that keeps the queue.' },
  queueId: { type: 'string', required: true, description: 'The queue\'s id inside its broker.' },
} as const

/** The canonical output: one flat object per operation, told apart by `operation`. */
const VALUE_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: { operation: { type: 'string', required: true, const: 'create' }, ...QUEUE_FIELDS },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: { operation: { type: 'string', required: true, const: 'close' }, ...QUEUE_FIELDS },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        operation: { type: 'string', required: true, const: 'publish' },
        messageId: { type: 'string', required: true },
        offset: { type: 'integer', required: true, description: 'The offset the message was committed at.' },
        ...QUEUE_FIELDS,
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        operation: { type: 'string', required: true, const: 'readInbox' },
        inbox: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              seq: { type: 'integer', required: true, description: 'Arrival number inside this instance.' },
              ...QUEUE_FIELDS,
              offset: { type: 'integer', required: true, description: 'The message\'s offset in its queue.' },
              messageId: { type: 'string', required: true },
              sender: { type: 'string', required: true, description: 'The instance that published the message.' },
              body: { type: 'string', required: true },
              receivedAt: { type: 'integer', required: true, description: 'Unix milliseconds of the arrival.' },
              state: { type: 'string', required: true, enum: ['pending', 'injected', 'skipped'] },
              skipReason: { type: 'string', enum: ['expired', 'unsubscribed', 'path-closed'] },
            },
          },
        },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        operation: { type: 'string', required: true, const: 'ack' },
        through: { type: 'integer', required: true, description: 'The acknowledgement cursor now in force.' },
        ...QUEUE_FIELDS,
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        operation: { type: 'string', required: true, const: 'audit' },
        entries: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              offset: { type: 'integer', required: true },
              messageId: { type: 'string', required: true },
              sender: { type: 'string', required: true },
              target: { type: 'string', required: true, description: 'Every subscriber, or the node id of the one instance.' },
              body: { type: 'string', required: true },
              acceptedAt: { type: 'integer', required: true, description: 'Unix milliseconds of the commit.' },
              deliverUntil: { type: 'integer', required: true, description: 'Unix milliseconds after which the message is not delivered.' },
            },
          },
        },
        audit: {
          type: 'object',
          required: true,
          additionalProperties: false,
          properties: {
            caller: { type: 'string', required: true, description: 'The instance that read.' },
            reason: { type: 'string', required: true },
            at: { type: 'integer', required: true, description: 'Unix milliseconds of the read.' },
            fromOffset: { type: 'integer', required: true, description: 'The first offset requested.' },
            toOffset: { type: 'integer', required: true, description: 'The last offset served.' },
            count: { type: 'integer', required: true, description: 'How many entries the page holds.' },
          },
        },
        ...QUEUE_FIELDS,
      },
    },
  ],
} as const

/** Usage policy of the queue tool, as a prompt section. */
function policy(tool: string): string {
  return `Use the ${tool} tool ONLY when the user explicitly asks to work with the message queues of this instance's network: register or close a queue, publish a message to one, read what this instance received, acknowledge it, or audit a queue's log. Name the queue the user named, publish only what the user asked to send, and report a refusal as it stands instead of working around it.`
}

/** The text one operation needs, or a failure naming the field the model left out. */
function text(value: string | undefined, tool: string, operation: string, field: string): string {
  if (value === undefined || value === '') throw new Error(`${tool}: ${operation} needs ${field}`)
  return value
}

/** The number one operation needs, or a failure naming the field the model left out. */
function count(value: number | undefined, tool: string, operation: string, field: string): number {
  if (value === undefined) throw new Error(`${tool}: ${operation} needs ${field}`)
  return value
}

/** The queue one operation names, built from the fields the model supplied; the service judges their form. */
function queueRefOf(args: QueueArgs, tool: string, operation: QueueOperation): QueueRef {
  return {
    networkId: brandString<NetworkId>(text(args.networkId, tool, operation, 'networkId')),
    brokerId: brandString<NetworkNodeId>(text(args.brokerId, tool, operation, 'brokerId')),
    queueId: text(args.queueId, tool, operation, 'queueId'),
  }
}

/** The three fields of one queue as the tool reports them. */
function fieldsOf(ref: QueueRef): QueueFields {
  return { networkId: ref.networkId, brokerId: ref.brokerId, queueId: ref.queueId }
}

/** The queue key the network itself uses: its network, broker, and queue id. */
function queueKey(fields: QueueFields): string {
  return `${fields.networkId}/${fields.brokerId}/${fields.queueId}`
}

/** One inbox entry with its queue flattened into its fields. */
function inboxValue(entry: InboxEntry): InboxEntryValue {
  return {
    ...fieldsOf(entry.queueRef),
    seq: entry.seq,
    offset: entry.offset,
    messageId: entry.messageId,
    sender: entry.sender,
    body: entry.body,
    receivedAt: entry.receivedAt,
    state: entry.state,
    ...entry.state === 'skipped' ? { skipReason: entry.skipReason } : {},
  }
}

/** One message of the log as the tool reports it: the target becomes `subscribers` or one node id. */
function auditValue(entry: QueueAuditEntry): AuditEntryValue {
  return {
    offset: entry.offset,
    messageId: entry.messageId,
    sender: entry.sender,
    target: entry.target === 'subscribers' ? entry.target : entry.target.id,
    body: entry.body,
    acceptedAt: entry.acceptedAt,
    deliverUntil: entry.deliverUntil,
  }
}

/**
 * Run one call of the queue service.
 * @param tool - the tool name, for the error a refusal becomes.
 * @param body - the service call.
 * @returns the service's answer.
 * @throws an `Error` naming the network's reason and detail when the service refuses; anything else propagates.
 */
async function call<T>(tool: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body()
  } catch (error) {
    // The service raises the network's own refusals as a NetworkError; anything else is a defect and passes as it is.
    if (error instanceof NetworkError) throw new Error(`${tool}: ${error.reason} — ${error.detail}`)
    throw error as Error
  }
}

// ---- Operations ----

/** Register one queue this instance brokers; the options are the ones the model named. */
async function createQueue(queue: NetworkQueue, args: QueueArgs, tool: string): Promise<QueueValue> {
  const options: QueueCreateOptions = {
    ...args.deliverMs === undefined ? {} : { deliverMs: args.deliverMs },
    ...args.basis === undefined ? {} : { basis: brandString<NetworkRuleId>(args.basis) },
  }
  const ref = await call(tool, () => queue.createQueue(text(args.queueId, tool, 'create', 'queueId'), options))
  return { operation: 'create', ...fieldsOf(ref) }
}

/** Close one queue this instance brokers. */
async function closeQueue(queue: NetworkQueue, args: QueueArgs, tool: string): Promise<QueueValue> {
  const ref = queueRefOf(args, tool, 'close')
  await call(tool, () => queue.closeQueue(ref, text(args.reason, tool, 'close', 'reason')))
  return { operation: 'close', ...fieldsOf(ref) }
}

/** Publish one message as this instance: to every subscriber, or to the one instance the model named. */
async function publishMessage(queue: NetworkQueue, args: QueueArgs, tool: string): Promise<QueueValue> {
  const ref = queueRefOf(args, tool, 'publish')
  const message: QueuePublishInput = {
    messageId: text(args.messageId, tool, 'publish', 'messageId'),
    ...args.target === undefined ? {} : { target: { kind: 'instance', id: brandString<NetworkNodeId>(args.target) } },
    body: text(args.body, tool, 'publish', 'body'),
    ...args.deliverUntil === undefined ? {} : { deliverUntil: args.deliverUntil },
  }
  const { offset } = await call(tool, () => queue.publish(ref, message))
  return { operation: 'publish', ...fieldsOf(ref), messageId: message.messageId, offset }
}

/** Read this instance's inbox from where the model asked to continue. */
async function readInbox(queue: NetworkQueue, args: QueueArgs, tool: string): Promise<QueueValue> {
  const query: QueueInboxQuery = {
    ...args.after === undefined ? {} : { after: args.after },
    ...args.limit === undefined ? {} : { limit: args.limit },
  }
  const inbox = await call(tool, () => queue.readInbox(query))
  return { operation: 'readInbox', inbox: inbox.map(inboxValue) }
}

/** Advance this instance's acknowledgement cursor on one queue. */
async function acknowledge(queue: NetworkQueue, args: QueueArgs, tool: string): Promise<QueueValue> {
  const ref = queueRefOf(args, tool, 'ack')
  const through = await call(tool, () => queue.ack(ref, count(args.through, tool, 'ack', 'through')))
  return { operation: 'ack', ...fieldsOf(ref), through }
}

/** Read one range of a queue's log, for the reason the model gave. */
async function auditLog(queue: NetworkQueue, args: QueueArgs, tool: string): Promise<QueueValue> {
  const ref = queueRefOf(args, tool, 'audit')
  const page = await call(tool, () => queue.auditRead(ref, {
    fromOffset: count(args.fromOffset, tool, 'audit', 'fromOffset'),
    toOffset: count(args.toOffset, tool, 'audit', 'toOffset'),
    reason: text(args.reason, tool, 'audit', 'reason'),
  }))
  return { operation: 'audit', ...fieldsOf(ref), entries: page.entries.map(auditValue), audit: page.audit }
}

// ---- Rendering and presentation ----

/** A count with its noun, in the number the count calls for. */
function counted(total: number, noun: string): string {
  return `${String(total)} ${noun}${total === 1 ? '' : 's'}`
}

/** One inbox entry on two lines: its place and state, then the message itself. */
function renderInboxEntry(entry: InboxEntryValue): string {
  const outcome = entry.skipReason === undefined ? entry.state : `skipped: ${entry.skipReason}`
  return `#${String(entry.seq)} ${queueKey(entry)} @${String(entry.offset)} from ${entry.sender} (${outcome}):\n${entry.body}`
}

/** One message of the log: who sent it, to whom, when it was accepted, and until when it is delivered. */
function renderAuditEntry(entry: AuditEntryValue): string {
  const to = entry.target === 'subscribers' ? 'to every subscriber' : `to ${entry.target}`
  return `@${String(entry.offset)} ${entry.messageId} from ${entry.sender} ${to}, accepted ${String(entry.acceptedAt)}, delivers until ${String(entry.deliverUntil)}:\n${entry.body}`
}

/** Render what one operation did, as the model reads it. */
function renderQueue(value: QueueValue): string {
  switch (value.operation) {
    case 'create':
      return `Registered queue ${value.queueId}, brokered by this instance (${value.brokerId}) in network ${value.networkId}.`
    case 'close':
      return `Closed queue ${queueKey(value)}: publishing to it stopped, and its log and audit records stay.`
    case 'publish':
      return `Published ${value.messageId} to queue ${queueKey(value)} at offset ${String(value.offset)}.`
    case 'readInbox':
      return value.inbox.length === 0
        ? 'The inbox holds no messages in that range.'
        : `Inbox: ${counted(value.inbox.length, 'message')}.\n${value.inbox.map(renderInboxEntry).join('\n')}`
    case 'ack':
      return `Acknowledgement cursor on queue ${queueKey(value)} now stands at ${String(value.through)}: everything below it is accounted for and is not delivered again.`
    case 'audit': {
      const page = value.audit
      const header = `Audit of queue ${queueKey(value)}, offsets ${String(page.fromOffset)} to ${String(page.toOffset)}: ${counted(page.count, 'message')}, read by ${page.caller} for "${page.reason}".`
      return value.entries.length === 0 ? header : `${header}\n${value.entries.map(renderAuditEntry).join('\n')}`
    }
  }
}

/** The pending-state card of one call, titled by its operation. */
function presentQueueCall(tool: string, args: QueueArgs): ToolCallView {
  const { operation, ...rest } = args
  return { card: 'generic', title: `${tool}: ${operation}`, rawInput: JSON.stringify(rest) }
}

/**
 * Register the queue tool and its usage-policy section.
 * @param ctx - plugin context carrying the tools and system prompt registries.
 * @param config - the tool row's configuration, its default filled by the exported `Config` schema.
 */
export function apply(ctx: Context, config: Config): void {
  // schemastery (the exported Config schema) has already filled the defaulted field.
  const { toolName } = config as ResolvedConfig
  ctx.systemPrompt.section({ name: `tool:${toolName}`, order: 120, tools: [toolName], text: policy(toolName) })
  ctx.tools.register(defineTool({
    name: toolName,
    sdk: {
      module: 'network', name: toolName === 'network_queue' ? 'queue' : toolName,
      overview: 'For reliable communication across instances, manage queues, publish messages and acknowledge deliveries.',
    },
    description: DESCRIPTION,
    parameters: {
      operation: { type: 'string', required: true, enum: [...OPERATIONS], description: 'The queue operation to run.' },
      queueId: {
        type: 'string',
        description: 'create: the id of the queue to register; every other operation: the queue\'s id as create reported it.',
      },
      networkId: { type: 'string', description: 'close, publish, ack, audit: the network the queue belongs to.' },
      brokerId: { type: 'string', description: 'close, publish, ack, audit: the instance that keeps the queue.' },
      deliverMs: {
        type: 'integer',
        description: 'create: the delivery window of the queue\'s messages in milliseconds, at least 1; omit for the network\'s default.',
      },
      basis: {
        type: 'string',
        description: 'create: for an instance that is not the root, the id of the rule the registration rests on; omit at the root.',
      },
      reason: { type: 'string', description: 'close or audit: one line saying why, at most 1024 characters.' },
      messageId: {
        type: 'string',
        description: 'publish: your id of the message, unique per sender inside the queue; letters, digits, dot, underscore, colon, or dash.',
      },
      body: { type: 'string', description: 'publish: the message text.' },
      target: { type: 'string', description: 'publish: the node id of the one instance the message is for; omit for every subscriber.' },
      deliverUntil: {
        type: 'integer',
        description: 'publish: Unix milliseconds after which the message is not delivered; omit for the queue\'s delivery window.',
      },
      after: { type: 'integer', description: 'readInbox: return the entries whose seq is greater; omit to start from the first.' },
      limit: { type: 'integer', description: 'readInbox: at most this many entries, 50 by default and 500 at most.' },
      through: {
        type: 'integer',
        description: 'ack: the first offset this instance has not accounted for; everything below it is acknowledged.',
      },
      fromOffset: { type: 'integer', description: 'audit: the first offset to read, inclusive.' },
      toOffset: { type: 'integer', description: 'audit: the last offset to read, inclusive; the range spans at most 64 offsets.' },
    },
    output: {
      schema: VALUE_SCHEMA,
      render: (_args: QueueArgs, value: QueueValue): ContentBlock[] => [{ type: 'text', text: renderQueue(value) }],
    },
    async execute(args: QueueArgs): Promise<QueueValue> {
      // The queue service is optional: a composition that mounts none reaches no queue, so the call fails naming it.
      const queue = ctx.get('networkQueue')
      if (queue === undefined) throw new Error(`${toolName}: the network queue service is not mounted in this composition`)
      switch (args.operation) {
        case 'create':
          return await createQueue(queue, args, toolName)
        case 'close':
          return await closeQueue(queue, args, toolName)
        case 'publish':
          return await publishMessage(queue, args, toolName)
        case 'readInbox':
          return await readInbox(queue, args, toolName)
        case 'ack':
          return await acknowledge(queue, args, toolName)
        case 'audit':
          return await auditLog(queue, args, toolName)
      }
    },
    presentCall: args => presentQueueCall(toolName, args),
    presentResult: (): ToolResultView => ({ card: 'generic' }),
  }))
}
