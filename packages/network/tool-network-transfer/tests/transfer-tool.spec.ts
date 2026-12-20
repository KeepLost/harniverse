/**
 * Transfer tool behavior over a scripted transfer service: every operation and the arguments it submits, missing-field
 * and missing-service errors, the flat value, rendering, presentation, and the usage-policy section.
 */

import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { CallId } from '@deepseek-ai/dsh-llm'
import type {
  TransferId,
  TransferObjectId,
  TransferPause,
  TransferReceipt,
  TransferRecord,
  TransferRequestInput,
  TransferState,
  TransferStatus,
  TransferTerminal,
  TransferTicket,
} from '@deepseek-ai/dsh-network-transfer'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as tool from '../src/index.ts'

const ID = '11111111-2222-4333-8444-555555555555'
const ROOT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const CHILD = '99999999-8888-4777-8666-555555555555'
const SHA = 'a'.repeat(43)
const NOW = 1_800_000_000_000

const OBJECT = { objectId: brandString<TransferObjectId>('object-1'), size: 3, sha256: SHA }

const TICKET: TransferTicket = {
  transferId: brandString<TransferId>(ID),
  coordinatorId: brandString<TransferRecord['coordinatorId']>(ROOT),
  coordinatorKey: 'coordinator',
  sourceId: brandString<TransferRecord['sourceId']>(ROOT),
  sourceKey: 'source',
  destId: brandString<TransferRecord['destId']>(CHILD),
  destKey: 'destination',
  object: OBJECT,
  chunkBytes: 4096,
  exportRef: { collection: 'exports', path: 'a.bin' },
  importCollection: 'incoming',
  name: 'a.bin',
  pathAdmissionIds: { source: [], dest: [] },
  revision: 7,
  expiresAt: NOW + 600_000,
  signature: 'signature',
}

/** One record as the service holds it, in the given state with the given facts. */
function aRecord(state: TransferState, facts: { paused?: TransferPause; receipt?: TransferReceipt } = {}): TransferRecord {
  return {
    transferId: brandString<TransferId>(ID),
    state,
    coordinatorId: brandString<TransferRecord['coordinatorId']>(ROOT),
    sourceId: brandString<TransferRecord['sourceId']>(ROOT),
    destId: brandString<TransferRecord['destId']>(CHILD),
    exportRef: { collection: 'exports', path: 'a.bin' },
    importCollection: 'incoming',
    name: 'a.bin',
    object: OBJECT,
    chunkBytes: 4096,
    ticket: TICKET,
    createdAt: NOW,
    updatedAt: NOW + 1,
    ...facts,
  }
}

/** One receipt as the service answers it, in the given state with the given facts. */
function aReceipt(state: TransferState, facts: { paused?: TransferPause; terminal?: TransferTerminal } = {}): TransferReceipt {
  return {
    transferId: brandString<TransferId>(ID),
    sourceId: brandString<TransferRecord['sourceId']>(ROOT),
    destId: brandString<TransferRecord['destId']>(CHILD),
    state,
    object: OBJECT,
    size: OBJECT.size,
    sha256: SHA,
    at: NOW + 2,
    ...facts,
  }
}

/** The identity every value of the scripted fixtures carries; each operation adds its own name and state. */
const IDENTITY = {
  transferId: ID,
  sourceId: ROOT,
  destId: CHILD,
  objectId: 'object-1',
  size: 3,
  sha256: SHA,
}

/** The record fields every record-based value carries. */
const RECORD_FIELDS = {
  ...IDENTITY,
  at: NOW + 1,
  coordinatorId: ROOT,
  exportCollection: 'exports',
  exportPath: 'a.bin',
  importCollection: 'incoming',
  name: 'a.bin',
  expiresAt: NOW + 600_000,
}

/** A scripted transfer service: records every call and answers what a test scripts. */
class ScriptedTransfer {
  readonly requests: TransferRequestInput[] = []
  readonly ids: string[] = []
  readonly tickets: unknown[] = []
  record: TransferRecord = aRecord('authorized')
  receipt: TransferReceipt = aReceipt('cancelled', { terminal: { reason: 'cancelled', at: NOW + 2 } })
  statusAnswer: TransferStatus = { state: 'authorized', receivedBytes: 0, transfer: aRecord('authorized') }
  failWith: Error | undefined = undefined

  async request(input: TransferRequestInput): Promise<TransferRecord> {
    this.requests.push(input)
    return this.answer(this.record)
  }

  async status(transferId: string): Promise<TransferStatus> {
    this.ids.push(transferId)
    return this.answer(this.statusAnswer)
  }

  async cancel(transferId: string): Promise<TransferReceipt> {
    this.ids.push(transferId)
    return this.answer(this.receipt)
  }

  async withdraw(ticket: unknown): Promise<TransferRecord> {
    this.tickets.push(ticket)
    return this.answer(this.record)
  }

  async reauthorize(transferId: string): Promise<TransferRecord> {
    this.ids.push(transferId)
    return this.answer(this.record)
  }

  private answer<T>(value: T): T {
    if (this.failWith !== undefined) throw this.failWith
    return value
  }
}

/** One model call as the registry answers it. */
interface Outcome {
  readonly isError: boolean
  readonly text: string
  /** The canonical value of a successful call. */
  readonly value: unknown
}

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/** Boot the tool over one scripted transfer service, which `'none'` leaves unmounted. */
async function setup(service: ScriptedTransfer | 'none' = new ScriptedTransfer(), config: tool.Config = {}): Promise<{
  ctx: Context
  fiber: { dispose(): Promise<void> }
  run: (args: unknown) => Promise<Outcome>
}> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  if (service !== 'none') ctx.provide('networkTransfer', service as never)
  const name = config.toolName ?? 'network_transfer'
  const fiber = await ctx.plugin(tool, config)
  return {
    ctx,
    fiber,
    run: async (args) => {
      const result = await ctx.tools.execute({ signal: new AbortController().signal, callId: CallId('call-1'), name, arguments: args })
      return {
        isError: result.isError,
        text: result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''),
        value: result.isError ? undefined : result.value,
      }
    },
  }
}

const REQUEST = {
  operation: 'request', sourceId: ROOT, exportCollection: 'exports', exportPath: 'a.bin', destId: CHILD, importCollection: 'incoming', name: 'a.bin',
}

const HEAD = `Transfer ${ID} from ${ROOT} to ${CHILD} (3 bytes)`

it('maps a request onto the service and answers the flattened record without its ticket', async () => {
  const service = new ScriptedTransfer()
  const rig = await setup(service)
  const result = await rig.run(REQUEST)
  expect(service.requests).toEqual([
    { sourceId: ROOT, exportRef: { collection: 'exports', path: 'a.bin' }, destId: CHILD, importCollection: 'incoming', name: 'a.bin' },
  ])
  expect(result.isError).toBe(false)
  expect(result.value).toEqual({ ...RECORD_FIELDS, operation: 'request', state: 'authorized' })
  expect(JSON.stringify(result.value)).not.toContain('signature')
  expect(result.text).toBe(`${HEAD} is authorized. The destination copies it in the background; read its progress with operation "status".`)
})

it('adds no background hint to a request the service answers as already ended', async () => {
  const service = new ScriptedTransfer()
  service.record = aRecord('committed', { receipt: aReceipt('committed') })
  const rig = await setup(service)
  const result = await rig.run(REQUEST)
  expect(result.value).toEqual({ ...RECORD_FIELDS, operation: 'request', state: 'committed' })
  expect(result.text).toBe(`${HEAD} is committed.`)
})

it('reads a status with its progress and the reason a copy waits', async () => {
  const service = new ScriptedTransfer()
  const paused = { reason: 'ticket-expired' as const, at: NOW + 3, detail: 'the ticket has expired' }
  service.statusAnswer = { state: 'authorized', receivedBytes: 2, transfer: aRecord('authorized', { paused }) }
  const rig = await setup(service)
  const result = await rig.run({ operation: 'status', transferId: ID })
  expect(service.ids).toEqual([ID])
  expect(result.value).toEqual({
    ...RECORD_FIELDS, operation: 'status', state: 'authorized', receivedBytes: 2,
    pausedReason: 'ticket-expired', pausedDetail: 'the ticket has expired', pausedAt: NOW + 3,
  })
  expect(result.text).toBe(`${HEAD} is authorized. 2 of 3 bytes received. The copy waits: ticket-expired (the ticket has expired).`)
})

it('shows a committed status with every byte received', async () => {
  const service = new ScriptedTransfer()
  service.statusAnswer = { state: 'committed', receivedBytes: 3, transfer: aRecord('committed', { receipt: aReceipt('committed') }) }
  const rig = await setup(service)
  const result = await rig.run({ operation: 'status', transferId: ID })
  expect(result.text).toBe(`${HEAD} is committed. 3 of 3 bytes received.`)
})

it('reads the terminal fact of a transfer that did not commit without its progress', async () => {
  const service = new ScriptedTransfer()
  const terminal = { reason: 'digest-mismatch' as const, at: NOW + 4, detail: 'the staged copy digests to another value' }
  service.statusAnswer = { state: 'failed', receivedBytes: 0, transfer: aRecord('failed', { receipt: aReceipt('failed', { terminal }) }) }
  const rig = await setup(service)
  const result = await rig.run({ operation: 'status', transferId: ID })
  expect(result.value).toEqual({ ...RECORD_FIELDS, operation: 'status', state: 'failed', receivedBytes: 0, terminalReason: 'digest-mismatch', terminalDetail: terminal.detail, terminalAt: NOW + 4 })
  expect(result.text).toBe(`${HEAD} is failed. It ended as digest-mismatch (the staged copy digests to another value).`)
})

it('renders a pause and a terminal fact that carry no detail', async () => {
  const service = new ScriptedTransfer()
  service.statusAnswer = { state: 'authorized', receivedBytes: 0, transfer: aRecord('authorized', { paused: { reason: 'authority-unavailable', at: NOW + 5 } }) }
  const rig = await setup(service)
  expect((await rig.run({ operation: 'status', transferId: ID })).text).toBe(`${HEAD} is authorized. 0 of 3 bytes received. The copy waits: authority-unavailable.`)
  service.statusAnswer = { state: 'cancelled', receivedBytes: 0, transfer: aRecord('cancelled', { receipt: aReceipt('cancelled', { terminal: { reason: 'cancelled', at: NOW + 6 } }) }) }
  const cancelled = await rig.run({ operation: 'status', transferId: ID })
  expect(cancelled.text).toBe(`${HEAD} is cancelled. It ended as cancelled.`)
  expect(cancelled.value).toEqual({ ...RECORD_FIELDS, operation: 'status', state: 'cancelled', receivedBytes: 0, terminalReason: 'cancelled', terminalAt: NOW + 6 })
})

it('cancels with the receipt the service answers', async () => {
  const service = new ScriptedTransfer()
  const rig = await setup(service)
  const result = await rig.run({ operation: 'cancel', transferId: ID })
  expect(service.ids).toEqual([ID])
  expect(result.value).toEqual({ ...IDENTITY, operation: 'cancel', state: 'cancelled', at: NOW + 2, terminalReason: 'cancelled', terminalAt: NOW + 2 })
  expect(result.text).toBe(`${HEAD} is cancelled. It ended as cancelled.`)
})

it('withdraws over the ticket the service holds, which the model never names', async () => {
  const service = new ScriptedTransfer()
  service.record = aRecord('cancelled', { receipt: aReceipt('cancelled', { terminal: { reason: 'withdrawn', at: NOW + 1 } }) })
  const rig = await setup(service)
  const result = await rig.run({ operation: 'withdraw', transferId: ID })
  expect(service.ids).toEqual([ID])
  expect(service.tickets).toEqual([TICKET])
  expect(result.value).toEqual({ ...RECORD_FIELDS, operation: 'withdraw', state: 'cancelled', terminalReason: 'withdrawn', terminalAt: NOW + 1 })
  expect(result.text).toBe(`${HEAD} is cancelled. It ended as withdrawn.`)
})

it('reauthorizes by the transfer id', async () => {
  const service = new ScriptedTransfer()
  const rig = await setup(service)
  const result = await rig.run({ operation: 'reauthorize', transferId: ID })
  expect(service.ids).toEqual([ID])
  expect(result.value).toEqual({ ...RECORD_FIELDS, operation: 'reauthorize', state: 'authorized' })
})

it('names each field a request leaves out before the service is asked', async () => {
  const service = new ScriptedTransfer()
  const rig = await setup(service)
  for (const field of ['sourceId', 'exportCollection', 'exportPath', 'destId', 'importCollection', 'name']) {
    const result = await rig.run(Object.fromEntries(Object.entries(REQUEST).filter(([key]) => key !== field)))
    expect(result.isError).toBe(true)
    expect(result.text).toContain(`network_transfer: request needs ${field}`)
  }
  const blank = await rig.run({ ...REQUEST, exportCollection: '' })
  expect(blank.text).toContain('network_transfer: request needs exportCollection')
  expect(service.requests).toEqual([])
})

it('names the transfer id every other operation needs', async () => {
  const service = new ScriptedTransfer()
  const rig = await setup(service)
  for (const operation of ['status', 'cancel', 'withdraw', 'reauthorize']) {
    const result = await rig.run({ operation })
    expect(result.isError).toBe(true)
    expect(result.text).toContain(`network_transfer: ${operation} needs transferId`)
  }
  expect(service.ids).toEqual([])
  expect(service.tickets).toEqual([])
})

it('answers an error naming the missing service where the composition mounts none', async () => {
  const rig = await setup('none')
  for (const args of [REQUEST, { operation: 'status', transferId: ID }]) {
    const result = await rig.run(args)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('network_transfer: this composition mounts no network transfer service (networkTransfer)')
  }
})

it('reports the refusal of the service as it stands', async () => {
  const service = new ScriptedTransfer()
  service.failWith = new Error(`network: DENIED (the nearest common ancestor of the two ends is ${CHILD}; the transfer is requested there)`)
  const rig = await setup(service)
  const result = await rig.run(REQUEST)
  expect(result.isError).toBe(true)
  expect(result.text).toContain(`network: DENIED (the nearest common ancestor of the two ends is ${CHILD}; the transfer is requested there)`)
})

it('validates its arguments through the schema DSL', async () => {
  const rig = await setup()
  for (const args of [{}, { operation: 'destroy' }, { operation: 'status', transferId: 7 }]) {
    const result = await rig.run(args)
    expect(result.isError).toBe(true)
  }
  const definition = rig.ctx.tools.get('network_transfer')
  expect(definition).toBeDefined()
  // Presentation validates softly: arguments the schema refuses present no card at all.
  expect(definition?.presentCall?.({ operation: 'destroy' })).toBeUndefined()
})

it('presents its calls and results as generic cards', async () => {
  const rig = await setup()
  const definition = rig.ctx.tools.get('network_transfer')
  expect(definition?.presentCall?.(REQUEST)).toEqual({
    card: 'generic',
    title: 'network_transfer: request',
    rawInput: { sourceId: ROOT, exportCollection: 'exports', exportPath: 'a.bin', destId: CHILD, importCollection: 'incoming', name: 'a.bin' },
  })
  expect(definition?.presentCall?.({ operation: 'cancel', transferId: ID })).toEqual({ card: 'generic', title: 'network_transfer: cancel', rawInput: ID })
  expect(definition?.presentResult?.(REQUEST, { content: [], isError: false })).toEqual({ card: 'generic' })
})

it('registers its usage policy at order 121 and unregisters with its fiber', async () => {
  const rig = await setup()
  rig.ctx.systemPrompt.section({ name: 'test:before', order: 120, text: 'before the transfer policy' })
  rig.ctx.systemPrompt.section({ name: 'test:after', order: 122, text: 'after the transfer policy' })
  const names = (await rig.ctx.systemPrompt.assemble()).sections.map(section => section.name)
  const at = names.indexOf('tool:network_transfer')
  expect(names.slice(at - 1, at + 2)).toEqual(['test:before', 'tool:network_transfer', 'test:after'])
  const policy = (await rig.ctx.systemPrompt.assemble()).sections.find(section => section.name === 'tool:network_transfer')
  expect(policy?.text).toBe('Use the network_transfer tool ONLY when the user explicitly asks to move a file from one instance of this network to '
    + 'another, or to follow, cancel, withdraw, or re-authorize such a transfer. Name the instances, the file, and the destination the user '
    + 'named, and report a refusal as it stands instead of working around it.')
  expect(rig.ctx.tools.has('network_transfer')).toBe(true)
  await rig.fiber.dispose()
  expect(rig.ctx.tools.get('network_transfer')).toBeUndefined()
  expect((await rig.ctx.systemPrompt.assemble()).sections.map(section => section.name)).not.toContain('tool:network_transfer')
})

it('registers under the configured tool name and names it in its failures', async () => {
  const rig = await setup('none', { toolName: 'transfer' })
  expect(rig.ctx.tools.get('transfer')).toBeDefined()
  expect((await rig.ctx.systemPrompt.assemble()).sections.map(section => section.name)).toContain('tool:transfer')
  const result = await rig.run({ operation: 'request' })
  expect(result.text).toContain('transfer: this composition mounts no network transfer service (networkTransfer)')
})
