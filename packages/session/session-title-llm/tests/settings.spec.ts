/** The `session-title-llm` settings section layered over the provider's composition entry. */

import { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { createUserMessage, LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SettingsProvider } from '@deepseek-ai/dsh-settings'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import { SessionTitleService } from '@deepseek-ai/dsh-session-title'
import {
  SESSION_TITLE_LLM_SETTINGS_NAMESPACE as NS,
  registerSessionTitleLlmProvider,
} from '@deepseek-ai/dsh-session-title-llm'

/** The smallest real provider: one in-memory document, always writable. */
class MemorySettings extends SettingsProvider {
  doc: Record<string, unknown> = {}

  get writable(): boolean {
    return true
  }

  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(structuredClone(this.doc))
  }

  protected persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.doc = { ...this.doc, [ns]: structuredClone(section) }
    return Promise.resolve()
  }
}

class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'text-delta', index: 0, text: 'Settings composed title' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const CONFIG = {
  targetWords: 5,
  targetCjkCharacters: 10,
  maxInputBytes: 1_000,
  maxOutputTokens: 32,
  timeoutMs: 1_000,
} as const

const providerPlugin = {
  name: 'settings-title-provider',
  inject: ['sessionTitle', 'llm', 'sessions'],
  apply(ctx: Context): void {
    registerSessionTitleLlmProvider(ctx, CONFIG, 'settings-title-provider', 'first-prompt', (messages) => {
      const first = messages[0]
      return first === undefined ? [] : [first]
    })
  },
}

const FIXED_PAIR = [
  { op: 'set', path: ['provider'], value: 'fixed-route' },
  { op: 'set', path: ['model'], value: 'fixed-model' },
] as const

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
}

let sessionCount = 0

async function boot(withSettings = true): Promise<{
  ctx: Context
  settingsFiber: Fiber | undefined
  providerFiber: Fiber
  adapter: RecordingAdapter
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionTitleService, { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 })
  const settingsFiber = withSettings ? ctx.plugin(MemorySettings) : undefined
  await settingsFiber?.await()
  const adapter = new RecordingAdapter()
  ctx.llm.registerAdapter(['main-route', 'fixed-route'], adapter)
  const providerFiber = ctx.plugin(providerPlugin)
  await providerFiber.await()
  return { ctx, settingsFiber, providerFiber, adapter }
}

/** Drive one fresh session through its first prompt and main-request header, then let its title request run. */
async function titledSession(ctx: Context): Promise<void> {
  const session = ctx.sessions.create(SessionId(`settings-title-${String(++sessionCount)}`))
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Compose a title through settings' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  await settle()
  session.append('request/header', {
    header: { config: { provider: 'main-route', model: 'main-model' } },
    reason: 'initial',
  })
  await settle()
}

describe('session-title-llm settings section', () => {
  it('exposes the composition entry as the base layer of its namespace', async () => {
    const bench = await boot()

    expect(bench.ctx.settings.describe().find(row => row.ns === NS))
      .toMatchObject({ applies: 'live', value: CONFIG, base: CONFIG })
    await bench.ctx.fiber.dispose()
  })

  it('routes later title requests through a stored fixed model and follows the session again once it is cleared', async () => {
    const bench = await boot()
    await titledSession(bench.ctx)
    expect(bench.adapter.requests[0]).toMatchObject({ provider: 'main-route', model: 'main-model' })

    await bench.ctx.settings.mutate(NS, [...FIXED_PAIR])
    await titledSession(bench.ctx)
    expect(bench.adapter.requests[1]).toMatchObject({ provider: 'fixed-route', model: 'fixed-model' })

    await bench.ctx.settings.mutate(NS, [{ op: 'unset', path: ['provider'] }, { op: 'unset', path: ['model'] }])
    await titledSession(bench.ctx)
    expect(bench.adapter.requests[2]).toMatchObject({ provider: 'main-route', model: 'main-model' })
    await bench.ctx.fiber.dispose()
  })

  it('refuses a half pair, an empty route string, and a limit below the schema floor, keeping the last good section', async () => {
    const bench = await boot()

    await expect(bench.ctx.settings.mutate(NS, [{ op: 'set', path: ['provider'], value: 'fixed-route' }]))
      .rejects.toThrow(/provider and model must be supplied together/)
    await expect(bench.ctx.settings.mutate(NS, [{ op: 'set', path: ['model'], value: 'fixed-model' }]))
      .rejects.toThrow(/provider and model must be supplied together/)
    await expect(bench.ctx.settings.mutate(NS, [
      { op: 'set', path: ['provider'], value: '' },
      { op: 'set', path: ['model'], value: 'fixed-model' },
    ])).rejects.toThrow(/overrides must be non-empty strings/)
    await expect(bench.ctx.settings.mutate(NS, [{ op: 'set', path: ['timeoutMs'], value: 0 }]))
      .rejects.toThrow(/timeoutMs expected number/)

    expect(bench.ctx.settings.describe().find(row => row.ns === NS)?.value).toEqual(CONFIG)
    await bench.ctx.fiber.dispose()
  })

  it('keeps the composition entry when no settings provider is mounted', async () => {
    const bench = await boot(false)

    expect(bench.ctx.get('settings')).toBeUndefined()
    await titledSession(bench.ctx)
    expect(bench.adapter.requests[0]).toMatchObject({ provider: 'main-route', model: 'main-model' })
    await bench.ctx.fiber.dispose()
  })

  it('falls back to the composition entry when the settings provider detaches', async () => {
    const bench = await boot()
    await bench.ctx.settings.mutate(NS, [...FIXED_PAIR])
    await titledSession(bench.ctx)
    expect(bench.adapter.requests[0]).toMatchObject({ provider: 'fixed-route', model: 'fixed-model' })

    await bench.settingsFiber!.dispose()
    await titledSession(bench.ctx)
    expect(bench.adapter.requests[1]).toMatchObject({ provider: 'main-route', model: 'main-model' })
    await bench.ctx.fiber.dispose()
  })

  it('releases the namespace when the provider unloads', async () => {
    const bench = await boot()
    expect(bench.ctx.settings.describe().map(row => row.ns)).toContain(NS)

    await bench.providerFiber.dispose()

    expect(bench.ctx.settings.describe().map(row => row.ns)).not.toContain(NS)
    await bench.ctx.fiber.dispose()
  })
})
