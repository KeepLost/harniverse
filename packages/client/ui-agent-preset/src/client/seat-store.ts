/**
 * Hero-chip controller: which preset the NEXT session gets.
 *
 * A pick creates a new Session with that immutable Profile. It is staged until
 * the created Session becomes current, so the chip can bridge asynchronous
 * Workspace connection without mutating an existing Session.
 *
 * The stage is forgotten once applied: the next new session starts from the
 * deployment default again, matching the workspace picker beside it.
 *
 * Some presets ask one more question before a session starts — which external
 * agent to drive. A pick on one of those opens that question instead of a
 * session: the chip asks each remaining choice in turn, and starts the session
 * once every one has an answer.
 */

import type { IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import {
  createSnapshotStore, type IWorkspaces, type SessionId, type SnapshotStore,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { SettingsDescribeFace } from '@deepseek-ai/dsh-client-ui-settings/client'
import { messageOf, presetOptions } from './settings-store.ts'
import type { AgentPresetChoiceOption, AgentPresetOption } from './settings-store.ts'

export type { AgentPresetChoiceOption, AgentPresetChoiceValueOption } from './settings-store.ts'

/** The question a pick opened: what the staged preset still asks, and what was answered. */
export interface AgentPresetAsking {
  /** The staged preset. */
  presetId: string
  /** The staged preset's trust, which decides whether its shipped copy is localized. */
  trust: 'system' | 'user'
  /** The choices still to answer, in the preset's order. */
  choices: readonly AgentPresetChoiceOption[]
  /** The picks already made, by choice id. */
  picks: Readonly<Record<string, string>>
  /** Why the last attempt did not start a session, cleared by the next one. */
  error: string | null
}

/** How starting the session settled. */
export type SeatStart = NonNullable<Awaited<ReturnType<IWorkspaces['startSession']>>>

/** Hero-chip snapshot. */
export interface AgentPresetSeatState {
  /** Presets the deployment supplies; empty means the chip renders nothing. */
  options: readonly AgentPresetOption[]
  /** The staged choice, empty until the roster loads. */
  current: string
  /** A rejected apply's message, cleared by the next attempt. */
  error: string | null
  busy: boolean
  /**
   * One-shot cue that the chip should introduce itself (the creator-draft
   * entry staged the pick from another screen, so the user never touched the
   * chip); the renderer clears it via `introduced()` once played.
   */
  introduce: boolean
  /** The question the staged preset asks before a session starts; null when it asks none. */
  asking: AgentPresetAsking | null
}

const INITIAL: AgentPresetSeatState = {
  options: [], current: '', error: null, busy: false, introduce: false, asking: null,
}

/** One session's identity and whether it has started. */
export interface SeatSessionSummary {
  /** The session the chip would apply its staged choice to. */
  id: SessionId
  /** Whether the Session has started a turn. */
  blank: boolean
  /** The immutable Agent Profile the Session runs. */
  agentProfile?: string
}

/** Stages the next session's preset and applies it when one appears. */
export class AgentPresetSeatController {
  /** Chip snapshot the renderer subscribes to. */
  readonly store: SnapshotStore<AgentPresetSeatState> = createSnapshotStore(INITIAL)

  /**
   * The deployment default, so a consumed stage can fall back to it without
   * re-reading the roster.
   */
  private fallback = ''

  /** Set while a pick is waiting for a session; cleared once applied. */
  private staged: string | undefined

  constructor(
    private readonly api: Pick<IApiClient, 'agentPresets'>,
    /** The session the hero is about to hand over to, when there is one. */
    private readonly currentSession: () => SeatSessionSummary | undefined,
    /**
     * Start a distinct Session using the selected immutable Profile.
     * @param agentProfile - the staged preset.
     * @param choices - the person's picks for the choices the Profile asks.
     * @returns how the attempt settled, or undefined when no Workspace was a target.
     */
    private readonly startSession:
      ((agentProfile: string, choices?: Readonly<Record<string, string>>) => Promise<SeatStart | undefined> | undefined) | undefined,
    private readonly describeFace: SettingsDescribeFace,
  ) {}

  private set(patch: Partial<AgentPresetSeatState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }

  /** Clear prior-principal roster and staged Profile selection synchronously. */
  reset(): void {
    this.fallback = ''
    this.staged = undefined
    this.store.set(INITIAL)
  }

  /**
   * Read the roster and open the chip on the deployment default.
   * @returns once the snapshot reflects the host.
   */
  async load(): Promise<void> {
    const fence = this.describeFace.writeFence()
    try {
      const response = await this.api.agentPresets.list({})
      if (!this.describeFace.acceptResponse(response, fence)) return
      if (!response.result.ok) {
        this.set({ error: response.result.error.message })
        return
      }
      const { presets } = response.result.value
      this.fallback = presets.find(preset => preset.isDefault)?.id ?? presets[0]?.id ?? ''
      this.set({
        options: presetOptions(presets),
        // Staged pick first, then the composition the current session
        // already carries, then the deployment default. The middle term is
        // what keeps a late-landing load from regressing the display after
        // an applied stage was consumed — the chip mounts (and loads) only
        // once the flow's session is current, so the reply can arrive after
        // apply() already composed it.
        current: this.staged ?? this.currentSession()?.agentProfile ?? this.fallback,
        error: null,
      })
    } catch (error) {
      if (!this.describeFace.isCurrent(fence)) return
      this.set({ error: messageOf(error) })
    }
  }

  /**
   * Stage one Profile and start a distinct Session on it. A Profile that asks
   * something before a session starts opens that question in place of the
   * session, and the person answers it with {@link choose}.
   * @param id - the preset to stage.
   * @returns once the question is open, or the apply settled when none was needed.
   */
  select(id: string): Promise<void> {
    if (this.store.getSnapshot().busy) return Promise.resolve()
    this.stage(id)
    return this.ask(id, {})
  }

  /**
   * Answer the choice the staged Profile is asking. Further choices follow;
   * the last answer starts the Session with every pick.
   * @param choiceId - the choice being answered.
   * @param value - the value picked for it.
   * @returns once the next question is open, or the apply settled.
   */
  async choose(choiceId: string, value: string): Promise<void> {
    // An open question is never busy: the pick that started a Session closed it.
    const asking = this.store.getSnapshot().asking
    if (asking === null) return
    const picks = { ...asking.picks, [choiceId]: value }
    const remaining = asking.choices.filter(choice => choice.id !== choiceId)
    if (remaining.length > 0) {
      this.set({ asking: { ...asking, picks, choices: remaining, error: null } })
      return
    }
    await this.start(asking.presetId, picks, asking)
  }

  /**
   * Ask the Host again what the staged Profile offers, for a value that was
   * refused when the Session was started or a launcher that may be installed
   * by now. The picks already made stand.
   * @returns once the question reflects the Host.
   */
  reask(): Promise<void> {
    const asking = this.store.getSnapshot().asking
    if (asking === null) return Promise.resolve()
    return this.ask(asking.presetId, asking.picks, asking.choices.map(choice => choice.id))
  }

  /**
   * Leave the question without starting a Session. The staged Profile is
   * forgotten, and the chip names what the current Session runs again.
   */
  cancelAsking(): void {
    this.staged = undefined
    this.set({
      asking: null,
      error: null,
      current: this.currentSession()?.agentProfile ?? this.fallback,
    })
  }

  /**
   * Ask what one Profile requires before a session starts, and start the
   * session at once when it requires nothing.
   * @param id - the staged preset.
   * @param picks - the picks already made.
   * @param only - when set, keep only these choices, the ones still to answer.
   */
  private async ask(id: string, picks: Readonly<Record<string, string>>, only?: readonly string[]): Promise<void> {
    this.set({ busy: true })
    const fence = this.describeFace.writeFence()
    let response: Awaited<ReturnType<IApiClient['agentPresets']['choices']>>
    try {
      response = await this.api.agentPresets.choices({ agentPreset: id })
    } catch (error) {
      if (!this.describeFace.isCurrent(fence)) return
      this.refuse(messageOf(error))
      return
    }
    if (!this.describeFace.acceptResponse(response, fence)) return
    if (!response.result.ok) {
      this.refuse(response.result.error.message)
      return
    }
    const offered = response.result.value.choices
    const choices = only === undefined ? offered : offered.filter(choice => only.includes(choice.id))
    if (choices.length === 0) {
      await this.start(id, picks)
      return
    }
    this.set({ asking: { presetId: id, trust: response.result.value.trust, choices, picks, error: null }, busy: false })
  }

  /**
   * Start the Session on the staged Profile with the picks made so far. A
   * Host that refuses it answers why, either back in the question or on the
   * chip, and the stage is dropped.
   * @param id - the staged preset.
   * @param picks - every pick made for it.
   * @param asking - the question to reopen when the Host refuses.
   */
  private async start(id: string, picks: Readonly<Record<string, string>>, asking?: AgentPresetAsking): Promise<void> {
    this.set({ asking: null, busy: true, error: null })
    // A request that picked nothing carries no picks at all.
    const named = Object.keys(picks).length === 0 ? undefined : picks
    const outcome = await this.startSession?.(id, named)
    if (outcome === undefined || 'opened' in outcome) return
    this.staged = undefined
    if (asking === undefined) {
      this.refuse(messageOf(outcome.refused))
      return
    }
    this.set({
      busy: false,
      asking: { ...asking, error: messageOf(outcome.refused) },
    })
  }

  /** Drop the stage and show why nothing started. */
  private refuse(error: string): void {
    this.staged = undefined
    this.set({
      busy: false,
      error,
      current: this.currentSession()?.agentProfile ?? this.fallback,
    })
  }

  /**
   * Stage a pick WITHOUT the immediate apply, for a flow that starts the
   * receiving session after the pick (the settings section's creator entry).
   * `select()`'s immediate apply would meet the still-current running session
   * and drop the stage as unservable; staging alone leaves it for the
   * list-change applier, which fires when the started session becomes
   * current.
   * @param id - the preset to stage.
   * @param introduce - true when the stage came from another screen and the
   * chip should announce itself on the session it lands on.
   */
  stage(id: string, introduce = false): void {
    this.staged = id
    this.set({ current: id, error: null, introduce })
  }

  /** Acknowledge the introduction cue once the chip has played it. */
  introduced(): void {
    if (!this.store.getSnapshot().introduce) return
    this.set({ introduce: false })
  }

  /**
   * Consume the staged choice once its newly created Session becomes current.
   *
   * Called both by `select()` and by whoever observes the current session
   * changing, because the session may appear either before or after the pick.
   * @returns once reconciliation settles, or immediately when there is nothing to do.
   */
  apply(): Promise<void> {
    const staged = this.staged
    const session = this.currentSession()
    if (staged === undefined || session === undefined) return Promise.resolve()
    if (session.agentProfile === staged) {
      this.staged = undefined
      this.set({ busy: false, current: staged })
      return Promise.resolve()
    }
    return Promise.resolve()
  }
}
