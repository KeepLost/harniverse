// @vitest-environment jsdom
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { apply as applyContextMenu, inject as injectContextMenu } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { apply, inject } from '../src/client/index.ts'

// The test frame changes the real current Session without depending on a feature Header.
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'test.sessionLogExport.session': { kind: 'single'; scope: 'session' }
  }
}

function SessionView({ sessionId }: { sessionId: SessionId }) {
  return <article>{sessionId}</article>
}

const CHILDREN = {
  'shell.overlay': { kind: 'list', scope: 'root' },
  'test.sessionLogExport.session': { kind: 'single', scope: 'session' },
} as const

function Frame({ renderSlot }: PropsRenderSlots<'shell.overlay' | 'test.sessionLogExport.session'>) {
  return <>
    {renderSlot('test.sessionLogExport.session', {})}
    {renderSlot('shell.overlay', { rightMode: 'details', rightOpen: false, rightDrawer: false })}
  </>
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('keeps the export overlay across real Session rebinding and removes it when its plugin unloads', async () => {
  const runtime = await SlotTestRuntime.create()
  onTestFinished(() => runtime.dispose())
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.provide('locale', locale)
  runtime.slots.installLocale(locale)
  locale.setLocale('en')
  const firstId = await runtime.sessions.add({ id: 'first-export-session' })
  const secondId = await runtime.sessions.add({ id: 'second-export-session' }, { current: false })
  await runtime.root.declare(CHILDREN, Frame)
  await runtime.mount({ inject: [...injectContextMenu], apply: applyContextMenu })
  await runtime.mount({
    inject: ['slots'],
    apply(scope) { scope.slots.register({ name: 'test.sessionLogExport.session' }, SessionView) },
  })
  const plugin = await runtime.mount({ apply, inject })
  runtime.renderRoot()
  const gates = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
  const signals: AbortSignal[] = []
  vi.stubGlobal('fetch', vi.fn((_input: string | URL, init?: RequestInit) => {
    const gate = gates[signals.length]
    if (gate === undefined || init?.signal == null) throw new Error('Unexpected preflight')
    const signal = init.signal
    signals.push(signal)
    const abort = () => { gate.reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    return gate.promise.finally(() => { signal.removeEventListener('abort', abort) })
  }))
  const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const menu = runtime.ctx.contextMenus.resolve({ kind: 'sessionHeader', value: { sessionId: firstId } })
  act(() => { menu.select('session-log-download.export/download') })
  const modal = await screen.findByRole('dialog', { name: 'Exporting Session' })
  expect(modal.textContent).toContain(firstId)
  await act(async () => { await runtime.sessions.setCurrent(secondId) })
  expect(screen.getByRole('article').textContent).toBe(secondId)
  expect(screen.getByRole('dialog')).toBe(modal)
  expect(modal.textContent).not.toContain(secondId)
  act(() => { runtime.ctx.emit('command/executed', secondId, 'export', { kind: 'success' }) })
  expect(signals).toHaveLength(2)
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!)
  expect(signals[0]?.aborted).toBe(false)
  expect(screen.getByRole('dialog').textContent).toContain(secondId)
  const pendingFirst = runtime.ctx.sessionLogDownload.download(firstId)
  await act(async () => { gates[0]!.resolve(new Response('zip')); await pendingFirst })
  expect(save).toHaveBeenCalledOnce()
  expect(screen.getByRole('dialog').textContent).toContain(secondId)
  await plugin.dispose()
  expect(signals[1]?.aborted).toBe(true)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(menu.source.getSnapshot()).toEqual([])
  expect(runtime.slots.entries('shell.overlay').map(row => row.options.id)).toEqual(['context-menu'])
  expect(save).toHaveBeenCalledOnce()
})
