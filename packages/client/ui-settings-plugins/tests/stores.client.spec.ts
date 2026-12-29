/**
 * The staged card form: what a draft shows before it is written, which wire
 * call a save reaches, and what happens to drafts the Host did not accept.
 */

import { describe, expect, it, vi } from 'vitest'
import { stubSettingsScope, type StubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import type { SettingsDescribeFace } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ModelProviderGroup, RpcResponse, SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import { CardForm, booleanField, dynamicSelectField, numberField, positiveIntegerField, selectField, textField } from '../src/client/card-form.ts'
import { AgentLoopCardController, type AgentLoopSettings } from '../src/client/agent-loop-card-controller.ts'
import { BashCardController, type BashSettings } from '../src/client/bash-card-controller.ts'
import { CompactionCardController, type CompactionSettings } from '../src/client/compaction-card-controller.ts'
import {
  decodeSelection,
  encodeSelection,
  SessionTitleCardController,
  type ModelPolicySection,
  type SessionTitleSettings,
} from '../src/client/session-title-card-controller.ts'
import {
  WebSearchCardController,
  type DeepSeekWebSearchSettings,
  type ExaWebSearchSettings,
  type BraveWebSearchSettings,
  type FirecrawlWebSearchSettings,
  type KagiWebSearchSettings,
  type CloudflareWebSearchSettings,
  type PerplexityWebSearchSettings,
  type TavilyWebSearchSettings,
  type WebSettings,
} from '../src/client/web-search-card-controller.ts'

/** Make the stub behave like a Host that accepts every write. */
function acceptWrites<T>(host: StubSettingsScope<T>): void {
  const section = (): Record<string, unknown> => ({ ...host.scope.getSnapshot().value as object })
  const layer = (): Record<string, unknown> => ({ ...host.scope.getSnapshot().user as object })
  host.set.mockImplementation((field: string, value: unknown) => {
    host.publish({ value: { ...section(), [field]: value } as T, user: { ...layer(), [field]: value } })
  })
  host.unset.mockImplementation((field: string) => {
    const user = Object.fromEntries(Object.entries(layer()).filter(([key]) => key !== field))
    const base = host.scope.getSnapshot().base as Record<string, unknown> | undefined
    host.publish({ value: { ...section(), [field]: base?.[field] } as T, user })
  })
}

function credentialsApi(configured: Record<string, boolean> = {}) {
  const describe = vi.fn((_request: { refs: string[] }) => Promise.resolve({
    rpcId: 'c-1' as never,
    result: {
      ok: true as const,
      value: {
        credentials: Object.fromEntries(
          Object.entries(configured).map(([ref, value]) => [ref, { configured: value, writable: true }]),
        ),
      },
    },
  }))
  const set = vi.fn(() => Promise.resolve({ rpcId: 'c-2' as never, result: { ok: true as const, value: {} } }))
  return { api: { credentials: { describe, set } } as never, describe, set }
}

function webSearchController(
  credentials = credentialsApi({
    DEEPSEEK_API_KEY: true,
    EXA_API_KEY: false,
    PERPLEXITY_API_KEY: true,
  }),
  directory: { list: () => Promise<readonly import('../src/client/web-search-card-controller.ts').WebProviderOptionEntry[]> } = {
    // The Host registry reports no plugin providers in the base fixtures; the
    // fixed first-party menus render.
    list: () => Promise.resolve([]),
  },
) {
  const selector = stubSettingsScope<WebSettings>()
  const deepseek = stubSettingsScope<DeepSeekWebSearchSettings>()
  const exa = stubSettingsScope<ExaWebSearchSettings>()
  const perplexity = stubSettingsScope<PerplexityWebSearchSettings>()
  const tavily = stubSettingsScope<TavilyWebSearchSettings>()
  const brave = stubSettingsScope<BraveWebSearchSettings>()
  const kagi = stubSettingsScope<KagiWebSearchSettings>()
  const cloudflare = stubSettingsScope<CloudflareWebSearchSettings>()
  const firecrawl = stubSettingsScope<FirecrawlWebSearchSettings>()
  const controller = new WebSearchCardController(
    {
      selector: selector.scope,
      deepseek: deepseek.scope,
      exa: exa.scope,
      perplexity: perplexity.scope,
      tavily: tavily.scope,
      brave: brave.scope,
      kagi: kagi.scope,
      cloudflare: cloudflare.scope,
      firecrawl: firecrawl.scope,
    },
    credentials.api,
    directory,
  )
  selector.publish({
    status: 'ready', writable: true,
    value: { searchProvider: 'deepseek-search-api', fetchProvider: 'http' },
    base: { searchProvider: 'deepseek-search-api', fetchProvider: 'http' }, user: {},
  })
  deepseek.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
  exa.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
  perplexity.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
  tavily.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
  brave.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
  kagi.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
  cloudflare.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
  firecrawl.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
  return {
    selector, deepseek, exa, perplexity, tavily, brave, kagi, cloudflare, firecrawl,
    credentials, controller, face: controller.inject(),
  }
}

describe('CardForm', () => {
  function form() {
    const host = stubSettingsScope<Record<string, unknown>>()
    const subject = new CardForm(host.scope, [numberField('timeoutMs'), textField('baseURL')])
    host.publish({
      status: 'ready',
      writable: true,
      value: { timeoutMs: 60_000, baseURL: 'https://search.test/v1' },
      base: { timeoutMs: 60_000, baseURL: 'https://search.test/v1' },
      user: {},
    })
    return { host, subject }
  }


  it('parses a dynamic select against the live value set', () => {
    const host = stubSettingsScope<Record<string, unknown>>()
    const accepted = ['first-party', 'registered-plugin']
    const subject = new CardForm(host.scope, [
      dynamicSelectField('searchProvider', () => accepted),
      selectField('engine', ['ceramic', 'exa', 'linkup']),
    ])
    host.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
    expect(subject.field('searchProvider')).toMatchObject({ text: '', invalid: false })
    host.publish({ status: 'ready', writable: true, value: { searchProvider: 'first-party', engine: 'exa' }, base: {}, user: {} })
    expect(subject.field('searchProvider')).toMatchObject({ text: 'first-party', invalid: false })
    expect(subject.field('engine')).toMatchObject({ text: 'exa', invalid: false })
    subject.actions().edit('searchProvider', 'registered-plugin')
    expect(subject.field('searchProvider')).toMatchObject({ text: 'registered-plugin', invalid: false, overridden: true })
    subject.actions().edit('searchProvider', 'unknown-provider')
    expect(subject.field('searchProvider')).toMatchObject({ text: 'unknown-provider', invalid: true })
    subject.actions().edit('searchProvider', '')
    expect(subject.field('searchProvider')).toMatchObject({ text: '', invalid: false })
  })

  it('shows the effective value and stays clean until something is staged', () => {
    const { subject } = form()

    expect(subject.field('timeoutMs')).toEqual({ text: '60000', overridden: false, invalid: false })
    expect(subject.shell()).toMatchObject({ available: true, writable: true, dirty: false, invalid: false })
  })

  it('marks a field the user layer carries as overridden', () => {
    const { host, subject } = form()

    host.publish({ value: { timeoutMs: 60_000 }, user: { timeoutMs: 60_000 } })

    // An override equal to the composition default is still an override.
    expect(subject.field('timeoutMs').overridden).toBe(true)
  })

  it('writes nothing until the form is saved', async () => {
    const { host, subject } = form()
    acceptWrites(host)

    subject.actions().edit('timeoutMs', '9000')

    expect(subject.field('timeoutMs')).toEqual({ text: '9000', overridden: true, invalid: false })
    expect(subject.shell().dirty).toBe(true)
    expect(host.set).not.toHaveBeenCalled()

    await subject.save()

    expect(host.set.mock.calls).toEqual([['timeoutMs', 9_000]])
    expect(subject.shell()).toMatchObject({ dirty: false, failed: false, saving: false })
  })

  it('drops a draft that settles back on the value already shown', async () => {
    const { host, subject } = form()

    subject.actions().edit('timeoutMs', '9000')
    subject.actions().edit('timeoutMs', '60000')

    expect(subject.shell().dirty).toBe(false)
    await subject.save()

    expect(host.set).not.toHaveBeenCalled()
  })

  it('refuses to save while a draft is not a value the field accepts', async () => {
    const { host, subject } = form()

    subject.actions().edit('timeoutMs', 'soon')

    expect(subject.field('timeoutMs')).toEqual({ text: 'soon', overridden: false, invalid: true })
    expect(subject.shell()).toMatchObject({ dirty: true, invalid: true })

    await subject.save()

    expect(host.set).not.toHaveBeenCalled()
    expect(subject.field('timeoutMs').text).toBe('soon')
  })

  it('stages a reset that clears the field only once saved', async () => {
    const { host, subject } = form()
    acceptWrites(host)
    host.publish({ value: { timeoutMs: 9_000 }, user: { timeoutMs: 9_000 } })

    subject.actions().resetField('timeoutMs')

    // The badge previews the save: the field will no longer be overridden.
    expect(subject.field('timeoutMs')).toEqual({ text: '60000', overridden: false, invalid: false })
    expect(host.unset).not.toHaveBeenCalled()

    await subject.save()

    expect(host.unset.mock.calls).toEqual([['timeoutMs']])
    expect(subject.shell()).toMatchObject({ dirty: false, failed: false })
  })

  it('treats resetting an inherited field as no change at all', async () => {
    const { host, subject } = form()

    subject.actions().resetField('timeoutMs')

    expect(subject.shell().dirty).toBe(false)
    await subject.save()

    expect(host.unset).not.toHaveBeenCalled()
  })

  it('clears a number field by emptying it', async () => {
    const { host, subject } = form()
    acceptWrites(host)
    host.publish({ user: { timeoutMs: 9_000 } })

    subject.actions().edit('timeoutMs', '')

    expect(subject.field('timeoutMs')).toEqual({ text: '', overridden: false, invalid: false })
    await subject.save()

    expect(host.unset.mock.calls).toEqual([['timeoutMs']])
  })

  it('clears a text field by emptying it', async () => {
    const { host, subject } = form()
    acceptWrites(host)
    host.publish({ user: { baseURL: 'https://search.test/v1' } })

    subject.actions().edit('baseURL', '   ')
    await subject.save()

    expect(host.unset.mock.calls).toEqual([['baseURL']])
  })

  it('clears a positive integer field by emptying it', async () => {
    const host = stubSettingsScope<Record<string, unknown>>()
    const subject = new CardForm(host.scope, [positiveIntegerField('maxResults')])
    acceptWrites(host)
    host.publish({
      status: 'ready', writable: true,
      value: { maxResults: 5 }, base: { maxResults: 5 }, user: { maxResults: 5 },
    })

    subject.actions().edit('maxResults', '')

    expect(subject.field('maxResults')).toEqual({ text: '', overridden: false, invalid: false })
    await subject.save()

    expect(host.unset.mock.calls).toEqual([['maxResults']])
  })

  it('clears a boolean field by emptying it, writes an explicit false, and refuses other text', async () => {
    const host = stubSettingsScope<Record<string, unknown>>()
    const subject = new CardForm(host.scope, [booleanField('includeRawContent')])
    acceptWrites(host)
    host.publish({
      status: 'ready', writable: true,
      value: { includeRawContent: true }, base: { includeRawContent: true }, user: { includeRawContent: true },
    })

    subject.actions().edit('includeRawContent', '')
    await subject.save()
    expect(host.unset.mock.calls).toEqual([['includeRawContent']])

    subject.actions().edit('includeRawContent', 'false')
    await subject.save()
    expect(host.set.mock.calls).toEqual([['includeRawContent', false]])

    subject.actions().edit('includeRawContent', 'bogus')
    expect(subject.field('includeRawContent')).toMatchObject({ text: 'bogus', invalid: true })
  })

  it('writes the trimmed text of a text field', async () => {
    const { host, subject } = form()
    acceptWrites(host)

    subject.actions().edit('baseURL', '  https://other.test  ')
    await subject.save()

    expect(host.set.mock.calls).toEqual([['baseURL', 'https://other.test']])
  })

  it('keeps the drafts a save did not land, and reports the failure', async () => {
    const { host, subject } = form()

    subject.actions().edit('timeoutMs', '9000')
    await subject.save()

    // The stub Host accepted the call without storing it, exactly as a
    // validator that refuses the value does.
    expect(host.set).toHaveBeenCalledWith('timeoutMs', 9_000)
    expect(subject.shell()).toMatchObject({ dirty: true, failed: true, saving: false })
    expect(subject.field('timeoutMs').text).toBe('9000')
  })

  it('reports a reset the Host did not apply as a failure', async () => {
    const { host, subject } = form()
    host.publish({ user: { timeoutMs: 9_000 } })

    subject.actions().resetField('timeoutMs')
    await subject.save()

    expect(host.unset).toHaveBeenCalledWith('timeoutMs')
    expect(subject.shell().failed).toBe(true)
  })

  it('clears the failure as soon as the user edits again', async () => {
    const { subject } = form()

    subject.actions().edit('timeoutMs', '9000')
    await subject.save()
    expect(subject.shell().failed).toBe(true)

    subject.actions().edit('timeoutMs', '9001')

    expect(subject.shell().failed).toBe(false)
  })

  it('discards every staged edit', async () => {
    const { host, subject } = form()

    subject.actions().edit('timeoutMs', '9000')
    subject.actions().discard()

    expect(subject.field('timeoutMs').text).toBe('60000')
    expect(subject.shell()).toMatchObject({ dirty: false, failed: false })

    // A discard with nothing staged publishes nothing.
    const before = subject.shell()
    subject.actions().discard()
    expect(subject.shell()).toEqual(before)

    await subject.save()
    expect(host.set).not.toHaveBeenCalled()
  })

  it('refuses a second save while one is in flight', async () => {
    const { host, subject } = form()
    acceptWrites(host)

    subject.actions().edit('timeoutMs', '9000')
    const first = subject.save()
    expect(subject.shell().saving).toBe(true)
    const second = subject.save()
    await Promise.all([first, second])

    expect(host.set).toHaveBeenCalledTimes(1)
  })

  it('publishes a projection whenever the scope or a draft changes', () => {
    const { host, subject } = form()
    const store = subject.bind(() => subject.field('timeoutMs').text)
    expect(store.getSnapshot()).toBe('60000')

    host.publish({ value: { timeoutMs: 1_000 } })
    expect(store.getSnapshot()).toBe('1000')

    subject.actions().edit('timeoutMs', '2000')
    expect(store.getSnapshot()).toBe('2000')
  })

  it('refuses to address a field the card never declared', () => {
    const { subject } = form()

    expect(() => subject.field('nope')).toThrow('plugin card has no field nope')
  })

  it('renders an absent section value as an empty draft', () => {
    const host = stubSettingsScope<Record<string, unknown>>()
    const subject = new CardForm(host.scope, [numberField('timeoutMs'), textField('baseURL')])

    host.publish({ status: 'ready', writable: true, value: {}, base: {}, user: undefined })

    expect(subject.field('timeoutMs').text).toBe('')
    expect(subject.field('baseURL').text).toBe('')
    expect(subject.shell().available).toBe(true)
  })

  it('accepts only declared select options', () => {
    const host = stubSettingsScope<Record<string, unknown>>()
    const subject = new CardForm(host.scope, [selectField('provider', ['deepseek-search-api', 'exa', 'perplexity'])])
    host.publish({ status: 'ready', writable: true, value: { provider: 'exa' }, user: {} })

    subject.actions().edit('provider', 'other')
    expect(subject.field('provider')).toMatchObject({ text: 'other', invalid: true })

    subject.actions().edit('provider', 'perplexity')
    expect(subject.field('provider')).toMatchObject({ text: 'perplexity', invalid: false })

    subject.actions().edit('provider', '')
    expect(subject.field('provider')).toMatchObject({ text: '', overridden: false, invalid: false })
  })

  it('converts boolean drafts to boolean settings values', async () => {
    const host = stubSettingsScope<Record<string, unknown>>()
    const subject = new CardForm(host.scope, [booleanField('includeContent')])
    acceptWrites(host)
    host.publish({ status: 'ready', writable: true, value: { includeContent: false }, user: {} })

    subject.actions().edit('includeContent', 'true')
    expect(subject.field('includeContent')).toEqual({ text: 'true', overridden: true, invalid: false })

    await subject.save()

    expect(host.set).toHaveBeenCalledWith('includeContent', true)
  })

  it('allows aggregate owners to unsubscribe from form publications', () => {
    const { subject } = form()
    const listener = vi.fn()
    const unsubscribe = subject.subscribe(listener)
    subject.actions().edit('timeoutMs', '1000')
    expect(listener).toHaveBeenCalledOnce()

    unsubscribe()
    subject.actions().edit('timeoutMs', '2000')
    expect(listener).toHaveBeenCalledOnce()
  })

  it('stays unavailable while the namespace is not served', () => {
    const host = stubSettingsScope<Record<string, unknown>>()
    const subject = new CardForm(host.scope, [numberField('timeoutMs')])

    host.publish({ status: 'unavailable' })

    expect(subject.shell()).toMatchObject({ available: false, writable: false })
  })

  describe('unit control', () => {
    const format = (layer: Record<string, unknown> | undefined): string =>
      typeof layer?.provider === 'string' && typeof layer?.model === 'string' ? JSON.stringify([layer.provider, layer.model]) : ''
    const PM = '["p","m"]'

    function unitForm() {
      const host = stubSettingsScope<{ provider?: string; model?: string }>()
      const write = vi.fn((_write: { kind: 'set'; text: string } | { kind: 'clear' }) => Promise.resolve(true))
      const subject = new CardForm(host.scope, [], [], [{ field: 'model', format, write }])
      host.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
      return { host, subject, write }
    }

    it('seeds from the resolved section and marks the user layer, not the composition layer, as the override', () => {
      const { host, subject } = unitForm()
      expect(subject.field('model')).toEqual({ text: '', overridden: false, invalid: false })

      host.publish({ value: { provider: 'p', model: 'm' }, base: { provider: 'p', model: 'm' } })
      expect(subject.field('model')).toEqual({ text: PM, overridden: false, invalid: false })

      host.publish({ base: {}, user: { provider: 'p', model: 'm' } })
      expect(subject.field('model')).toEqual({ text: PM, overridden: true, invalid: false })
    })

    it('writes a staged selection, and a cleared one, as one operation', async () => {
      const { host, subject, write } = unitForm()
      host.publish({ user: { provider: 'p', model: 'm' } })

      subject.actions().edit('model', '["q","n"]')
      expect(subject.field('model')).toEqual({ text: '["q","n"]', overridden: true, invalid: false })
      expect(subject.shell()).toMatchObject({ dirty: true, invalid: false })
      await subject.save()
      expect(write.mock.calls).toEqual([[{ kind: 'set', text: '["q","n"]' }]])

      subject.actions().edit('model', '')
      expect(subject.field('model')).toEqual({ text: '', overridden: false, invalid: false })
      await subject.save()
      expect(write.mock.calls).toEqual([[{ kind: 'set', text: '["q","n"]' }], [{ kind: 'clear' }]])
      expect(host.set).not.toHaveBeenCalled()
      expect(host.unset).not.toHaveBeenCalled()
    })

    it('treats a reset as the composed value and writes nothing when the user layer carries none', async () => {
      const { host, subject, write } = unitForm()
      host.publish({ value: { provider: 'p', model: 'm' }, base: { provider: 'p', model: 'm' }, user: {} })

      subject.actions().resetField('model')
      expect(subject.field('model')).toEqual({ text: PM, overridden: false, invalid: false })
      expect(subject.shell().dirty).toBe(false)
      await subject.save()
      expect(write).not.toHaveBeenCalled()

      host.publish({ user: { provider: 'p', model: 'm' } })
      subject.actions().resetField('model')
      expect(subject.field('model')).toEqual({ text: PM, overridden: false, invalid: false })
      await subject.save()
      expect(write.mock.calls).toEqual([[{ kind: 'clear' }]])
    })

    it('drops a draft that settles back on the value already shown', async () => {
      const { host, subject, write } = unitForm()
      host.publish({ value: { provider: 'p', model: 'm' }, user: { provider: 'p', model: 'm' } })

      subject.actions().edit('model', '["q","n"]')
      subject.actions().edit('model', PM)
      expect(subject.shell().dirty).toBe(false)
      await subject.save()
      expect(write).not.toHaveBeenCalled()
    })

    it('keeps the draft and reports the failure when the Host did not hold the write', async () => {
      const { subject, write } = unitForm()
      write.mockResolvedValueOnce(false)

      subject.actions().edit('model', '["q","n"]')
      await subject.save()

      expect(subject.shell()).toMatchObject({ dirty: true, failed: true, saving: false })
      expect(subject.field('model').text).toBe('["q","n"]')
    })
  })
})

describe('BashCardController', () => {
  it('projects both fields and saves them in one write pass', async () => {
    const host = stubSettingsScope<BashSettings>()
    acceptWrites(host)
    const controller = new BashCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { timeoutMs: 5_000, maxOutputBytes: 64_000 },
      base: { timeoutMs: 60_000, maxOutputBytes: 64_000 },
      user: { timeoutMs: 5_000 },
    })
    const face = controller.inject()

    expect(face.hooks.bashCard.getSnapshot()).toMatchObject({
      available: true,
      writable: true,
      dirty: false,
      timeoutMs: { text: '5000', overridden: true },
      maxOutputBytes: { text: '64000', overridden: false },
    })

    face.edit('timeoutMs', '9000')
    face.edit('maxOutputBytes', '1024')
    expect(face.hooks.bashCard.getSnapshot().dirty).toBe(true)

    face.save()
    await vi.waitFor(() => { expect(host.set).toHaveBeenCalledTimes(2) })

    expect(host.set.mock.calls).toEqual([['timeoutMs', 9_000], ['maxOutputBytes', 1_024]])
    expect(face.hooks.bashCard.getSnapshot().dirty).toBe(false)
  })

  it('stages a reset and applies it on save', async () => {
    const host = stubSettingsScope<BashSettings>()
    acceptWrites(host)
    const controller = new BashCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { timeoutMs: 5_000 },
      base: { timeoutMs: 60_000 },
      user: { timeoutMs: 5_000 },
    })
    const face = controller.inject()

    face.resetField('timeoutMs')
    expect(face.hooks.bashCard.getSnapshot().timeoutMs.text).toBe('60000')

    face.save()
    await vi.waitFor(() => { expect(host.unset).toHaveBeenCalledWith('timeoutMs') })

    expect(face.hooks.bashCard.getSnapshot()).toMatchObject({
      dirty: false,
      timeoutMs: { text: '60000', overridden: false },
    })
  })

  it('discards staged edits without writing', () => {
    const host = stubSettingsScope<BashSettings>()
    const controller = new BashCardController(host.scope)
    host.publish({ status: 'ready', writable: true, value: { timeoutMs: 5_000 }, user: {} })
    const face = controller.inject()

    face.edit('timeoutMs', '9000')
    face.discard()

    expect(face.hooks.bashCard.getSnapshot().timeoutMs.text).toBe('5000')
    expect(host.set).not.toHaveBeenCalled()
  })
})

describe('AgentLoopCardController', () => {
  it('saves the only field it owns', async () => {
    const host = stubSettingsScope<AgentLoopSettings>()
    acceptWrites(host)
    const controller = new AgentLoopCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { maxParallelToolCalls: 10 },
      base: { maxParallelToolCalls: 10 },
      user: {},
    })
    const face = controller.inject()

    face.edit('maxParallelToolCalls', '4')
    face.save()
    await vi.waitFor(() => { expect(host.set).toHaveBeenCalledWith('maxParallelToolCalls', 4) })

    expect(face.hooks.agentLoopCard.getSnapshot()).toMatchObject({
      dirty: false,
      maxParallelToolCalls: { text: '4', overridden: true },
    })
  })

  it('reports a read-only document so the card can disable its controls', () => {
    const host = stubSettingsScope<AgentLoopSettings>()
    const controller = new AgentLoopCardController(host.scope)

    host.publish({ status: 'ready', writable: false, value: { maxParallelToolCalls: 10 } })

    expect(controller.inject().hooks.agentLoopCard.getSnapshot().writable).toBe(false)
  })
})

describe('CompactionCardController', () => {
  it('renders integer percentages and stores their ratio', async () => {
    const host = stubSettingsScope<CompactionSettings>()
    acceptWrites(host)
    const controller = new CompactionCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { thresholdRatio: 0.8 },
      base: {},
      user: { thresholdRatio: 0.8 },
    })
    const face = controller.inject()

    expect(face.hooks.compactionCard.getSnapshot().thresholdPercent)
      .toEqual({ text: '80', overridden: true, invalid: false })
    host.publish({ value: { thresholdRatio: 0.58 }, user: { thresholdRatio: 0.58 } })
    expect(face.hooks.compactionCard.getSnapshot().thresholdPercent.text).toBe('58')
    face.edit('thresholdRatio', '65')
    face.save()
    await vi.waitFor(() => { expect(host.set).toHaveBeenCalledWith('thresholdRatio', 0.65) })
    expect(face.hooks.compactionCard.getSnapshot().thresholdPercent)
      .toEqual({ text: '65', overridden: true, invalid: false })
  })

  it('accepts only whole percentages from 17 through 100 and can clear the override', async () => {
    const host = stubSettingsScope<CompactionSettings>()
    acceptWrites(host)
    const controller = new CompactionCardController(host.scope)
    host.publish({
      status: 'ready', writable: true,
      value: { thresholdRatio: 0.8 }, base: {}, user: { thresholdRatio: 0.8 },
    })
    const face = controller.inject()

    for (const invalid of ['16', '101', '80.5']) {
      face.edit('thresholdRatio', invalid)
      expect(face.hooks.compactionCard.getSnapshot()).toMatchObject({
        dirty: true,
        invalid: true,
        thresholdPercent: { text: invalid, invalid: true },
      })
    }
    face.resetField('thresholdRatio')
    expect(face.hooks.compactionCard.getSnapshot().thresholdPercent)
      .toEqual({ text: '', overridden: false, invalid: false })
    face.save()
    await vi.waitFor(() => { expect(host.unset).toHaveBeenCalledWith('thresholdRatio') })
  })

  it('renders whole-token nudge fields, stores them, and rejects non-whole input', async () => {
    const host = stubSettingsScope<CompactionSettings>()
    acceptWrites(host)
    const controller = new CompactionCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { nudgeThresholdTokens: 120_000, nudgeRefireDeltaTokens: 20_000 },
      base: {},
      user: { nudgeThresholdTokens: 120_000, nudgeRefireDeltaTokens: 20_000 },
    })
    const face = controller.inject()

    expect(face.hooks.compactionCard.getSnapshot().nudgeThresholdTokens)
      .toEqual({ text: '120000', overridden: true, invalid: false })
    expect(face.hooks.compactionCard.getSnapshot().nudgeRefireDeltaTokens.text).toBe('20000')

    for (const invalid of ['0', '-5', '12.5', 'abc']) {
      face.edit('nudgeThresholdTokens', invalid)
      expect(face.hooks.compactionCard.getSnapshot().nudgeThresholdTokens)
        .toMatchObject({ text: invalid, invalid: true })
    }

    face.edit('nudgeThresholdTokens', '90000')
    face.edit('nudgeRefireDeltaTokens', '  ')
    face.save()
    await vi.waitFor(() => {
      expect(host.set).toHaveBeenCalledWith('nudgeThresholdTokens', 90_000)
      expect(host.unset).toHaveBeenCalledWith('nudgeRefireDeltaTokens')
    })
  })

  it('clears a staged percentage when its input is blank', async () => {
    const host = stubSettingsScope<CompactionSettings>()
    acceptWrites(host)
    const controller = new CompactionCardController(host.scope)
    host.publish({
      status: 'ready', writable: true,
      value: { thresholdRatio: 0.8 }, base: {}, user: { thresholdRatio: 0.8 },
    })
    const face = controller.inject()

    face.edit('thresholdRatio', '  ')

    expect(face.hooks.compactionCard.getSnapshot()).toMatchObject({
      dirty: true,
      thresholdPercent: { text: '  ', overridden: false, invalid: false },
    })
    face.save()
    await vi.waitFor(() => { expect(host.unset).toHaveBeenCalledWith('thresholdRatio') })
  })

  it('reports a read-only settings document', () => {
    const host = stubSettingsScope<CompactionSettings>()
    const controller = new CompactionCardController(host.scope)
    host.publish({ status: 'ready', writable: false, value: {} })
    expect(controller.inject().hooks.compactionCard.getSnapshot()).toMatchObject({
      available: true,
      writable: false,
      thresholdPercent: { text: '' },
    })
  })
})

describe('WebSearchCardController', () => {
  it('projects all provider scopes and stages provider selection', () => {
    const { face, selector } = webSearchController()

    expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({
      selectedProvider: 'deepseek-search-api',
      selector: { available: true, searchProvider: { text: 'deepseek-search-api' } },
      deepseek: { available: true },
      exa: { available: true },
      perplexity: { available: true },
      tavily: { available: true },
      brave: { available: true },
      kagi: { available: true },
      cloudflare: { available: true },
      firecrawl: { available: true },
      selectedFetchProvider: 'http',
    })

    face.edit('selector.searchProvider', 'exa')

    expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({ selectedProvider: 'exa', dirty: true })
    expect(selector.set).not.toHaveBeenCalled()
  })

  it('projects the tavily, brave, kagi, and cloudflare forms when each is selected', () => {
    const { face } = webSearchController()

    face.edit('selector.searchProvider', 'tavily')
    expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({ selectedProvider: 'tavily', dirty: true })

    face.edit('selector.searchProvider', 'brave')
    expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({ selectedProvider: 'brave', dirty: true })

    face.edit('selector.searchProvider', 'kagi')
    expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({ selectedProvider: 'kagi', dirty: true })

    face.edit('selector.searchProvider', 'cloudflare')
    expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({ selectedProvider: 'cloudflare', dirty: true })
  })

  it('projects both capability selectors and routes every added provider field', () => {
    const { face } = webSearchController()

    face.edit('selector.fetchProvider', 'firecrawl')
    face.edit('tavily.includeRawContent', 'true')
    face.edit('brave.maxResults', '6')
    face.edit('kagi.baseURL', 'https://kagi.test')
    face.edit('cloudflare.accountId', 'abc123')
    face.edit('cloudflare.gatewayId', 'team-gw')
    face.edit('cloudflare.engine', 'linkup')
    face.edit('cloudflare.byokAlias', 'mine')
    face.edit('cloudflare.baseURL', 'https://cloudflare.test')
    face.edit('cloudflare.snippetMaxChars', '500')
    face.edit('firecrawl.includeSearchContent', 'true')
    face.edit('firecrawl.searchContentMaxChars', '2000')
    face.edit('firecrawl.maxChars', '4000')
    face.edit('firecrawl.enableFetch', 'true')

    const state = face.hooks.webSearchCard.getSnapshot()
    expect(state).toMatchObject({ selectedFetchProvider: 'firecrawl', dirty: true })
    expect(state.tavily.includeRawContent.text).toBe('true')
    expect(state.brave.maxResults.text).toBe('6')
    expect(state.kagi.baseURL.text).toBe('https://kagi.test')
    expect(state.cloudflare).toMatchObject({
      accountId: { text: 'abc123' },
      gatewayId: { text: 'team-gw' },
      engine: { text: 'linkup' },
      byokAlias: { text: 'mine' },
      baseURL: { text: 'https://cloudflare.test' },
      snippetMaxChars: { text: '500' },
    })
    expect(state.firecrawl).toMatchObject({
      includeSearchContent: { text: 'true' },
      searchContentMaxChars: { text: '2000' },
      maxChars: { text: '4000' },
      enableFetch: { text: 'true' },
    })
  })

  it('reports whether the selected fetch provider is usable in the Host registry', async () => {
    const { face } = webSearchController(undefined, {
      list: () => Promise.resolve([
        { id: 'http', capabilities: ['fetch'], available: ['fetch'] },
        { id: 'firecrawl', capabilities: ['fetch', 'search'], available: ['search'] },
      ]),
    })
    // Before a listing arrives the first-party menus render without a verdict.
    expect(face.hooks.webSearchCard.getSnapshot().fetchProviderAvailable).toBeUndefined()
    await vi.waitFor(() => { expect(face.hooks.webSearchCard.getSnapshot().fetchProviderAvailable).toBe(true) })

    face.edit('selector.fetchProvider', 'firecrawl')

    expect(face.hooks.webSearchCard.getSnapshot().fetchProviderAvailable).toBe(false)
    // A listing that carries the provider answers through its usable capabilities;
    // one that omits it says it is not usable.
    face.edit('selector.fetchProvider', 'deepseek-fetch-api')

    expect(face.hooks.webSearchCard.getSnapshot().fetchProviderAvailable).toBe(false)
  })

  it('writes Firecrawl credentials once when search and fetch both select it', async () => {
    const fixture = webSearchController()
    acceptWrites(fixture.selector)
    acceptWrites(fixture.firecrawl)
    await vi.waitFor(() => {
      expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['FIRECRAWL_API_KEY'] })
    })
    fixture.credentials.describe.mockImplementation(({ refs }: { refs: string[] }) => Promise.resolve({
      rpcId: 'c-firecrawl' as never,
      result: { ok: true as const, value: { credentials: { [refs[0]!]: { configured: true, writable: true } } } },
    }))
    fixture.face.edit('selector.searchProvider', 'firecrawl')
    fixture.face.edit('selector.fetchProvider', 'firecrawl')
    fixture.face.edit('firecrawl.apiKey', ' firecrawl-secret ')
    fixture.face.edit('firecrawl.includeSearchContent', 'true')
    fixture.face.edit('firecrawl.maxChars', '8000')
    fixture.face.edit('firecrawl.enableFetch', 'true')

    await fixture.controller.save()

    expect(fixture.credentials.set).toHaveBeenCalledTimes(1)
    expect(fixture.credentials.set).toHaveBeenCalledWith({ ref: 'FIRECRAWL_API_KEY', value: 'firecrawl-secret' })
    expect(fixture.selector.set).toHaveBeenCalledWith('searchProvider', 'firecrawl')
    expect(fixture.selector.set).toHaveBeenCalledWith('fetchProvider', 'firecrawl')
    expect(fixture.firecrawl.set).toHaveBeenCalledWith('includeSearchContent', true)
    expect(fixture.firecrawl.set).toHaveBeenCalledWith('maxChars', 8000)
    expect(fixture.firecrawl.set).toHaveBeenCalledWith('enableFetch', true)
  })

  it('routes every provider field with unambiguous addresses', () => {
    const { face } = webSearchController()

    face.edit('deepseek.count', '25')
    face.edit('exa.numResults', '8')
    face.edit('perplexity.searchRecency', 'week')
    face.resetField('deepseek.sendOriginalQuestion')
    face.resetField('exa.searchType')
    face.resetField('perplexity.model')
    face.resetField('selector.searchProvider')

    const state = face.hooks.webSearchCard.getSnapshot()
    expect(state.deepseek.count.text).toBe('25')
    expect(state.exa.numResults.text).toBe('8')
    expect(state.perplexity.searchRecency.text).toBe('week')
  })

  it('rejects ambiguous and unknown field addresses', () => {
    const { face } = webSearchController()

    expect(() => { face.edit('model', 'x') }).toThrow('web search field address is ambiguous')
    expect(() => { face.edit('unknown.model', 'x') }).toThrow('web search card has no form unknown')
  })

  it('keeps hidden provider drafts while switching and saves every form in deterministic order', async () => {
    const fixture = webSearchController()
    acceptWrites(fixture.selector)
    acceptWrites(fixture.deepseek)
    acceptWrites(fixture.exa)
    acceptWrites(fixture.perplexity)

    fixture.face.edit('deepseek.baseURL', 'https://deepseek.test')
    fixture.face.edit('selector.searchProvider', 'exa')
    fixture.face.edit('exa.numResults', '8')
    fixture.face.edit('selector.searchProvider', 'perplexity')
    fixture.face.edit('perplexity.maxTokens', '512')

    expect(fixture.face.hooks.webSearchCard.getSnapshot().deepseek.baseURL.text).toBe('https://deepseek.test')
    await fixture.controller.save()

    expect(fixture.selector.set).toHaveBeenCalledWith('searchProvider', 'perplexity')
    expect(fixture.deepseek.set).toHaveBeenCalledWith('baseURL', 'https://deepseek.test')
    expect(fixture.exa.set).toHaveBeenCalledWith('numResults', 8)
    expect(fixture.perplexity.set).toHaveBeenCalledWith('maxTokens', 512)
    expect(fixture.selector.set.mock.invocationCallOrder[0]).toBeLessThan(fixture.deepseek.set.mock.invocationCallOrder[0]!)
    expect(fixture.deepseek.set.mock.invocationCallOrder[0]).toBeLessThan(fixture.exa.set.mock.invocationCallOrder[0]!)
    expect(fixture.exa.set.mock.invocationCallOrder[0]).toBeLessThan(fixture.perplexity.set.mock.invocationCallOrder[0]!)
  })

  it('continues its explicitly non-transactional save and retains only failed-form drafts', async () => {
    const fixture = webSearchController()
    acceptWrites(fixture.selector)
    acceptWrites(fixture.deepseek)
    acceptWrites(fixture.perplexity)
    fixture.face.edit('deepseek.count', '20')
    fixture.face.edit('exa.numResults', '9')
    fixture.face.edit('perplexity.model', 'sonar-pro')

    await fixture.controller.save()

    const state = fixture.face.hooks.webSearchCard.getSnapshot()
    expect(fixture.perplexity.set).toHaveBeenCalledWith('model', 'sonar-pro')
    expect(state).toMatchObject({ dirty: true, failed: true })
    expect(state.deepseek.dirty).toBe(false)
    expect(state.exa).toMatchObject({ dirty: true, failed: true, numResults: { text: '9' } })
    expect(state.perplexity.dirty).toBe(false)
  })

  it('discards drafts from the selector and every provider', () => {
    const { face } = webSearchController()
    face.edit('selector.searchProvider', 'exa')
    face.edit('deepseek.count', '20')
    face.edit('exa.numResults', '4')
    face.edit('perplexity.model', 'draft-perplexity')

    face.discard()

    expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({
      dirty: false,
      selectedProvider: 'deepseek-search-api',
      deepseek: { count: { text: '' } },
      exa: { numResults: { text: '' } },
      perplexity: { model: { text: '' } },
    })
  })

  it('keeps the selector usable when an unselected provider scope is absent', () => {
    const fixture = webSearchController()
    fixture.exa.publish({ status: 'unavailable' })

    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({
      available: true,
      selector: { writable: true },
      selectedProvider: 'deepseek-search-api',
      exa: { available: false },
    })
  })

  it('reads and writes each provider credential under its own default reference', async () => {
    const fixture = webSearchController()
    await vi.waitFor(() => {
      expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['DEEPSEEK_API_KEY'] })
      expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['EXA_API_KEY'] })
      expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['PERPLEXITY_API_KEY'] })
      expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['TAVILY_API_KEY'] })
      expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['BRAVE_API_KEY'] })
      expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['KAGI_API_KEY'] })
      expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['CLOUDFLARE_API_TOKEN'] })
      expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['FIRECRAWL_API_KEY'] })
    })
    fixture.credentials.describe.mockImplementation(({ refs }: { refs: string[] }) => Promise.resolve({
      rpcId: 'c-3' as never,
      result: { ok: true as const, value: { credentials: { [refs[0]!]: { configured: true, writable: true } } } },
    }))
    fixture.face.edit('deepseek.apiKey', ' deepseek-secret ')
    fixture.face.edit('exa.apiKey', ' exa-secret ')
    fixture.face.edit('perplexity.apiKey', ' perplexity-secret ')
    fixture.face.edit('tavily.apiKey', ' tavily-secret ')
    fixture.face.edit('brave.apiKey', ' brave-secret ')
    fixture.face.edit('kagi.apiKey', ' kagi-secret ')
    fixture.face.edit('cloudflare.apiKey', ' cloudflare-secret ')
    fixture.face.edit('firecrawl.apiKey', ' firecrawl-secret ')

    await fixture.controller.save()

    expect(fixture.credentials.set.mock.calls).toEqual([
      [{ ref: 'DEEPSEEK_API_KEY', value: 'deepseek-secret' }],
      [{ ref: 'EXA_API_KEY', value: 'exa-secret' }],
      [{ ref: 'PERPLEXITY_API_KEY', value: 'perplexity-secret' }],
      [{ ref: 'TAVILY_API_KEY', value: 'tavily-secret' }],
      [{ ref: 'BRAVE_API_KEY', value: 'brave-secret' }],
      [{ ref: 'KAGI_API_KEY', value: 'kagi-secret' }],
      [{ ref: 'CLOUDFLARE_API_TOKEN', value: 'cloudflare-secret' }],
      [{ ref: 'FIRECRAWL_API_KEY', value: 'firecrawl-secret' }],
    ])
    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({ dirty: false, failed: false })
  })

  it('leaves stored provider keys untouched for blank drafts', async () => {
    const fixture = webSearchController()
    fixture.face.edit('deepseek.apiKey', '   ')
    fixture.face.edit('exa.apiKey', '')
    fixture.face.edit('perplexity.apiKey', '\t')

    fixture.face.save()
    await Promise.resolve()

    expect(fixture.credentials.set).not.toHaveBeenCalled()
    expect(fixture.face.hooks.webSearchCard.getSnapshot().dirty).toBe(false)
  })

  it('keeps an unknown provider draft menu-visible and pane-less while it blocks saving', () => {
    const fixture = webSearchController()
    fixture.face.edit('selector.searchProvider', 'unknown-provider')

    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({
      selectedProvider: undefined,
      invalid: true,
    })
  })

  it('rejects non-positive and fractional provider integer drafts', async () => {
    const fixture = webSearchController()
    fixture.face.edit('deepseek.count', '0')
    fixture.face.edit('deepseek.count', '-1')
    fixture.face.edit('exa.numResults', '1.5')
    fixture.face.edit('exa.highlightsPerResult', '0')
    fixture.face.edit('perplexity.maxTokens', '-2')

    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({
      dirty: true,
      invalid: true,
      deepseek: { count: { invalid: true } },
      exa: { numResults: { invalid: true }, highlightsPerResult: { invalid: true } },
      perplexity: { maxTokens: { invalid: true } },
    })

    await fixture.controller.save()
    expect(fixture.deepseek.set).not.toHaveBeenCalled()
    expect(fixture.exa.set).not.toHaveBeenCalled()
    expect(fixture.perplexity.set).not.toHaveBeenCalled()
  })

  it('refreshes only providers whose current credential reference matches', async () => {
    const fixture = webSearchController()
    fixture.exa.publish({ value: { apiKeyEnv: 'SHARED_SEARCH_KEY' } })
    fixture.perplexity.publish({ value: { apiKeyEnv: 'SHARED_SEARCH_KEY' } })
    await vi.waitFor(() => { expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['SHARED_SEARCH_KEY'] }) })
    fixture.credentials.describe.mockClear()

    fixture.controller.refreshCredential('SHARED_SEARCH_KEY')

    await vi.waitFor(() => { expect(fixture.credentials.describe).toHaveBeenCalledTimes(2) })
    expect(fixture.credentials.describe.mock.calls).toEqual([
      [{ refs: ['SHARED_SEARCH_KEY'] }],
      [{ refs: ['SHARED_SEARCH_KEY'] }],
    ])
  })

  it('drops stale credential responses even when they describe the same reference', async () => {
    const fixture = webSearchController()
    await vi.waitFor(() => { expect(fixture.credentials.describe).toHaveBeenCalled() })
    const resolvers: Array<(configured: boolean) => void> = []
    fixture.credentials.describe.mockImplementation(() => new Promise((resolve) => {
      resolvers.push((configured) => {
        resolve({
          rpcId: 'c-stale' as never,
          result: {
            ok: true as const,
            value: { credentials: { DEEPSEEK_API_KEY: { configured, writable: true } } },
          },
        })
      })
    }))

    fixture.controller.refreshCredential('DEEPSEEK_API_KEY')
    fixture.controller.refreshCredential('DEEPSEEK_API_KEY')
    await vi.waitFor(() => { expect(resolvers).toHaveLength(2) })
    resolvers[1]!(true)
    await vi.waitFor(() => {
      expect(fixture.face.hooks.webSearchCard.getSnapshot().deepseek.apiKeyConfigured).toBe(true)
    })
    resolvers[0]!(false)
    await Promise.resolve()

    expect(fixture.face.hooks.webSearchCard.getSnapshot().deepseek.apiKeyConfigured).toBe(true)
  })

  it('drops a credential response after its provider changes references', async () => {
    const fixture = webSearchController()
    await vi.waitFor(() => { expect(fixture.credentials.describe).toHaveBeenCalled() })
    fixture.exa.publish({ value: { apiKeyEnv: '' } })
    fixture.exa.publish({ value: { apiKeyEnv: 'EXA_FIRST_KEY' } })
    await vi.waitFor(() => { expect(fixture.credentials.describe).toHaveBeenCalledWith({ refs: ['EXA_FIRST_KEY'] }) })
    const resolvers: Array<(value: Awaited<ReturnType<typeof fixture.credentials.describe>>) => void> = []
    fixture.credentials.describe.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve) }))
    fixture.controller.refreshCredential('EXA_FIRST_KEY')
    await vi.waitFor(() => { expect(resolvers).toHaveLength(1) })

    fixture.exa.publish({ value: { apiKeyEnv: 'EXA_SECOND_KEY' } })
    resolvers[0]!({
      rpcId: 'c-old-ref' as never,
      result: { ok: true as const, value: { credentials: { EXA_FIRST_KEY: { configured: true, writable: true } } } },
    })
    await Promise.resolve()

    expect(fixture.face.hooks.webSearchCard.getSnapshot().exa.apiKeyConfigured).toBe(false)
  })

  it('keeps credential controls usable when reads fail or omit a reference', async () => {
    const failed = credentialsApi()
    failed.describe.mockRejectedValue(new Error('offline'))
    const failedFixture = webSearchController(failed)
    await vi.waitFor(() => { expect(failed.describe).toHaveBeenCalled() })
    expect(failedFixture.face.hooks.webSearchCard.getSnapshot().deepseek.apiKeyWritable).toBe(true)

    const omitted = credentialsApi()
    const omittedFixture = webSearchController(omitted)
    await vi.waitFor(() => { expect(omitted.describe).toHaveBeenCalled() })
    expect(omittedFixture.face.hooks.webSearchCard.getSnapshot().exa).toMatchObject({
      apiKeyConfigured: false,
      apiKeyWritable: true,
    })
  })

  it('ignores refused credential reads and retains a key draft after a failed write', async () => {
    const credentials = credentialsApi()
    credentials.describe.mockResolvedValue({
      rpcId: 'c-refused' as never,
      result: { ok: false as const, error: { code: 'credentials-unavailable', message: 'offline' } },
    } as never)
    credentials.set.mockRejectedValue(new Error('offline'))
    const fixture = webSearchController(credentials)
    fixture.face.edit('exa.apiKey', 'exa-secret')

    await fixture.controller.save()

    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({
      dirty: true,
      failed: true,
      exa: { apiKey: { text: 'exa-secret' } },
    })
  })

  it('retains a replacement key draft when the write is refused but the old key remains configured', async () => {
    const credentials = credentialsApi({ EXA_API_KEY: true })
    credentials.set.mockResolvedValue({
      rpcId: 'c-write-refused' as never,
      result: { ok: false as const, error: { code: 'credentials-unavailable', message: 'read only' } },
    } as never)
    const fixture = webSearchController(credentials)
    fixture.face.edit('exa.apiKey', 'replacement-secret')

    await fixture.controller.save()

    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({
      dirty: true,
      failed: true,
      exa: { apiKeyConfigured: true, apiKey: { text: 'replacement-secret' } },
    })
  })

  it('does not report a key write failed when its own invalidation lands during the read-back', async () => {
    // The Host announces the key it just stored before the write's read-back
    // answers, so the forwarded invalidation re-reads the same reference while
    // that read-back is still crossing the wire.
    const fixture = webSearchController(credentialsApi({ DEEPSEEK_API_KEY: true, TAVILY_API_KEY: false }))
    await vi.waitFor(() => {
      expect(fixture.face.hooks.webSearchCard.getSnapshot().deepseek.apiKeyConfigured).toBe(true)
    })
    fixture.credentials.describe.mockClear()
    const resolvers: Array<(value: Awaited<ReturnType<typeof fixture.credentials.describe>>) => void> = []
    fixture.credentials.describe.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve) }))
    const configured = {
      rpcId: 'c-race' as never,
      result: { ok: true as const, value: { credentials: { TAVILY_API_KEY: { configured: true, writable: true } } } },
    }
    fixture.face.edit('tavily.apiKey', 'tvly-secret')

    const saved = fixture.controller.save()
    await vi.waitFor(() => { expect(resolvers).toHaveLength(1) })
    fixture.controller.refreshCredential('TAVILY_API_KEY')
    await vi.waitFor(() => { expect(resolvers).toHaveLength(2) })
    resolvers[0]!(configured)
    await saved
    // The verdict is the write's own; the badge follows the superseding read.
    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({ dirty: false, failed: false, tavily: { apiKey: { text: '' } } })
    resolvers[1]!(configured)
    await vi.waitFor(() => {
      expect(fixture.face.hooks.webSearchCard.getSnapshot().tavily.apiKeyConfigured).toBe(true)
    })
  })

  it('does not report a key write failed when the settings description reloads during the read-back', async () => {
    // Every settings write reloads the shared description, and each reload
    // republishes every scope; the key write's read-back must survive that.
    const fixture = webSearchController(credentialsApi({ DEEPSEEK_API_KEY: true, TAVILY_API_KEY: false }))
    await vi.waitFor(() => {
      expect(fixture.face.hooks.webSearchCard.getSnapshot().deepseek.apiKeyConfigured).toBe(true)
    })
    fixture.credentials.describe.mockClear()
    const resolvers: Array<(value: Awaited<ReturnType<typeof fixture.credentials.describe>>) => void> = []
    fixture.credentials.describe.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve) }))
    const configured = {
      rpcId: 'c-race' as never,
      result: { ok: true as const, value: { credentials: { TAVILY_API_KEY: { configured: true, writable: true } } } },
    }
    fixture.face.edit('tavily.apiKey', 'tvly-secret')

    const saved = fixture.controller.save()
    await vi.waitFor(() => { expect(resolvers).toHaveLength(1) })
    fixture.tavily.publish({ base: {} })
    await vi.waitFor(() => { expect(resolvers).toHaveLength(2) })
    resolvers[0]!(configured)
    await saved
    // The verdict is the write's own; the badge follows the superseding read.
    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({ dirty: false, failed: false, tavily: { apiKey: { text: '' } } })
    resolvers[1]!(configured)
    await vi.waitFor(() => {
      expect(fixture.face.hooks.webSearchCard.getSnapshot().tavily.apiKeyConfigured).toBe(true)
    })
  })

  it('derives aggregate writability from selector, selected scope, and credential independently', async () => {
    const credentials = credentialsApi()
    credentials.describe.mockImplementation(({ refs }: { refs: string[] }) => Promise.resolve({
      rpcId: 'c-read-only' as never,
      result: { ok: true as const, value: { credentials: { [refs[0]!]: { configured: true, writable: false } } } },
    }))
    const fixture = webSearchController(credentials)
    fixture.selector.publish({ writable: false })
    fixture.deepseek.publish({ writable: false })
    await vi.waitFor(() => { expect(fixture.face.hooks.webSearchCard.getSnapshot().deepseek.apiKeyWritable).toBe(false) })
    expect(fixture.face.hooks.webSearchCard.getSnapshot().writable).toBe(false)

    fixture.deepseek.publish({ status: 'unavailable' })
    expect(fixture.face.hooks.webSearchCard.getSnapshot().writable).toBe(false)
  })

  it('keeps the last good listing when the Host registry read fails', async () => {
    let fail = false
    const fixture = webSearchController(credentialsApi(), {
      list: () => fail
        ? Promise.reject(new Error('registry unreachable'))
        : Promise.resolve([{ id: 'site-search', title: 'Site Search', capabilities: ['search'], available: ['search'] }]),
    })
    await vi.waitFor(() => {
      expect(fixture.face.hooks.webSearchCard.getSnapshot().selector.extraSearchOptions).toHaveLength(1)
    })
    fail = true
    fixture.controller.providersChanged()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(fixture.face.hooks.webSearchCard.getSnapshot().selector.extraSearchOptions).toHaveLength(1)
  })

  it('enumerates registered plugin providers after the first-party set and re-reads on the registry event', async () => {
    const listings: Array<readonly import('../src/client/web-search-card-controller.ts').WebProviderOptionEntry[]> = [
      [{ id: 'site-search', title: 'Site Search', capabilities: ['search'], available: ['search'] }],
    ]
    const fixture = webSearchController(credentialsApi(), { list: () => Promise.resolve(listings.at(-1)!) })
    await vi.waitFor(() => {
      expect(fixture.face.hooks.webSearchCard.getSnapshot().selector.extraSearchOptions).toEqual([
        { id: 'site-search', title: 'Site Search', capabilities: ['search'], available: ['search'] },
      ])
    })
    expect(fixture.face.hooks.webSearchCard.getSnapshot().selector.extraFetchOptions).toEqual([])

    // The registry event path re-reads the directory and re-composes the menus.
    listings.push([
      { id: 'site-search', title: 'Site Search', capabilities: ['search'], available: ['search'] },
      { id: 'archive-fetch', description: 'Reads the internal archive.', capabilities: ['fetch'], available: ['fetch'] },
    ])
    fixture.controller.providersChanged()
    await vi.waitFor(() => {
      expect(fixture.face.hooks.webSearchCard.getSnapshot().selector.extraFetchOptions).toEqual([
        { id: 'archive-fetch', description: 'Reads the internal archive.', capabilities: ['fetch'], available: ['fetch'] },
      ])
    })
  })

  it('stages a registered selection without a first-party detail pane and keeps an unregistered selection visible', async () => {
    const fixture = webSearchController(credentialsApi(), {
      list: () => Promise.resolve([
        { id: 'site-search', title: 'Site Search', capabilities: ['search'], available: ['search'] },
        { id: 'archive-fetch', capabilities: ['fetch'], available: ['fetch'] },
      ]),
    })
    await vi.waitFor(() => {
      expect(fixture.face.hooks.webSearchCard.getSnapshot().selector.extraSearchOptions.length).toBe(1)
    })

    fixture.face.edit('selector.searchProvider', 'site-search')
    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({
      selectedProvider: undefined,
      dirty: true,
    })
    expect(fixture.face.hooks.webSearchCard.getSnapshot().deepseek).toBeDefined()
    expect(fixture.face.hooks.webSearchCard.getSnapshot().selector.extraFetchOptions).toEqual([
      { id: 'archive-fetch', capabilities: ['fetch'], available: ['fetch'] },
    ])

    // A staged id the registry no longer lists stays staged and pane-less —
    // the menu keeps it visible so the stored selection is never renamed.
    fixture.face.edit('selector.searchProvider', 'gone-plugin')
    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({ selectedProvider: undefined })
    // A cleared draft falls back to the first-party default pane.
    fixture.face.edit('selector.searchProvider', '')
    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({ selectedProvider: 'deepseek-search-api' })
    // The fetch selector mirrors the same rules; clearing returns the default
    // and an unknown concrete id addresses no first-party fetch form.
    fixture.face.edit('selector.fetchProvider', '')
    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({ selectedFetchProvider: 'http' })
    fixture.face.edit('selector.fetchProvider', 'gone-fetch')
    expect(fixture.face.hooks.webSearchCard.getSnapshot()).toMatchObject({ selectedFetchProvider: undefined })
  })
})

const CATALOG: readonly ModelProviderGroup[] = [
  { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-v4-flash', name: 'V4 Flash' }, { id: 'deepseek-v4-pro', name: 'V4 Pro' }] },
  { id: 'other', name: 'Other AI', models: [{ id: 'other-one', name: 'One' }] },
]
const FIXED = JSON.stringify(['other', 'other-one'])

type DescribeStub = SettingsDescribeFace & {
  acceptResponse: ReturnType<typeof vi.fn<(response: unknown, fence: number) => boolean>>
  acceptView: ReturnType<typeof vi.fn>
}

function describeFace(): DescribeStub {
  const acceptView = vi.fn(() => true)
  return {
    getSnapshot: vi.fn(),
    subscribe: () => () => {},
    ensure: () => Promise.resolve(),
    writeFence: () => 1,
    isCurrent: () => true,
    acceptResponse: vi.fn(() => true),
    acceptView,
  }
}

type ModelsAnswer = RpcResponse<{ groups: readonly ModelProviderGroup[]; failures: readonly unknown[] }>

const UNRESTRICTED: ModelPolicySection = { defaultProfile: 'unrestricted', profiles: {}, routes: {} }

function titleController(
  policy: ModelPolicySection = UNRESTRICTED,
  answer: () => Promise<ModelsAnswer> = () => Promise.resolve({
    rpcId: 'm' as never,
    result: { ok: true as const, value: { groups: CATALOG, failures: [] } },
  }),
) {
  const host = stubSettingsScope<SessionTitleSettings>()
  const policyHost = stubSettingsScope<ModelPolicySection>()
  type MutateRequest = { ns: string; ops: readonly SettingsPathOpView[]; expectedRevision?: number }
  const mutate = vi.fn((_request: MutateRequest): Promise<RpcResponse<SettingsNamespaceView>> => Promise.resolve({
    rpcId: 's' as never,
    result: { ok: false as const, error: { code: 'settings-rejected', message: 'refused', details: { ns: 'session-title-llm' } } },
  }))
  const models = vi.fn(answer)
  const face = describeFace()
  const controller = new SessionTitleCardController({
    scope: host.scope,
    policy: policyHost.scope,
    api: { settings: { mutate }, llm: { models } } as never,
    describe: face,
  })
  host.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {}, revision: 7 })
  policyHost.publish({ status: 'ready', writable: true, value: policy, base: {}, user: {} })
  return { host, policyHost, mutate, models, face, controller, injected: controller.inject() }
}

describe('SessionTitleCardController', () => {
  it('follows the session model by default and lists the catalog grouped by provider', async () => {
    const fixture = titleController()

    await vi.waitFor(() => { expect(fixture.models).toHaveBeenCalledOnce() })
    const state = fixture.injected.hooks.sessionTitleCard.getSnapshot()
    expect(state.model).toEqual({ text: '', overridden: false, invalid: false })
    expect(state.groups).toEqual([
      { id: 'deepseek-official', label: 'DeepSeek', options: [
        { value: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']), label: 'V4 Flash' },
        { value: JSON.stringify(['deepseek-official', 'deepseek-v4-pro']), label: 'V4 Pro' },
      ] },
      { id: 'other', label: 'Other AI', options: [{ value: FIXED, label: 'One' }] },
    ])
    expect(state).toMatchObject({ available: true, writable: true, dirty: false, catalogFailed: false, crossProvider: undefined })
  })

  it('shows a stored fixed model and marks it overridden only when the user layer carries it', () => {
    const fixture = titleController()
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().model.text).toBe('')

    fixture.host.publish({ value: { provider: 'other', model: 'other-one' }, base: { provider: 'other', model: 'other-one' } })
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().model).toEqual({ text: FIXED, overridden: false, invalid: false })

    fixture.host.publish({ base: {}, user: { provider: 'other', model: 'other-one' } })
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().model).toEqual({ text: FIXED, overridden: true, invalid: false })
  })

  it('writes a staged fixed model as one two-field mutation and folds the accepted view into the shared description', async () => {
    const fixture = titleController()
    const view: SettingsNamespaceView = {
      ns: 'session-title-llm', schema: {}, value: { provider: 'other', model: 'other-one' },
      base: {}, user: { provider: 'other', model: 'other-one' }, applies: 'live', secrets: [], revision: 8,
    }
    fixture.mutate.mockResolvedValueOnce({ rpcId: 's', result: { ok: true, value: view } } as never)

    fixture.injected.edit('model', FIXED)
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot()).toMatchObject({ dirty: true, crossProvider: undefined })
    await fixture.controller.save()

    expect(fixture.mutate).toHaveBeenCalledWith({
      ns: 'session-title-llm',
      ops: [{ op: 'set', path: ['provider'], value: 'other' }, { op: 'set', path: ['model'], value: 'other-one' }],
      expectedRevision: 7,
    })
    expect(fixture.face.acceptView).toHaveBeenCalledWith(view, 1, undefined)
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot()).toMatchObject({ dirty: false, failed: false })
  })

  it('clears both fields with one mutation when the user resets or follows the session model again', async () => {
    const fixture = titleController()
    fixture.host.publish({ user: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } })
    const cleared: SettingsNamespaceView = {
      ns: 'session-title-llm', schema: {}, value: {}, base: {}, applies: 'live', secrets: [], revision: 8,
    }
    fixture.mutate.mockResolvedValueOnce({ rpcId: 's', result: { ok: true, value: cleared } } as never)
    fixture.injected.resetField('model')
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().model).toEqual({ text: '', overridden: false, invalid: false })

    await fixture.controller.save()

    expect(fixture.mutate).toHaveBeenCalledWith({
      ns: 'session-title-llm',
      ops: [{ op: 'unset', path: ['provider'] }, { op: 'unset', path: ['model'] }],
      expectedRevision: 7,
    })
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot()).toMatchObject({ dirty: false, failed: false })

    // The Host now holds no pair; choosing a fixed model and then following the session again writes nothing.
    fixture.host.publish({ value: {}, user: {} })
    fixture.injected.edit('model', JSON.stringify(['deepseek-official', 'deepseek-v4-pro']))
    fixture.injected.edit('model', '')
    fixture.mutate.mockClear()
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().dirty).toBe(false)
    await fixture.controller.save()
    expect(fixture.mutate).not.toHaveBeenCalled()
  })

  it('keeps the draft and reports the failure when the Host refuses the write', async () => {
    const fixture = titleController()
    fixture.injected.edit('model', FIXED)

    await fixture.controller.save()

    expect(fixture.face.acceptView).not.toHaveBeenCalled()
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot()).toMatchObject({ dirty: true, failed: true, saving: false })
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().model.text).toBe(FIXED)
  })

  it('treats a transport failure of the write the same as a refusal', async () => {
    const fixture = titleController()
    fixture.mutate.mockRejectedValueOnce(new Error('offline'))
    fixture.injected.edit('model', FIXED)

    await fixture.controller.save()

    expect(fixture.face.acceptView).not.toHaveBeenCalled()
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().failed).toBe(true)
  })

  it('reports a write whose principal changed in flight as not landed, without folding the stale view', async () => {
    const fixture = titleController()
    fixture.face.acceptResponse.mockReturnValueOnce(false)
    fixture.injected.edit('model', FIXED)

    await fixture.controller.save()

    expect(fixture.face.acceptView).not.toHaveBeenCalled()
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot()).toMatchObject({ dirty: true, failed: true })
  })

  it('names the provider a fixed model from another provider would send the first user message to', async () => {
    const fixture = titleController({
      defaultProfile: 'focused',
      profiles: { focused: { defaultTarget: { kind: 'route', route: 'main' } } },
      routes: { main: { targets: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }] } },
    })
    await vi.waitFor(() => { expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().groups).toHaveLength(2) })
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().crossProvider).toBeUndefined()

    // The same provider as the session model: no notice.
    fixture.injected.edit('model', JSON.stringify(['deepseek-official', 'deepseek-v4-pro']))
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().crossProvider).toBeUndefined()

    fixture.injected.edit('model', FIXED)
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().crossProvider).toBe('Other AI')
  })

  it('reads the session provider from a concrete default target and stays silent when the policy names none', async () => {
    const concrete = titleController({
      defaultProfile: 'focused',
      profiles: { focused: { defaultTarget: { kind: 'model', selection: { provider: 'other', model: 'other-one' } } } },
      routes: {},
    })
    await vi.waitFor(() => { expect(concrete.injected.hooks.sessionTitleCard.getSnapshot().groups).toHaveLength(2) })
    concrete.injected.edit('model', JSON.stringify(['deepseek-official', 'deepseek-v4-pro']))
    expect(concrete.injected.hooks.sessionTitleCard.getSnapshot().crossProvider).toBe('DeepSeek')

    const unrestricted = titleController(UNRESTRICTED)
    unrestricted.injected.edit('model', FIXED)
    expect(unrestricted.injected.hooks.sessionTitleCard.getSnapshot().crossProvider).toBeUndefined()
    // A route the document does not define names no provider either.
    const dangling = titleController({
      defaultProfile: 'focused',
      profiles: { focused: { defaultTarget: { kind: 'route', route: 'gone' } } },
      routes: {},
    })
    dangling.injected.edit('model', FIXED)
    expect(dangling.injected.hooks.sessionTitleCard.getSnapshot().crossProvider).toBeUndefined()
  })

  it('names an unlisted provider by its id', () => {
    const fixture = titleController({
      defaultProfile: 'focused',
      profiles: { focused: { defaultTarget: { kind: 'model', selection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } } } },
      routes: {},
    })
    fixture.host.publish({ value: { provider: 'gone-provider', model: 'gone-model' } })

    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().crossProvider).toBe('gone-provider')
  })

  it('keeps the last good listing when a re-read is refused or fails', async () => {
    const fixture = titleController()
    await vi.waitFor(() => { expect(fixture.models).toHaveBeenCalledOnce() })
    const before = fixture.injected.hooks.sessionTitleCard.getSnapshot().groups

    fixture.models.mockResolvedValueOnce({ rpcId: 'm', result: { ok: false, error: { code: 'denied', message: 'denied' } } } as never)
    fixture.controller.catalogChanged()
    await vi.waitFor(() => { expect(fixture.models).toHaveBeenCalledTimes(2) })
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot()).toMatchObject({ catalogFailed: false, groups: before })

    fixture.models.mockRejectedValueOnce(new Error('offline'))
    fixture.controller.catalogChanged()
    await vi.waitFor(() => { expect(fixture.models).toHaveBeenCalledTimes(3) })
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot()).toMatchObject({ catalogFailed: false, groups: before })
  })

  it('sends no revision fence before the Host has described the namespace, and refuses a draft that names no model', async () => {
    const fixture = titleController()
    fixture.host.publish({ revision: undefined })
    fixture.injected.edit('model', FIXED)
    await fixture.controller.save()
    expect(fixture.mutate.mock.calls[0]?.[0]).not.toHaveProperty('expectedRevision')

    fixture.injected.edit('model', 'not-a-model')
    await fixture.controller.save()
    expect(fixture.mutate).toHaveBeenCalledOnce()
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot()).toMatchObject({ dirty: true, failed: true })
  })

  it('treats a half pair in a settings layer as no selection', () => {
    const fixture = titleController()
    fixture.host.publish({ value: { provider: 'other' }, user: { model: 'other-one' } })

    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot().model).toEqual({ text: '', overridden: false, invalid: false })
  })

  it('decodes only a JSON pair of two strings', () => {
    expect(decodeSelection('')).toBeUndefined()
    expect(decodeSelection('not json')).toBeUndefined()
    expect(decodeSelection('{"provider":"p"}')).toBeUndefined()
    expect(decodeSelection('["p",1]')).toBeUndefined()
    expect(decodeSelection(encodeSelection('p', 'm'))).toEqual({ provider: 'p', model: 'm' })
  })

  it('offers no fixed model and says so when the very first catalog read is refused', async () => {
    const fixture = titleController(UNRESTRICTED, () => Promise.resolve({
      rpcId: 'm',
      result: { ok: false, error: { code: 'cancelled', message: 'denied', details: {} } },
    } as unknown as ModelsAnswer))

    await vi.waitFor(() => { expect(fixture.models).toHaveBeenCalledOnce() })
    expect(fixture.injected.hooks.sessionTitleCard.getSnapshot()).toMatchObject({ catalogFailed: true, groups: [] })
  })
})
