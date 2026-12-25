// @vitest-environment jsdom
// TerminalBlock: the prompt label's cwd shortening, the running/empty/settled
// arms, the live output follow, the prompt line's run-state dot, the
// exit-status pill, the head/tail height cap and its expand control, the
// label-opt-in copy-command, wrap, and search controls, the footer, and
// the copy control writing the raw output on both the accepted and the
// refused clipboard paths. writeClipboard's own return contract is pinned here
// too, since it is the return contract both copy controls in this package share; the
// resolution of ANSI runs into styles is pinned in ansi.spec.ts, so only its
// DOM consequence (which runs get a span wrapper) is asserted here.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DEFAULT_TERMINAL_MAX_LINES, TerminalBlock } from '../src/index.ts'
import { writeClipboard } from '../src/clipboard.ts'

const ESC = '\u001b'

afterEach(cleanup)

beforeEach(() => {
  vi.useRealTimers()
})

/** The rendered output rows, one string per visible line (CSS-module class prefix). */
function outputLines(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[class^="_line_"]')].map(row => row.textContent ?? '')
}

/** The prompt line's run-state dot: its StateDot state plus the hidden text label beside it. */
function runStateOf(container: HTMLElement): { state: string | null; label: string | undefined } {
  const dot = container.querySelector('[class*="_runState_"][data-state]')
  return {
    state: dot?.getAttribute('data-state') ?? null,
    label: container.querySelector('[class^="_runStateLabel_"]')?.textContent ?? undefined,
  }
}

/** The prompt rows as `<label><command>`, one per command line (the visual gap is CSS). */
function promptRows(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[class^="_promptLine_"]')].map(row => (row.textContent ?? '').trim())
}

/** `count` numbered output lines, without the terminating newline. */
function body(count: number): string {
  return Array.from({ length: count }, (_value, index) => `line ${index + 1}`).join('\n')
}

describe('TerminalBlock prompt label', () => {
  it('collapses the home directory itself to ~', () => {
    render(<TerminalBlock command="ls" cwd="/Users/me" home="/Users/me" />)
    expect(screen.getByText('~')).toBeTruthy()
  })

  it('shows only the last segment below home', () => {
    render(<TerminalBlock command="ls" cwd="/Users/me/Documents" home="/Users/me" />)
    expect(screen.getByText('Documents')).toBeTruthy()
  })

  it('ignores trailing separators on both the cwd and home', () => {
    const view = render(<TerminalBlock command="ls" cwd="/Users/me/" home="/Users/me" />)
    expect(view.getByText('~')).toBeTruthy()
    view.rerender(<TerminalBlock command="ls" cwd="/Users/me" home="/Users/me/" />)
    expect(view.getByText('~')).toBeTruthy()
  })

  it('drops trailing separators before taking the last segment', () => {
    render(<TerminalBlock command="ls" cwd="/Users/me/Documents///" home="/Users/me" />)
    expect(screen.getByText('Documents')).toBeTruthy()
  })

  it('takes the last segment when no home is known', () => {
    render(<TerminalBlock command="ls" cwd="C:\\Users\\me\\Projects" />)
    expect(screen.getByText('Projects')).toBeTruthy()
  })

  it('collapses a backslash home path to ~', () => {
    render(<TerminalBlock command="ls" cwd="C:\\Users\\me" home="C:\\Users\\me" />)
    expect(screen.getByText('~')).toBeTruthy()
  })

  it('falls back to the raw path when it has no segment', () => {
    render(<TerminalBlock command="ls" cwd="/" home="/Users/me" />)
    expect(screen.getByText('/')).toBeTruthy()
  })

  it('renders a plain $ with no cwd', () => {
    render(<TerminalBlock command="ls" />)
    expect(screen.getByText('$')).toBeTruthy()
  })

  it('renders the command verbatim after the label', () => {
    render(<TerminalBlock command="git log --oneline | head -3" cwd="/Users/me/app" />)
    expect(screen.getByText('git log --oneline | head -3')).toBeTruthy()
  })
})

describe('TerminalBlock states', () => {
  it('running with no output yet shows the command line only: no output box, no placeholder, no copy', () => {
    const view = render(<TerminalBlock command="sleep 5" running />)
    expect(view.getByText('sleep 5')).toBeTruthy()
    expect(view.container.querySelector('[class*="_output_"]')).toBeNull()
    expect(view.queryByText('无输出')).toBeNull()
    expect(view.queryByRole('button')).toBeNull()
    expect(view.container.firstElementChild?.getAttribute('data-running')).toBe('')
    expect(view.container.firstElementChild?.hasAttribute('data-body')).toBe(false)
  })

  it('running with output renders the live output box and keeps the copy control reachable', () => {
    const view = render(<TerminalBlock command="sleep 5" running output="partial" />)
    expect(outputLines(view.container)).toEqual(['partial'])
    expect(view.getByRole('button', { name: '复制' })).toBeTruthy()
    expect(view.queryByText('无输出')).toBeNull()
    // The body divider follows the output box, not the run state.
    expect(view.container.firstElementChild?.getAttribute('data-body')).toBe('')
  })

  it('running still shows a settled-looking status pill when one is supplied', () => {
    render(<TerminalBlock command="sleep 5" running signal="SIGINT" />)
    expect(screen.getByText('信号 SIGINT')).toBeTruthy()
  })

  it('settled with whitespace-only output shows the dimmed placeholder', () => {
    const view = render(<TerminalBlock command="true" output={'  \n '} exitCode={0} />)
    expect(view.getByText('无输出')).toBeTruthy()
    expect(view.queryByRole('button', { name: '复制' })).toBeNull()
  })

  it('settled with absent output shows the placeholder', () => {
    render(<TerminalBlock command="true" exitCode={0} />)
    expect(screen.getByText('无输出')).toBeTruthy()
  })

  it('settled with an empty string shows the placeholder', () => {
    render(<TerminalBlock command="true" output="" exitCode={0} />)
    expect(screen.getByText('无输出')).toBeTruthy()
  })

  it('treats output that renders nothing visible as empty', () => {
    // A lone reset, an OSC title, an erase: all survive `text.trim()` yet parse
    // to nothing. Judging emptiness on the raw text drew a box of blank rows
    // plus a copy control for invisible bytes, and hid the placeholder.
    const view = render(<TerminalBlock command="true" output={`${ESC}[0m`} exitCode={0} />)
    expect(view.getByText('无输出')).toBeTruthy()
    expect(view.queryByText('复制')).toBeNull()
    view.rerender(<TerminalBlock command="true" output={`${ESC}]0;title${ESC}\\`} exitCode={0} />)
    expect(view.getByText('无输出')).toBeTruthy()
  })

  it('merges className onto the wrapper', () => {
    const view = render(<TerminalBlock command="ls" className="x" output="a" />)
    expect(view.container.firstElementChild?.classList.contains('x')).toBe(true)
    expect(view.container.firstElementChild?.hasAttribute('data-running')).toBe(false)
  })

  it('drops the output text terminator instead of drawing a blank line', () => {
    const view = render(<TerminalBlock command="ls" output={'a\nb\n'} />)
    expect(outputLines(view.container)).toEqual(['a', 'b'])
  })

  it('drops the output terminator even when a reset follows the final newline', () => {
    // `line\n\x1b[0m` does not end in a newline as a string, yet its last parsed
    // line holds nothing visible — a common shape, since tools close their color
    // after the last line. Judging the terminator on the raw text added a blank
    // row and inflated both the card height and the collapse count.
    const view = render(<TerminalBlock command="ls" output={`a\nb\n${ESC}[0m`} />)
    expect(outputLines(view.container)).toEqual(['a', 'b'])
  })

  it('keeps a genuinely blank final line when the output ends with two newlines', () => {
    const view = render(<TerminalBlock command="ls" output={'a\nb\n\n'} />)
    expect(outputLines(view.container)).toEqual(['a', 'b', ''])
  })

  it('renders ANSI runs as styled spans and plain text bare', () => {
    const view = render(<TerminalBlock command="ls" output={`${ESC}[31mbad${ESC}[39m ok`} />)
    // Scoped to a line: the prompt line's run-state dot is a styled span too.
    const span = view.container.querySelector('[class^="_line_"] span[style]')
    expect(span?.textContent).toBe('bad')
    expect(span?.getAttribute('style')).toContain('--dsw-alias-state-error-primary')
    expect(outputLines(view.container)).toEqual(['bad ok'])
  })

  it('renders uncolored output with no span wrappers at all', () => {
    const view = render(<TerminalBlock command="ls" output={'plain one\nplain two\n'} />)
    expect(view.container.querySelectorAll('[class^="_line_"] span')).toHaveLength(0)
  })
})

describe('TerminalBlock status pill', () => {
  it('renders no pill for a clean exit', () => {
    const view = render(<TerminalBlock command="true" output="a" exitCode={0} />)
    expect(view.queryByText(/退出码|信号/u)).toBeNull()
  })

  it('renders no pill while the exit status is unknown', () => {
    const view = render(<TerminalBlock command="ls" output="a" />)
    expect(view.queryByText(/退出码|信号/u)).toBeNull()
  })

  it('renders the exit-code pill for a non-zero exit', () => {
    render(<TerminalBlock command="false" output="a" exitCode={1} />)
    expect(screen.getByText('退出码 1')).toBeTruthy()
  })

  it('renders the signal pill, which outranks the exit code', () => {
    render(<TerminalBlock command="sleep 9" output="a" exitCode={0} signal="SIGKILL" />)
    expect(screen.getByText('信号 SIGKILL')).toBeTruthy()
    expect(screen.queryByText(/退出码/u)).toBeNull()
  })
})

describe('TerminalBlock run-state dot', () => {
  it('shows the running chase and its running label while the command runs', () => {
    const view = render(<TerminalBlock command="sleep 5" running />)
    expect(runStateOf(view.container)).toEqual({ state: 'ongoing', label: '运行中' })
  })

  it('shows the done dot for a clean settled exit', () => {
    const view = render(<TerminalBlock command="true" output="a" exitCode={0} />)
    expect(runStateOf(view.container)).toEqual({ state: 'done', label: '已完成' })
  })

  it('counts a settled command with no exit status as a clean settle', () => {
    const view = render(<TerminalBlock command="ls" output="a" />)
    expect(runStateOf(view.container)).toEqual({ state: 'done', label: '已完成' })
  })

  it('shows the error dot for a non-zero exit', () => {
    const view = render(<TerminalBlock command="false" output="a" exitCode={1} />)
    expect(runStateOf(view.container)).toEqual({ state: 'error', label: '失败' })
  })

  it('shows the error dot for a signal, whatever the exit code says', () => {
    const view = render(<TerminalBlock command="sleep 9" output="a" exitCode={0} signal="SIGKILL" />)
    expect(runStateOf(view.container)).toEqual({ state: 'error', label: '失败' })
  })

  // The dot precedes the prompt label, which is what makes it read as the
  // state OF this command rather than of the card's chrome.
  it('places the dot ahead of the prompt label and the command', () => {
    const view = render(<TerminalBlock command="ls" cwd="/srv/app" output="a" />)
    const row = view.container.querySelector('[class^="_promptLine_"]')
    expect([...row!.children].map(node => node.textContent)).toEqual(['', 'app', 'ls'])
  })

  // The cwd labels the call, not each line: a `cd` in the command moves later
  // lines elsewhere, so repeating the label would state a directory per line
  // that the view does not know.
  it('merges partial caller labels over the defaults', () => {
    const view = render(<TerminalBlock command="true" output="/w" exitCode={0} labels={{ done: '完成' }} />)
    expect(view.getByText('完成')).toBeDefined()
  })

  it('labels only the first row with the cwd, leaving later rows a bare $', () => {
    const view = render(<TerminalBlock command={'cd ~\nls'} cwd="/srv/app" output="a" exitCode={0} />)
    expect(promptRows(view.container)).toEqual(['appcd ~', '$ls'])
  })

  it('gives a multi-line command one row per line', () => {
    const view = render(<TerminalBlock command={'echo one\necho two'} output="a" exitCode={0} />)
    expect(promptRows(view.container)).toEqual(['$echo one', '$echo two'])
  })

  // A heredoc or an editor-authored command commonly ends in a newline; that
  // terminator is not a further, empty command to draw a row for.
  it('drops a trailing newline instead of drawing an empty final row', () => {
    const view = render(<TerminalBlock command={'echo one\necho two\n'} output="a" exitCode={0} />)
    expect(promptRows(view.container)).toEqual(['$echo one', '$echo two'])
  })

  it('keeps a genuinely blank command line when the command ends with two newlines', () => {
    const view = render(<TerminalBlock command={'echo one\n\n'} output="a" exitCode={0} />)
    expect(promptRows(view.container)).toEqual(['$echo one', '$'])
  })

  // The exit status the view carries is the whole call's — bash reports no
  // per-command status — so exactly one dot and one label are correct however
  // many lines the command spans. A dot per row would assert, of a line that
  // succeeded inside a failing call, that the line itself failed.
  it('marks the call once, on the first row, never per line', () => {
    const view = render(<TerminalBlock command={'true\nfalse\ntrue'} output="x" exitCode={1} />)
    expect(view.container.querySelectorAll('[class*="_runState_"][data-state]')).toHaveLength(1)
    expect(view.container.querySelectorAll('[class^="_runStateLabel_"]')).toHaveLength(1)
    expect(runStateOf(view.container)).toEqual({ state: 'error', label: '失败' })
    const rows = view.container.querySelectorAll('[class^="_promptLine_"]')
    expect(rows[0]!.querySelector('[data-state]')).not.toBeNull()
    expect(rows[1]!.querySelector('[data-state]')).toBeNull()
    expect(rows[2]!.querySelector('[data-state]')).toBeNull()
  })

  it('keeps the running dot even while a settled-looking status pill is supplied', () => {
    const view = render(<TerminalBlock command="sleep 5" running signal="SIGINT" />)
    expect(runStateOf(view.container)).toEqual({ state: 'ongoing', label: '运行中' })
  })
})

describe('TerminalBlock height cap', () => {
  it('renders every line and no expand control under the cap', () => {
    const view = render(<TerminalBlock command="ls" output={body(4)} maxLines={4} />)
    expect(outputLines(view.container)).toHaveLength(4)
    expect(view.container.querySelector('[aria-expanded]')).toBeNull()
  })

  it('does not count the output terminator against the cap', () => {
    const view = render(<TerminalBlock command="ls" output={`${body(4)}\n`} maxLines={4} />)
    expect(outputLines(view.container)).toHaveLength(4)
    expect(view.container.querySelector('[aria-expanded]')).toBeNull()
  })

  it('slices head and tail over the cap and expands on click', () => {
    const view = render(<TerminalBlock command="ls" output={body(10)} maxLines={4} />)
    // maxLines 4: head = ceil(4/2) = 2, tail = 4 - 2 = 2, 6 hidden.
    expect(outputLines(view.container)).toEqual(['line 1', 'line 2', 'line 9', 'line 10'])
    const toggle = view.getByRole('button', { name: '展开其余 6 行输出' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toBe('… 其余 6 行')

    fireEvent.click(toggle)
    expect(outputLines(view.container)).toHaveLength(10)
    const collapse = view.getByRole('button', { name: '收起输出' })
    expect(collapse.getAttribute('aria-expanded')).toBe('true')
    expect(collapse.textContent).toBe('收起')

    fireEvent.click(collapse)
    expect(outputLines(view.container)).toEqual(['line 1', 'line 2', 'line 9', 'line 10'])
  })

  it('renders the head slice alone when the cap leaves no tail', () => {
    const view = render(<TerminalBlock command="ls" output={body(5)} maxLines={1} />)
    expect(outputLines(view.container)).toEqual(['line 1'])
    expect(view.getByRole('button', { name: '展开其余 4 行输出' })).toBeTruthy()
  })

  it('caps at the documented default when maxLines is absent', () => {
    const view = render(<TerminalBlock command="ls" output={body(DEFAULT_TERMINAL_MAX_LINES + 1)} />)
    expect(outputLines(view.container)).toHaveLength(DEFAULT_TERMINAL_MAX_LINES)
    expect(view.getByRole('button', { name: '展开其余 1 行输出' })).toBeTruthy()
  })
})

describe('TerminalBlock copy', () => {
  it('copies the raw output, never the prompt line or the pill', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const output = `${ESC}[31mbad${ESC}[39m\n`
    render(<TerminalBlock command="make" cwd="/Users/me/app" output={output} exitCode={2} />)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    // Escape codes, the newline terminator, and nothing of the chrome around them.
    expect(writeText).toHaveBeenCalledWith(output)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: '复制成功' })).toBeTruthy()
    // While the ok label is showing, further clicks are no-ops.
    fireEvent.click(screen.getByRole('button', { name: '复制成功' }))
    expect(writeText).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(screen.getByRole('button', { name: '复制' })).toBeTruthy()
  })

  it('copies the whole output while the height cap hides its middle', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const output = `${body(10)}\n`
    render(<TerminalBlock command="ls" output={output} maxLines={4} exitCode={0} />)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    expect(writeText).toHaveBeenCalledWith(output)
    expect(await screen.findByRole('button', { name: '复制成功' })).toBeTruthy()
  })

  it('does not claim success when the host refuses the write', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    })
    render(<TerminalBlock command="ls" output="a" />)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: '复制' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '复制成功' })).toBeNull()
  })
})

/** The scroll geometry a test controls on an output box. */
interface ScrollGeometry {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
}

/** An output box whose scroll geometry the test controls; every follow write lands in `writes`. */
function scrollable(pane: HTMLElement): { writes: number[]; resize: (next: Partial<ScrollGeometry>) => void } {
  const writes: number[] = []
  let geometry: ScrollGeometry = { scrollTop: 0, clientHeight: 0, scrollHeight: 0 }
  Object.defineProperties(pane, {
    scrollTop: {
      configurable: true,
      get: () => geometry.scrollTop,
      set: (value: number) => {
        geometry.scrollTop = value
        writes.push(value)
      },
    },
    clientHeight: { configurable: true, get: () => geometry.clientHeight },
    scrollHeight: { configurable: true, get: () => geometry.scrollHeight },
  })
  return { writes, resize: (next) => { geometry = { ...geometry, ...next } } }
}

describe('TerminalBlock live follow', () => {
  const outputBox = (container: HTMLElement): HTMLElement =>
    container.querySelector<HTMLElement>('[class*="_output_"]')!

  it('follows the latest line while the reader stays at the bottom', () => {
    const view = render(<TerminalBlock command="tail -f log" running output={'a\n'} />)
    const scroll = scrollable(outputBox(view.container))
    scroll.resize({ scrollHeight: 40 })
    view.rerender(<TerminalBlock command="tail -f log" running output={'a\nb\n'} />)
    expect(scroll.writes).toEqual([40])
  })

  it('stops following once the reader scrolled up, and follows again back at the bottom', () => {
    const view = render(<TerminalBlock command="tail -f log" running output={'a\n'} />)
    const pane = outputBox(view.container)
    const scroll = scrollable(pane)
    scroll.resize({ clientHeight: 10, scrollHeight: 100 })
    // The reader sits 90px above the bottom: new lines must not move the view.
    fireEvent.scroll(pane)
    view.rerender(<TerminalBlock command="tail -f log" running output={'a\nb\n'} />)
    expect(scroll.writes).toEqual([])

    scroll.resize({ scrollTop: 90 })
    fireEvent.scroll(pane)
    scroll.resize({ scrollHeight: 140 })
    view.rerender(<TerminalBlock command="tail -f log" running output={'a\nb\nc\n'} />)
    expect(scroll.writes).toEqual([140])
  })

  it('counts a reader within the bottom edge as following', () => {
    const view = render(<TerminalBlock command="tail -f log" running output={'a\n'} />)
    const pane = outputBox(view.container)
    const scroll = scrollable(pane)
    scroll.resize({ clientHeight: 10, scrollHeight: 100, scrollTop: 85 })
    fireEvent.scroll(pane)
    view.rerender(<TerminalBlock command="tail -f log" running output={'a\nb\n'} />)
    expect(scroll.writes).toEqual([])

    scroll.resize({ scrollTop: 86 })
    fireEvent.scroll(pane)
    view.rerender(<TerminalBlock command="tail -f log" running output={'a\nb\nc\n'} />)
    expect(scroll.writes).toEqual([100])
  })

  it('starts a new output box pinned to the bottom again', () => {
    const view = render(<TerminalBlock command="tail -f log" running output={'a\n'} />)
    const first = outputBox(view.container)
    const scroll = scrollable(first)
    scroll.resize({ clientHeight: 10, scrollHeight: 100 })
    fireEvent.scroll(first)
    // The box leaves with the output and returns with new output.
    view.rerender(<TerminalBlock command="tail -f log" running output={undefined} />)
    expect(view.container.querySelector('[class*="_output_"]')).toBeNull()
    view.rerender(<TerminalBlock command="tail -f log" running output={'x\n'} />)
    const second = outputBox(view.container)
    expect(second).not.toBe(first)
    const follow = scrollable(second)
    follow.resize({ scrollHeight: 60 })
    view.rerender(<TerminalBlock command="tail -f log" running output={'x\ny\n'} />)
    expect(follow.writes).toEqual([60])
  })
})

describe('TerminalBlock copy command', () => {
  it('renders no copy-command control until its label arrives', () => {
    render(<TerminalBlock command="make" output="a" />)
    expect(screen.queryByRole('button', { name: '复制命令' })).toBeNull()
  })

  it('copies the raw command without the prompt label or the cwd', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(<TerminalBlock command={'cd ~\nls -la'} cwd="/Users/me/app" home="/Users/me"
      labels={{ copyCommand: '复制命令', commandCopied: '命令已复制' }} />)
    fireEvent.click(screen.getByRole('button', { name: '复制命令' }))
    expect(writeText).toHaveBeenCalledWith('cd ~\nls -la')
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: '命令已复制' })).toBeTruthy()
  })

  it('keeps its idle label through the copied window when no copied label is supplied', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(<TerminalBlock command="ls" output="a" labels={{ copyCommand: '复制命令' }} />)
    fireEvent.click(screen.getByRole('button', { name: '复制命令' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith('ls')
    expect(screen.getByRole('button', { name: '复制命令' })).toBeTruthy()
    // The output copy is its own control and keeps its own idle label.
    expect(screen.getByRole('button', { name: '复制' })).toBeTruthy()
  })
})

describe('TerminalBlock wrap toggle', () => {
  it('renders no wrap toggle until its label arrives', () => {
    render(<TerminalBlock command="ls" output="a" />)
    expect(screen.queryByRole('button', { name: '自动换行' })).toBeNull()
    expect(screen.queryByRole('button', { name: '不换行' })).toBeNull()
  })

  it('switches the card between column-preserving and soft-wrapped, and back', () => {
    const view = render(<TerminalBlock command="ls" output="a" labels={{ wrap: '自动换行', unwrap: '不换行' }} />)
    const toggle = view.getByRole('button', { name: '自动换行' })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(view.container.firstElementChild?.hasAttribute('data-wrapped')).toBe(false)
    fireEvent.click(toggle)
    expect(view.container.firstElementChild?.getAttribute('data-wrapped')).toBe('')
    expect(view.getByRole('button', { name: '不换行' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(view.getByRole('button', { name: '不换行' }))
    expect(view.container.firstElementChild?.hasAttribute('data-wrapped')).toBe(false)
  })

  it('keeps one label for both states when only one is supplied', () => {
    const view = render(<TerminalBlock command="ls" output="a" labels={{ wrap: '换行' }} />)
    const toggle = view.getByRole('button', { name: '换行' })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(view.container.firstElementChild?.getAttribute('data-wrapped')).toBe('')
  })
})

describe('TerminalBlock search', () => {
  const searchLabels = {
    searchAria: '搜索输出',
    searchPlaceholder: '查找输出行',
    searchCount: (matched: number) => `${String(matched)} 行匹配`,
    searchEmpty: '无匹配行',
  }

  it('renders no search toggle until its label arrives', () => {
    render(<TerminalBlock command="ls" output="a" />)
    expect(screen.queryByRole('button', { name: '搜索输出' })).toBeNull()
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('opens a search field on demand that keeps only the matching lines, case-insensitively', () => {
    const view = render(<TerminalBlock command="ls" output={'alpha\nBeta one\nalpha two\n'} labels={searchLabels} />)
    const toggle = view.getByRole('button', { name: '搜索输出' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(view.queryByRole('searchbox')).toBeNull()
    fireEvent.click(toggle)
    const input = view.getByRole('searchbox', { name: '搜索输出' })
    expect(input.getAttribute('placeholder')).toBe('查找输出行')
    // An empty query leaves every line in place and draws no count.
    expect(outputLines(view.container)).toEqual(['alpha', 'Beta one', 'alpha two'])
    expect(view.container.querySelector('[class*="_searchCount_"]')).toBeNull()

    fireEvent.change(input, { target: { value: 'ALPHA' } })
    expect(outputLines(view.container)).toEqual(['alpha', 'alpha two'])
    expect(view.getByText('2 行匹配')).toBeTruthy()

    fireEvent.change(input, { target: { value: 'gamma' } })
    expect(outputLines(view.container)).toEqual([])
    expect(view.getByText('无匹配行')).toBeTruthy()

    // Closing the field drops the filter with it.
    fireEvent.click(toggle)
    expect(view.queryByRole('searchbox')).toBeNull()
    expect(outputLines(view.container)).toEqual(['alpha', 'Beta one', 'alpha two'])
  })

  it('caps the matching lines, not the whole output, and counts every match', () => {
    const output = Array.from({ length: 10 }, (_value, index) => `hit ${String(index + 1)}\nmiss ${String(index + 1)}`).join('\n')
    const view = render(<TerminalBlock command="ls" output={output} maxLines={4} labels={searchLabels} />)
    fireEvent.click(view.getByRole('button', { name: '搜索输出' }))
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'hit' } })
    expect(view.getByText('10 行匹配')).toBeTruthy()
    expect(outputLines(view.container)).toEqual(['hit 1', 'hit 2', 'hit 9', 'hit 10'])
    fireEvent.click(view.getByRole('button', { name: '展开其余 6 行输出' }))
    expect(outputLines(view.container)).toHaveLength(10)
  })

  it('falls back to the toggle label as the placeholder and draws no notes without their labels', () => {
    const view = render(<TerminalBlock command="ls" output={'alpha\nbeta\n'} labels={{ searchAria: '搜索' }} />)
    fireEvent.click(view.getByRole('button', { name: '搜索' }))
    const input = view.getByRole('searchbox', { name: '搜索' })
    expect(input.getAttribute('placeholder')).toBe('搜索')
    fireEvent.change(input, { target: { value: 'alpha' } })
    expect(outputLines(view.container)).toEqual(['alpha'])
    expect(view.container.querySelector('[class*="_searchCount_"]')).toBeNull()
    fireEvent.change(input, { target: { value: 'gamma' } })
    expect(outputLines(view.container)).toEqual([])
    expect(view.container.querySelector('[class*="_searchCount_"]')).toBeNull()
  })
})

describe('TerminalBlock footer', () => {
  it('draws nothing extra when absent', () => {
    const view = render(<TerminalBlock command="ls" output="a" />)
    expect(view.container.firstElementChild?.children).toHaveLength(2)
  })

  it('renders under the output box, and under the banner alone while a running command has no output', () => {
    const footer = <span>输出已截断</span>
    const view = render(<TerminalBlock command="ls" output="a" footer={footer} />)
    const block = view.container.firstElementChild!
    expect(block.lastElementChild?.textContent).toBe('输出已截断')
    expect(block.lastElementChild?.previousElementSibling?.getAttribute('class')).toContain('_output_')
    view.rerender(<TerminalBlock command="ls" running footer={footer} />)
    expect(view.container.firstElementChild?.lastElementChild?.textContent).toBe('输出已截断')
    expect(view.getByText('输出已截断')).toBeTruthy()
  })
})

describe('writeClipboard', () => {
  it('reports true after the async Clipboard API accepts the exact text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await expect(writeClipboard('payload')).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledWith('payload')
  })

  it('reports false when the Clipboard API rejects and no fallback exists', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: undefined })
    await expect(writeClipboard('payload')).resolves.toBe(false)
  })

  it('falls back to execCommand when the Clipboard API rejects', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    })
    let selected: string | undefined
    const exec = vi.fn(() => {
      selected = document.querySelector<HTMLTextAreaElement>('textarea[readonly]')?.value
      return true
    })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })
    await expect(writeClipboard('payload')).resolves.toBe(true)
    expect(exec).toHaveBeenCalledWith('copy')
    expect(selected).toBe('payload')
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('selects a detached textarea for the execCommand fallback and removes it after', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    let selected: string | undefined
    const exec = vi.fn(() => {
      selected = document.querySelector<HTMLTextAreaElement>('textarea[readonly]')?.value
      return true
    })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })
    await expect(writeClipboard('payload')).resolves.toBe(true)
    expect(exec).toHaveBeenCalledWith('copy')
    expect(selected).toBe('payload')
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('returns focus to the copy control after the execCommand fallback', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => true) })
    const button = document.createElement('button')
    document.body.appendChild(button)
    button.focus()
    await expect(writeClipboard('payload')).resolves.toBe(true)
    expect(document.activeElement).toBe(button)
    button.remove()
  })

  it('copies through the fallback when nothing had focus', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => true) })
    const activeElement = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(null)
    await expect(writeClipboard('payload')).resolves.toBe(true)
    activeElement.mockRestore()
  })

  it('reports execCommand\'s own refusal verbatim', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) })
    await expect(writeClipboard('payload')).resolves.toBe(false)
  })

  it('reports false and still removes the textarea when execCommand throws', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => {
        throw new Error('denied')
      },
    })
    await expect(writeClipboard('payload')).resolves.toBe(false)
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('reports false on a host with neither clipboard path', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: undefined })
    await expect(writeClipboard('payload')).resolves.toBe(false)
  })

  it('reports false when navigator.clipboard exists without writeText', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {} })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: undefined })
    await expect(writeClipboard('payload')).resolves.toBe(false)
  })
})
