// @vitest-environment jsdom
/** The sent-user-text decoration seam: registry reactivity and user-bubble rendering. */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { UserMessageNodeView } from '../src/client/chat/MessageItem.tsx'
import type { ChatNodeViewProps } from '../src/client/contract/slots.ts'
import { sentUserTextRules } from '../src/client/sent-user-text.ts'
import type { SentUserTextRule } from '../src/client/sent-user-text.ts'

afterEach(() => {
  cleanup()
})

/** A rule stub marking one fixed range. */
function markRule(id: string, start: number, end: number, mark: string): SentUserTextRule {
  return {
    id,
    nextMatch: (text, from) => (from <= start && start < text.length
      ? { start, end, data: { mark } }
      : undefined),
    Render: ({ raw, data }) => <em data-testid={mark}>{raw}|{String((data as { mark?: string } | undefined)?.mark)}</em>,
  }
}

/** Render one user message bubble with the seam live. */
function bubble(text: string): void {
  render(<UserMessageNodeView {...({
    node: { kind: 'user', data: { content: [{ type: 'text', text }], time: 1_000 } },
    loadImage: { load: () => Promise.resolve(undefined) },
    t: (key: string) => key,
  } as unknown as ChatNodeViewProps<'user' | 'steering'>)} />)
}

describe('sentUserTextRules registry', () => {
  it('registers, lists, and disposes exactly its own rule', () => {
    const before = sentUserTextRules.list().length
    const rule = markRule('a', 0, 1, 'a')
    const dispose = sentUserTextRules.register(rule)

    expect(sentUserTextRules.list()).toHaveLength(before + 1)
    expect(sentUserTextRules.list().at(-1)?.id).toBe('a')

    dispose()
    expect(sentUserTextRules.list()).toHaveLength(before)
    // A second dispose is inert.
    dispose()
    expect(sentUserTextRules.list()).toHaveLength(before)
  })

  it('notifies subscribers on registration changes', () => {
    const events: number[] = []
    const unsubscribe = sentUserTextRules.subscribe(() => { events.push(sentUserTextRules.list().length) })
    const dispose = sentUserTextRules.register(markRule('b', 0, 1, 'b'))
    dispose()
    unsubscribe()

    expect(events).toEqual([sentUserTextRules.list().length + 1, sentUserTextRules.list().length])
  })
})

describe('user bubble sent-text decoration', () => {
  it('renders plain text and reference chips unchanged without rules', () => {
    bubble('run /deploy then wait')
    expect(screen.getByText('run')).toBeTruthy()
    expect(screen.getByText('/deploy')).toBeTruthy()
  })

  it('renders matched ranges through the rule and keeps plain segments decorated', () => {
    const dispose = sentUserTextRules.register(markRule('secret', 4, 14, 'masked'))
    try {
      bubble('run sk-test123 then wait')
      expect(screen.getByTestId('masked').textContent).toBe('sk-test123|masked')
      expect(screen.getByText('run')).toBeTruthy()
      expect(screen.getByText('then wait')).toBeTruthy()
    } finally {
      dispose()
    }
  })
})

/** A rule concealing every `sk-…` run of nine characters, keeping the prefix. */
function concealRule(): SentUserTextRule {
  return {
    id: 'secret',
    nextMatch: (text, from) => {
      const start = text.indexOf('sk-', from)
      return start < 0 ? undefined : { start, end: start + 10, data: { masked: `${text.slice(start, start + 3)}***` } }
    },
    Render: () => null,
  }
}

/** A rule decorating one fixed range without concealing it. */
function decorateRule(start: number, end: number): SentUserTextRule {
  return { id: 'decoration', nextMatch: (_text, from) => from <= start ? { start, end } : undefined, Render: () => null }
}

describe('the registry text mask', () => {
  it('is the identity while no rule is registered, and a stable function between changes', () => {
    const before = sentUserTextRules.list().length
    if (before > 0) return
    const mask = sentUserTextRules.mask.getSnapshot()
    expect(mask('key sk-test123 end')).toBe('key sk-test123 end')
    expect(sentUserTextRules.mask.getSnapshot()).toBe(mask)
  })

  it('replaces every range a rule conceals with the masked spelling and leaves the rest as written', () => {
    const dispose = sentUserTextRules.register(concealRule())
    try {
      const mask = sentUserTextRules.mask.getSnapshot()
      expect(mask('key sk-test123 and sk-abcdefg end')).toBe('key sk-*** and sk-*** end')
      expect(mask('nothing to conceal')).toBe('nothing to conceal')
      expect(mask('')).toBe('')
    } finally {
      dispose()
    }
  })

  it('hides nothing for a rule that only decorates, and still conceals inside the decorated range', () => {
    const conceal = sentUserTextRules.register(concealRule())
    const decorate = sentUserTextRules.register(decorateRule(0, 9))
    try {
      expect(sentUserTextRules.mask.getSnapshot()('sk-test123 tail')).toBe('sk-*** tail')
    } finally {
      decorate()
      conceal()
    }
    const outer = sentUserTextRules.register(decorateRule(0, 16))
    const inner = sentUserTextRules.register(concealRule())
    try {
      expect(sentUserTextRules.mask.getSnapshot()('say sk-test123 now')).toBe('say sk-*** now')
    } finally {
      inner()
      outer()
    }
  })

  it('notifies its subscribers when the rule set changes', () => {
    const seen: number[] = []
    const unsubscribe = sentUserTextRules.mask.subscribe(() => { seen.push(sentUserTextRules.list().length) })
    const dispose = sentUserTextRules.register(concealRule())
    dispose()
    unsubscribe()
    const count = sentUserTextRules.list().length
    expect(seen).toEqual([count + 1, count])
  })
})
