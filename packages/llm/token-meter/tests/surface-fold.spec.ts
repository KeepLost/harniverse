/** Tests for the positional surface fold's append cost. */
import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { isSurfaceEvent, Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SurfaceEvent } from '@deepseek-ai/dsh-session'
import { foldSurfaceTokens } from '../src/surface-fold.ts'
import type { TokenSurfaceNode } from '../src/types.ts'

/** One appended user message of a detached session, as the meter folds it. */
function appended(index: number): SurfaceEvent {
  const session = Session.create(SessionId(`surface-fold-${String(index)}`))
  const event = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `message ${String(index)}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  if (!isSurfaceEvent(event)) throw new Error('a user message is a surface event')
  return event
}

describe('foldSurfaceTokens', () => {
  it('extends the priced surface in place on append, so a cold fold stays linear', () => {
    const nodes: TokenSurfaceNode[] = []
    const first = foldSurfaceTokens(nodes, appended(1))
    const second = foldSurfaceTokens(first.nodes, appended(2))
    // Copying the array per append makes folding S surface events cost O(S²).
    expect(first.nodes).toBe(nodes)
    expect(second.nodes).toBe(nodes)
    expect(nodes.map(node => node.tokens)).toEqual([first.tokens, second.tokens])
    expect(second.deltaTokens).toBe(second.tokens)
  })
})
