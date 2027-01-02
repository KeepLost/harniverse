/**
 * SDK declarations travel in the system section, runtime snapshot or host-rendered
 * tool result. Only a completed model request can turn them into session state.
 * @module @deepseek-ai/dsh-tools/src/disclosures
 */
import type { Context } from '@deepseek-ai/cordis'
import { isAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { contractVersion, type NavigationEntry, type NavigationProjection } from './navigation.ts'
import { isPlainJsonRecord } from './json-schema.ts'

type Versions = Map<string, string>
interface Receipt {
  text: string
  versions: Versions
}

/** One active selection's projected residents and still undelivered result blocks. */
export class Disclosures {
  private readonly residents = new Map<'system' | 'context', Receipt>()
  private readonly results = new Map<string, Receipt>()
  private readonly versions: Versions

  constructor(private readonly session: Session) {
    const event = session.latestEvent(['tools/disclosures'])
    const saved = event?.type === 'tools/disclosures' ? event.data.versions : undefined
    this.versions = new Map(isPlainJsonRecord(saved) ? Object.entries(saved).filter((pair): pair is [string, string] => typeof pair[1] === 'string') : [])
  }

  knows(entry: NavigationEntry): boolean {
    return this.versions.get(entry.definition.name) === contractVersion(entry)
  }

  project(part: 'system' | 'context', entries: readonly NavigationEntry[], sdk: NavigationProjection): string {
    const versions: Versions = new Map()
    for (const entry of entries) {
      const name = entry.definition.name
      if (entry.resident && sdk.external.has(name) === (part === 'context') && !this.knows(entry)) versions.set(name, contractVersion(entry))
    }
    this.residents.set(part, { text: sdk[part], versions })
    return sdk[part]
  }

  /** Host-render only selected, still reachable members. Never split a declaration. */
  render(
    callId: string, entries: readonly NavigationEntry[], sdk: NavigationProjection, keys: ReadonlySet<string>, remaining: number,
  ): string {
    const versions: Versions = new Map()
    const selected = new Map(entries.map(entry => [entry.definition.name, entry]))
    const notice = '\nSome declarations did not fit. Inspect one function at a time.'
    let text = ''
    for (const key of keys) {
      const entry = selected.get(key)
      const doc = sdk.documents.get(key)
      if (!entry || !doc) continue
      const line = `\n${doc}`
      remaining -= Buffer.byteLength(line)
      if (remaining < notice.length) {
        text += notice
        break
      }
      text += line
      versions.set(key, contractVersion(entry))
    }
    if (versions.size) this.results.set(callId, { text, versions })
    return text
  }

  async *deliver(request: GenerateOptions, stream: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    const updates: Versions = new Map()
    const add = (receipt: Receipt): void => {
      for (const [name, version] of receipt.versions) if (this.versions.get(name) !== version) updates.set(name, version)
    }
    const system = this.residents.get('system')
    if (system && request.system?.includes(system.text)) add(system)
    const context = this.residents.get('context')
    let external = Boolean(context?.versions.size)
    const pending = new Map(this.results)
    for (let i = request.messages.length - 1; i >= 0 && (external || pending.size); i--) {
      const { source, content } = request.messages[i] as GenerateOptions['messages'][number]
      if (source.kind === 'tool') {
        const receipt = pending.get(source.callId)
        if (receipt && content.some(block => block.type === 'tool-result' && block.toolCallId === source.callId
          && block.content.some(value => value.type === 'text' && value.text.endsWith(receipt.text)))) add(receipt)
        pending.delete(source.callId)
      }
      if (external && context && source.kind === 'plugin' && source.plugin === '@deepseek-ai/dsh-context-snapshot'
        && content.some(block => block.type === 'text' && block.text.includes(context.text))) {
        add(context)
        external = false
      }
    }
    let completed = false
    for await (const chunk of stream) {
      if (chunk.type === 'finish') completed = chunk.reason.kind !== 'error' && chunk.reason.kind !== 'aborted'
      yield chunk
    }
    if (!completed) return
    this.results.clear()
    if (!updates.size) return
    const versions = new Map([...this.versions, ...updates])
    this.session.append('tools/disclosures', { versions: Object.fromEntries(versions) })
    for (const [name, version] of updates) this.versions.set(name, version)
  }
}

/** Observe projected loop requests before any adapter or replay listener handles them. */
export function observeDeclarations(ctx: Context): WeakMap<Session, Disclosures> {
  const sessions = new WeakMap<Session, Disclosures>()
  ctx.on('llm/stream', (request, next) => {
    if (!isAgentLoopRequest(request) || request.sessionId === undefined) return next()
    const session = ctx.get('sessions')?.get(request.sessionId)
    const state = session && sessions.get(session)
    return state ? state.deliver(request, next()) : next()
  }, { prepend: true, global: true })
  return sessions
}
