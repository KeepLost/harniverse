/**
 * Sent-user-text decoration seam: plugins register rules whose matched ranges
 * render through the rule's own component. A rule changes only what is drawn —
 * the logged message text, copy actions, and model input keep the original
 * characters. The registry is this package's module state because sent-text
 * decoration is a display concern of its chat rendering; other packages
 * register through the `conversation` service's `sentUserText` face (a value
 * import here would fail the client bundle purity gate by design).
 *
 * The same rules conceal text for consumers that draw plain strings (a Tool
 * card, the details Input): a rule whose match carries a `masked` spelling
 * hides its range there too, through `mask` below.
 */
import { useSyncExternalStore } from 'react'
import type { ComponentType } from 'react'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'

/** Props the seam passes to a rule's run renderer. */
export interface SentUserTextRunProps {
  /** The matched range's original characters; display-only. */
  readonly raw: string
  /** Whether the containing text admits interaction (a sent or admitted steering message). */
  readonly interactive: boolean
  /** The rule's own payload from `nextMatch`, when it prepared one. */
  readonly data?: unknown
}

/** One plugin's sent-user-text decoration. */
export interface SentUserTextRule {
  /** Stable rule id, used for diagnostics. */
  readonly id: string
  /**
   * The next matched range at or after `from` in `text`. Rules are queried
   * repeatedly with advancing offsets, so a rule may memoize per text. A match
   * whose `data` carries a string `masked` conceals its range: that spelling is
   * what the registry's {@link sentUserTextRules.mask} draws in place of the
   * original for text-only consumers.
   */
  nextMatch(text: string, from: number): { readonly start: number; readonly end: number; readonly data?: unknown } | undefined
  /** Render one matched range. */
  readonly Render: ComponentType<SentUserTextRunProps>
}

/**
 * A pure text mask: the string as drawn once the display rules concealed what
 * they recognize. Never the text a model reads or a tool receives.
 */
export type SentTextMask = (text: string) => string

/** One rule's earliest match at the current scan offset. */
interface MaskCandidate {
  readonly end: number
  /** The rule's masked spelling; absent when the rule decorates without concealing. */
  readonly masked: string | undefined
}

const identity: SentTextMask = text => text

/** The masked spelling a match carries, when its rule conceals the range. */
function maskedOf(data: unknown): string | undefined {
  return typeof data === 'object' && data !== null && 'masked' in data && typeof data.masked === 'string'
    ? data.masked
    : undefined
}

/**
 * Build the mask of one rule set. The earliest match among the rules decides
 * the next step: when any rule conceals at that start the range is replaced
 * and the scan resumes after it; when every rule there only decorates, nothing
 * is hidden and the scan resumes one character in, so a concealed value inside
 * a decorated range is still found.
 * @param rules - the registered rules.
 * @returns the combined mask; the identity for an empty rule set.
 */
function maskOver(rules: readonly SentUserTextRule[]): SentTextMask {
  if (rules.length === 0) return identity
  return (text) => {
    let drawn = ''
    let cursor = 0
    let from = 0
    while (from <= text.length) {
      let start = -1
      const candidates: MaskCandidate[] = []
      for (const rule of rules) {
        const match = rule.nextMatch(text, from)
        if (match === undefined) continue
        if (start === -1 || match.start < start) {
          start = match.start
          candidates.length = 0
        }
        if (match.start === start) candidates.push({ end: match.end, masked: maskedOf(match.data) })
      }
      if (start === -1) break
      const concealed = candidates.find(
        (candidate): candidate is MaskCandidate & { readonly masked: string } => candidate.masked !== undefined,
      )
      if (concealed === undefined) {
        from = start + 1
        continue
      }
      drawn += text.slice(cursor, start) + concealed.masked
      cursor = concealed.end
      from = Math.max(concealed.end, start + 1)
    }
    return cursor === 0 ? text : drawn + text.slice(cursor)
  }
}

const listeners = new Set<() => void>()
let snapshot: readonly SentUserTextRule[] = []
let maskSnapshot: SentTextMask = identity

function publish(next: readonly SentUserTextRule[]): void {
  snapshot = next
  maskSnapshot = maskOver(next)
  for (const listener of listeners) listener()
}

/** The sent-user-text rule registry; reactive through `subscribe`/`getSnapshot`. */
export const sentUserTextRules = {
  /**
   * Register one rule.
   * @param rule - the decoration to add.
   * @returns the disposer that removes exactly this registration.
   */
  register(rule: SentUserTextRule): () => void {
    publish([...snapshot, rule])
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      publish(snapshot.filter(entry => entry !== rule))
    }
  },
  /** The currently registered rules. */
  list(): readonly SentUserTextRule[] {
    return snapshot
  },
  /** Registry subscription for `useSyncExternalStore`. */
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  /** Registry snapshot for `useSyncExternalStore`. */
  getSnapshot: (): readonly SentUserTextRule[] => snapshot,
  /**
   * The combined text mask of the registered rules, as an observable for the
   * inject `hooks` compartment: a consumer binds it to a `use<Name>` hook and
   * draws plain strings through it, so concealing a credential stays a
   * display fact of this page and never rewrites what a tool ran or a model
   * reads. The snapshot is a stable function between registration changes.
   */
  mask: {
    /** Mask subscription; the registry's own listeners. */
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** The current mask. */
    getSnapshot: (): SentTextMask => maskSnapshot,
  } satisfies HostObservable<SentTextMask>,
}

/**
 * The currently registered rules as a reactive hook consumer.
 * @returns the rules snapshot, re-rendered on registration changes.
 */
export function useSentUserTextRules(): readonly SentUserTextRule[] {
  return useSyncExternalStore(sentUserTextRules.subscribe, sentUserTextRules.getSnapshot)
}

/**
 * The current text mask as a reactive hook consumer, for this package's own
 * plain-text seats (the details Input and its output fallback).
 * @returns the mask, re-rendered on registration changes.
 */
export function useSentTextMask(): SentTextMask {
  return useSyncExternalStore(sentUserTextRules.mask.subscribe, sentUserTextRules.mask.getSnapshot)
}
