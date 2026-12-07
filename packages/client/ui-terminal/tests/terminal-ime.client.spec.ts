// @vitest-environment jsdom
/**
 * Delivery of input-method commits that the emulator leaves unsent: a composition-aware input method reports
 * every key as keyCode 229 and inserts the character afterwards, and xterm.js leaves that commit to a deferred
 * helper-textarea diff that can run before the text lands (xtermjs/xterm.js#5835).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Terminal } from '@xterm/xterm'
import { observeImeCommits } from '../src/client/terminal-ime.ts'

/** An emulator stand-in: every data subscriber, and an `input` that delivers to them synchronously as xterm's does. */
function fakeTerminal() {
  const listeners = new Set<(data: string) => void>()
  const emit = (data: string): void => { for (const listener of [...listeners]) listener(data) }
  return {
    emit,
    input: vi.fn(emit),
    onData: vi.fn((listener: (data: string) => void) => {
      listeners.add(listener)
      return { dispose: vi.fn(() => { listeners.delete(listener) }) }
    }),
  }
}

interface Harness {
  terminal: ReturnType<typeof fakeTerminal>
  textarea: HTMLTextAreaElement
  observer: ReturnType<typeof observeImeCommits>
  /** Text the emulator itself sends while handling an input event, as its own textarea listener would. */
  synchronous: string | undefined
}

/** Wire the observer over a container holding the emulator's textarea, after the emulator's own input listener. */
function setup(): Harness {
  const terminal = fakeTerminal()
  const textarea = document.createElement('textarea')
  const container = document.createElement('div')
  container.appendChild(textarea)
  const harness: Harness = { terminal, textarea, observer: undefined as unknown as Harness['observer'], synchronous: undefined }
  container.addEventListener('input', () => { if (harness.synchronous !== undefined) terminal.emit(harness.synchronous) })
  harness.observer = observeImeCommits(terminal as unknown as Terminal, container)
  return harness
}

/** One keystroke of the emulator's textarea; keyCode 229 is what a composition-aware input method reports. */
function key(textarea: HTMLTextAreaElement, type: 'keydown' | 'keyup', keyCode: number): void {
  textarea.dispatchEvent(new KeyboardEvent(type, { key: ' ', code: 'Space', keyCode, bubbles: true }))
}

/** Dispatch the browser input event an input method produces for committed, non-composing text. */
function insert(
  textarea: HTMLTextAreaElement,
  init: { data?: string | null; inputType?: string; isComposing?: boolean } = {},
): void {
  textarea.dispatchEvent(new InputEvent('input', {
    data: init.data === undefined ? ' ' : init.data,
    inputType: init.inputType ?? 'insertText',
    isComposing: init.isComposing ?? false,
    bubbles: true,
    composed: true,
  }))
}

const flushTimers = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

afterEach(() => { vi.restoreAllMocks() })

describe('observeImeCommits', () => {
  it('delivers a commit the emulator never sends after a composition key', async () => {
    const { terminal, textarea } = setup()
    key(textarea, 'keydown', 229)
    insert(textarea)
    expect(terminal.input).not.toHaveBeenCalled()
    await flushTimers()
    expect(terminal.input).toHaveBeenCalledExactlyOnceWith(' ', true)
  })

  it('does not repeat text the emulator sends during the input event', async () => {
    const harness = setup()
    // An emoji picker or a predictive-bar word commits this way: no keydown, and xterm sends it.
    harness.synchronous = ' '
    insert(harness.textarea)
    await flushTimers()
    expect(harness.terminal.input).not.toHaveBeenCalled()
  })

  it('keeps the emulator delivery when its deferred diff wins the race', async () => {
    const { terminal, textarea } = setup()
    key(textarea, 'keydown', 229)
    insert(textarea)
    terminal.emit(' ')
    await flushTimers()
    expect(terminal.input).not.toHaveBeenCalled()
  })

  it('does not let unrelated deliveries hide a commit the emulator dropped', async () => {
    const { terminal, textarea } = setup()
    key(textarea, 'keydown', 229)
    insert(textarea)
    // A terminal-protocol reply travels through the same data event while the commit is undecided.
    terminal.emit('\x1b[I')
    await flushTimers()
    expect(terminal.input).toHaveBeenCalledExactlyOnceWith(' ', true)
  })

  it('delivers back-to-back commits that the emulator drops', async () => {
    const { terminal, textarea } = setup()
    key(textarea, 'keydown', 229)
    insert(textarea, { data: ' ' })
    insert(textarea, { data: '，' })
    await flushTimers()
    expect(terminal.input.mock.calls).toEqual([[' ', true], ['，', true]])
  })

  it('judges each commit against the deliveries that follow its own keystroke', async () => {
    const { terminal, textarea } = setup()
    key(textarea, 'keydown', 229)
    insert(textarea, { data: ' ' })
    terminal.emit('x')
    key(textarea, 'keydown', 229)
    insert(textarea, { data: 'y' })
    await flushTimers()
    expect(terminal.input.mock.calls).toEqual([[' ', true], ['y', true]])
  })

  it('never repeats a character the emulator already sent for the same keystroke', async () => {
    const { terminal, textarea } = setup()
    // A physical keyboard sends the character on keypress and still inserts it into the textarea.
    key(textarea, 'keydown', 32)
    terminal.emit(' ')
    insert(textarea, { data: ' ' })
    await flushTimers()
    expect(terminal.input).not.toHaveBeenCalled()
  })

  it('stops considering a commit once its keystroke ends', async () => {
    const { terminal, textarea } = setup()
    key(textarea, 'keydown', 229)
    key(textarea, 'keyup', 229)
    // xterm delivers such an insertion itself once its own keystroke gate has cleared.
    insert(textarea, { data: ' ' })
    await flushTimers()
    expect(terminal.input).not.toHaveBeenCalled()
  })

  it('ignores an insertion that no composition key preceded', async () => {
    const { terminal, textarea } = setup()
    insert(textarea, { data: 'a' })
    await flushTimers()
    expect(terminal.input).not.toHaveBeenCalled()
  })

  it('leaves composing, empty and non-text input events to the emulator', async () => {
    const { terminal, textarea } = setup()
    key(textarea, 'keydown', 229)
    insert(textarea, { data: 'n', isComposing: true })
    insert(textarea, { data: '你', inputType: 'insertCompositionText' })
    insert(textarea, { data: '' })
    insert(textarea, { data: null })
    insert(textarea, { data: '', inputType: 'deleteContentBackward' })
    await flushTimers()
    expect(terminal.input).not.toHaveBeenCalled()
  })

  it('drops a pending commit and stops listening when disposed first', async () => {
    const { terminal, textarea, observer } = setup()
    key(textarea, 'keydown', 229)
    insert(textarea)
    observer.dispose()
    await flushTimers()
    expect(terminal.input).not.toHaveBeenCalled()
    key(textarea, 'keydown', 229)
    insert(textarea)
    await flushTimers()
    expect(terminal.input).not.toHaveBeenCalled()
    const dataSubscription = terminal.onData.mock.results[0]?.value as { dispose: () => void }
    expect(dataSubscription.dispose).toHaveBeenCalledOnce()
  })
})
