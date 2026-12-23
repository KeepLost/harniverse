// Proves the notice is real Loader composition and not unit-test wiring: a
// cordis.yml booted through the real Loader records the notice after a
// committed compaction.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import * as CompactionNotice from '@deepseek-ai/dsh-compaction-notice'

const SOURCE = '@deepseek-ai/dsh-compaction-notice'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Boot a cordis.yml carrying the session store, the token meter, and the notice. */
async function boot(): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-compaction-notice-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-session'",
    "- name: '@deepseek-ai/dsh-token-meter'",
    "- name: '@deepseek-ai/dsh-compaction-notice'",
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-token-meter', TokenMeter],
    ['@deepseek-ai/dsh-compaction-notice', CompactionNotice],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  return ctx
}

describe('compaction-notice loader composition', () => {
  it('records the notice after a committed compaction through the real Loader composition', async () => {
    const ctx = await boot()
    const session = ctx.sessions.create(SessionId('loader-notice'))
    session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 64_000 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'earlier turn '.repeat(200) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const compactionId = CompactionId('loader')
    session.append('compaction/start', { compactionId, turn: null })
    session.append('compaction/end', { compactionId, turn: null })
    const left = ctx.tokenMeter.measure(session).totalTokens
    await new Promise<void>((resolve) => { queueMicrotask(resolve) })

    const tail = session.events.slice(-2)
    expect(tail.map(event => event.type)).toEqual(['compaction/end', 'user/message'])
    const notice = tail[1]
    expect(notice?.type).toBe('user/message')
    if (notice?.type !== 'user/message') return
    expect(notice.data.source).toMatchObject({
      kind: 'plugin', plugin: SOURCE, form: 'system-injection', usedTokens: left,
    })
    const block = notice.data.content[0]
    expect(block?.type === 'text' ? block.text : '').toContain('Context window limit: 64,000 tokens,')
  })
})
