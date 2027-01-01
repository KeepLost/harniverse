/**
 * The model-facing network transfer tool. `network_transfer` submits one operation of the instance network transfer
 * as this home: request the transfer of one file between two instances of this instance's network, or read, cancel,
 * withdraw, or re-authorize a transfer already requested. The tool owns the model-facing schema and rendering only:
 * every permit, pin, ticket, and chunk stays with the transfer service and the root's committer, which refuse what
 * this home holds no basis for whether or not the tool is mounted. The coordinator's ticket never reaches a model:
 * a transfer is named by its id, and the service is handed the ticket it holds itself.
 * @module @deepseek-ai/dsh-tool-network-transfer
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  TransferPause,
  TransferReceipt,
  TransferRecord,
  TransferRequestInput,
  TransferStatus,
  TransferTerminal,
} from '@deepseek-ai/dsh-network-transfer'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
// Declaration merge only: makes ctx.systemPrompt visible for the section registration.
import type {} from '@deepseek-ai/dsh-system-prompt'
import z from '@deepseek-ai/schemastery'

/** Stable Cordis plugin name. */
export const name = 'tool-network-transfer'

/** Tool registration plus the usage-policy prompt section. */
export const inject = ['tools', 'systemPrompt']

/** Tool configuration. */
export interface Config {
  /** The model-facing name of the transfer tool (default `network_transfer`). */
  toolName?: string
}

/** Loader validation for the tool row. */
export const Config: z<Config> = z.object({
  toolName: z.string().default('network_transfer'),
})

type ResolvedConfig = Required<Config>

/** The transfer operations the tool submits, each named as the transfer service names it. */
const TRANSFER_OPERATIONS = ['request', 'status', 'cancel', 'withdraw', 'reauthorize'] as const

/** Where a transfer stands, as the transfer service reports it. */
const TRANSFER_STATES = ['authorized', 'copying', 'committed', 'cancelled', 'failed'] as const

/** Prompt order of the usage policy, after the relation tool's. */
const POLICY_ORDER = 121

/** Arguments of the transfer tool; each operation reads its own fields. */
interface TransferArgs {
  operation: (typeof TRANSFER_OPERATIONS)[number]
  transferId?: string | undefined
  sourceId?: string | undefined
  exportCollection?: string | undefined
  exportPath?: string | undefined
  destId?: string | undefined
  importCollection?: string | undefined
  name?: string | undefined
}

/** The flat outcome of one transfer operation: what the service answered, without its ticket. */
interface TransferValue {
  /** The operation this value answers. */
  operation: (typeof TRANSFER_OPERATIONS)[number]
  transferId: string
  state: (typeof TRANSFER_STATES)[number]
  sourceId: string
  destId: string
  /** Identity of the object version the source pinned. */
  objectId: string
  /** Size of the object in bytes. */
  size: number
  /** Unpadded base64url SHA-256 of the object. */
  sha256: string
  /** Unix milliseconds of the state this value reports. */
  at: number
  /** The instance that coordinates the transfer; present where the operation answers the record. */
  coordinatorId?: string
  /** The controlled collection the source serves the file from. */
  exportCollection?: string
  /** The file inside that collection, relative to its root. */
  exportPath?: string
  /** The controlled collection the destination imports into. */
  importCollection?: string
  /** The file name the object is published under at the destination. */
  name?: string
  /** Unix milliseconds the coordinator's ticket goes stale. */
  expiresAt?: number
  /** Bytes the destination holds; present only for `status`. */
  receivedBytes?: number
  /** Why the copy waits, as the service names it; present while the transfer waits in `authorized`. */
  pausedReason?: string
  pausedDetail?: string
  pausedAt?: number
  /** Why the transfer ended before it committed; present in `cancelled` and `failed`. */
  terminalReason?: string
  terminalDetail?: string
  terminalAt?: number
}

/** The transfer service, as far as the tool reads it. */
interface Transfer {
  request(input: TransferRequestInput): Promise<TransferRecord>
  reauthorize(transferId: string): Promise<TransferRecord>
  status(transferId: string): Promise<TransferStatus>
  cancel(transferId: string): Promise<TransferReceipt>
  /** The coordinator's withdrawal, over the ticket the service holds. */
  withdraw(ticket: unknown): Promise<TransferRecord>
}

/** The transfer service of this composition, or a failure naming it where none is mounted. */
function transferOf(ctx: Context, tool: string): Transfer {
  const service: Transfer | undefined = ctx.get('networkTransfer')
  if (service === undefined) throw new Error(`${tool}: this composition mounts no network transfer service (networkTransfer)`)
  return service
}

/** The value one operation needs, or a failure naming the field the model left out. */
function needed(value: string | undefined, tool: string, subject: string, field: string): string {
  if (value === undefined || value === '') throw new Error(`${tool}: ${subject} needs ${field}`)
  return value
}

/** The fields of a request, as the model names them. */
type RequestField = 'sourceId' | 'exportCollection' | 'exportPath' | 'destId' | 'importCollection' | 'name'

/** Build the request one transfer call submits, refusing only what the model left out; the service judges the rest. */
function requestOf(args: TransferArgs, tool: string): TransferRequestInput {
  const field = (name: RequestField): string => needed(args[name], tool, 'request', name)
  return {
    sourceId: brandString<TransferRequestInput['sourceId']>(field('sourceId')),
    exportRef: { collection: field('exportCollection'), path: field('exportPath') },
    destId: brandString<TransferRequestInput['destId']>(field('destId')),
    importCollection: field('importCollection'),
    name: field('name'),
  }
}

/** The transfer one call names, or a failure where the model left its id out. */
function transferIdOf(args: TransferArgs, tool: string): string {
  return needed(args.transferId, tool, args.operation, 'transferId')
}

/** Why a copy waits, as the flat value carries it. */
function pausedOf(pause: TransferPause | undefined): Pick<TransferValue, 'pausedReason' | 'pausedDetail' | 'pausedAt'> {
  if (pause === undefined) return {}
  return {
    pausedReason: pause.reason,
    pausedAt: pause.at,
    ...(pause.detail === undefined ? {} : { pausedDetail: pause.detail }),
  }
}

/** Why a transfer ended before it committed, as the flat value carries it. */
function terminalOf(
  terminal: TransferTerminal | undefined,
): Pick<TransferValue, 'terminalReason' | 'terminalDetail' | 'terminalAt'> {
  if (terminal === undefined) return {}
  return {
    terminalReason: terminal.reason,
    terminalAt: terminal.at,
    ...(terminal.detail === undefined ? {} : { terminalDetail: terminal.detail }),
  }
}

/** The record one operation answered, flattened and without its ticket. */
function recordValue(operation: TransferValue['operation'], record: TransferRecord): TransferValue {
  const { collection, path } = record.exportRef
  return {
    operation,
    transferId: record.transferId,
    state: record.state,
    sourceId: record.sourceId,
    destId: record.destId,
    objectId: record.object.objectId,
    size: record.object.size,
    sha256: record.object.sha256,
    at: record.updatedAt,
    coordinatorId: record.coordinatorId,
    exportCollection: collection,
    exportPath: path,
    importCollection: record.importCollection,
    name: record.name,
    expiresAt: record.ticket.expiresAt,
    ...pausedOf(record.paused),
    ...terminalOf(record.receipt?.terminal),
  }
}

/** The receipt a cancellation answered, flattened. */
function receiptValue(operation: TransferValue['operation'], receipt: TransferReceipt): TransferValue {
  return {
    operation,
    transferId: receipt.transferId,
    state: receipt.state,
    sourceId: receipt.sourceId,
    destId: receipt.destId,
    objectId: receipt.object.objectId,
    size: receipt.size,
    sha256: receipt.sha256,
    at: receipt.at,
    ...pausedOf(receipt.paused),
    ...terminalOf(receipt.terminal),
  }
}

/** The states that end a transfer. */
const ENDED_STATES: ReadonlySet<string> = new Set(['committed', 'cancelled', 'failed'])

/** The states that end a transfer without publishing it; a committed transfer reports the bytes it holds. */
const UNPUBLISHED_STATES: ReadonlySet<string> = new Set(['cancelled', 'failed'])

/** One reason with its optional context, as a sentence clause. */
function clause(reason: string, detail: string | undefined): string {
  return detail === undefined ? reason : `${reason} (${detail})`
}

/** Render one transfer as the model reads it: where it stands, its progress, and why a copy waits or ended. */
function renderTransfer(value: TransferValue): string {
  const lines = [
    `Transfer ${value.transferId} from ${value.sourceId} to ${value.destId} (${String(value.size)} bytes) is ${value.state}.`,
  ]
  if (value.receivedBytes !== undefined && !UNPUBLISHED_STATES.has(value.state)) {
    lines.push(`${String(value.receivedBytes)} of ${String(value.size)} bytes received.`)
  }
  if (value.pausedReason !== undefined) lines.push(`The copy waits: ${clause(value.pausedReason, value.pausedDetail)}.`)
  if (value.terminalReason !== undefined) lines.push(`It ended as ${clause(value.terminalReason, value.terminalDetail)}.`)
  if (value.operation === 'request' && !ENDED_STATES.has(value.state)) {
    lines.push('The destination copies it in the background; read its progress with operation "status".')
  }
  return lines.join(' ')
}

/** The pending-state card of one transfer call, titled by its operation. */
function presentTransferCall(args: TransferArgs, tool: string): ToolCallView {
  const { operation, ...rest } = args
  return { card: 'generic', title: `${tool}: ${operation}`, rawInput: operation === 'request' ? rest : rest.transferId }
}

/** The completed-state card keeps its pending title. */
function presentTransferResult(): ToolResultView {
  return { card: 'generic' }
}

/** The model-facing contract of the transfer tool, embedded in its description. */
const DESCRIPTION = `Move one file between two instances of this instance's network, or follow, end, or re-authorize a transfer already requested. Each call submits one operation of this home's transfer service and reports what the network decided: every permit is the root's, and a refusal is reported as it stands.

- \`request\`: ask for one transfer as its coordinator, the instance that stands nearest above both ends, an end itself included (\`sourceId\`, \`exportCollection\`, \`exportPath\`, \`destId\`, \`importCollection\`, \`name\`). The source pins the file, the destination reserves the name, and the call returns once both ends authorized; the bytes then copy in the background.
- \`status\`: read one transfer (\`transferId\`): its state, the bytes the destination holds, why a copy waits, or why it ended.
- \`cancel\`: end one live transfer from any party (\`transferId\`); a transfer that already ended answers its recorded outcome and deletes nothing.
- \`withdraw\`: end one transfer as its coordinator after an admission was withdrawn (\`transferId\`).
- \`reauthorize\`: as the coordinator, issue a fresh ticket for a transfer whose copy waits on an expired one (\`transferId\`); a transfer that already ended answers its record unchanged.

A transfer stands in \`authorized\` (waiting, or ready to copy), \`copying\`, or one of the terminal \`committed\`, \`cancelled\`, and \`failed\`. Failures name the closed network reason (for example DENIED, NOT_FOUND, DEST_EXISTS, NO_SPACE, AUTHORITY_UNAVAILABLE) with a short detail.`

/** Usage policy of the transfer tool, as a prompt section. */
function policyOf(tool: string): string {
  return `Use the ${tool} tool ONLY when the user explicitly asks to move a file from one instance of this network to another, or to follow, cancel, withdraw, or re-authorize such a transfer. Name the instances, the file, and the destination the user named, and report a refusal as it stands instead of working around it.`
}

export function apply(ctx: Context, config: Config): void {
  // schemastery (the exported Config schema) has already filled the defaulted field.
  const { toolName } = config as ResolvedConfig
  ctx.systemPrompt.section({ name: `tool:${toolName}`, order: POLICY_ORDER, tools: [toolName], text: policyOf(toolName) })
  ctx.tools.register(defineTool({
    name: toolName,
    sdk: {
      module: 'network', name: toolName === 'network_transfer' ? 'transfer' : toolName,
      overview: 'To move a file between instances, request a transfer and check its status.',
    },
    description: DESCRIPTION,
    parameters: {
      operation: { type: 'string', required: true, enum: [...TRANSFER_OPERATIONS], description: 'The transfer operation to submit.' },
      transferId: { type: 'string', description: 'status, cancel, withdraw, or reauthorize: the transfer, by the id request answered.' },
      sourceId: { type: 'string', description: 'request: the instance that holds the file. This instance coordinates only where it is the nearest common ancestor of the two ends, an end included.' },
      exportCollection: { type: 'string', description: 'request: the controlled collection the source serves the file from.' },
      exportPath: { type: 'string', description: 'request: the file inside that collection, as a path relative to the root of the collection.' },
      destId: { type: 'string', description: 'request: the instance that receives the file.' },
      importCollection: { type: 'string', description: 'request: the controlled collection the destination imports into.' },
      name: { type: 'string', description: 'request: the file name the object is published under at the destination: one name without separators.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          operation: { type: 'string', required: true, enum: [...TRANSFER_OPERATIONS] },
          transferId: { type: 'string', required: true },
          state: { type: 'string', required: true, enum: [...TRANSFER_STATES] },
          sourceId: { type: 'string', required: true },
          destId: { type: 'string', required: true },
          objectId: { type: 'string', required: true },
          size: { type: 'integer', required: true },
          sha256: { type: 'string', required: true },
          at: { type: 'integer', required: true },
          coordinatorId: { type: 'string' },
          exportCollection: { type: 'string' },
          exportPath: { type: 'string' },
          importCollection: { type: 'string' },
          name: { type: 'string' },
          expiresAt: { type: 'integer' },
          receivedBytes: { type: 'integer' },
          pausedReason: { type: 'string' },
          pausedDetail: { type: 'string' },
          pausedAt: { type: 'integer' },
          terminalReason: { type: 'string' },
          terminalDetail: { type: 'string' },
          terminalAt: { type: 'integer' },
        },
      },
      render: (_args: TransferArgs, value: TransferValue): ContentBlock[] => [{ type: 'text', text: renderTransfer(value) }],
    },
    async execute(args: TransferArgs): Promise<TransferValue> {
      const service = transferOf(ctx, toolName)
      switch (args.operation) {
        case 'request':
          return recordValue(args.operation, await service.request(requestOf(args, toolName)))
        case 'status': {
          const status = await service.status(transferIdOf(args, toolName))
          return { ...recordValue(args.operation, status.transfer), receivedBytes: status.receivedBytes }
        }
        case 'cancel':
          return receiptValue(args.operation, await service.cancel(transferIdOf(args, toolName)))
        case 'withdraw': {
          const id = transferIdOf(args, toolName)
          // The service withdraws over the ticket it holds; the model names the transfer by its id alone.
          return recordValue(args.operation, await service.withdraw((await service.status(id)).transfer.ticket))
        }
        case 'reauthorize':
          return recordValue(args.operation, await service.reauthorize(transferIdOf(args, toolName)))
      }
    },
    presentCall: args => presentTransferCall(args, toolName),
    presentResult: () => presentTransferResult(),
  }))
}
