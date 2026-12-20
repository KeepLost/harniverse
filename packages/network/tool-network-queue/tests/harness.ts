/** Shared fixtures of the network queue tool suites: a scripted queue service for the unit rig and a real Loader composition. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { brandString } from '@deepseek-ai/dsh-brand'
import { CallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { NetworkAction, NetworkId, NetworkNodeId, NetworkRuleId } from '@deepseek-ai/dsh-network-governance'
import * as Authority from '@deepseek-ai/dsh-network-authority'
import * as Queue from '@deepseek-ai/dsh-network-queue'
import type {
  InboxEntry,
  QueueAuditPage,
  QueueCreateOptions,
  QueuePublishAnswer,
  QueueRef,
} from '@deepseek-ai/dsh-network-queue'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as ToolQueue from '../src/index.ts'

const contexts: Context[] = []
const homes: string[] = []

/** Dispose every booted context and remove every temporary home. */
export async function cleanup(): Promise<void> {
  while (contexts.length) await contexts.pop()?.fiber.dispose()
  while (homes.length) await rm(homes.pop() as string, { recursive: true, force: true })
}

/** Create one temporary Harness home. */
export async function temporary(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'tool-network-queue-'))
  homes.push(home)
  return home
}

/** What one tool call settled as, as a test reads it. */
export interface Outcome {
  readonly isError: boolean
  /** The model-visible text: the rendering, or the error. */
  readonly text: string
  /** The error's message; empty when the call succeeded. */
  readonly message: string
  /** The canonical value; `undefined` when the call failed. */
  readonly value: unknown
}

/** The text blocks of one tool result, joined. */
export function textOf(result: ToolExecutionResult): string {
  return result.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join('')
}

/** Run one call through the registry of a booted context. */
export async function run(ctx: Context, name: string, args: unknown): Promise<Outcome> {
  const result = await ctx.tools.execute({ signal: new AbortController().signal, callId: CallId('call-1'), name, arguments: args })
  return {
    isError: result.isError,
    text: textOf(result),
    message: result.isError ? result.error.message : '',
    value: result.isError ? undefined : result.value,
  }
}

/** One call the scripted service received. */
export interface ServiceCall {
  readonly method: string
  readonly args: readonly unknown[]
}

/** The queue service as the tool sees it: it records every call and answers as scripted, in call order. */
export class ScriptedQueue {
  readonly calls: ServiceCall[] = []
  /** What the next calls settle with, in call order: an `Error` is thrown and anything else is returned. */
  readonly answers: unknown[] = []

  private async settle(method: string, args: readonly unknown[]): Promise<unknown> {
    this.calls.push({ method, args })
    const next = this.answers.shift()
    if (next instanceof Error) throw next
    return next
  }

  async createQueue(queueId: string, options: QueueCreateOptions): Promise<QueueRef> {
    return await this.settle('createQueue', [queueId, options]) as QueueRef
  }

  async closeQueue(queueRef: QueueRef, reason: string): Promise<void> {
    await this.settle('closeQueue', [queueRef, reason])
  }

  async publish(queueRef: QueueRef, message: unknown): Promise<QueuePublishAnswer> {
    return await this.settle('publish', [queueRef, message]) as QueuePublishAnswer
  }

  async readInbox(query: unknown): Promise<InboxEntry[]> {
    return await this.settle('readInbox', [query]) as InboxEntry[]
  }

  async ack(queueRef: QueueRef, through: number): Promise<number> {
    return await this.settle('ack', [queueRef, through]) as number
  }

  async auditRead(queueRef: QueueRef, options: unknown): Promise<QueueAuditPage> {
    return await this.settle('auditRead', [queueRef, options]) as QueueAuditPage
  }
}

/** One unit rig: the tool beside the real prompt and tool registries, over a scripted queue service or none. */
export interface Rig {
  readonly ctx: Context
  readonly fiber: { dispose(): Promise<void> }
  readonly queue: ScriptedQueue | undefined
  /** Run one call of the tool under its registered name. */
  call(args: unknown): Promise<Outcome>
}

/** Boot the tool over a scripted queue service, or over none; the service is absent unless `scripted` names one. */
export async function rig(options: { scripted?: ScriptedQueue; config?: ToolQueue.Config } = {}): Promise<Rig> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const { scripted } = options
  if (scripted !== undefined) ctx.provide('networkQueue', scripted as unknown as Queue.NetworkQueue)
  const fiber = await ctx.plugin(ToolQueue, options.config)
  const name = options.config?.toolName ?? 'network_queue'
  return { ctx, fiber, queue: scripted, call: args => run(ctx, name, args) }
}

/** The queue actions the tool asks the root for. */
const QUEUE_ACTIONS: readonly NetworkAction[] = ['queue.create', 'queue.publish', 'queue.read', 'queue.audit']

/** Issue one rule the root delegates to `holder` over the queue actions on itself: the owner's act that lets a root use its own queues. */
export async function grantQueueRule(ctx: Context, holder: NetworkNodeId): Promise<NetworkRuleId> {
  const ruleId = brandString<NetworkRuleId>('6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5')
  const answer = await ctx.networkAuthority.command({
    type: 'rule.delegate',
    basis: 'root',
    rule: {
      ruleId,
      holder,
      effect: 'allow',
      scope: { actions: [...QUEUE_ACTIONS], targets: [{ kind: 'node', id: holder }] },
      mode: 'delegated',
      limits: {},
      validUntil: Date.now() + 365 * 86_400_000,
      redelegable: false,
    },
  })
  if (!answer.ok) throw new Error(`the rule did not commit: ${answer.rejection.reason} ${answer.rejection.detail}`)
  return ruleId
}

/** Boot storage, the authority, the queue service, the prompt and tool registries, and the tool through the real Loader. */
export async function composition(home: string, configLines: readonly string[] = []): Promise<Context> {
  const config = join(home, 'cordis.yml')
  const modules: Record<string, unknown> = {
    '@deepseek-ai/dsh-storage': Storage,
    '@deepseek-ai/dsh-storage-json': StorageJson,
    '@deepseek-ai/dsh-storage-domain': StorageDomain,
    '@deepseek-ai/dsh-network-authority': Authority,
    '@deepseek-ai/dsh-network-queue': Queue,
    '@deepseek-ai/dsh-system-prompt': SystemPrompt,
    '@deepseek-ai/dsh-tools': ToolRuntime,
    '@deepseek-ai/dsh-tool-network-queue': ToolQueue,
  }
  await writeFile(config, [
    "- name: '@deepseek-ai/dsh-storage'",
    "- name: '@deepseek-ai/dsh-storage-json'",
    '  config:',
    `    root: ${JSON.stringify(join(home, 'storages'))}`,
    "- name: '@deepseek-ai/dsh-storage-domain'",
    '  config:',
    '    backend: json',
    "- name: '@deepseek-ai/dsh-network-authority'",
    '  config:',
    `    dshHome: ${JSON.stringify(home)}`,
    '    hostAccountId: uid:1000',
    "- name: '@deepseek-ai/dsh-network-queue'",
    '  config:',
    '    deliverIntervalMs: 0',
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-tool-network-queue'",
    ...(configLines.length === 0 ? [] : ['  config:', ...configLines]),
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(home).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      const module = modules[specifier]
      if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
      return module
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } })
  await ctx.loader.await()
  for (const row of ctx.loader.entries()) {
    if (!row.disabled && row.fiber !== undefined && row.fiber.state === FiberState.FAILED) await row.fiber.await()
  }
  if (ctx.get('networkQueue') === undefined) throw new Error('the queue row did not mount')
  return ctx
}

/** Register the root of one booted home and grant it the queue rule; returns the network it created. */
export async function rooted(ctx: Context): Promise<{ networkId: NetworkId; rootId: NetworkNodeId }> {
  const status = await ctx.networkAuthority.create({ hosts: [] })
  if (status.networkId === undefined || status.rootId === undefined) throw new Error('registering the root left no network')
  await grantQueueRule(ctx, status.rootId)
  return { networkId: status.networkId, rootId: status.rootId }
}
