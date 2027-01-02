// @vitest-environment jsdom
/**
 * The three conversation-adjacent surfaces: the General-settings row naming the
 * default for later sessions, the new-session chip naming the next one's, and
 * the session header's read-only label. The split is the host's rule — a
 * session's history is produced under its preset's tools, so the choice is
 * only ever offered before one starts.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { AgentPresetLabel } from '../src/client/AgentPresetLabel.tsx'
import type { AgentPresetLabelProps } from '../src/client/AgentPresetLabel.tsx'
import { AgentPresetRow } from '../src/client/AgentPresetRow.tsx'
import type { AgentPresetRowProps } from '../src/client/AgentPresetRow.tsx'
import { AgentPresetSeat } from '../src/client/AgentPresetSeat.tsx'
import type { AgentPresetSeatProps } from '../src/client/AgentPresetSeat.tsx'
import type { AgentPresetSettingsState } from '../src/client/settings-store.ts'
import type { AgentPresetSeatState } from '../src/client/seat-store.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const ROW_READY: AgentPresetSettingsState = {
  status: 'ready',
  error: null,
  asks: null,
  writable: true,
  currentValue: 'standard',
  // `mine` deliberately names itself nothing: the row must fall back to the
  // id for a preset whose author wrote no metadata.
  options: [{ id: 'standard', trust: 'system', name: '标准模式' }, { id: 'mine', trust: 'user' }],
}

const SEAT_READY: AgentPresetSeatState = {
  current: 'standard',
  options: [
    { id: 'standard', trust: 'system', name: '标准模式', description: '完整的编码 agent。' },
    { id: 'mine', trust: 'user' },
  ],
  busy: false,
  error: null,
  introduce: false,
  asking: null,
}

function renderRow(state: Partial<AgentPresetSettingsState> = {}) {
  const store = createSnapshotStore<AgentPresetSettingsState>({ ...ROW_READY, ...state })
  const actions = { load: vi.fn(() => Promise.resolve()), select: vi.fn(() => Promise.resolve()) }
  render(<AgentPresetRow {...({
    ...actions,
    useAgentPreset: bindSnapshotSelector(store),
    t: (key: keyof typeof en) => en[key],
  } as unknown as AgentPresetRowProps)} />)
  return actions
}

function renderSeat(state: Partial<AgentPresetSeatState> = {}) {
  const store = createSnapshotStore<AgentPresetSeatState>({ ...SEAT_READY, ...state })
  const actions = {
    load: vi.fn(() => Promise.resolve()),
    select: vi.fn(() => Promise.resolve()),
    choose: vi.fn(() => Promise.resolve()),
    reask: vi.fn(() => Promise.resolve()),
    cancelAsking: vi.fn(),
    introduced: vi.fn(),
  }
  render(<AgentPresetSeat {...({
    ...actions,
    useAgentPresetSeat: bindSnapshotSelector(store),
    t: (key: keyof typeof en) => en[key],
  } as unknown as AgentPresetSeatProps)} />)
  return actions
}

function renderLabel(
  summary: { blank: boolean; agentProfile?: string } | undefined,
  roster: Partial<AgentPresetSettingsState> = {},
  detail?: string,
) {
  // The chip and the label read the same roster, metadata included.
  const store = createSnapshotStore<AgentPresetSettingsState>({
    ...ROW_READY, options: SEAT_READY.options, ...roster,
  })
  const sessions = createSnapshotStore({ byId: summary === undefined ? {} : { s1: summary } })
  const load = vi.fn(() => Promise.resolve())
  const view = render(<AgentPresetLabel {...({
    load,
    sessionId: 's1',
    useSessions: bindSnapshotSelector(sessions),
    useProjection: () => detail,
    useAgentPresets: bindSnapshotSelector(store),
    t: (key: keyof typeof en) => en[key],
  } as unknown as AgentPresetLabelProps)} />)
  return { load, view }
}

describe('the General-settings row', () => {
  it('reads the roster once and shows the current default', async () => {
    const actions = renderRow()

    await waitFor(() => { expect(actions.load).toHaveBeenCalledTimes(1) })
    expect(screen.getByRole('button').textContent).toContain(en.presetStandardName)
  })

  it('marks a locally authored option as local', () => {
    renderRow()

    fireEvent.click(screen.getByRole('button'))

    // A local preset is exactly as privileged as the plugins it names, so the
    // list says which rows are local rather than presenting all as vetted.
    expect(screen.getByText(`mine · ${en.userTrust}`)).toBeTruthy()
    // The shipped one carries no marker; only local rows are called out.
    expect(screen.getAllByText(en.presetStandardName)).toHaveLength(2)
  })

  it('falls back to the id for a preset that published no name', () => {
    renderRow({
      currentValue: 'mine',
      options: [
        { id: 'standard', trust: 'system', name: '标准模式' },
        { id: 'bare', trust: 'system' },
        { id: 'mine', trust: 'user' },
        { id: 'ours', trust: 'user', name: '团队模式' },
      ],
    })

    // The trigger names the preset; with no metadata the id is all there is.
    expect(screen.getByRole('button').textContent).toContain('mine')

    fireEvent.click(screen.getByRole('button'))

    // A locally authored preset is marked whether or not it named itself.
    expect(screen.getByText(`团队模式 · ${en.userTrust}`)).toBeTruthy()
    expect(screen.getByText(`mine · ${en.userTrust}`)).toBeTruthy()
    // A shipped preset with no metadata is listed by id and carries no mark.
    expect(screen.getByText('bare')).toBeTruthy()
  })

  it('shows the selected id until a stale roster contains it', () => {
    renderRow({ currentValue: 'arriving', options: [] })

    expect(screen.getByRole('button').textContent).toContain('arriving')
  })

  it('writes the picked preset and closes the menu', () => {
    const actions = renderRow()
    fireEvent.click(screen.getByRole('button'))

    fireEvent.click(screen.getByText(`mine · ${en.userTrust}`))

    expect(actions.select).toHaveBeenCalledWith('mine')
    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false')
  })

  it('closes on an outside dismissal', () => {
    renderRow()
    fireEvent.click(screen.getByRole('button'))

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false')
  })

  it('says it is loading before the roster answers', () => {
    renderRow({ status: 'loading', currentValue: '' })

    expect(screen.getByRole('button').textContent).toContain(en.loading)
    expect(screen.getByRole('button')).toHaveProperty('disabled', true)
  })

  it('shows a failure in place of the description', () => {
    renderRow({ error: 'roster unavailable' })

    expect(screen.getByRole('alert').textContent).toBe('roster unavailable')
  })

  it('says why a preset that asks something before a session starts cannot be the default', () => {
    renderRow({ asks: 'acp', error: null })

    expect(screen.getByRole('alert').textContent).toBe(en.defaultNeedsChoice)
    // The description gives way to the reason; the two never read at once.
    expect(screen.queryByText(en.description)).toBeNull()
  })

  it('renders nothing when the deployment composes no presets', () => {
    const { container } = render(<AgentPresetRow {...({
      load: vi.fn(() => Promise.resolve()),
      select: vi.fn(() => Promise.resolve()),
      useAgentPreset: bindSnapshotSelector(
        createSnapshotStore<AgentPresetSettingsState>({ ...ROW_READY, status: 'unavailable', options: [] })),
      t: (key: keyof typeof en) => en[key],
    } as unknown as AgentPresetRowProps)} />)

    expect(container.firstChild).toBeNull()
  })

  it('closes and locks the menu when the settings turn read-only', () => {
    const store = createSnapshotStore<AgentPresetSettingsState>(ROW_READY)
    render(<AgentPresetRow {...({
      load: vi.fn(() => Promise.resolve()),
      select: vi.fn(() => Promise.resolve()),
      useAgentPreset: bindSnapshotSelector(store),
      t: (key: keyof typeof en) => en[key],
    } as unknown as AgentPresetRowProps)} />)
    fireEvent.click(screen.getByRole('button'))

    act(() => { store.set({ ...ROW_READY, writable: false }) })

    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('button')).toHaveProperty('disabled', true)
  })
})

describe('the new-session chip', () => {
  it('reads the roster once and shows the staged preset by name', async () => {
    const actions = renderSeat()

    await waitFor(() => { expect(actions.load).toHaveBeenCalledTimes(1) })
    expect(screen.getByRole('button').textContent).toContain(en.presetStandardName)
    expect(screen.getByRole('button').getAttribute('title')).toBe(en.seatHint)
  })

  it('offers each preset with what it is for', () => {
    renderSeat()

    fireEvent.click(screen.getByRole('button'))

    // The id alone never said what a preset does; the description is the
    // whole reason a preset can publish metadata at all.
    expect(screen.getByText(en.presetStandardDescription)).toBeTruthy()
    // A preset that published none still reads as a row, with its id standing
    // in for the name.
    expect(screen.getByText(en.noDescription)).toBeTruthy()
    expect(screen.getByText('mine')).toBeTruthy()
  })

  it('falls back to the id when the staged preset published no name', () => {
    renderSeat({ current: 'mine' })

    expect(screen.getByRole('button').textContent).toContain('mine')
  })

  it('shows the staged id until a stale roster contains it', () => {
    renderSeat({ current: 'arriving' })

    expect(screen.getByRole('button').textContent).toContain('arriving')
  })

  it('stages the picked preset and closes the menu', () => {
    const actions = renderSeat()
    fireEvent.click(screen.getByRole('button'))

    fireEvent.click(screen.getByText('mine'))

    expect(actions.select).toHaveBeenCalledWith('mine')
    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false')
  })

  it('disables the trigger while a switch is in flight', () => {
    renderSeat({ busy: true })

    expect(screen.getByRole('button')).toHaveProperty('disabled', true)
  })

  it('shows a refused switch on the trigger', () => {
    renderSeat({ error: 'session has already started' })

    expect(screen.getByRole('button').getAttribute('title')).toBe('session has already started')
  })

  it('renders nothing before the roster arrives or when there is none', () => {
    const empty = renderSeat({ options: [] })
    expect(empty).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    cleanup()

    renderSeat({ current: '' })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('closes on an outside dismissal', () => {
    renderSeat()
    fireEvent.click(screen.getByRole('button'))

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false')
  })
})

describe('the chip introduce cue', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** Character spans carry inline animation delays; nothing else does. */
  function delayedChars(): HTMLElement[] {
    return Array.from(screen.getByRole('button').querySelectorAll<HTMLElement>('[style]'))
  }

  it('reveals a long Latin name inside the shared window, then acknowledges', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    vi.useFakeTimers()
    const actions = renderSeat({
      current: 'creator',
      options: [{ id: 'creator', trust: 'user', name: 'CreatorMode' }],
      introduce: true,
    })

    // Eleven characters split the 200ms window into 20ms steps, where the
    // fixed 40ms tick would have doubled the run for a Latin name.
    const chars = delayedChars()
    expect(chars.map(span => span.textContent).join('')).toBe('CreatorMode')
    expect(chars[0]!.style.animationDelay).toBe('150ms')
    expect(chars[1]!.style.animationDelay).toBe('170ms')
    expect(chars[10]!.style.animationDelay).toBe('350ms')

    // 150 delay + 200 window + 400 fade: acknowledged only once the last
    // character has settled, and the label is plain text again after.
    act(() => { vi.advanceTimersByTime(749) })
    expect(actions.introduced).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(actions.introduced).toHaveBeenCalledTimes(1)
    expect(delayedChars()).toHaveLength(0)
  })

  it('keeps the per-tick cap for a short CJK name', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    vi.useFakeTimers()
    renderSeat({
      current: 'creator',
      options: [{ id: 'creator', trust: 'user', name: '创造模式' }],
      introduce: true,
    })

    // Four characters fit under the window, so the 40ms tick applies as-is.
    const chars = delayedChars()
    expect(chars).toHaveLength(4)
    expect(chars[1]!.style.animationDelay).toBe('190ms')
    expect(chars[3]!.style.animationDelay).toBe('270ms')
  })

  it('starts a one-character name with no stagger at all', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    vi.useFakeTimers()
    const actions = renderSeat({
      current: 'creator',
      options: [{ id: 'creator', trust: 'user', name: 'C' }],
      introduce: true,
    })

    expect(delayedChars()[0]!.style.animationDelay).toBe('150ms')
    act(() => { vi.advanceTimersByTime(550) })
    expect(actions.introduced).toHaveBeenCalledTimes(1)
  })

  it('skips the run under reduced motion and acknowledges at once', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
    const actions = renderSeat({ introduce: true })

    expect(actions.introduced).toHaveBeenCalledTimes(1)
    expect(delayedChars()).toHaveLength(0)
  })

  it('acknowledges an empty staged name without arming a run', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    const actions = renderSeat({
      current: 'creator',
      options: [{ id: 'creator', trust: 'user', name: '' }],
      introduce: true,
    })

    expect(actions.introduced).toHaveBeenCalledTimes(1)
    expect(delayedChars()).toHaveLength(0)
  })
})

describe('the question a preset asks before a session starts', () => {
  const AGENTS = {
    presetId: 'acp',
    trust: 'system' as const,
    picks: {},
    error: null,
    choices: [{
      id: 'agent',
      label: 'External agent',
      values: [
        { id: 'claude', label: 'Claude Code', hint: 'Started through npx, which downloads the adapter at first start.', available: true },
        {
          id: 'antigravity',
          label: 'Google Antigravity',
          hint: 'Needs Google Antigravity on the PATH (`agy`).',
          available: false,
          unavailableReason: 'cannot find "agy"',
        },
      ],
    }],
  }
  const ASKING: AgentPresetSeatState = {
    ...SEAT_READY,
    current: 'acp',
    options: [...SEAT_READY.options, { id: 'acp', trust: 'system' }],
    asking: AGENTS,
  }

  it('is open over the chip naming the staged preset, without a click', () => {
    renderSeat(ASKING)

    const chip = screen.getByRole('button')
    expect(chip.textContent).toContain(en.presetAcpName)
    expect(chip.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText(`${en.choiceTitlePrefix}${en.acpAgentChoice}`)).toBeTruthy()
  })

  it('gives each value what it takes to work, in the locale a shipped preset reads from', () => {
    renderSeat(ASKING)

    // The row's own sentence is what a person's preset shows; a shipped one is translated.
    expect(screen.getByText(en.acpAgentClaude)).toBeTruthy()
    expect(screen.queryByText('Started through npx, which downloads the adapter at first start.')).toBeNull()
    expect(screen.getByText('Claude Code')).toBeTruthy()
    expect(screen.getByText('Google Antigravity')).toBeTruthy()
  })

  it('keeps a value this host cannot start visible, refused, and saying why', () => {
    renderSeat(ASKING)

    // A refused row stays focusable so its reason can be read, and never activates.
    const row = screen.getAllByRole('menuitem').find(item => item.textContent?.includes('Google Antigravity'))
    if (row === undefined) throw new Error('the refused value renders no row')
    expect(row.hasAttribute('disabled')).toBe(true)
    expect(screen.getAllByText(`${en.choiceUnavailablePrefix}cannot find "agy"`).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByText('Google Antigravity'))

    expect(screen.getByText(`${en.choiceTitlePrefix}${en.acpAgentChoice}`)).toBeTruthy()
  })

  it('names and refuses the values of a shipped tool plan in the active locale', () => {
    const PLANS: AgentPresetSeatState = {
      ...ASKING,
      current: 'future',
      options: [...SEAT_READY.options, { id: 'future', trust: 'system' }],
      asking: {
        presetId: 'future',
        trust: 'system',
        picks: {},
        error: null,
        choices: [{
          id: 'toolPlan',
          label: 'Tool plan',
          default: 'development',
          values: [
            { id: 'development', label: 'Entwicklung', available: false, unavailableReason: 'no runtime', hint: 'ignored' },
            { id: 'team-plan', label: 'Ignored', available: true },
          ],
        }],
      },
    }
    renderSeat(PLANS)

    expect(screen.getByText(`${en.choiceTitlePrefix}${en.toolPlanChoice}`)).toBeTruthy()
    expect(screen.getByText(en.toolPlanDevelopment)).toBeTruthy()
    expect(screen.queryByText('Entwicklung')).toBeNull()
    // A shipped value's refusal reads from the locale; its preset-written hint never shows,
    // and a value that is not shipped keeps the label the host sent.
    expect(screen.getByText(en.toolPlanNeedsRuntime)).toBeTruthy()
    expect(screen.queryByText(`${en.choiceUnavailablePrefix}no runtime`)).toBeNull()
    expect(screen.getByText('Ignored')).toBeTruthy()
    expect(screen.queryByText('team-plan')).toBeNull()
  })

  it('hands a picked value to the staged preset\'s question', async () => {
    const actions = renderSeat(ASKING)

    fireEvent.click(screen.getByText('Claude Code'))

    await waitFor(() => { expect(actions.choose).toHaveBeenCalledWith('agent', 'claude') })
  })

  it('keeps the words a person\'s own preset gave its question', () => {
    renderSeat({
      ...ASKING,
      options: [...SEAT_READY.options, { id: 'mine-acp', trust: 'user' }],
      current: 'mine-acp',
      asking: {
        ...AGENTS,
        presetId: 'mine-acp',
        trust: 'user',
        choices: [{
          id: 'engine',
          label: 'Which engine',
          values: [{ id: 'local', label: 'Local build', hint: 'Needs the toolchain on the PATH.', available: true }],
        }],
      },
    })

    expect(screen.getByText(`${en.choiceTitlePrefix}Which engine`)).toBeTruthy()
    expect(screen.getByText('Needs the toolchain on the PATH.')).toBeTruthy()
  })

  it('shows why the last answer did not start a session', () => {
    renderSeat({ ...ASKING, asking: { ...AGENTS, error: 'cannot find "npx" on this host' } })

    expect(screen.getByText('cannot find "npx" on this host')).toBeTruthy()
  })

  it('shows only the chip while nothing is left to ask', () => {
    renderSeat({ ...ASKING, asking: { ...AGENTS, choices: [] } })

    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('button').textContent).toContain(en.presetAcpName)
  })

  it('words the question from the row alone when the roster has not caught up with the staged preset', () => {
    renderSeat({ ...ASKING, options: SEAT_READY.options })

    expect(screen.getByText(`${en.choiceTitlePrefix}External agent`)).toBeTruthy()
  })

  it('leaves the sentence empty for a value that needs nothing and says only that one refused without a reason is unavailable', () => {
    renderSeat({
      ...ASKING,
      asking: {
        ...AGENTS,
        choices: [{
          id: 'engine',
          label: 'Engine',
          values: [
            { id: 'plain', label: 'Plain', available: true },
            { id: 'mute', label: 'Mute', available: false },
          ],
        }],
      },
    })

    expect(screen.getByText('Plain')).toBeTruthy()
    expect(screen.getByText('Mute')).toBeTruthy()
    // The refused value says only that it is unavailable: the host gave no reason.
    expect([...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toContain(`Mute${en.choiceUnavailablePrefix}`)
  })

  it('closes without starting anything from the chip', () => {
    const actions = renderSeat(ASKING)

    fireEvent.click(screen.getByRole('button'))

    expect(actions.cancelAsking).toHaveBeenCalledTimes(1)
    expect(actions.choose).not.toHaveBeenCalled()
  })

  it('closes without starting anything from Back', () => {
    const actions = renderSeat(ASKING)

    fireEvent.click(screen.getAllByRole('menuitem').find(item => item.textContent === en.choiceBack) as HTMLElement)

    expect(actions.cancelAsking).toHaveBeenCalledTimes(1)
    expect(actions.choose).not.toHaveBeenCalled()
  })

  it('closes without starting anything from a dismissal', () => {
    const actions = renderSeat(ASKING)

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

    expect(actions.cancelAsking).toHaveBeenCalledTimes(1)
  })

  it('asks the host again what is offered', () => {
    const actions = renderSeat(ASKING)

    fireEvent.click(screen.getByText(en.choiceRecheck))

    expect(actions.reask).toHaveBeenCalledTimes(1)
    expect(actions.cancelAsking).not.toHaveBeenCalled()
  })
})

describe('the session-header label', () => {
  it('names the preset the session runs, and never offers a switch', async () => {
    const { load } = renderLabel({ blank: false, agentProfile: 'standard' })

    await waitFor(() => { expect(load).toHaveBeenCalledTimes(1) })
    // A control here would promise a switch the host refuses outright.
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByTitle(en.presetStandardDescription).textContent).toBe(en.presetStandardName)
  })

  it('reads the qualifier the preset keeps after its name', async () => {
    renderLabel({ blank: false, agentProfile: 'standard' }, {}, 'Codex')

    await waitFor(() => { expect(screen.getByTitle(en.presetStandardDescription)).toBeTruthy() })
    expect(screen.getByTitle(en.presetStandardDescription).textContent).toBe(`${en.presetStandardName} · Codex`)
  })

  it('falls back to the id, and to the generic hint, when metadata is absent', () => {
    renderLabel({ blank: true, agentProfile: 'mine' })

    expect(screen.getByTitle(en.headerHint).textContent).toBe('mine')
  })

  it('shows the id once a settled roster genuinely lacks the preset', () => {
    renderLabel({ blank: false, agentProfile: 'standard' }, { options: [] })

    // A completed roster that does not contain the preset is deployment
    // drift: the session's id of record is the honest name.
    expect(screen.getByTitle(en.headerHint).textContent).toBe('standard')
  })

  it('renders nothing while the roster that would name the preset is still in flight', () => {
    // Mid-load the raw id is not honest copy — painting it would flash the
    // slug (and land it in goldens captured under load).
    const loading = renderLabel(
      { blank: false, agentProfile: 'standard' },
      { options: [], status: 'loading' },
    )
    expect(loading.view.container.firstChild).toBeNull()
    cleanup()

    const idle = renderLabel(
      { blank: false, agentProfile: 'standard' },
      { options: [], status: 'idle' },
    )
    expect(idle.view.container.firstChild).toBeNull()
  })

  it('carries the stable hook the e2e goldens wait on', async () => {
    const { load } = renderLabel({ blank: false, agentProfile: 'standard' })

    await waitFor(() => { expect(load).toHaveBeenCalledTimes(1) })
    expect(screen.getByTitle(en.presetStandardDescription).getAttribute('data-agent-preset-label'))
      .toBe('standard')
  })

  it('renders nothing, and reads no roster, when the session records no preset', async () => {
    const absent = renderLabel({ blank: true })
    expect(absent.view.container.firstChild).toBeNull()
    cleanup()

    // A session the list has not caught up to is the same answer: a deployment
    // that composes no presets must not pay for a roster read per header.
    const unknown = renderLabel(undefined)
    expect(unknown.view.container.firstChild).toBeNull()
    await act(async () => { await Promise.resolve() })
    expect(absent.load).not.toHaveBeenCalled()
    expect(unknown.load).not.toHaveBeenCalled()
  })
})
