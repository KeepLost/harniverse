// PagedTextViewer: a modal reading surface for one complete text that arrives
// page by page. It owns no data source — the caller's `load` resolves each page
// from the position the previous page named. Loaded text renders with ANSI
// colors, stays column-aligned unless the reader asks for soft wrap, copies as
// one string, and grows through a load-more control that turns into an inline
// error with retry when a page fails. Escape, the mask, and the close control
// all close it.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { parseAnsiLines } from './ansi.ts'
import { renderAnsiLine } from './ansi-line.tsx'
import { Modal } from './Modal.tsx'
import { useCopyFeedback } from './use-copy-feedback.ts'
import css from './PagedTextViewer.module.css'

/** One page of the text, as the caller's data source returns it. */
export interface PagedTextPage {
  /** The page's text; the viewer appends it to everything loaded before. */
  text: string
  /** Position of the next page, passed verbatim to the next `load`; absent ends the text. */
  next?: string
  /** Length of the complete text in the source's own unit (bytes for job output), when the source reports it. */
  total?: number
}

/** Display copy for the reading surface; the owner passes localized labels. */
export interface PagedTextViewerLabels {
  /** Accessible label of the close control. */
  close: string
  /** Copy-control idle label. */
  copy: string
  /** Copy-control label during the post-copy confirmation window. */
  copied: string
  /** Wrap-toggle text while the text keeps its columns. */
  wrap: string
  /** Wrap-toggle text while the text is soft-wrapped. */
  unwrap: string
  /** Text of the load control: it loads the next page and retries a failed one. */
  loadMore: string
  /** Note shown while a page loads. */
  loading: string
  /** Inline error text for a failed load, given the failure's message. */
  error: (message: string) => string
}

export interface PagedTextViewerProps {
  /** Dialog heading and the text region's accessible name. */
  title: string
  /** Resolve one page: the first page for no position, otherwise the page a previous `next` named. Rejecting shows the inline error. */
  load: (position?: string) => Promise<PagedTextPage>
  /** Localized display copy. */
  labels: PagedTextViewerLabels
  /** Close command: the close control, the mask, and Escape reach it; the owner unmounts the viewer. */
  onClose: () => void
  /** Extra class merged onto the dialog card. */
  className?: string | undefined
}

/** Where the viewer stands with the page it requested last. */
type Phase =
  | { kind: 'loading' }
  | { kind: 'ready' }
  | { kind: 'error'; message: string }

/**
 * Read one complete text page by page inside a modal.
 * @param props - see {@link PagedTextViewerProps}.
 * @returns the portaled reading dialog.
 */
export function PagedTextViewer({ title, load, labels, onClose, className }: PagedTextViewerProps) {
  const [text, setText] = useState('')
  // The position of the page to request next; only a loaded page moves it, so
  // a retry asks for the page that failed.
  const [next, setNext] = useState<string | undefined>(undefined)
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  const [wrapped, setWrapped] = useState(false)
  const { copied, onCopy } = useCopyFeedback(text)
  const latestLoad = useRef(load)
  latestLoad.current = load
  // Requests are settled in order of issue: a response that lands after a
  // newer request or after unmount no longer describes the viewer.
  const request = useRef(0)

  const fetchPage = useCallback(async (position: string | undefined): Promise<void> => {
    request.current += 1
    const issued = request.current
    setPhase({ kind: 'loading' })
    try {
      const page = await latestLoad.current(position)
      if (issued !== request.current) return
      setText(current => current + page.text)
      setNext(page.next)
      setPhase({ kind: 'ready' })
    } catch (error: unknown) {
      if (issued !== request.current) return
      setPhase({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }, [])

  useEffect(() => {
    void fetchPage(undefined)
    return () => {
      request.current += 1
    }
  }, [fetchPage])

  const lines = useMemo(() => parseAnsiLines(text), [text])
  const initialLoading = phase.kind === 'loading' && text === ''

  return (
    <Modal open onClose={onClose} title={title} closeLabel={labels.close} className={clsx(css.dialog, className)}>
      <div className={css.toolbar}>
        <button
          type="button"
          className={css.control}
          aria-pressed={wrapped}
          onClick={() => { setWrapped(value => !value) }}
        >
          {wrapped ? labels.unwrap : labels.wrap}
        </button>
        {text !== '' && (
          <button type="button" className={css.control} onClick={onCopy}>
            {copied ? labels.copied : labels.copy}
          </button>
        )}
      </div>
      <div
        className={css.text}
        role="region"
        aria-label={title}
        tabIndex={0}
        data-wrapped={wrapped ? '' : undefined}
      >
        {initialLoading
          ? <span className={css.note}>{labels.loading}</span>
          : lines.map((line, index) => <div key={index} className={css.line}>{renderAnsiLine(line)}</div>)}
      </div>
      <div className={css.footer}>
        {phase.kind === 'loading' && text !== '' && <span className={css.note}>{labels.loading}</span>}
        {phase.kind === 'error' && (
          <>
            <span className={css.error} role="alert">{labels.error(phase.message)}</span>
            <button type="button" className={css.control} onClick={() => { void fetchPage(next) }}>
              {labels.loadMore}
            </button>
          </>
        )}
        {phase.kind === 'ready' && next !== undefined && (
          <button type="button" className={css.control} onClick={() => { void fetchPage(next) }}>
            {labels.loadMore}
          </button>
        )}
      </div>
    </Modal>
  )
}
