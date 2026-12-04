/**
 * The presenters an external agent's tool calls draw through: what the driver
 * recorded on a result becomes a diff card or a retitled card, and a result
 * that carries no report, or one that names no diff, draws as it did.
 */
import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@deepseek-ai/dsh-session'
import type { ToolPresenters } from '@deepseek-ai/dsh-tools'
import { EXTERNAL_TOOL_PRESENTERS, recordedOf } from '../src/present.ts'

/** Draw a result that carries `meta`, as the proxy hands a presenter the result. */
function present(meta: unknown): ReturnType<NonNullable<ToolPresenters['presentResult']>> {
  const recorded = meta === undefined ? {} : { meta: meta as JsonValue }
  return EXTERNAL_TOOL_PRESENTERS.presentResult?.({}, { content: [], isError: false, ...recorded })
}

describe('the presenters of an external agent’s calls', () => {
  it('draw the diffs the agent reported as a diff card', () => {
    expect(present({ acp: { title: 'Edit a.ts', kind: 'edit', diffs: [{ path: 'a.ts', oldText: 'x', newText: 'y' }, { path: 'b.ts', oldText: null, newText: 'new' }] } }))
      .toEqual({ card: 'diff', title: 'Edit a.ts', diffs: [{ path: 'a.ts', oldText: 'x', newText: 'y' }, { path: 'b.ts', oldText: null, newText: 'new' }] })
    expect(present({ acp: { diffs: [{ path: 'c.ts', oldText: null, newText: 'new' }] } })).toEqual({
      card: 'diff', title: 'External edit', diffs: [{ path: 'c.ts', oldText: null, newText: 'new' }],
    })
  })

  it('retitle a call by what the agent said of it, and leave everything else as it was', () => {
    expect(present({ acp: { title: 'Read a.ts', kind: 'read' } })).toEqual({ card: 'generic', title: 'Read a.ts' })
    expect(present({ acp: { kind: 'read', diffs: [] } })).toBeUndefined()
  })

  it('read no report where none was recorded', () => {
    expect(present(undefined)).toBeUndefined()
    for (const meta of [null, 7, 'acp', {}, { acp: null }, { acp: 'Edit' }]) {
      expect(recordedOf(meta)).toBeUndefined()
      expect(present(meta)).toBeUndefined()
    }
  })
})
