// @vitest-environment jsdom
/**
 * ResumeAskCard over the `resume` projection: nothing renders while the capability is absent or no question
 * is pending; a pending question renders the title with Continue and Dismiss, which answer once and stay
 * disabled until the command admits; a failure line surfaces and the card follows the projection down.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { ResumeView } from '@deepseek-ai/dsh-session-resume/types'
import { ResumeAskCard, type ResumeAskCardProps } from '../src/client/ResumeAskCard.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

// The framework-injected t seat, stubbed over the zh dictionaries (the default locale).
const t: ResumeAskCardProps['t'] = makeTranslate(zh, commonZh)

function setup(value: ResumeView | undefined, decide = vi.fn(() => Promise.resolve<string | null>(null))) {
  const store = createSnapshotStore<{ value: ResumeView | undefined }>({ value })
  const useProjection = (_key: string, selector?: (v: unknown) => unknown) =>
    bindSnapshotSelector(store)(s => (selector ?? (v => v))(s.value))
  const props = { useProjection, decide, t } as unknown as ResumeAskCardProps
  const view = render(<ResumeAskCard {...props} />)
  return { store, decide, view }
}

const title = () => screen.getByText(zh['ask.title'])
const button = (name: string) => screen.getByRole('button', { name })

describe('ResumeAskCard', () => {
  it('renders nothing without the capability or a pending question', () => {
    const absent = setup(undefined)
    expect(absent.view.container.innerHTML).toBe('')
    cleanup()
    const idle = setup({ mode: 'on', pending: false })
    expect(idle.view.container.innerHTML).toBe('')
  })

  it('answers a pending question once and stays disabled until the command admits', async () => {
    let resolve!: (value: string | null) => void
    const decide = vi.fn(() => new Promise<string | null>((done) => { resolve = done }))
    const { store } = setup({ mode: 'ask', pending: true }, decide)
    expect(title()).toBeDefined()
    fireEvent.click(button(zh['ask.continue']))
    expect(decide).toHaveBeenCalledTimes(1)
    expect(decide).toHaveBeenLastCalledWith('continue')
    expect(button(zh['ask.continue']).hasAttribute('disabled')).toBe(true)
    expect(button(zh['ask.dismiss']).hasAttribute('disabled')).toBe(true)
    // The pushed projection frame is the confirmation: the card leaves with the question.
    store.set({ value: { mode: 'ask', pending: false } })
    resolve(null)
    await waitFor(() => { expect(screen.queryByText(zh['ask.title'])).toBeNull() })
  })

  it('dismisses through the same verb and surfaces a failed admission', async () => {
    const decide = vi.fn(() => Promise.resolve('gone (session-not-found)'))
    setup({ mode: 'ask', pending: true }, decide)
    fireEvent.click(button(zh['ask.dismiss']))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('gone (session-not-found)') })
    expect(decide).toHaveBeenLastCalledWith('dismiss')
    expect(button(zh['ask.continue']).hasAttribute('disabled')).toBe(false)
  })

  it('surfaces a rejected command as the failure line', async () => {
    setup({ mode: 'ask', pending: true }, vi.fn(() => Promise.reject(new Error('wire down'))))
    fireEvent.click(button(zh['ask.continue']))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('wire down') })
    cleanup()
    // A non-Error rejection renders its string form.
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- exercise an arbitrary rejection value.
    const rejectString = vi.fn(() => Promise.reject('wire down'))
    setup({ mode: 'ask', pending: true }, rejectString)
    fireEvent.click(button(zh['ask.continue']))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('wire down') })
  })
})
