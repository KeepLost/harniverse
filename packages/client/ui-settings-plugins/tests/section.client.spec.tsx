// @vitest-environment jsdom
/**
 * What the section and its cards show: the empty line when no plugin
 * contributed one, a card that renders nothing while its namespace is
 * unavailable, and the save footer that decides when staged edits are written.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentType } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { AgentLoopCard } from '../src/client/AgentLoopCard.tsx'
import type { AgentLoopCardProps } from '../src/client/AgentLoopCard.tsx'
import { BashCard } from '../src/client/BashCard.tsx'
import type { BashCardProps } from '../src/client/BashCard.tsx'
import { CompactionCard } from '../src/client/CompactionCard.tsx'
import type { CompactionCardProps } from '../src/client/CompactionCard.tsx'
import { SessionTitleCard } from '../src/client/SessionTitleCard.tsx'
import type { SessionTitleCardProps } from '../src/client/SessionTitleCard.tsx'
import { ConfigurablePluginsTab } from '../src/client/ConfigurablePluginsTab.tsx'
import type { ConfigurablePluginsTabProps } from '../src/client/ConfigurablePluginsTab.tsx'
import { PluginsSettingsSection } from '../src/client/PluginsSettingsSection.tsx'
import type { PluginsSettingsSectionProps, PluginsSettingsTabEntry } from '../src/client/PluginsSettingsSection.tsx'
import { WebFetchCard } from '../src/client/WebFetchCard.tsx'
import { WebSearchCard } from '../src/client/WebSearchCard.tsx'
import type { WebSearchCardProps } from '../src/client/WebSearchCard.tsx'
import type { AgentLoopCardState } from '../src/client/agent-loop-card-controller.ts'
import type { BashCardState } from '../src/client/bash-card-controller.ts'
import type { CardFieldState, CardShell } from '../src/client/card-form.ts'
import type { CompactionCardState } from '../src/client/compaction-card-controller.ts'
import type { SessionTitleCardState } from '../src/client/session-title-card-controller.ts'
import type { WebSearchCardState } from '../src/client/web-search-card-controller.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: keyof typeof en) => en[key]

/** A settled form: nothing staged, everything served. */
const settled: CardShell = {
  available: true,
  writable: true,
  dirty: false,
  invalid: false,
  saving: false,
  failed: false,
}

/** One control's state, defaulting to an inherited value. */
function field(text: string, rest: Partial<CardFieldState> = {}): CardFieldState {
  return { text, overridden: false, invalid: false, ...rest }
}

function cardActions() {
  return { edit: vi.fn(), resetField: vi.fn(), save: vi.fn(), discard: vi.fn() }
}

function renderSection(rows: readonly PluginsSettingsTabEntry[]) {
  const props = {
    t,
    useTabs: (selector: (value: readonly PluginsSettingsTabEntry[]) => unknown) => selector(rows),
    renderSlot: (_name: string, _owner: unknown, options: { only?: string }) => (
      <span>{options.only}</span>
    ),
  } as unknown as PluginsSettingsSectionProps
  render(<PluginsSettingsSection {...props} />)
}

function renderConfigurable(cardCount: number, cards = 'cards') {
  const props = {
    t,
    cardCount,
    renderSlot: () => <li>{cards}</li>,
  } as unknown as ConfigurablePluginsTabProps
  render(<ConfigurablePluginsTab {...props} />)
}

function renderBash(state: Partial<BashCardState> = {}) {
  const store = createSnapshotStore<BashCardState>({
    ...settled,
    timeoutMs: field('60000'),
    maxOutputBytes: field('64000'),
    ...state,
  })
  const actions = cardActions()
  const props = { ...actions, t, useBashCard: bindSnapshotSelector(store) } as unknown as BashCardProps
  render(<BashCard {...props} />)
  return actions
}

describe('PluginsSettingsSection', () => {
  it('says so when no plugin contributed a tab', () => {
    renderSection([])

    expect(screen.getByText(en.empty)).toBeTruthy()
    expect(screen.queryByRole('tab')).toBeNull()
  })

  it('defaults to the first ordered tab and mounts another only after selection', () => {
    renderSection([
      { id: 'configurable', order: 0, label: en.configurableTab },
      { id: 'all', order: 10, label: 'Plugin list' },
    ])

    const configurable = screen.getByRole('tab', { name: en.configurableTab })
    const all = screen.getByRole('tab', { name: 'Plugin list' })
    expect(configurable.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('configurable')).toBeTruthy()
    expect(screen.queryByText('all')).toBeNull()

    fireEvent.click(all)
    expect(all.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('all')).toBeTruthy()
    expect(screen.getByText('configurable').closest('[role="tabpanel"]')).toHaveProperty('hidden', true)

    fireEvent.click(configurable)
    expect(configurable.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('all').closest('[role="tabpanel"]')).toHaveProperty('hidden', true)
  })

  it('leads with its own heading and intro', () => {
    renderSection([{ id: 'configurable', order: 0, label: en.configurableTab }])

    expect(screen.getByRole('heading', { name: en.title })).toBeTruthy()
    expect(screen.getByText(en.intro)).toBeTruthy()
  })

  it('moves focus and selection with standard horizontal tab keys', () => {
    renderSection([
      { id: 'configurable', order: 0, label: en.configurableTab },
      { id: 'all', order: 10, label: 'Plugin list' },
      { id: 'diagnostics', order: 20, label: 'Diagnostics' },
    ])

    const configurable = screen.getByRole('tab', { name: en.configurableTab })
    const all = screen.getByRole('tab', { name: 'Plugin list' })
    const diagnostics = screen.getByRole('tab', { name: 'Diagnostics' })
    expect(configurable.getAttribute('tabindex')).toBe('0')
    expect(all.getAttribute('tabindex')).toBe('-1')

    configurable.focus()
    fireEvent.keyDown(configurable, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(all)
    expect(all.getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(all, { key: 'End' })
    expect(document.activeElement).toBe(diagnostics)
    fireEvent.keyDown(diagnostics, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(configurable)
    fireEvent.keyDown(configurable, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(diagnostics)
    fireEvent.keyDown(diagnostics, { key: 'Home' })
    expect(document.activeElement).toBe(configurable)

    fireEvent.keyDown(configurable, { key: 'Escape' })
    expect(document.activeElement).toBe(configurable)
    expect(configurable.getAttribute('aria-selected')).toBe('true')
  })
})

describe('ConfigurablePluginsTab', () => {
  it('says so when no plugin contributed a card', () => {
    renderConfigurable(0)

    expect(screen.getByText(en.empty)).toBeTruthy()
    expect(screen.queryByText('cards')).toBeNull()
  })

  it('renders the card list once a plugin contributed one', () => {
    renderConfigurable(1)

    expect(screen.getByText('cards')).toBeTruthy()
    expect(screen.queryByText(en.empty)).toBeNull()
  })
})

describe('BashCard', () => {
  it('renders nothing while its namespace is unavailable', () => {
    const { container } = render(<div />)
    renderBash({ available: false })

    expect(container.textContent).toBe('')
    expect(screen.queryByText(en.bashTitle)).toBeNull()
  })

  it('shows the plugin and reveals its fields only once expanded', () => {
    renderBash()
    expect(screen.getByText(en.bashTitle)).toBeTruthy()
    expect(screen.queryByLabelText(en.bashTimeoutMs)).toBeNull()

    fireEvent.click(screen.getByText(en.bashTitle))

    expect(screen.getByLabelText(en.bashTimeoutMs)).toBeTruthy()
    expect(screen.getByLabelText(en.bashMaxOutputBytes)).toBeTruthy()
  })

  it('stages an edit instead of writing it', () => {
    const actions = renderBash()
    fireEvent.click(screen.getByText(en.bashTitle))

    fireEvent.change(screen.getByLabelText(en.bashTimeoutMs), { target: { value: '9000' } })

    expect(actions.edit).toHaveBeenCalledWith('timeoutMs', '9000')
    expect(actions.save).not.toHaveBeenCalled()
  })

  it('offers the reset for an overridden field only', () => {
    const actions = renderBash({ timeoutMs: field('9000', { overridden: true }) })
    fireEvent.click(screen.getByText(en.bashTitle))

    // One badge and one reset: the output cap is still inherited.
    expect(screen.getAllByText(en.overridden)).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: en.reset }))

    expect(actions.resetField).toHaveBeenCalledWith('timeoutMs')
  })

  it('addresses each of its two fields separately', () => {
    const actions = renderBash({ maxOutputBytes: field('64000', { overridden: true }) })
    fireEvent.click(screen.getByText(en.bashTitle))

    fireEvent.change(screen.getByLabelText(en.bashMaxOutputBytes), { target: { value: '1024' } })
    fireEvent.click(screen.getByRole('button', { name: en.reset }))

    expect(actions.edit).toHaveBeenCalledWith('maxOutputBytes', '1024')
    expect(actions.resetField).toHaveBeenCalledWith('maxOutputBytes')
  })

  it('keeps save and discard inert until something is staged', () => {
    renderBash()
    fireEvent.click(screen.getByText(en.bashTitle))

    expect(screen.getByRole('button', { name: en.save })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: en.discard })).toHaveProperty('disabled', true)
    expect(screen.queryByText(en.unsaved)).toBeNull()
  })

  it('writes the staged edits when saved, and drops them when discarded', () => {
    const actions = renderBash({ dirty: true, timeoutMs: field('9000', { overridden: true }) })
    fireEvent.click(screen.getByText(en.bashTitle))

    fireEvent.click(screen.getByRole('button', { name: en.save }))
    fireEvent.click(screen.getByRole('button', { name: en.discard }))

    expect(actions.save).toHaveBeenCalledOnce()
    expect(actions.discard).toHaveBeenCalledOnce()
  })

  it('marks a card holding unsaved edits, collapsed or not', () => {
    renderBash({ dirty: true })

    expect(screen.getByText(en.unsaved)).toBeTruthy()
  })

  it('blocks the save while a draft is invalid, and says why', () => {
    renderBash({ dirty: true, invalid: true, timeoutMs: field('soon', { invalid: true }) })
    fireEvent.click(screen.getByText(en.bashTitle))

    expect(screen.getByRole('button', { name: en.save })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: en.discard })).toHaveProperty('disabled', false)
    expect(screen.getByText(en.invalidNumber)).toBeTruthy()
  })

  it('reports a save in flight and refuses another', () => {
    renderBash({ dirty: true, saving: true })
    fireEvent.click(screen.getByText(en.bashTitle))

    expect(screen.getByRole('button', { name: en.saving })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: en.discard })).toHaveProperty('disabled', true)
  })

  it('reports a save the deployment did not accept', () => {
    renderBash({ dirty: true, failed: true })
    fireEvent.click(screen.getByText(en.bashTitle))

    expect(screen.getByText(en.saveFailed)).toBeTruthy()
  })

  it('says the document is read-only and disables its controls', () => {
    renderBash({ writable: false })
    fireEvent.click(screen.getByText(en.bashTitle))

    expect(screen.getByRole('status')).toHaveProperty('textContent', en.readOnly)
    expect(screen.getByLabelText(en.bashTimeoutMs)).toHaveProperty('disabled', true)
  })

  it('collapses again on a second click', () => {
    renderBash()
    fireEvent.click(screen.getByText(en.bashTitle))
    expect(screen.getByLabelText(en.bashTimeoutMs)).toBeTruthy()

    fireEvent.click(screen.getByText(en.bashTitle))

    expect(screen.queryByLabelText(en.bashTimeoutMs)).toBeNull()
  })
})

describe('AgentLoopCard', () => {
  it('stages and saves the only field it owns', () => {
    const store = createSnapshotStore<AgentLoopCardState>({
      ...settled,
      dirty: true,
      maxParallelToolCalls: field('10'),
    })
    const actions = cardActions()
    const props = {
      ...actions,
      t,
      useAgentLoopCard: bindSnapshotSelector(store),
    } as unknown as AgentLoopCardProps
    render(<AgentLoopCard {...props} />)

    fireEvent.click(screen.getByText(en.agentLoopTitle))
    fireEvent.change(screen.getByLabelText(en.agentLoopMaxParallel), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))

    expect(actions.edit).toHaveBeenCalledWith('maxParallelToolCalls', '2')
    expect(actions.save).toHaveBeenCalledOnce()
  })

  it('stages a reset for the field it owns', () => {
    const store = createSnapshotStore<AgentLoopCardState>({
      ...settled,
      maxParallelToolCalls: field('2', { overridden: true }),
    })
    const actions = cardActions()
    const props = {
      ...actions,
      t,
      useAgentLoopCard: bindSnapshotSelector(store),
    } as unknown as AgentLoopCardProps
    render(<AgentLoopCard {...props} />)

    fireEvent.click(screen.getByText(en.agentLoopTitle))
    fireEvent.click(screen.getByRole('button', { name: en.reset }))

    expect(actions.resetField).toHaveBeenCalledWith('maxParallelToolCalls')
  })
})

describe('CompactionCard', () => {
  it('shows the percent field and routes edit, reset, and save actions', () => {
    const store = createSnapshotStore<CompactionCardState>({
      ...settled,
      dirty: true,
      thresholdPercent: field('80', { overridden: true }),
      nudgeThresholdTokens: field('120000', { overridden: true }),
      nudgeRefireDeltaTokens: field('20000', { overridden: true }),
    })
    const actions = cardActions()
    const props = {
      ...actions,
      t,
      useCompactionCard: bindSnapshotSelector(store),
    } as unknown as CompactionCardProps
    render(<CompactionCard {...props} />)

    fireEvent.click(screen.getByText(en.compactionTitle))
    fireEvent.change(screen.getByLabelText(en.compactionThreshold), { target: { value: '65' } })
    fireEvent.change(screen.getByLabelText(en.nudgeThreshold), { target: { value: '90000' } })
    fireEvent.change(screen.getByLabelText(en.nudgeDelta), { target: { value: '15000' } })
    for (const reset of screen.getAllByRole('button', { name: en.reset })) fireEvent.click(reset)
    fireEvent.click(screen.getByRole('button', { name: en.save }))

    expect(actions.edit).toHaveBeenCalledWith('thresholdRatio', '65')
    expect(actions.edit).toHaveBeenCalledWith('nudgeThresholdTokens', '90000')
    expect(actions.edit).toHaveBeenCalledWith('nudgeRefireDeltaTokens', '15000')
    expect(actions.resetField).toHaveBeenCalledWith('thresholdRatio')
    expect(actions.save).toHaveBeenCalledOnce()
  })

  it('renders nothing while the compaction namespace is unavailable', () => {
    const store = createSnapshotStore<CompactionCardState>({
      ...settled,
      available: false,
      thresholdPercent: field(''),
      nudgeThresholdTokens: field('120000', { overridden: true }),
      nudgeRefireDeltaTokens: field('20000', { overridden: true }),
    })
    const props = {
      ...cardActions(),
      t,
      useCompactionCard: bindSnapshotSelector(store),
    } as unknown as CompactionCardProps
    const { container } = render(<CompactionCard {...props} />)
    expect(container.textContent).toBe('')
  })
})

const FIXED = JSON.stringify(['deepseek-official', 'deepseek-v4-pro'])
const OTHER = JSON.stringify(['other', 'other-one'])
const titleGroups = [
  { id: 'deepseek-official', label: 'DeepSeek', options: [{ value: FIXED, label: 'V4 Pro' }] },
  { id: 'other', label: 'Other AI', options: [{ value: OTHER, label: 'One' }] },
]

function renderSessionTitle(state: Partial<SessionTitleCardState> = {}) {
  const store = createSnapshotStore<SessionTitleCardState>({
    ...settled,
    model: field(''),
    groups: titleGroups,
    crossProvider: undefined,
    catalogFailed: false,
    ...state,
  })
  const actions = cardActions()
  const props = { ...actions, t, useSessionTitleCard: bindSnapshotSelector(store) } as unknown as SessionTitleCardProps
  const view = render(<SessionTitleCard {...props} />)
  fireEvent.click(screen.getByText(en.sessionTitleTitle))
  return { ...view, actions }
}

describe('SessionTitleCard', () => {
  it('offers following the session model first and groups the catalog by provider', () => {
    const { container } = renderSessionTitle()

    const select = screen.getByLabelText(en.sessionTitleModel)
    const groups = select.querySelectorAll('optgroup')
    expect(Array.from(groups, group => group.label)).toEqual(['DeepSeek', 'Other AI'])
    expect(Array.from(select.querySelectorAll('option'), option => option.textContent)).toEqual([
      en.sessionTitleFollow, 'V4 Pro', 'One',
    ])
    expect(select).toHaveProperty('value', '')
    expect(container.textContent).toContain(en.sessionTitleModelHint)
    expect(screen.queryByText(en.sessionTitleCrossProvider)).toBeNull()
  })

  it('keeps a stored model the catalog no longer lists visible', () => {
    const gone = JSON.stringify(['gone', 'gone-model'])
    renderSessionTitle({ model: field(gone, { overridden: true }) })

    const select = screen.getByLabelText(en.sessionTitleModel)
    expect(select).toHaveProperty('value', gone)
    const unlisted = select.querySelector(`option[value=${JSON.stringify(gone)}]`)
    expect(unlisted?.textContent).toBe(en.sessionTitleUnlisted)
  })

  it('names the other provider the first user message will be sent to', () => {
    renderSessionTitle({ model: field(OTHER, { overridden: true }), crossProvider: 'Other AI' })

    expect(screen.getByRole('status').textContent).toBe(en.sessionTitleCrossProvider)
  })

  it('routes selection, reset, and save through the staged form actions', () => {
    const { actions } = renderSessionTitle({ model: field(FIXED, { overridden: true }), dirty: true })

    fireEvent.change(screen.getByLabelText(en.sessionTitleModel), { target: { value: OTHER } })
    fireEvent.click(screen.getByRole('button', { name: en.reset }))
    fireEvent.click(screen.getByRole('button', { name: en.save }))

    expect(actions.edit).toHaveBeenCalledWith('model', OTHER)
    expect(actions.resetField).toHaveBeenCalledWith('model')
    expect(actions.save).toHaveBeenCalledOnce()
  })

  it('says when no model list could be read and offers only the current setting', () => {
    renderSessionTitle({ catalogFailed: true, groups: [] })

    expect(screen.getByText(en.sessionTitleCatalogFailed)).toBeTruthy()
    expect(screen.getAllByRole('option')).toHaveLength(1)
  })

  it('renders nothing while the namespace is unavailable', () => {
    const { container } = render(<SessionTitleCard {...{
      ...cardActions(), t,
      useSessionTitleCard: bindSnapshotSelector(createSnapshotStore<SessionTitleCardState>({
        ...settled, available: false, model: field(''), groups: [], crossProvider: undefined, catalogFailed: false,
      })),
    } as unknown as SessionTitleCardProps} />)
    expect(container.textContent).toBe('')
  })
})

const deepseekState = () => ({
  ...settled,
  apiKey: field(''), apiKeyConfigured: false, apiKeyWritable: true,
  baseURL: field(''), count: field('10'), sendOriginalQuestion: field('true'),
})
const exaState = () => ({
  ...settled,
  apiKey: field(''), apiKeyConfigured: false, apiKeyWritable: true,
  baseURL: field(''), searchType: field('auto'), numResults: field(''), highlightsPerResult: field('1'),
})
const perplexityState = () => ({
  ...settled,
  apiKey: field(''), apiKeyConfigured: false, apiKeyWritable: true,
  baseURL: field(''), model: field('sonar'), maxTokens: field('1024'), searchRecency: field(''),
})
const tavilyState = () => ({
  ...settled,
  apiKey: field(''), apiKeyConfigured: false, apiKeyWritable: true,
  baseURL: field(''), includeRawContent: field('false'), maxResults: field(''),
})
const braveState = () => ({
  ...settled,
  apiKey: field(''), apiKeyConfigured: false, apiKeyWritable: true,
  baseURL: field(''), maxResults: field(''),
})
const kagiState = () => ({
  ...settled,
  apiKey: field(''), apiKeyConfigured: false, apiKeyWritable: true,
  baseURL: field(''),
})
const cloudflareState = () => ({
  ...settled,
  apiKey: field(''), apiKeyConfigured: false, apiKeyWritable: true,
  accountId: field(''), gatewayId: field('default'), engine: field('ceramic'),
  byokAlias: field(''), baseURL: field(''), snippetMaxChars: field('2000'),
})
const firecrawlState = () => ({
  ...settled,
  apiKey: field(''), apiKeyConfigured: false, apiKeyWritable: true,
  baseURL: field(''), includeSearchContent: field('false'),
  searchContentMaxChars: field(''), maxChars: field(''), enableFetch: field('false'),
})

/** A complete Web card state with every provider form settled and `state` applied over it. */
function webCardState(state: Partial<WebSearchCardState> = {}): WebSearchCardState {
  return {
    ...settled,
    selectedProvider: 'deepseek-search-api',
    selectedFetchProvider: 'http',
    fetchProviderAvailable: true,
    selector: {
      ...settled,
      searchProvider: field('deepseek-search-api'),
      fetchProvider: field('http'),
      extraSearchOptions: [],
      extraFetchOptions: [],
    },
    deepseek: deepseekState(),
    exa: exaState(),
    perplexity: perplexityState(),
    tavily: tavilyState(),
    brave: braveState(),
    kagi: kagiState(),
    cloudflare: cloudflareState(),
    firecrawl: firecrawlState(),
    ...state,
  }
}

/** Render one Web card over a fresh store of `state`; the two cards share one state shape. */
function renderWebCard(Card: ComponentType<WebSearchCardProps>, state: Partial<WebSearchCardState>) {
  const store = createSnapshotStore<WebSearchCardState>(webCardState(state))
  const actions = cardActions()
  const props = { ...actions, t, useWebSearchCard: bindSnapshotSelector(store) } as unknown as WebSearchCardProps
  render(<Card {...props} />)
  return actions
}

describe('WebSearchCard', () => {
  function renderWebSearch(state: Partial<WebSearchCardState> = {}) {
    return renderWebCard(WebSearchCard, state)
  }

  it('renders all search options and only the selected search fields initially', () => {
    renderWebSearch()
    fireEvent.click(screen.getByText(en.webSearchTitle))

    expect([...screen.getByLabelText(en.webSearchProvider).querySelectorAll('option')].map(option => option.textContent)).toEqual([
      en.webSearchProviderDeepSeek, en.webSearchProviderExa, en.webSearchProviderPerplexity,
      en.webSearchProviderTavily, en.webSearchProviderBrave, en.webSearchProviderKagi,
      en.webSearchProviderCloudflare, en.webSearchProviderFirecrawl,
    ])
    expect(screen.queryByLabelText(en.webSearchFetchProvider)).toBeNull()
    expect(screen.getByLabelText(en.webSearchDeepSeekCount)).toBeTruthy()
    expect(screen.getByLabelText(en.webSearchDeepSeekOriginalQuestion)).toBeTruthy()
    expect(screen.queryByLabelText(en.webSearchExaSearchType)).toBeNull()
    expect(screen.queryByLabelText(en.webSearchPerplexitySearchRecency)).toBeNull()
  })

  it('renders only the fields of the selected search provider', () => {
    renderWebSearch({ selectedProvider: 'tavily', selectedFetchProvider: 'firecrawl' })
    fireEvent.click(screen.getByText(en.webSearchTitle))

    expect(screen.getByLabelText(en.webSearchTavilyApiKey)).toBeTruthy()
    expect(screen.getByLabelText(en.webSearchTavilyIncludeRawContent)).toBeTruthy()
    expect(screen.getByLabelText(en.webSearchTavilyMaxResults)).toBeTruthy()
    expect(screen.queryByLabelText(en.webSearchFirecrawlApiKey)).toBeNull()
    expect(screen.queryByLabelText(en.webSearchDeepSeekCount)).toBeNull()
  })

  it('renders only the Firecrawl search fields when Firecrawl is selected', () => {
    renderWebSearch({ selectedProvider: 'firecrawl', selectedFetchProvider: 'firecrawl' })
    fireEvent.click(screen.getByText(en.webSearchTitle))

    expect(screen.getAllByLabelText(en.webSearchFirecrawlApiKey)).toHaveLength(1)
    expect(screen.getByLabelText(en.webSearchFirecrawlIncludeSearchContent)).toBeTruthy()
    expect(screen.getByLabelText(en.webSearchFirecrawlSearchContentMaxChars)).toBeTruthy()
    expect(screen.queryByLabelText(en.webSearchFirecrawlMaxChars)).toBeNull()
    expect(screen.queryByLabelText(en.webFetchFirecrawlEnable)).toBeNull()
  })

  it.each([
    ['brave', 'webSearchBraveApiKey'],
    ['kagi', 'webSearchKagiApiKey'],
  ] as const)('renders the %s search fields when selected', (selectedProvider, key) => {
    renderWebSearch({ selectedProvider })
    fireEvent.click(screen.getByText(en.webSearchTitle))

    expect(screen.getByLabelText(en[key])).toBeTruthy()
  })

  it('renders every Cloudflare control and routes edits and resets with scoped addresses', () => {
    const actions = renderWebSearch({
      selectedProvider: 'cloudflare',
      cloudflare: {
        ...cloudflareState(),
        accountId: field('abc123', { overridden: true }),
        engine: field('exa', { overridden: true }),
      },
    })
    fireEvent.click(screen.getByText(en.webSearchTitle))

    expect([...screen.getByLabelText(en.webSearchCloudflareEngine).querySelectorAll('option')].map(option => option.textContent))
      .toEqual(['Ceramic.ai', 'Exa', 'Linkup'])
    fireEvent.change(screen.getByLabelText(en.webSearchCloudflareApiKey), { target: { value: 'cf-secret' } })
    fireEvent.change(screen.getByLabelText(en.webSearchCloudflareAccountId), { target: { value: 'def456' } })
    fireEvent.change(screen.getByLabelText(en.webSearchCloudflareGatewayId), { target: { value: 'team-gw' } })
    fireEvent.change(screen.getByLabelText(en.webSearchCloudflareEngine), { target: { value: 'linkup' } })
    fireEvent.change(screen.getByLabelText(en.webSearchCloudflareByokAlias), { target: { value: 'mine' } })
    fireEvent.change(screen.getByLabelText(en.webSearchBaseUrl), { target: { value: 'https://cloudflare.test' } })
    fireEvent.change(screen.getByLabelText(en.webSearchCloudflareSnippetMaxChars), { target: { value: '500' } })
    const resets = screen.getAllByRole('button', { name: en.reset })
    expect(resets).toHaveLength(2)
    fireEvent.click(resets[0]!)
    fireEvent.click(resets[1]!)

    expect(actions.edit.mock.calls).toEqual([
      ['cloudflare.apiKey', 'cf-secret'],
      ['cloudflare.accountId', 'def456'],
      ['cloudflare.gatewayId', 'team-gw'],
      ['cloudflare.engine', 'linkup'],
      ['cloudflare.byokAlias', 'mine'],
      ['cloudflare.baseURL', 'https://cloudflare.test'],
      ['cloudflare.snippetMaxChars', '500'],
    ])
    expect(actions.resetField.mock.calls).toEqual([
      ['cloudflare.accountId'],
      ['cloudflare.engine'],
    ])
    expect(screen.queryByLabelText(en.webSearchDeepSeekCount)).toBeNull()
  })

  it('routes provider selection and DeepSeek controls with scoped addresses', () => {
    const actions = renderWebSearch({
      selector: { ...settled, searchProvider: field('deepseek-search-api', { overridden: true }), fetchProvider: field('http'), extraSearchOptions: [], extraFetchOptions: [] },
      deepseek: {
        ...deepseekState(),
        apiKey: field(''),
        baseURL: field('https://deepseek.test', { overridden: true }),
      },
    })
    fireEvent.click(screen.getByText(en.webSearchTitle))

    fireEvent.change(screen.getByLabelText(en.webSearchProvider), { target: { value: 'exa' } })
    fireEvent.change(screen.getByLabelText(en.webSearchDeepSeekCount), { target: { value: '25' } })
    fireEvent.change(screen.getByLabelText(en.webSearchDeepSeekApiKey), { target: { value: 'ds-secret' } })
    const resets = screen.getAllByRole('button', { name: en.reset })
    fireEvent.click(resets[0]!)
    fireEvent.click(resets[1]!)

    expect(actions.edit.mock.calls).toEqual([
      ['selector.searchProvider', 'exa'],
      ['deepseek.count', '25'],
      ['deepseek.apiKey', 'ds-secret'],
    ])
    expect(actions.resetField.mock.calls).toEqual([
      ['selector.searchProvider'],
      ['deepseek.baseURL'],
    ])
  })

  it('renders only Exa fields when Exa is selected', () => {
    const actions = renderWebSearch({
      selectedProvider: 'exa',
      exa: { ...exaState(), searchType: field('keyword', { overridden: true }) },
    })
    fireEvent.click(screen.getByText(en.webSearchTitle))

    expect(screen.getByLabelText(en.webSearchExaSearchType)).toBeTruthy()
    expect(screen.getByLabelText(en.webSearchExaNumResults)).toBeTruthy()
    expect(screen.getByLabelText(en.webSearchExaHighlightsPerResult)).toBeTruthy()
    expect(screen.queryByLabelText(en.webSearchDeepSeekCount)).toBeNull()
    expect(screen.queryByLabelText(en.webSearchPerplexityModel)).toBeNull()
    fireEvent.change(screen.getByLabelText(en.webSearchExaSearchType), { target: { value: 'neural' } })
    fireEvent.click(screen.getByRole('button', { name: en.reset }))
    expect(actions.edit).toHaveBeenCalledWith('exa.searchType', 'neural')
    expect(actions.resetField).toHaveBeenCalledWith('exa.searchType')
  })

  it('renders only Perplexity fields and respects provider writability', () => {
    const base = {
      ...settled,
      writable: false,
      apiKey: field(''), apiKeyConfigured: true, apiKeyWritable: false,
      baseURL: field(''), model: field('sonar'), maxTokens: field('1024'), searchRecency: field('week'),
    }
    renderWebSearch({ selectedProvider: 'perplexity', perplexity: base })
    fireEvent.click(screen.getByText(en.webSearchTitle))

    expect(screen.getByLabelText(en.webSearchProvider)).toHaveProperty('disabled', false)
    expect(screen.getByLabelText(en.webSearchPerplexityApiKey)).toHaveProperty('disabled', true)
    expect(screen.getByLabelText(en.webSearchPerplexityModel)).toHaveProperty('disabled', true)
    expect(screen.getByLabelText(en.webSearchPerplexitySearchRecency)).toBeTruthy()
    expect(screen.queryByLabelText(en.webSearchExaSearchType)).toBeNull()
  })

  it('routes Perplexity recency edits and resets', () => {
    const actions = renderWebSearch({
      selectedProvider: 'perplexity',
      perplexity: { ...perplexityState(), searchRecency: field('week', { overridden: true }) },
    })
    fireEvent.click(screen.getByText(en.webSearchTitle))

    fireEvent.change(screen.getByLabelText(en.webSearchPerplexitySearchRecency), { target: { value: 'month' } })
    fireEvent.click(screen.getByRole('button', { name: en.reset }))

    expect(actions.edit).toHaveBeenCalledWith('perplexity.searchRecency', 'month')
    expect(actions.resetField).toHaveBeenCalledWith('perplexity.searchRecency')
  })

  it('routes the Tavily boolean control edits and resets', () => {
    const actions = renderWebSearch({
      selectedProvider: 'tavily',
      tavily: { ...tavilyState(), includeRawContent: field('true', { overridden: true }) },
    })
    fireEvent.click(screen.getByText(en.webSearchTitle))

    fireEvent.change(screen.getByLabelText(en.webSearchTavilyIncludeRawContent), { target: { value: 'false' } })
    fireEvent.click(screen.getByRole('button', { name: en.reset }))

    expect(actions.edit).toHaveBeenCalledWith('tavily.includeRawContent', 'false')
    expect(actions.resetField).toHaveBeenCalledWith('tavily.includeRawContent')
  })

  it.each([
    ['deepseek-search-api', 'deepseek'],
    ['exa', 'exa'],
    ['perplexity', 'perplexity'],
    ['tavily', 'tavily'],
    ['brave', 'brave'],
    ['kagi', 'kagi'],
    ['cloudflare', 'cloudflare'],
    ['firecrawl', 'firecrawl'],
  ] as const)('keeps the selector visible when %s settings are unavailable', (selectedProvider, key) => {
    const states = {
      deepseek: deepseekState, exa: exaState, perplexity: perplexityState, tavily: tavilyState,
      brave: braveState, kagi: kagiState, cloudflare: cloudflareState, firecrawl: firecrawlState,
    }
    const provider = states[key]()
    renderWebSearch({ selectedProvider, [key]: { ...provider, available: false } })
    fireEvent.click(screen.getByText(en.webSearchTitle))

    expect(screen.getByLabelText(en.webSearchProvider)).toBeTruthy()
    expect(screen.getByText(en.webSearchProviderUnavailable)).toBeTruthy()
  })
  it('renders registry-enumerated options after the first-party set and keeps an unknown staged id visible', () => {
    renderWebSearch({
      selector: {
        ...settled,
        searchProvider: field('gone-plugin'),
        fetchProvider: field('http'),
        extraSearchOptions: [
          { id: 'site-search', title: 'Site Search', capabilities: ['search'], available: ['search'] },
          { id: 'bare-plugin', capabilities: ['search'], available: ['search'] },
        ],
        extraFetchOptions: [],
      },
    })
    fireEvent.click(screen.getByText(en.webSearchTitle))
    const select = screen.getByLabelText(en.webSearchProvider) as HTMLSelectElement
    const values = [...select.options].map(option => option.value)
    expect(values).toEqual([
      'deepseek-search-api', 'exa', 'perplexity', 'tavily', 'brave', 'kagi', 'cloudflare', 'firecrawl',
      'site-search', 'bare-plugin', 'gone-plugin',
    ])
    expect([...select.options].at(-1)!.textContent).toBe('gone-plugin')
    expect(screen.getByText('Site Search')).toBeDefined()
    expect(screen.getByText('bare-plugin')).toBeDefined()
  })

  it('renders no first-party detail pane while a registry selection is staged', () => {
    renderWebSearch({
      selectedProvider: undefined,
      selector: {
        ...settled,
        searchProvider: field('site-search'),
        fetchProvider: field('http'),
        extraSearchOptions: [{ id: 'site-search', title: 'Site Search', capabilities: ['search'], available: ['search'] }],
        extraFetchOptions: [],
      },
    })
    fireEvent.click(screen.getByText(en.webSearchTitle))
    // No provider secret or base-url control renders for a plugin-owned selection.
    expect(screen.queryByLabelText(/API ?Key|密钥/)).toBeNull()
    expect(screen.queryByText('Base URL')).toBeNull()
  })
})

describe('WebFetchCard', () => {
  const renderWebFetch = (state: Partial<WebSearchCardState> = {}) => renderWebCard(WebFetchCard, state)

  it('renders the fetch options and describes the direct HTTP provider', () => {
    renderWebFetch()
    fireEvent.click(screen.getByText(en.webFetchTitle))

    expect([...screen.getByLabelText(en.webSearchFetchProvider).querySelectorAll('option')].map(option => option.textContent)).toEqual([
      en.webSearchFetchProviderHttp, en.webSearchFetchProviderDeepSeek, en.webSearchFetchProviderFirecrawl,
    ])
    expect(screen.queryByLabelText(en.webSearchProvider)).toBeNull()
    expect(screen.getByText(en.webFetchHttpNote)).toBeTruthy()
    expect(screen.queryByLabelText(en.webSearchFirecrawlApiKey)).toBeNull()
  })

  it('renders the Firecrawl fetch fields with the remote-scrape switch and routes their edits', () => {
    const actions = renderWebFetch({
      selectedFetchProvider: 'firecrawl',
      firecrawl: { ...firecrawlState(), enableFetch: field('false', { overridden: true }) },
    })
    fireEvent.click(screen.getByText(en.webFetchTitle))

    expect(screen.getByLabelText(en.webSearchFirecrawlApiKey)).toBeTruthy()
    expect(screen.getByLabelText(en.webSearchBaseUrl)).toBeTruthy()
    expect(screen.getByLabelText(en.webSearchFirecrawlMaxChars)).toBeTruthy()
    expect(screen.getByLabelText(en.webFetchFirecrawlEnable)).toBeTruthy()
    expect(screen.queryByLabelText(en.webSearchFirecrawlIncludeSearchContent)).toBeNull()

    fireEvent.change(screen.getByLabelText(en.webFetchFirecrawlEnable), { target: { value: 'true' } })
    fireEvent.change(screen.getByLabelText(en.webSearchFirecrawlMaxChars), { target: { value: '4000' } })
    fireEvent.click(screen.getByRole('button', { name: en.reset }))

    expect(actions.edit).toHaveBeenCalledWith('firecrawl.enableFetch', 'true')
    expect(actions.edit).toHaveBeenCalledWith('firecrawl.maxChars', '4000')
    expect(actions.resetField).toHaveBeenCalledWith('firecrawl.enableFetch')
  })

  it('renders the shared DeepSeek credential and endpoint for the Fetch API', () => {
    const actions = renderWebFetch({ selectedFetchProvider: 'deepseek-fetch-api' })
    fireEvent.click(screen.getByText(en.webFetchTitle))

    expect(screen.getByLabelText(en.webSearchDeepSeekApiKey)).toBeTruthy()
    expect(screen.getByLabelText(en.webSearchBaseUrl)).toBeTruthy()
    expect(screen.queryByLabelText(en.webSearchDeepSeekCount)).toBeNull()

    fireEvent.change(screen.getByLabelText(en.webSearchBaseUrl), { target: { value: 'https://deepseek.test' } })

    expect(actions.edit).toHaveBeenCalledWith('deepseek.baseURL', 'https://deepseek.test')
  })

  it('routes fetch-provider selection and reset with scoped addresses', () => {
    const actions = renderWebFetch({
      selector: { ...settled, searchProvider: field('deepseek-search-api'), fetchProvider: field('http', { overridden: true }), extraSearchOptions: [], extraFetchOptions: [] },
    })
    fireEvent.click(screen.getByText(en.webFetchTitle))

    fireEvent.change(screen.getByLabelText(en.webSearchFetchProvider), { target: { value: 'firecrawl' } })
    fireEvent.click(screen.getByRole('button', { name: en.reset }))

    expect(actions.edit).toHaveBeenCalledWith('selector.fetchProvider', 'firecrawl')
    expect(actions.resetField).toHaveBeenCalledWith('selector.fetchProvider')
  })

  it('reports a selected fetch provider the Host registry does not currently serve', () => {
    renderWebFetch({ fetchProviderAvailable: false })
    fireEvent.click(screen.getByText(en.webFetchTitle))

    expect(screen.getByText(en.webFetchProviderUnavailable)).toBeTruthy()
  })

  it('renders registry-enumerated fetch options after the first-party set', () => {
    renderWebFetch({
      selectedFetchProvider: undefined,
      selector: {
        ...settled,
        searchProvider: field('deepseek-search-api'),
        fetchProvider: field('site-fetch'),
        extraSearchOptions: [],
        extraFetchOptions: [{ id: 'site-fetch', title: 'Site Fetch', capabilities: ['fetch'], available: ['fetch'] }],
      },
    })
    fireEvent.click(screen.getByText(en.webFetchTitle))
    const select = screen.getByLabelText(en.webSearchFetchProvider) as HTMLSelectElement

    expect([...select.options].map(option => option.value)).toEqual(['http', 'deepseek-fetch-api', 'firecrawl', 'site-fetch'])
    expect(screen.getByText('Site Fetch')).toBeDefined()
    // A registry-enumerated selection owns its own configuration: no detail pane.
    expect(screen.queryByText(en.webFetchHttpNote)).toBeNull()
    expect(screen.queryByLabelText(/API ?Key|密钥/)).toBeNull()
  })

  it('keeps the fetch selector visible when the Firecrawl settings are unavailable', () => {
    renderWebFetch({ selectedFetchProvider: 'firecrawl', firecrawl: { ...firecrawlState(), available: false } })
    fireEvent.click(screen.getByText(en.webFetchTitle))

    expect(screen.getByLabelText(en.webSearchFetchProvider)).toBeTruthy()
    expect(screen.getByText(en.webSearchProviderUnavailable)).toBeTruthy()
  })

  it('keeps the fetch selector visible when the DeepSeek settings are unavailable', () => {
    renderWebFetch({ selectedFetchProvider: 'deepseek-fetch-api', deepseek: { ...deepseekState(), available: false } })
    fireEvent.click(screen.getByText(en.webFetchTitle))

    expect(screen.getByLabelText(en.webSearchFetchProvider)).toBeTruthy()
    expect(screen.getByText(en.webSearchProviderUnavailable)).toBeTruthy()
  })
})
