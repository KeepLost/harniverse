/**
 * The agent-preset chip on the new-session screen, beside the workspace
 * picker.
 *
 * It lives here rather than in the composer because the choice is only
 * available before a conversation starts: once a turn has run, the session's
 * history was produced under that preset's tools and the host refuses to swap
 * them. A control that spends most of its life disabled belongs on the screen
 * where it still works.
 *
 * The menu opens on the staged choice, which starts as the deployment default.
 * Picking stages; the choice reaches a session when one becomes current.
 *
 * A preset that asks something before a session opens that question in place
 * of the menu, anchored to the same chip: one choice at a time, each value
 * with what it takes to work, and the last answer starts the session.
 */

import { useEffect, useState, type PropsWithChildren } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import { IconAgentPresetOutline16, IconChevronDownOutline14, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
// Type-only: pulls the ui-conversation SlotMap merge (the hero seat).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { AgentPresetAsking, AgentPresetSeatState } from './seat-store.ts'
import type { AgentPresetOption } from './settings-store.ts'
import { choiceDisplayText, presetDisplayText, type AgentPresetSettingsKey } from './locales.ts'
import css from './AgentPresetSeat.module.css'

/** Registration-side business face for the hero chip. */
export interface AgentPresetSeatInjected {
  hooks: {
    /** Seat snapshot bound by the renderer as useAgentPresetSeat. */
    agentPresetSeat: SnapshotStore<AgentPresetSeatState>
  }
  /** Read the roster when the chip first renders. */
  load: () => Promise<void>
  /** Stage one preset for the next session. */
  select: (id: string) => Promise<void>
  /** Answer the choice the staged preset is asking; the last answer starts the session. */
  choose: (choiceId: string, value: string) => Promise<void>
  /** Ask the host again what the staged preset offers. */
  reask: () => Promise<void>
  /** Leave the question without starting a session. */
  cancelAsking: () => void
  /** Clear the one-shot introduce cue once the chip has played it. */
  introduced: () => void
}

/* Introduce timeline: the icon eases in first (the CSS animation shares this
   duration); the name's characters start fading up the moment it lands, each
   taking the fade duration to settle. The cue clears after the last one. The
   stagger is capped twice: per tick for short CJK names, and by one shared
   reveal window so a long Latin name finishes in the same time as its CJK
   counterpart instead of dragging the run out per character. */
const INTRO_TEXT_DELAY_MS = 150
const INTRO_CHAR_STAGGER_MS = 40
const INTRO_TEXT_REVEAL_MS = 200
const INTRO_CHAR_FADE_MS = 400

/**
 * Per-character start offset for the introduce reveal.
 * @param count - character count of the shown preset name.
 * @returns milliseconds between successive character starts.
 */
function introStaggerMs(count: number): number {
  if (count <= 1) return 0
  return Math.min(INTRO_CHAR_STAGGER_MS, INTRO_TEXT_REVEAL_MS / (count - 1))
}

/** Full component props. */
export type AgentPresetSeatProps =
  PropsRuntime<'conversation.hero.agentPreset'>
  & PropsLocale<'settings.agentPreset'>
  & InjectFace<AgentPresetSeatInjected>

/**
 * Render the new-session agent-preset chip.
 * @param props - composed slot props.
 * @returns the chip, or null when the deployment composes no presets.
 */
export function AgentPresetSeat({ load, select, choose, reask, cancelAsking, introduced, useAgentPresetSeat, t }: AgentPresetSeatProps) {
  const state = useAgentPresetSeat(snapshot => snapshot)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    void load()
  }, [load])

  const asking = state.asking
  const chosen = state.options.find(option => option.id === (asking?.presetId ?? state.current))
  const chosenText = chosen === undefined ? undefined : presetDisplayText(chosen, t)
  const label = chosenText?.name ?? state.current
  const ready = state.options.length > 0 && state.current !== ''

  // The introduce cue: the pick was staged from another screen (the settings
  // creator entry), so the chip announces it — the icon eases in and each
  // character of the name fades up on a stagger (CSS owns the motion; this
  // effect only arms it and acknowledges the cue once the run is over).
  const [introducing, setIntroducing] = useState(false)
  useEffect(() => {
    if (!state.introduce || !ready) return
    const characters = Array.from(label)
    if (characters.length === 0 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      introduced()
      return
    }
    setIntroducing(true)
    const done = window.setTimeout(() => {
      setIntroducing(false)
      introduced()
    }, INTRO_TEXT_DELAY_MS + (characters.length - 1) * introStaggerMs(characters.length) + INTRO_CHAR_FADE_MS)
    return () => { window.clearTimeout(done) }
  }, [state.introduce, ready, label, introduced])

  // Nothing to choose between: the deployment composes no presets and every
  // session shares the host composition.
  if (!ready) return null

  // One wrapper span: the chip is a flex row with a gap, so loose character
  // spans would each pick up the gap between them.
  const characters = Array.from(label)
  const stagger = introStaggerMs(characters.length)
  const shownLabel = introducing
    ? (
      <span className={css.introText}>
        {characters.map((character, index) => (
          <span
            key={index}
            className={css.introChar}
            style={{ animationDelay: `${INTRO_TEXT_DELAY_MS + index * stagger}ms` }}
          >
            {character}
          </span>
        ))}
      </span>
    )
    : label

  const chip = (
    <button
      type="button"
      className={css.seat}
      aria-haspopup="menu"
      aria-expanded={open || asking !== null}
      data-shortcut-target="agentPreset.open"
      title={state.error ?? t('seatHint')}
      disabled={state.busy}
      onClick={() => {
        // The question is the chip's while it is open: the chip closes it, and nothing starts.
        if (asking !== null) {
          cancelAsking()
          return
        }
        setOpen(value => !value)
      }}
    >
      <IconAgentPresetOutline16 className={introducing ? `${css.seatIcon} ${css.introIcon}` : css.seatIcon} />
      {shownLabel}
      <IconChevronDownOutline14 className={css.chevron} />
    </button>
  )

  if (asking !== null) {
    return (
      <AskingMenu asking={asking} staged={chosen} choose={choose} reask={reask} cancelAsking={cancelAsking} t={t}>
        {chip}
      </AskingMenu>
    )
  }

  return (
    <Menu
      open={open}
      onClose={() => { setOpen(false) }}
      items={state.options.map((option) => {
        const text = presetDisplayText(option, t)
        return {
          id: option.id,
          // Name and description together: the id alone never says what a
          // preset does, which is why the roster carries display copy.
          label: (
            <span className={css.item}>
              <span className={css.itemName}>{text.name}</span>
              <span className={css.itemDesc}>{text.description ?? t('noDescription')}</span>
            </span>
          ),
        }
      })}
      selectedId={state.current}
      onSelect={(id) => {
        setOpen(false)
        void select(id)
      }}
      align="start"
      portal
      anchor={chip}
    />
  )
}

/** What the question over the chip needs from it. */
interface AskingMenuProps {
  /** What the staged preset still asks, and what was answered. */
  asking: AgentPresetAsking
  /** The staged preset's roster row, for its display copy. */
  staged: AgentPresetOption | undefined
  choose: AgentPresetSeatInjected['choose']
  reask: AgentPresetSeatInjected['reask']
  cancelAsking: AgentPresetSeatInjected['cancelAsking']
  t: (key: AgentPresetSettingsKey) => string
}

/**
 * The question a preset asks before a session starts: its first unanswered
 * choice, one row per value. A value this host cannot start stays visible,
 * refuses to be picked, and says why. Closing the question starts nothing.
 * @param props - the staged preset's question, and the chip it hangs from.
 * @returns the menu over the chip.
 */
function AskingMenu({ asking, staged, choose, reask, cancelAsking, t, children }: PropsWithChildren<AskingMenuProps>) {
  const choice = asking.choices[0]
  if (choice === undefined) return children
  const copy = choiceDisplayText(staged ?? { id: asking.presetId, trust: asking.trust }, choice, t)
  const refused = (reason: string | undefined): string => `${t('choiceUnavailablePrefix')}${reason ?? ''}`
  const items: MenuEntry[] = [
    { type: 'label', id: 'asking-title', text: `${t('choiceTitlePrefix')}${copy.title}` },
    ...asking.error === null ? [] : [{ type: 'label' as const, id: 'asking-error', text: asking.error }],
    ...choice.values.map(value => ({
      id: value.id,
      label: (
        <span className={css.item}>
          <span className={css.itemName}>{value.label}</span>
          <span className={css.itemDesc}>
            {value.available ? (copy.hintOf(value) ?? '') : refused(value.unavailableReason)}
          </span>
        </span>
      ),
      ...value.available ? {} : { disabled: true },
    })),
    { type: 'separator', id: 'asking-separator' },
    { id: 'asking-recheck', label: t('choiceRecheck') },
    { id: 'asking-back', label: t('choiceBack') },
  ]
  return (
    <Menu
      open
      onClose={cancelAsking}
      items={items}
      selectedId={asking.picks[choice.id]}
      onSelect={(id) => {
        if (id === 'asking-recheck') {
          void reask()
          return
        }
        if (id === 'asking-back') {
          cancelAsking()
          return
        }
        void choose(choice.id, id)
      }}
      align="start"
      portal
      anchor={children}
    />
  )
}
