/**
 * The handshakes and the session options real agents reported, read by the
 * same code that reads them live, and every recorded update of the corpus
 * through the normalizer.
 */
import { readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { KNOWN_AGENT_PROFILES, normalizeUpdate, parseSessionUpdate, readConfigOptions, readSessionModes, selectProfile } from '../src/index.ts'
import { readHandshake } from '../src/binding.ts'
import { run, tape } from './wire-tape.ts'

describe('what real agents reported at the handshake', () => {
  it('Google Antigravity 1.4.3: its sessions, its accounts, and its options', () => {
    const { initialize, session, high, legacy } = tape('antigravity-v1.4.3-options.json')[0]!.message as never as {
      initialize: Record<string, unknown>
      session: { modes: unknown; configOptions: unknown }
      high: { configOptions: unknown }
      legacy: { configOptions: unknown }
    }
    const handshake = readHandshake(1, initialize)
    expect(handshake).toMatchObject({
      protocolVersion: 1,
      name: 'antigravity-acp',
      version: '1.4.3',
      capabilities: { resume: true, list: true, close: false, prompt: { image: true, audio: true, embeddedContext: true } },
    })
    expect(handshake.authMethods).toHaveLength(4)
    expect(handshake.authMethods.slice(0, 2).map(method => [method.id, method.kind])).toEqual([['oauth-personal', 'agent'], ['oauth-business', 'agent']])
    expect(selectProfile({ profiles: KNOWN_AGENT_PROFILES, pinned: undefined, agentName: handshake.name })).toBe(KNOWN_AGENT_PROFILES[0])
    expect(readSessionModes(session.modes)).toMatchObject({ current: 'default', available: [
      { id: 'default', name: 'Default' }, { id: 'auto_edit', name: 'Auto Edit' }, { id: 'yolo', name: 'YOLO' },
    ] })
    const of = (value: unknown) => readConfigOptions(value)?.map(option =>
      [option.id, option.category, option.currentValue, option.options?.map(choice => choice.value)])
    expect(of(high.configOptions)).toEqual([
      ['model', 'model', 'gemini-3.1-pro', ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.1-pro']],
      ['thinking_level', 'thought_level', 'high', ['low', 'high']],
      ['mode', 'mode', 'default', ['default', 'auto_edit', 'yolo']],
    ])
    expect(of(legacy.configOptions)?.[1]).toEqual(['thinking_level', 'thought_level', 'medium', ['low', 'medium', 'high']])
  })

  it('Grok 1.0.70: what it can do, and how a person signs in', () => {
    const result = tape('grok-v1.0.70-initialize.jsonl')[0]!.message.result
    const handshake = readHandshake(1, result)
    expect(handshake.capabilities).toEqual({
      resume: true, list: true, close: true, prompt: { image: true, audio: false, embeddedContext: true },
    })
    expect(handshake.authMethods.map(method => [method.id, method.name])).toEqual([['grok.com', 'Grok']])
    expect(selectProfile({ profiles: KNOWN_AGENT_PROFILES, pinned: undefined, agentName: 'grok' })).toBeUndefined()
  })
})

describe('oh-my-pi 17, as recorded', () => {
  it('reports its titles, its commands, and its cost across two prompts of one session', async () => {
    const { updates, end } = await run('omp-v17-reply-after-thought.jsonl')
    expect(updates.filter(update => update.kind === 'session-info').map(update => update.kind === 'session-info' && update.title)).toEqual([
      'Captured conversation', 'Captured conversation', 'Captured conversation',
    ])
    const commands = updates.find(update => update.kind === 'commands')
    expect(commands?.kind === 'commands' && commands.commands.map(command => command.name)).toEqual(expect.arrayContaining(['model', 'fast']))
    const fast = commands?.kind === 'commands' ? commands.commands[1] : undefined
    expect(fast).toMatchObject({ name: 'fast', description: 'Toggle fast mode' })
    expect(typeof fast?.inputHint).toBe('string')
    expect(updates.filter(update => update.kind === 'usage').map(update => update.kind === 'usage' && update.usage.cost?.amount)).toEqual([0.01079, 0.11527])
    expect(end).toEqual({ stopReason: 'end_turn' })
  })
})

describe('every recorded update', () => {
  it('reads into the normalized vocabulary without a throw', () => {
    let total = 0
    const kinds = new Set<string>()
    for (const name of readdirSync(new URL('./fixtures/wire/', import.meta.url)).filter(file => file.endsWith('.jsonl'))) {
      for (const record of tape(name)) {
        const message = record.message
        if (record.direction !== 'in' || message.method !== 'session/update') continue
        const envelope = parseSessionUpdate(message.params)
        expect(envelope).toBeDefined()
        kinds.add(envelope!.update.kind)
        total += 1
      }
    }
    expect(total).toBe(337)
    expect([...kinds].sort()).toEqual(['commands', 'config', 'message-chunk', 'other', 'session-info', 'thought-chunk', 'tool-call', 'usage'])
    expect(normalizeUpdate({ sessionUpdate: 'agent_message_chunk' }).kind).toBe('other')
  })
})
