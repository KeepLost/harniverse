// ProducedFiles: the deliverables rows a finished turn ends with. Produced
// paths come pre-matched by the turn-tail chain from the mutation tools'
// follow-along locations; presented declarations come from the
// `deliverables/presented` session events. Neither reads the closing prose.
// Clicking a chip asks the workbench's document view first — the preview a
// tree click opens, which a remote browser can read — and falls back to the
// same openFile the tool rows use, the Host's own opener on the Host machine.

import { useLayoutEffect, useRef, useState } from 'react'
import { LinkIcon, classifyLinkPath } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostDescriptionSource } from '@deepseek-ai/dsh-client-connection/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { TurnTailOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { basename, type DeliverablesMatch } from './turn-deliverables.ts'
import { TurnEdits } from './TurnEdits.tsx'
import type { NS } from './locales.ts'
import css from './ProducedFiles.module.css'

/** At most six chips compete for the one-line summary; every other path stays counted. */
const SHOWN_LIMIT = 6

/**
 * Select the largest prefix whose measured chips and exact remainder fit.
 * @param available - usable width of the one-line file lane.
 * @param gap - computed flex gap between adjacent visible items.
 * @param chipWidths - measured widths for the candidate file chips.
 * @param moreWidthsByShown - exact localized remainder width for each shown count.
 * @returns Number of leading chips to render.
 */
export function fitProducedFiles(
  available: number,
  gap: number,
  chipWidths: readonly number[],
  moreWidthsByShown: readonly (number | undefined)[],
): number {
  if (available <= 0) return chipWidths.length
  const prefix = [0]
  let prefixWidth = 0
  for (const width of chipWidths) {
    prefixWidth += width
    prefix.push(prefixWidth)
  }
  let largestFit = 0
  for (const [shown, width] of prefix.entries()) {
    const more = moreWidthsByShown[shown]
    const items = shown + (more === undefined ? 0 : 1)
    const needed = width + (more ?? 0) + Math.max(0, items - 1) * gap
    if (needed <= available) largestFit = shown
  }
  return largestFit
}

/** Registration-side Host capability facts. */
export interface ProducedFilesInjected {
  /** Whether the browser itself is connected over loopback. */
  isLoopback: boolean
  /**
   * Ask the workbench's document view to show one file of a Session; true
   * once it took the request, false when no workbench is composed, no
   * Workspace accounts the Session, or the file lies outside it. The view
   * runs `fallback` itself for a file it cannot show.
   */
  openDocument: (sessionId: SessionId, path: string, fallback: () => void) => boolean
  hooks: {
    /** Current generation's Host description, bound by the slot renderer. */
    hostDescription: HostDescriptionSource
  }
}

/** Matched deliverables plus the openers, the closing Session, locale, and injected Host capability. */
export type ProducedFilesProps = Pick<TurnTailOwnerProps, 'openFile' | 'revealCall'> & Pick<PropsRuntime<'conversation.chat.turnTail'>, 'sessionId'> & {
  matched: DeliverablesMatch
} & PropsLocale<typeof NS> & InjectFace<ProducedFilesInjected>

function moreLabel(t: ProducedFilesProps['t'], count: number): string {
  return count === 1 ? t('produced.moreOne') : t('produced.more', { count: String(count) })
}

/**
 * Render one turn's deliverables: the measured produced lane, the declared
 * final deliverables when the turn carried them, the edits behind the produced
 * files, or — for a turn whose records are only partly loaded — the note that
 * says no count is complete.
 * @param props - selector-matched deliverables, the chat view's file opener and reveal request, and the locale seat.
 * @returns The deliverables rows.
 */
export function ProducedFiles({
  matched: { produced: paths, presented, edits, partial }, sessionId, openFile, revealCall, openDocument, isLoopback, useHostDescription, t,
}: ProducedFilesProps) {
  const hostCanOpenPath = useHostDescription(description => description?.canOpenPath === true)
  const canOpenPath = isLoopback && hostCanOpenPath
  // The document view answers when it can; the Host opener answers a decline
  // and a file the view cannot show.
  const open = (path: string): void => {
    if (!openDocument(sessionId, path, () => { openFile(path) })) openFile(path)
  }
  const limit = Math.min(paths.length, SHOWN_LIMIT)
  const [shownCount, setShownCount] = useState(limit)
  const rowRef = useRef<HTMLDivElement>(null)
  const chipProbes = useRef<Array<HTMLButtonElement | null>>([])
  const moreProbe = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    const row = rowRef.current
    const remainderProbe = moreProbe.current
    /* v8 ignore next -- React attaches both refs before the layout effect runs. */
    if (row === null || remainderProbe === null) return
    const measure = (): void => {
      const styles = getComputedStyle(row)
      const gap = Number.parseFloat(styles.columnGap || styles.gap) || 0
      // React attaches every still-mounted callback ref before layout effects run.
      const activeChipProbes = chipProbes.current.slice(0, limit) as HTMLButtonElement[]
      const chips = activeChipProbes.map(probe => probe.getBoundingClientRect().width)
      const more = Array.from({ length: limit + 1 }, (_, candidate) => {
        if (paths.length === candidate) return undefined
        remainderProbe.textContent = moreLabel(t, paths.length - candidate)
        return remainderProbe.getBoundingClientRect().width
      })
      setShownCount(fitProducedFiles(row.clientWidth, gap, chips, more))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    for (const probe of [...chipProbes.current, moreProbe.current]) {
      if (probe !== null) observer.observe(probe)
    }
    return () => { observer.disconnect() }
  }, [limit, paths, t])

  const visibleCount = Math.min(shownCount, limit)
  const shown = paths.slice(0, visibleCount)
  const hidden = paths.length - shown.length
  return (
    <div className={css.root}>
      {partial && <span className={css.partial} data-turn-edits-partial>{t('edits.partial')}</span>}
      {paths.length > 0 && <span className={css.label}>{t('produced.label')}</span>}
      {paths.length > 0 && (
        <div ref={rowRef} className={css.row} data-produced-files-row>
          {shown.map(path => (
            <button
              key={path}
              type="button"
              className={css.file}
              // The full path is the disambiguator when two turns produce files
              // that share a basename; the chip itself stays short.
              title={path}
              aria-label={t('produced.open', { name: path })}
              onClick={() => { open(path) }}
            >
              <LinkIcon kind={classifyLinkPath(path)} className={css.fileIcon} />
              <span className={css.fileName}>{basename(path)}</span>
            </button>
          ))}
          {hidden > 0 && <span className={css.more}>{moreLabel(t, hidden)}</span>}
        </div>
      )}
      {presented.length > 0 && (
        // Declared final deliverables wrap rather than measure: the closing
        // declaration set is small by the tool's own per-call cap, and its
        // descriptions ride each chip's title as the longer disambiguator.
        <div className={css.presented} data-presented-files-row>
          <span className={css.presentedLabel}>{t('presented.label')}</span>
          {presented.map(file => (
            <button
              key={`${file.seq}:${file.index}:${file.path}`}
              type="button"
              className={css.file}
              title={file.description === undefined ? file.path : `${file.path} — ${file.description}`}
              aria-label={t('presented.open', { name: file.path })}
              onClick={() => { open(file.path) }}
            >
              <LinkIcon kind={classifyLinkPath(file.path)} className={css.fileIcon} />
              <span className={css.fileName}>{basename(file.path)}</span>
            </button>
          ))}
        </div>
      )}
      {hidden > 0 && canOpenPath && (
        <button type="button" className={css.showFolder} onClick={() => { openFile('.') }}>
          <LinkIcon kind="folder" className={css.fileIcon} />
          {t('produced.showInFolder')}
        </button>
      )}
      {edits.length > 0 && <TurnEdits edits={edits} open={open} revealCall={revealCall} t={t} />}
      {paths.length > 0 && (
        <div className={css.measure} aria-hidden="true">
          {paths.slice(0, limit).map((path, index) => (
            <button
              key={path}
              ref={(node) => { chipProbes.current[index] = node }}
              type="button"
              tabIndex={-1}
              className={`${css.file} ${css.probe}`}
            >
              <LinkIcon kind={classifyLinkPath(path)} className={css.fileIcon} />
              <span className={css.fileName}>{basename(path)}</span>
            </button>
          ))}
          <span ref={moreProbe} className={`${css.more} ${css.probe}`} />
        </div>
      )}
    </div>
  )
}
