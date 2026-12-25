// @vitest-environment jsdom
// PagedTextViewer: one complete text read page by page inside a modal — the
// first-page load and its loading state, ANSI-colored rendering, sequential
// load-more from the previous page's position, an inline error with retry,
// copy of everything loaded, the wrap toggle, and the three close paths.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PagedTextViewer, type PagedTextPage, type PagedTextViewerProps } from '../src/index.ts'

const ESC = '\u001b'
const TITLE = 'pnpm run build'
const LABELS: PagedTextViewerProps['labels'] = {
  close: '关闭',
  copy: '复制',
  copied: '复制成功',
  wrap: '自动换行',
  unwrap: '不换行',
  loadMore: '加载更多',
  loading: '加载中…',
  error: message => `加载失败：${message}`,
}

afterEach(cleanup)

function mount(load: PagedTextViewerProps['load'], over: Partial<PagedTextViewerProps> = {}) {
  return render(<PagedTextViewer title={TITLE} load={load} labels={LABELS} onClose={vi.fn()} {...over} />)
}

const dialogText = (): string => screen.getByRole('dialog', { name: TITLE }).textContent ?? ''

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('PagedTextViewer first page', () => {
  it('shows the loading state until the first page arrives, then its text with ANSI colors', async () => {
    const deferred = Promise.withResolvers<PagedTextPage>()
    const load = vi.fn(() => deferred.promise)
    mount(load)
    expect(load).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledWith(undefined)
    expect(screen.getByRole('dialog', { name: TITLE })).toBeTruthy()
    expect(screen.getByText('加载中…')).toBeTruthy()

    deferred.resolve({ text: `${ESC}[31mbad${ESC}[39m ok\n`, next: 'p2' })
    await flush()
    expect(screen.queryByText('加载中…')).toBeNull()
    const colored = screen.getByRole('dialog', { name: TITLE }).querySelector('[style]')
    expect(colored?.textContent).toBe('bad')
    expect(colored?.getAttribute('style')).toContain('--dsw-alias-state-error-primary')
  })

  it('draws no copy control and no load-more control for an empty single page', async () => {
    mount(async () => ({ text: '' }))
    await waitFor(() => { expect(screen.queryByText('加载中…')).toBeNull() })
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull()
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
  })

  it('merges className onto the dialog', () => {
    mount(async () => ({ text: 'a' }), { className: 'wide' })
    expect(screen.getByRole('dialog', { name: TITLE }).classList.contains('wide')).toBe(true)
  })
})

describe('PagedTextViewer load more', () => {
  it('loads each next page from the previous page position and stops at the end', async () => {
    const pages: Record<string, PagedTextPage | undefined> = {
      p2: { text: 'second\n', next: 'p5', total: 12 },
      p5: { text: 'third\n' },
    }
    const load = vi.fn(async (position?: string): Promise<PagedTextPage> => pages[position ?? ''] ?? { text: 'first\n', next: 'p2', total: 12 })
    mount(load)
    await waitFor(() => { expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy() })

    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    // While the next page loads, the control yields to the loading note.
    expect(screen.getByText('加载中…')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
    await waitFor(() => { expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy() })
    expect(dialogText()).toContain('first')
    expect(dialogText()).toContain('second')

    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await waitFor(() => { expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull() })
    expect(dialogText()).toContain('third')
    expect(load.mock.calls).toEqual([[undefined], ['p2'], ['p5']])
  })

  it('keeps the loaded text when a later page fails, and retries the same position', async () => {
    let attempts = 0
    const load = vi.fn(async (position?: string): Promise<PagedTextPage> => {
      if (position === 'p2' && attempts === 0) {
        attempts += 1
        throw new Error('wire down')
      }
      return position === undefined ? { text: 'first\n', next: 'p2' } : { text: 'second\n' }
    })
    mount(load)
    await waitFor(() => { expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('加载失败：wire down')
    expect(dialogText()).toContain('first')
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await waitFor(() => { expect(screen.queryByRole('alert')).toBeNull() })
    expect(dialogText()).toContain('second')
    expect(load.mock.calls).toEqual([[undefined], ['p2'], ['p2']])
  })

  it('renders a non-Error rejection through its string form', async () => {
    mount(() =>
      // oxlint-disable-next-line prefer-promise-reject-errors -- the string rejection is the case under test
      Promise.reject('carrier dropped'))
    expect((await screen.findByRole('alert')).textContent).toBe('加载失败：carrier dropped')
  })

  it('drops a first-page settlement that lands after the viewer closed', async () => {
    const deferred = Promise.withResolvers<PagedTextPage>()
    const view = mount(() => deferred.promise)
    view.unmount()
    deferred.resolve({ text: 'late\n' })
    await flush()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('drops a first-page rejection that lands after the viewer closed', async () => {
    const deferred = Promise.withResolvers<PagedTextPage>()
    const view = mount(() => deferred.promise)
    view.unmount()
    deferred.reject(new Error('late failure'))
    await flush()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('PagedTextViewer controls', () => {
  it('copies everything loaded, across pages', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    let served = false
    mount(async () => served ? { text: 'b\n' } : (served = true, { text: 'a\n', next: 'p2' }))
    await waitFor(() => { expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await waitFor(() => { expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull() })

    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    expect(writeText).toHaveBeenCalledWith('a\nb\n')
    expect(await screen.findByRole('button', { name: '复制成功' })).toBeTruthy()
  })

  it('toggles the text between column-preserving and soft-wrapped', async () => {
    mount(async () => ({ text: 'a' }))
    await waitFor(() => { expect(screen.getByRole('button', { name: '自动换行' })).toBeTruthy() })
    const region = screen.getByRole('region', { name: TITLE })
    expect(region.hasAttribute('data-wrapped')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '自动换行' }))
    expect(region.getAttribute('data-wrapped')).toBe('')
    const toggle = screen.getByRole('button', { name: '不换行' })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(toggle)
    expect(region.hasAttribute('data-wrapped')).toBe(false)
  })
})

describe('PagedTextViewer closing', () => {
  it('closes through the close control, the mask, and Escape', async () => {
    mount(async () => ({ text: 'a' }))
    await waitFor(() => { expect(screen.queryByText('加载中…')).toBeNull() })
    const onClose = vi.fn()
    cleanup()
    mount(async () => ({ text: 'a' }), { onClose })
    await waitFor(() => { expect(screen.queryByText('加载中…')).toBeNull() })
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.click(document.querySelector('[role="presentation"] > [aria-hidden="true"]')!)
    expect(onClose).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(3)
  })
})
