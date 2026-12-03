/**
 * Recorded wire traffic of real agents (fixtures/wire), replayed through the
 * real binding against the in-memory agent: what each agent really sent
 * reaches the consumer in the normalized shape, what the recording client
 * answered is what this client sends for the same decision, and an extension
 * method this client does not serve is refused without ending the turn.
 */
import { describe, expect, it } from 'vitest'
import { ANTIGRAVITY_PROFILE } from '../src/index.ts'
import type { AcpUpdate } from '../src/index.ts'
import { run } from './wire-tape.ts'

const kinds = (updates: readonly AcpUpdate[]): string[] => updates.map(update => update.kind)

describe('OpenCode 2, as recorded', () => {
  it('reports a thought, a permitted shell call, its usage, and its options', async () => {
    const { updates, end, answered } = await run('opencode-v2-tool.jsonl')
    expect(kinds(updates)).toEqual([
      'state', 'config', 'thought-chunk', 'thought-chunk', 'thought-chunk',
      'tool-call', 'tool-call', 'tool-call', 'tool-call', 'thought-chunk', 'thought-chunk', 'message-chunk', 'usage', 'state',
    ])
    expect(updates.filter(update => update.kind === 'tool-call').map(update => update.kind === 'tool-call' && update.patch.status)).toEqual(['pending', 'in_progress', 'in_progress', 'completed'])
    expect(updates.find(update => update.kind === 'message-chunk')).toMatchObject({ content: { type: 'text', text: 'TOOL-OK' } })
    expect(updates.find(update => update.kind === 'usage')).toMatchObject({ usage: { used: 11941, size: 200000, cost: { amount: 0, currency: 'USD' } } })
    expect(answered).toEqual([{ outcome: { outcome: 'selected', optionId: 'once' } }])
    expect(end).toEqual({ stopReason: 'end_turn' })
  })

  it('reports the call it refused as failed', async () => {
    const { updates, answered } = await run('opencode-v2-deny.jsonl')
    expect(updates.filter(update => update.kind === 'tool-call').map(update => update.kind === 'tool-call' && update.patch.status)).toEqual(['pending', 'in_progress', 'failed'])
    expect(answered[0]).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })
  })

  it('hands a refused prompt to the consumer as the agent said it', async () => {
    const { end } = await run('opencode-v1-provider-error.jsonl')
    expect(end).toMatchObject({ kind: 'protocol', code: -32603, message: 'Internal error: CAPTURE_PROVIDER_400' })
  })

  it('refuses to write for the agent, and keeps the diff it reported', async () => {
    const { updates, answered, refused } = await run('opencode-v1-stray-write.jsonl')
    expect(refused).toEqual(['fs/write_text_file'])
    const diff = updates.flatMap(update => update.kind === 'tool-call' ? update.patch.content ?? [] : []).find(item => item.type === 'diff')
    expect(diff).toMatchObject({ path: '/workspace/project/edit.txt', oldText: 'before', newText: 'approved' })
    expect(answered).toEqual([
      { outcome: { outcome: 'selected', optionId: 'once' } },
      { outcome: { outcome: 'selected', optionId: 'reject' } },
    ])
  })
})

describe('Grok, as recorded', () => {
  it('refuses its own extension methods without ending the turn', async () => {
    const { updates, end, refused } = await run('s5-plan-approved.jsonl')
    expect(refused).toEqual(['_x.ai/ask_user_question', '_x.ai/exit_plan_mode'])
    const inputs = updates.flatMap(update => update.kind === 'tool-call' && update.patch.rawInput !== undefined ? [update.patch.rawInput] : [])
      .filter(input => Object.keys(input as object).length > 0)
    expect(inputs.map(input => (input as { variant?: unknown }).variant)).toContain('ExitPlanMode')
    expect(inputs.some(input => Array.isArray((input as { questions?: unknown }).questions))).toBe(true)
    expect(end).toEqual({ stopReason: 'end_turn' })
  })
})

describe('Google Antigravity, as recorded', () => {
  it('keeps its retry notices out of the reply and reports them as retries', async () => {
    const profiled = await run('antigravity-v1.5.9-empty-output-retries.jsonl', { agent: 'antigravity-acp', profiles: [ANTIGRAVITY_PROFILE] })
    // The capture: two empty replies it announced, then the answer of the model behind it.
    expect(kinds(profiled.updates)).toEqual(['state', 'usage', 'other', 'usage', 'message-chunk', 'usage', 'state'])
    expect(profiled.updates.filter(update => update.kind === 'usage').map(update => update.kind === 'usage' && update.usage)).toEqual([
      { used: 0, size: 1048576 }, { used: 10, size: 1048576 }, { used: 15, size: 1048576 },
    ])
    expect(profiled.updates.find(update => update.kind === 'message-chunk')).toMatchObject({ content: { text: 'Hello from fake model.' } })
    expect(profiled.end).toEqual({ stopReason: 'end_turn', retries: ['the model produced invalid output', 'the model produced invalid output'] })
    const plain = await run('antigravity-v1.5.9-empty-output-retries.jsonl')
    expect(kinds(plain.updates).filter(kind => kind === 'message-chunk')).toHaveLength(3)
    expect(plain.end).toEqual({ stopReason: 'end_turn' })
  })
})
