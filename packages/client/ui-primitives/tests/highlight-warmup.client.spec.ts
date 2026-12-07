// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

const shiki = vi.hoisted(() => ({ created: 0 }))

vi.mock('shiki/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('shiki/core')>()
  return {
    ...actual,
    createHighlighterCoreSync: (...args: Parameters<typeof actual.createHighlighterCoreSync>) => {
      shiki.created += 1
      return actual.createHighlighterCoreSync(...args)
    },
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.resetModules()
  shiki.created = 0
})

describe('highlighter warm-up', () => {
  it('builds the highlighter in the first idle period instead of a task queued at module load', async () => {
    const idle: (() => void)[] = []
    vi.stubGlobal('requestIdleCallback', vi.fn((callback: () => void) => { idle.push(callback); return idle.length }))
    const timeout = vi.spyOn(globalThis, 'setTimeout')

    const { highlightToHtml } = await import('../src/markdown/highlight.ts')

    expect(timeout).not.toHaveBeenCalled()
    expect(idle).toHaveLength(1)
    expect(shiki.created).toBe(0)
    idle[0]!()
    expect(shiki.created).toBe(1)
    expect(highlightToHtml('const a = 1', 'ts')).toContain('<pre class="shiki')
    expect(shiki.created).toBe(1)
  })

  it('falls back to one deferred task where the runtime has no idle callbacks', async () => {
    vi.stubGlobal('requestIdleCallback', undefined)
    const queued: (() => void)[] = []
    let released = false
    const timeout = vi.fn((callback: () => void) => {
      queued.push(callback)
      return { unref: () => { released = true } }
    })
    vi.stubGlobal('setTimeout', timeout)

    const { highlightToHtml } = await import('../src/markdown/highlight.ts')

    expect(timeout).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 0)
    // The Node-only release keeps a non-browser import from pinning the event loop.
    expect(released).toBe(true)
    expect(shiki.created).toBe(0)
    queued[0]!()
    expect(shiki.created).toBe(1)
    expect(highlightToHtml('const a = 1', 'ts')).toContain('<pre class="shiki')
  })
})
