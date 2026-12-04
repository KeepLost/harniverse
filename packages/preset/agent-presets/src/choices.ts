/**
 * The choices a preset's rows put to the person before a session starts.
 *
 * Some compositions need one decision more than a preset id — which external
 * agent to drive, which runtime to run on — and that decision belongs to the
 * row that owns it, not to the creation surface that asks for it. A row
 * declares a choice from inside its preset; the roster files it there and
 * offers it for that preset alone. The person's pick travels with the
 * creation request, and the roster hands it to the declaring row, which
 * records it where it reads the session's state back.
 * @module @deepseek-ai/dsh-agent-presets/choices
 */

import type { Agent } from '@deepseek-ai/dsh-agent'

/** One value a person picks between before a session starts. */
export interface AgentPresetChoiceValue {
  /** What the pick names on the wire. */
  readonly id: string
  /** Short display name. */
  readonly label: string
  /** How to make this value usable, in one sentence; absent when nothing needs doing. */
  readonly hint?: string
  /** Whether a session can start on this value now. */
  readonly available: boolean
  /** Why not, when {@link available} is false. */
  readonly unavailableReason?: string
}

/** A choice one preset's rows put to the person before a session starts. */
export interface AgentPresetChoice {
  /** Choice id; the key a creation request names its pick by. */
  readonly id: string
  /** What is being chosen, shown as the picker's title. */
  readonly label: string
  /** The value a session starts on when the person names none. */
  readonly default?: string
  /**
   * The values to offer, read at every ask so that what a picker shows
   * follows the host as it stands.
   * @returns the values, in the order to offer them.
   */
  values(): Promise<readonly AgentPresetChoiceValue[]> | readonly AgentPresetChoiceValue[]
  /**
   * Record the person's pick for one agent, where the declaring row reads it
   * back for that session. Runs before the agent is published, so a pick
   * that cannot be recorded fails the creation.
   * @param agent - the agent just composed from the declaring preset.
   * @param value - one of the ids {@link values} offered.
   */
  apply(agent: Agent, value: string): Promise<void> | void
}

/** A choice as a creation surface offers it: the declaration with its values read. */
export interface AgentPresetChoiceView {
  readonly id: string
  readonly label: string
  readonly default?: string
  readonly values: readonly AgentPresetChoiceValue[]
}

/** The person's picks of one creation request, by choice id. */
export type AgentPresetChoices = Readonly<Record<string, string>>

/**
 * A creation request named a choice the preset's rows never declared.
 *
 * A bad request rather than a broken preset: the roster is right and the
 * caller asked for something this preset does not ask.
 */
export class UnknownPresetChoiceError extends Error {
  constructor(
    /** The preset the request named. */
    readonly presetId: string,
    /** The choice the request named. */
    readonly choiceId: string,
    /** Choices the preset does declare, for the caller to offer instead. */
    readonly known: readonly string[],
  ) {
    super(`agent-presets: preset "${presetId}" declares no choice "${choiceId}"`
      + (known.length === 0 ? '' : ` (declared: ${known.join(', ')})`))
  }
}

/** A creation request named a value the choice does not offer, or one that cannot start a session. */
export class PresetChoiceValueError extends Error {
  constructor(
    /** The preset the request named. */
    readonly presetId: string,
    /** The choice the request named. */
    readonly choiceId: string,
    /** The value the request named. */
    readonly value: string,
    /** Why it is refused, without the ids this constructor names. */
    reason: string,
  ) {
    super(`agent-presets: preset "${presetId}", choice "${choiceId}": "${value}" ${reason}`)
  }
}
