// TurnEdits: one finished turn's successful mutations, grouped by file. The
// rows carry only each path, its count, and the Tool call behind every edit —
// the diff itself stays in the chat row that made it, which a click reveals.
// Files and per-file edits arrive in batches, so a turn with hundreds of
// edits still mounts a bounded list until the reader asks for more.

import { useId, useState } from 'react'
import { LinkIcon, classifyLinkPath } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { basename, type FileEdits } from './turn-deliverables.ts'
import type { NS } from './locales.ts'
import css from './ProducedFiles.module.css'

/** Files listed before the reader asks for the next batch. */
export const FILE_BATCH = 6
/** Edits listed per file before the reader asks for the next batch. */
export const EDIT_BATCH = 10

/** Matched edits plus the openers and the locale seat. */
export interface TurnEditsProps {
  /** One group per produced path, in first-seen order. */
  readonly edits: readonly FileEdits[]
  /** Open a path the way a produced chip does. */
  readonly open: (path: string) => void
  /** The chat view's reveal request; false leaves the reader where they are. */
  readonly revealCall: (callId: string) => boolean
  readonly t: PropsLocale<typeof NS>['t']
}

/**
 * Render the turn's edits as a collapsed summary that expands into one row
 * per file; each edit is a numbered button that reveals its Tool call.
 * @param props - matched edits, the openers, and the locale seat.
 * @returns The edits summary and its expandable file list.
 */
export function TurnEdits({ edits, open, revealCall, t }: TurnEditsProps) {
  const listId = useId()
  const [expanded, setExpanded] = useState(false)
  const [fileLimit, setFileLimit] = useState(FILE_BATCH)
  // Per-file limits grow a batch at a time; an absent entry means one batch.
  const [editLimits, setEditLimits] = useState<Readonly<Record<string, number>>>({})
  const [notice, setNotice] = useState<string | null>(null)
  const total = edits.reduce((sum, file) => sum + file.edits.length, 0)
  const shown = edits.slice(0, fileLimit)
  const hiddenFiles = edits.length - shown.length

  const locate = (callId: string): void => {
    setNotice(revealCall(callId) ? null : t('edits.unlocated'))
  }

  return (
    <div className={css.edits} data-turn-edits>
      <button
        type="button"
        className={css.editsToggle}
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => { setExpanded(value => !value) }}
      >
        {t('edits.summary', { edits: String(total), files: String(edits.length) })}
      </button>
      {notice !== null && <span className={css.notice} role="status">{notice}</span>}
      {expanded && (
        <ul className={css.editFiles} id={listId}>
          {shown.map((file) => {
            const limit = editLimits[file.path] ?? EDIT_BATCH
            const visible = file.edits.slice(0, limit)
            const hidden = file.edits.length - visible.length
            return (
              <li key={file.path} className={css.editFile} data-turn-edits-file={file.path}>
                <button
                  type="button"
                  className={css.file}
                  title={file.path}
                  aria-label={t('produced.open', { name: file.path })}
                  onClick={() => { open(file.path) }}
                >
                  <LinkIcon kind={classifyLinkPath(file.path)} className={css.fileIcon} />
                  <span className={css.fileName}>{basename(file.path)}</span>
                </button>
                <span className={css.editCount}>{t('edits.count', { count: String(file.edits.length) })}</span>
                <span className={css.editButtons}>
                  {visible.map((edit, index) => (
                    <button
                      key={edit.callId}
                      type="button"
                      className={css.edit}
                      aria-label={t('edits.locate', { index: String(index + 1), name: file.path })}
                      onClick={() => { locate(edit.callId) }}
                    >
                      {index + 1}
                    </button>
                  ))}
                  {hidden > 0 && (
                    <button
                      type="button"
                      className={css.editMore}
                      onClick={() => { setEditLimits(limits => ({ ...limits, [file.path]: limit + EDIT_BATCH })) }}
                    >
                      {t('edits.more', { count: String(hidden) })}
                    </button>
                  )}
                </span>
              </li>
            )
          })}
          {hiddenFiles > 0 && (
            <li>
              <button
                type="button"
                className={css.editMore}
                onClick={() => { setFileLimit(limit => limit + FILE_BATCH) }}
              >
                {t('edits.moreFiles', { count: String(hiddenFiles) })}
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  )
}
