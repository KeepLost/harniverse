/**
 * Plugin citations: the composer's `@` menu lists the packages this composition loads, a pick inserts
 * `@[label](dsh-plugin:<package>)`, and an `agent/pre-step` listener turns each citation into an untrusted
 * read-only context message ahead of the user message. The management half of the official plugin-manager
 * (installing, enabling, configuring) is not here.
 * @module @deepseek-ai/dsh-plugin-reference
 */

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { DEFAULT_CANDIDATE_LIMIT, MAX_REFERENCES } from './config.ts'
import type { Config } from './config.ts'
import { describePlugins, menuCandidates, renderPluginReferenceContext, uniqueReferences } from './context.ts'
import { formatPluginMention, parsePluginReferenceText } from './grammar.ts'
import { pluginInventory } from './inventory.ts'
import type { PluginMentionCandidate, PluginReferenceInput, PluginReferenceSource } from './types.ts'

export type * from './types.ts'
export type { Config } from './config.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Plugin-citation resolver: the `@` menu roster and the pre-step expansion. */
    pluginReferenceResolver: PluginReferenceResolver
  }
}

/** Whether a candidate's label or package name contains the lower-cased query; an empty query matches everything. */
function matches(candidate: { readonly label: string; readonly packageName: string }, needle: string): boolean {
  if (needle === '') return true
  if (candidate.label.toLowerCase().includes(needle)) return true
  return candidate.packageName.toLowerCase().includes(needle)
}

/** Expands plugin citations into untrusted context ahead of the user message. */
export default class PluginReferenceResolver extends TypertRemoteService {
  static inject = ['loader']

  /** Loader validation of the citation limits. */
  static Config: z<Partial<Config>, Config> = z.object({
    maxReferences: z.natural().min(1).max(MAX_REFERENCES).default(MAX_REFERENCES),
    candidateLimit: z.natural().min(1).default(DEFAULT_CANDIDATE_LIMIT),
  })

  private readonly config: Config

  /**
   * @param ctx - host context carrying `ctx.loader`.
   * @param config - validated deployment configuration.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'pluginReferenceResolver')
    this.config = config
    ctx.on('agent/pre-step', ({ signal }, next): Promise<PreStepDecision> => next().then((decision): PreStepDecision => {
      if (decision.kind === 'reject') return decision
      return { kind: 'enter', messages: this.expand(decision.messages, signal) }
    }), { prepend: true })
  }

  /**
   * List the packages this composition loads for the `@` menu.
   * @param query - the text after `@`; empty lists every package.
   * @param signal - caller cancellation.
   * @returns candidates ordered by label, at most `candidateLimit`.
   */
  @Remote({ exportName: 'candidates', requiredCapability: 'harniverse.observe' })
  candidates(query: string, signal: AbortSignal): Promise<PluginMentionCandidate[]> {
    const needle = query.trim().toLowerCase()
    return Promise.resolve().then(() => {
      signal.throwIfAborted()
      return menuCandidates(pluginInventory(this.ctx))
        .filter(candidate => matches(candidate, needle))
        .slice(0, this.config.candidateLimit)
        .map(candidate => ({ ...candidate, mention: formatPluginMention({ packageName: candidate.packageName, label: candidate.label }) }))
    })
  }

  /** Prepend one context message per user message that cites a plugin; the user text keeps readable `@label` spans. */
  private expand(messages: readonly UserMessage[], signal: AbortSignal): UserMessage[] {
    return messages.flatMap((message): UserMessage[] => {
      if (message.source.kind !== 'user') return [message]
      const mentions: PluginReferenceInput[] = []
      const content = message.content.map((block): ContentBlock => {
        if (block.type !== 'text') return block
        const parsed = parsePluginReferenceText(block.text)
        mentions.push(...parsed.references)
        return { type: 'text', text: parsed.text }
      })
      if (mentions.length === 0) return [message]
      signal.throwIfAborted()
      const unique = uniqueReferences(mentions)
      const selected = unique.slice(0, this.config.maxReferences)
      const plugins = describePlugins(selected, pluginInventory(this.ctx))
      const text = renderPluginReferenceContext(plugins, unique.length - selected.length)
      const source: PluginReferenceSource = { kind: 'plugin-reference', form: 'recall', version: 1, packages: selected }
      return [createUserMessage({ source, content: [{ type: 'text', text }] }), freezeMessage({ ...message, content: structuredClone(content) })]
    })
  }
}
