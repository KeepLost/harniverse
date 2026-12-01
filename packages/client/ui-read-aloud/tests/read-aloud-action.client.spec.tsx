// @vitest-environment jsdom
/**
 * ReadAloudAction rendering and gestures: the control stays absent until the Host reports readiness, offers Read aloud
 * while idle, turns into a stop control while loading or playing, and stops the reading when it unmounts.
 */
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { MessageId } from '@deepseek-ai/dsh-client-connection/client'
import type { ReadAloudStatus } from '@deepseek-ai/dsh-api-remotes/client'
import { ReadAloudAction } from '../src/client/ReadAloudAction.tsx'
import type { ReaderState } from '../src/client/reader.ts'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const MSG = 'm-1' as MessageId
const READY: ReadAloudStatus = { state: 'ready', voices: ['stella'], voice: 'stella', sampleRate: 24_000 }
const t = makeTranslate(zh, commonZh)

type Phase = 'loading' | 'playing' | undefined

/** Render the control over a fixed status and reading phase, recording the two verbs. */
function mount(options: { status?: ReadAloudStatus | undefined; phase?: Phase } = {}) {
  const phase = options.phase
  const state: ReaderState = { reading: phase === undefined ? null : { sessionId: 's1' as never, messageId: MSG, phase } }
  const toggle = vi.fn()
  const leave = vi.fn()
  const useReader = (<T,>(select: (value: ReaderState) => T): T =>
    useSyncExternalStore(() => () => {}, () => select(state))) as never
  const useReadAloudStatus = (<T,>(select: (value: ReadAloudStatus | undefined) => T): T =>
    useSyncExternalStore(() => () => {}, () => select(options.status))) as never
  const props = { sessionId: 's1', messageId: MSG, toggle, leave, useReader, useReadAloudStatus, t } as unknown as
    Parameters<typeof ReadAloudAction>[0]
  const ui = render(<ReadAloudAction {...props} />)
  const button = () => ui.container.querySelector('button')
  return { ...ui, toggle, leave, button }
}

describe('ReadAloudAction', () => {
  it('renders nothing while the status is unknown or unavailable', () => {
    expect(mount({ status: undefined }).button()).toBeNull()
    expect(mount({ status: { state: 'unavailable' } }).button()).toBeNull()
  })

  it('offers Read aloud while idle and starts the reading on click', () => {
    const ui = mount({ status: READY })
    expect(ui.button()?.getAttribute('aria-label')).toBe(zh.read)
    expect(ui.button()?.getAttribute('data-read-aloud')).toBe('idle')
    fireEvent.click(ui.button()!)
    expect(ui.toggle).toHaveBeenCalledExactlyOnceWith(MSG)
    expect(ui.leave).not.toHaveBeenCalled()
  })

  it('shows loading and stops the reading on click', () => {
    const ui = mount({ status: READY, phase: 'loading' })
    expect(ui.button()?.getAttribute('aria-label')).toBe(zh.loading)
    expect(ui.button()?.getAttribute('data-read-aloud')).toBe('loading')
    fireEvent.click(ui.button()!)
    expect(ui.toggle).toHaveBeenCalledExactlyOnceWith(MSG)
  })

  it('shows Stop reading while playing and stays for the message being read, even once synthesis is unavailable', () => {
    const ui = mount({ status: READY, phase: 'playing' })
    expect(ui.button()?.getAttribute('aria-label')).toBe(zh.stop)
    expect(ui.button()?.getAttribute('data-read-aloud')).toBe('playing')
    fireEvent.click(ui.button()!)
    expect(ui.toggle).toHaveBeenCalledExactlyOnceWith(MSG)
    expect(mount({ status: { state: 'unavailable' }, phase: 'playing' }).button()?.getAttribute('aria-label')).toBe(zh.stop)
  })

  it('stops the reading of its message when it unmounts', () => {
    const ui = mount({ status: READY, phase: 'playing' })
    ui.unmount()
    expect(ui.leave).toHaveBeenCalledExactlyOnceWith(MSG)
  })
})
