// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { SlotRegistry, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { apply as applyContextMenu, inject as injectContextMenu } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { SessionMarkdownCopyToast } from '../src/client/CopyToast.tsx'
import type { SessionMarkdownCopyToastInjected } from '../src/client/CopyToast.tsx'
import { SessionLogDownloadDialog, type SessionLogDownloadDialogInjected } from '../src/client/Dialog.tsx'
import { apply, inject } from '../src/client/index.ts'

const SID = 'session-export-apply' as SessionId

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function declare(slots: SlotRegistry): () => void {
  return slots.register({
    name: 'root',
    children: {
      'conversation.session.header.actions': { kind: 'list', scope: 'session' },
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      // The context-menu plugin declares `contextMenu.icon` under its own overlay entry.
      'shell.overlay': { kind: 'list', scope: 'root' },
    },
  } as never, () => null)
}

function injectedOf(entry: { inject?: ((...args: never[]) => object) | undefined } | undefined): object {
  if (entry?.inject === undefined) throw new Error('slot entry has no injection')
  return entry.inject()
}

function entryOf(slots: SlotRegistry, name: 'shell.overlay', id: string) {
  return slots.entries(name).find(row => row.options.id === id)
}

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  const declaration = declare(slots)
  ctx.provide('locale', new LocaleRuntime(ctx))
  ctx.locale.setLocale('en')
  const menuFiber = ctx.plugin({ inject: [...injectContextMenu], apply: applyContextMenu })
  await menuFiber.await()
  const menu = () => ctx.contextMenus.resolve({ kind: 'sessionHeader', value: { sessionId: SID } })
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, slots, declaration, fiber, menuFiber, menu }
}

describe('session-log-download browser plugin', () => {
  it('contributes exactly three Header menu actions in order and nothing to the Session-row menu', async () => {
    const b = await bench()
    const menu = b.menu()
    expect(b.slots.entries('contextMenu.icon').map(row => row.options.key)).toEqual([
      'session-log-download.copy', 'session-log-download.download',
    ])
    expect(menu.source.getSnapshot().map(row => [row.label, row.icon?.key])).toEqual([
      ['Copy Session as Markdown', 'session-log-download.copy'],
      ['Download session log', 'session-log-download.download'],
      ['Copy Session ID', 'session-log-download.copy'],
    ])
    const session = b.ctx.contextMenus.resolve({ kind: 'session', value: { sessionId: SID, displayTitle: 'Captured' } })
    expect(session.source.getSnapshot()).toEqual([])
    session.dispose()
    menu.dispose()
    await b.fiber.dispose()
    await b.menuFiber.dispose()
  })

  it('copies the Session id through the clipboard helper and reports both outcomes through the menu notice', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    onTestFinished(() => { Reflect.deleteProperty(navigator, 'clipboard') })
    const b = await bench()
    const notice = vi.spyOn(b.ctx.contextMenus, 'notify')
    b.menu().select('session-log-download.export/copyId')
    await vi.waitFor(() => { expect(notice).toHaveBeenCalledWith('Session ID copied.', true) })
    expect(writeText).toHaveBeenCalledExactlyOnceWith(SID)

    writeText.mockRejectedValue(new Error('denied'))
    b.menu().select('session-log-download.export/copyId')
    await vi.waitFor(() => { expect(writeText).toHaveBeenCalledTimes(2) })
    await vi.waitFor(() => {
      expect(notice).toHaveBeenLastCalledWith('Could not write to the clipboard. Check clipboard permission and try again.', false)
    })
    await b.fiber.dispose()
    await b.menuFiber.dispose()
  })

  it('provides one controller and root overlays without contributing a Header entry', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })))
    const b = await bench()
    expect(inject).toEqual(['slots', 'locale', 'contextMenus'])
    expect(b.ctx.sessionLogDownload).toBeDefined()
    expect(b.slots.entries('conversation.session.header.actions')).toHaveLength(0)
    expect(b.slots.entries('conversation.session.header.utilities')).toHaveLength(0)
    const entry = entryOf(b.slots, 'shell.overlay', 'session-log-download')
    expect(entry?.component).toBe(SessionLogDownloadDialog)
    expect(entry?.options).toMatchObject({ id: 'session-log-download' })
    expect(entry?.locale).toBe('session-log-download')
    const injected = injectedOf(entry) as SessionLogDownloadDialogInjected
    await b.ctx.sessionLogDownload.download(SID)
    expect(b.ctx.sessionLogDownload.store.getSnapshot().bySession[SID]?.status).toBe('error')
    injected.dismiss(SID)
    expect(b.ctx.sessionLogDownload.store.getSnapshot().bySession[SID]?.open).toBe(false)

    const overlay = entryOf(b.slots, 'shell.overlay', 'session-log-download.copy-toast')
    expect(overlay?.component).toBe(SessionMarkdownCopyToast)
    expect(overlay?.options).toMatchObject({ id: 'session-log-download.copy-toast' })
    expect(overlay?.locale).toBe('session-log-download')
    const overlayInjected = injectedOf(overlay) as SessionMarkdownCopyToastInjected
    b.menu().select('session-log-download.export/copy')
    await vi.waitFor(() => { expect(overlayInjected.hooks.sessionMarkdownCopy.getSnapshot().notice?.kind).toBe('preparationFailed') })
    overlayInjected.dismiss()
    expect(overlayInjected.hooks.sessionMarkdownCopy.getSnapshot().notice).toBeNull()

    const retained = b.menu()
    await b.fiber.dispose()
    expect(retained.source.getSnapshot()).toEqual([])
    expect(b.menu().source.getSnapshot()).toEqual([])
    expect(b.slots.entries('contextMenu.icon')).toHaveLength(0)
    expect(b.slots.entries('conversation.session.header.utilities')).toHaveLength(0)
    expect(entryOf(b.slots, 'shell.overlay', 'session-log-download')).toBeUndefined()
    expect(entryOf(b.slots, 'shell.overlay', 'session-log-download.copy-toast')).toBeUndefined()
    await b.menuFiber.dispose()
  })

  it('disables only the occupied export rows during a download and a copy', async () => {
    const download = Promise.withResolvers<Response>(), copy = Promise.withResolvers<Response>()
    const fetcher = vi.fn((input: string | URL) => {
      const url = input instanceof URL ? input : new URL(input)
      return url.pathname.endsWith('session.markdown') ? copy.promise : download.promise
    })
    vi.stubGlobal('fetch', fetcher)
    const b = await bench()
    const menu = b.menu()
    expect(menu.source.getSnapshot().map(row => row.disabled)).toEqual([false, false, undefined])
    b.menu().select('session-log-download.export/download')
    expect(menu.source.getSnapshot().map(row => [row.label, row.disabled === true])).toEqual([
      ['Copy Session as Markdown', false], ['Download session log', true], ['Copy Session ID', false],
    ])
    b.menu().select('session-log-download.export/download')
    expect(fetcher).toHaveBeenCalledOnce()
    b.menu().select('session-log-download.export/copy')
    expect(menu.source.getSnapshot().map(row => row.disabled === true)).toEqual([true, true, false])
    b.menu().select('session-log-download.export/copy')
    expect(fetcher).toHaveBeenCalledTimes(2)
    download.resolve(new Response('', { status: 500 }))
    copy.resolve(new Response('', { status: 500 }))
    await vi.waitFor(() => { expect(menu.source.getSnapshot().every(row => !row.disabled)).toBe(true) })
    expect(b.ctx.sessionLogDownload.store.getSnapshot().bySession[SID]).toMatchObject({ open: true, status: 'error' })
    const face = injectedOf(entryOf(b.slots, 'shell.overlay', 'session-log-download.copy-toast')) as SessionMarkdownCopyToastInjected
    expect(face.hooks.sessionMarkdownCopy.getSnapshot().notice?.kind).toBe('preparationFailed')
    b.ctx.locale.setLocale('zh')
    expect(menu.source.getSnapshot().map(row => row.label))
      .toEqual(['复制会话为 Markdown', '下载 Session 日志', '复制 Session ID'])
    menu.dispose()
    await b.fiber.dispose()
    await b.menuFiber.dispose()
  })

  it('downloads only for an export execution acknowledged by this browser client', async () => {
    const fetcher = vi.fn(async () => new Response('', { status: 500 }))
    vi.stubGlobal('fetch', fetcher)
    const first = await bench()
    const second = await bench()

    first.ctx.emit('command/executed', SID, 'plan', { kind: 'success' })
    expect(fetcher).not.toHaveBeenCalled()
    first.ctx.emit('command/executed', SID, 'export', { kind: 'error', text: 'bad path' })
    expect(fetcher).not.toHaveBeenCalled()
    first.ctx.emit('command/executed', SID, 'export', { kind: 'success' })
    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledOnce()
      expect(first.ctx.sessionLogDownload.store.getSnapshot().bySession[SID]?.status).toBe('error')
    })
    expect(second.ctx.sessionLogDownload.store.getSnapshot().bySession[SID]).toBeUndefined()

    await first.fiber.dispose()
    await first.menuFiber.dispose()
    await second.fiber.dispose()
    await second.menuFiber.dispose()
  })

  it('re-registers the icons and root overlays after their declaring slot collapses and returns', async () => {
    const b = await bench()
    b.declaration()
    expect(b.slots.entries('conversation.session.header.utilities')).toHaveLength(0)
    expect(b.slots.entries('shell.overlay')).toHaveLength(0)
    expect(b.slots.entries('contextMenu.icon')).toHaveLength(0)
    const menuFiber = b.menuFiber
    const redeclare = declare(b.slots)
    await Promise.resolve()
    expect(b.slots.entries('conversation.session.header.utilities')).toHaveLength(0)
    expect(entryOf(b.slots, 'shell.overlay', 'session-log-download')?.component).toBe(SessionLogDownloadDialog)
    expect(entryOf(b.slots, 'shell.overlay', 'session-log-download.copy-toast')?.component).toBe(SessionMarkdownCopyToast)
    expect(b.slots.entries('contextMenu.icon')).toHaveLength(2)
    redeclare()
    await b.fiber.dispose()
    await menuFiber.dispose()
  })
})
