/**
 * Real Loader composition: the Loader with the resolver row, dummy plugin rows, a group, and the agent registry.
 * Nothing of the Loader is faked; only the dummy plugins are.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader, { type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import Group from '@deepseek-ai/cordis-plugin-group'
import AgentRegistry, { agentEvents, type Agent, type PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import PluginReferenceResolver from '@deepseek-ai/dsh-plugin-reference'

const dummy = (id: string) => ({ name: id, inject: [], apply: (): void => {} })
const modules = new Map<string, unknown>([
  ['@deepseek-ai/dsh-plugin-reference', PluginReferenceResolver],
  ['@deepseek-ai/dsh-agent', AgentRegistry],
  ['@deepseek-ai/dsh-session', SessionStore],
  ['test-alpha', dummy('test-alpha')],
  ['@scope/dsh-beta', dummy('dsh-beta')],
  ['dsh-gamma', dummy('dsh-gamma')],
])
let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function load(row: string[] = []): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-plugin-reference-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-plugin-reference'", ...row,
    '- id: agent', "  name: '@deepseek-ai/dsh-agent'",
    '- id: sessions', "  name: '@deepseek-ai/dsh-session'",
    '- id: alpha', '  name: test-alpha',
    '- id: beta', "  name: '@scope/dsh-beta'", '  disabled: true',
    '- id: nested', '  name: cordis:group', '  group: true', '  config:',
    '    - id: gamma', '      name: dsh-gamma',
    '',
  ].join('\n'))
  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  context.loader.builtins.group = Group
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  // The app pins the bootstrap include's id; its children are then addressed as `include:<row id>`.
  const rootInclude: EntryOptions = { id: 'include', name: 'cordis:include', config: { path: pathToFileURL(configPath).href } }
  await context.loader.create(rootInclude)
  await context.loader.await()
  for (const entry of context.loader.entries()) {
    if (!entry.disabled && entry.fiber !== undefined && entry.fiber.state === FiberState.FAILED) await entry.fiber.await()
  }
  return context
}

const signal = (): AbortSignal => new AbortController().signal

/** One agent over a fresh session, as the loop would hand the pre-step waterfall. */
function agentOf(ctx: Context): Agent {
  const session = ctx.sessions.create(SessionId('session-target'))
  return { id: session.id, session, ctx } as Agent
}

/** Run the pre-step waterfall over `messages` with an admitting downstream. */
async function preStep(ctx: Context, messages: UserMessage[]): Promise<PreStepDecision> {
  const agent = agentOf(ctx)
  return await agentEvents(ctx, agent).waterfall(
    'agent/pre-step', { messages, turn: 1, step: 1, signal: signal() },
    async () => ({ kind: 'enter' as const, messages }),
  )
}

const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

describe('real Loader composition', () => {
  it('offers every loaded package once through the candidates Remote, filtered by the query', async () => {
    const ctx = await load(['  config:', '    candidateLimit: 2'])
    const all = await ctx.pluginReferenceResolver.candidates('', signal())
    expect(all.map(candidate => candidate.mention)).toEqual([
      '@[agent](dsh-plugin:@deepseek-ai/dsh-agent)', '@[beta](dsh-plugin:@scope/dsh-beta)',
    ])
    expect(all[0]?.description).toBe('include:agent')
    expect(await ctx.pluginReferenceResolver.candidates('ALPHA', signal())).toEqual([
      { packageName: 'test-alpha', label: 'test-alpha', description: 'include:alpha', mention: '@[test-alpha](dsh-plugin:test-alpha)' },
    ])
    expect(await ctx.pluginReferenceResolver.candidates('dsh-gamma', signal())).toEqual([
      { packageName: 'dsh-gamma', label: 'gamma', description: 'include:gamma', mention: '@[gamma](dsh-plugin:dsh-gamma)' },
    ])
    const aborted = new AbortController()
    aborted.abort(new Error('menu closed'))
    await expect(ctx.pluginReferenceResolver.candidates('', aborted.signal)).rejects.toThrow('menu closed')
  })

  it('prepends one context message per citing user message after downstream admission', async () => {
    const ctx = await load()
    const message = user('use @[Alpha](dsh-plugin:test-alpha), @[Missing](dsh-plugin:dsh-missing), and @[Alpha](dsh-plugin:test-alpha)')
    const decision = await preStep(ctx, [message])
    expect(decision.kind).toBe('enter')
    const messages = decision.kind === 'enter' ? decision.messages : []
    expect(messages).toHaveLength(2)
    expect(messages[1]?.source.kind).toBe('user')
    expect(messages[1]?.content).toEqual([{ type: 'text', text: 'use @Alpha, @Missing, and @Alpha' }])
    expect(Object.isFrozen(messages[1])).toBe(true)
    expect(messages[0]?.source).toEqual({
      kind: 'plugin-reference', form: 'recall', version: 1,
      packages: [{ packageName: 'test-alpha', label: 'Alpha' }, { packageName: 'dsh-missing', label: 'Missing' }],
    })
    const text = (messages[0]?.content[0] as { text: string }).text
    expect(text).toContain('"plugins": [')
    expect(text).toContain('"packageName": "test-alpha",\n      "label": "Alpha",\n      "rowCount": 1,\n      "rows": [\n        {\n          "entryId": "include:alpha",\n          "enabled": true,\n          "fiberPhase": "active"')
    expect(text).toContain('"packageName": "dsh-missing",\n      "label": "Missing",\n      "rowCount": 0,\n      "rows": [],\n      "error": "not loaded in this composition"')
    expect(text).not.toContain('additional plugin reference')
  })

  it('rewrites only the text blocks of a citing message', async () => {
    const ctx = await load()
    const mixed = createUserMessage({
      content: [{ type: 'reasoning', text: 'unspoken @[Alpha](dsh-plugin:test-alpha)' }, { type: 'text', text: 'use @[Alpha](dsh-plugin:test-alpha)' }],
      source: { kind: 'user' },
    })
    const decision = await preStep(ctx, [mixed])
    expect(decision.kind).toBe('enter')
    const messages = decision.kind === 'enter' ? decision.messages : []
    expect(messages.map(message => message.source.kind)).toEqual(['plugin-reference', 'user'])
    expect(messages[1]?.content).toEqual([
      { type: 'reasoning', text: 'unspoken @[Alpha](dsh-plugin:test-alpha)' },
      { type: 'text', text: 'use @Alpha' },
    ])
    expect(messages[0]?.source).toMatchObject({ packages: [{ packageName: 'test-alpha', label: 'Alpha' }] })
  })

  it('counts the citations beyond maxReferences and leaves other messages untouched', async () => {
    const ctx = await load(['  config:', '    maxReferences: 1'])
    const cites = ['a', 'b'].map(name => `@[${name}](dsh-plugin:dsh-${name})`).join(' ')
    const plain = user('no citation here, only dsh-plugin:dsh-a')
    const plugin = createUserMessage({ content: [{ type: 'text', text: cites }], source: { kind: 'plugin', plugin: 'x', form: 'instructions' } })
    const decision = await preStep(ctx, [user(cites), plain, plugin])
    expect(decision.kind).toBe('enter')
    const messages = decision.kind === 'enter' ? decision.messages : []
    expect(messages.map(message => message.source.kind)).toEqual(['plugin-reference', 'user', 'user', 'plugin'])
    expect(messages[2]).toBe(plain)
    expect(messages[3]).toBe(plugin)
    const contextText = (messages[0]?.content[0] as { text: string }).text
    expect(contextText).toContain('"packageName": "dsh-a"')
    expect(contextText).not.toContain('"packageName": "dsh-b"')
    expect(contextText).toContain('The message omitted 1 additional plugin reference(s).')
  })

  it('passes a downstream rejection through without touching its messages', async () => {
    const ctx = await load()
    const agent = agentOf(ctx)
    const rejection: PreStepDecision = { kind: 'reject' }
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/pre-step', { messages: [user('@[Alpha](dsh-plugin:test-alpha)')], turn: 1, step: 1, signal: signal() },
      async () => rejection,
    )).resolves.toBe(rejection)
  })
})
