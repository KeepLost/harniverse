/**
 * ui-tool browser half against a real SlotRegistry: the services it binds,
 * the keyed views it registers (the command-first bash row and the job_output
 * card among them), the wire face each registration hands its row off the
 * connection handle, and the teardown that removes them (HMR safety).
 */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { stubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import { apply, inject } from '../src/client/apply.ts'
import { bashToolviewSample } from '../src/client/tool/toolviews/bash-sample.tsx'
import { jobOutputToolview } from '../src/client/tool/toolviews/job-output-row.tsx'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose()
})

/** A connection handle whose api carries the job and artifact faces the rows read. */
function connectionApi(): { jobs: Record<string, unknown>; artifacts: Record<string, unknown>; settings: object } {
  return {
    settings: {},
    jobs: { follow: vi.fn(), kill: vi.fn(), readOutput: vi.fn() },
    artifacts: { read: vi.fn() },
  }
}

/** Boot the browser half over a real slot tree that declares the chat node hole. */
async function bench(api = connectionApi()): Promise<{ ctx: Context; fiber: ReturnType<Context['plugin']> }> {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'conversation.chat.node': { kind: 'keyed', scope: 'session' },
      'conversation.details.tool': { kind: 'single', scope: 'session' },
    },
  } as never, () => null)
  // The locale plugin binds a settings scope, which reads the connection handle
  // and the forwarded-event port.
  ctx.provide('connection', { api, isLoopback: false } as never)
  ctx.provide('remote', { $on: () => () => {} } as never)
  ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope } as never)
  ctx.provide('conversation', {
    sentUserText: { mask: { getSnapshot: () => ((text: string) => text), subscribe: () => () => {} } },
  } as never)
  await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  const handle = { ctx, fiber }
  cleanups.push(async () => { await handle.fiber.dispose() })
  return handle
}

/** One keyed registration, read the way the outlet would. */
function keyedEntry(ctx: Context, slot: Parameters<SlotRegistry['entries']>[0], key: string): {
  inject?: ((...args: never[]) => Record<string, unknown>) | undefined
} {
  const entry = ctx.slots.entries(slot).find(candidate => candidate.options.key === key)
  if (entry === undefined) throw new Error(`no ${slot} entry keyed ${key}`)
  return entry
}

describe('ui-tool browser half', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['slots', 'locale', 'conversation', 'connection'])
    expect(bashToolviewSample.inject).toEqual(['slots', 'connection'])
    expect(jobOutputToolview.inject).toEqual(['slots'])
  })

  it('registers the command-first bash row and the job_output card into the keyed view hole', async () => {
    const { ctx } = await bench()
    const keys = ctx.slots.entries('tool.call.toolview').map(entry => entry.options.key)
    expect(keys).toEqual(expect.arrayContaining(['bash', 'job_output', 'read', 'grep', 'glob']))
  })

  it('hands the bash row exactly the job and artifact faces off the connection', async () => {
    const api = connectionApi()
    const { ctx } = await bench(api)
    const face = keyedEntry(ctx, 'tool.call.toolview', 'bash').inject!()
    expect(face).toEqual({ api: { jobs: api.jobs, artifacts: api.artifacts } })
    // One identity across renders: the inject face never breaks the row's memoization.
    expect(keyedEntry(ctx, 'tool.call.toolview', 'bash').inject!()).toBe(face)
  })

  it('hands the job_output card the document opener alone, and the tree the same face as the bash row', async () => {
    const api = connectionApi()
    const { ctx } = await bench(api)
    const face = keyedEntry(ctx, 'tool.call.toolview', 'job_output').inject!()
    expect(Object.keys(face)).toEqual(['openDocument'])
    // No workbench composed in: the opener reports the request as not taken.
    expect((face.openDocument as (...args: unknown[]) => boolean)('s1', '/tmp/dsh-job-output.txt', () => {})).toBe(false)
    // One identity across renders: the inject face never breaks the row's memoization.
    expect(keyedEntry(ctx, 'tool.call.toolview', 'job_output').inject!()).toBe(face)
    const tree = keyedEntry(ctx, 'conversation.chat.node', 'tool-call').inject!()
    expect(tree.api).toEqual({ jobs: api.jobs, artifacts: api.artifacts })
    expect(tree.tTool).toBeTypeOf('function')
    expect(tree.hooks).toBeTypeOf('object')
  })

  it('routes the job_output card\'s document request through the optional workbench opener', async () => {
    const open = vi.fn().mockReturnValue(true)
    const { ctx } = await bench()
    // Provided after the card registered: the face reads the service at click time.
    ctx.provide('chatDocumentOpener', { open } as never)
    const { openDocument } = keyedEntry(ctx, 'tool.call.toolview', 'job_output').inject!() as {
      openDocument: (...args: unknown[]) => boolean
    }
    const fallback = () => {}
    expect(openDocument('s1', '/tmp/dsh-job-output.txt', fallback)).toBe(true)
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith('s1', '/tmp/dsh-job-output.txt', fallback)
  })

  it('keeps the settings face off the rows: they see the two faces they read, not the whole client', async () => {
    const api = connectionApi()
    const { ctx } = await bench(api)
    const { api: face } = keyedEntry(ctx, 'tool.call.toolview', 'bash').inject!() as { api: Record<string, unknown> }
    expect(Object.keys(face)).toEqual(['jobs', 'artifacts'])
  })

  it('hands the details renderer the text mask hook alone, and the image gallery its seat', async () => {
    const { ctx } = await bench()
    const details = ctx.slots.entries('conversation.details.tool')[0]
    const injected = (details as unknown as { inject: () => Record<string, unknown> }).inject()
    expect(Object.keys(injected)).toEqual(['hooks'])
    expect(Object.keys(injected.hooks as object)).toEqual(['textMask'])
    expect(ctx.slots.entries('conversation.details.tool.images').map(entry => entry.options.priority)).toEqual([100])
  })

  it('tears every registration down with the fiber (HMR safety)', async () => {
    const { ctx, fiber } = await bench()
    expect(ctx.slots.entries('tool.call.toolview')).not.toHaveLength(0)
    expect(ctx.slots.entries('conversation.chat.node').map(entry => entry.options.key)).toContain('tool-call')
    await fiber.dispose()
    expect(ctx.slots.entries('tool.call.toolview')).toHaveLength(0)
    expect(ctx.slots.entries('conversation.chat.node').map(entry => entry.options.key)).not.toContain('tool-call')
  })
})
