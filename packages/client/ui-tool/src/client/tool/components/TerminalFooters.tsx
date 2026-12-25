/**
 * The complete-output footers a terminal card composes under its output: the
 * retained-artifact bar and the truncated-output bar. Each bar names what was
 * kept and where, and its control opens the paged viewer over the matching
 * wire read. A bar whose material is absent does not render.
 */
import { useMemo, useState } from 'react'
import { PagedTextViewer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PagedTextViewerLabels, PagedTextViewerProps } from '@deepseek-ai/dsh-client-ui-primitives'
import type { JobView, SessionId, ToolResultArtifactView } from '@deepseek-ai/dsh-client-runtime/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolWireApi } from '../../contract/slots.ts'
import { pagedTextLabels } from '../models/terminal-card-model.ts'
import { artifactReader, jobOutputReader } from '../models/result-text-reads.ts'
import css from './TerminalFooters.module.css'

/** What one footer bar states, and the paged text its control opens. */
interface PagedTextBarProps {
  /** What was kept, in one word group. */
  note: string
  /** Where it was kept: an artifact locator or the spill paths. */
  locator: string
  /** Byte count of the complete text, already worded; absent when the source reports none. */
  bytesNote: string | undefined
  /** The control's text. */
  action: string
  /** Dialog title of the viewer. */
  title: string
  /** Viewer display copy. */
  labels: PagedTextViewerLabels
  /** The viewer's page reader. */
  load: PagedTextViewerProps['load']
}

/**
 * One footer bar: a note, its locator, an optional byte count, and the
 * control that opens the complete text in the paged viewer.
 * @param props - see {@link PagedTextBarProps}.
 * @returns the bar and, once opened, the viewer.
 */
function PagedTextBar({ note, locator, bytesNote, action, title, labels, load }: PagedTextBarProps) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <div className={css.bar}>
        <span className={css.note}>{note}</span>
        <span className={css.locator} title={locator}>{locator}</span>
        {bytesNote !== undefined && <span className={css.facts}>{bytesNote}</span>}
        <button type="button" className={css.action} onClick={() => { setOpen(true) }}>{action}</button>
      </div>
      {open && <PagedTextViewer title={title} load={load} labels={labels} onClose={() => { setOpen(false) }} />}
    </>
  )
}

/** The footers' inputs: the card's result facts, the wire face, and the locale seats. */
export interface TerminalFootersProps {
  /** The complete-result artifact that took the result over; absent draws no artifact bar. */
  artifact: ToolResultArtifactView | undefined
  /** Spill paths the output's truncation notices name; empty draws no truncation bar. */
  truncatedPaths: readonly string[]
  /** Registry id of the job whose complete stream backs the truncation bar; absent draws none. */
  jobId: JobView['id'] | undefined
  /** Wire face the two bars read through. */
  api: ToolWireApi
  /** Session whose live Agent authorizes the reads. */
  sessionId: SessionId
  /** Dialog title of both viewers. */
  title: string
  /** Conversation locale seat (the viewer's copy labels). */
  t: TranslateNS<'conversation'>
  /** Tool locale seat (the bars' copy and the viewer's other labels). */
  tTool: TranslateNS<'tool'>
}

/**
 * Compose the complete-output footers of one terminal card.
 * @param props - see {@link TerminalFootersProps}.
 * @returns the artifact bar and the truncation bar, each when its material is present.
 */
export function TerminalFooters({ artifact, truncatedPaths, jobId, api, sessionId, title, t, tTool }: TerminalFootersProps) {
  const labels = useMemo(() => pagedTextLabels(t, tTool), [t, tTool])
  return (
    <>
      {artifact !== undefined && (
        <PagedTextBar
          note={tTool('bash.artifactRetained')}
          locator={artifact.locator}
          bytesNote={tTool('size.bytes', { bytes: artifact.bytes })}
          action={tTool('bash.viewFull')}
          title={title}
          labels={labels}
          load={artifactReader(api, sessionId, artifact.locator)}
        />
      )}
      {jobId !== undefined && truncatedPaths.length > 0 && (
        <PagedTextBar
          note={tTool('bash.outputTruncated')}
          locator={truncatedPaths.join(', ')}
          bytesNote={undefined}
          action={tTool('bash.viewFullOutput')}
          title={title}
          labels={labels}
          load={jobOutputReader(api, sessionId, jobId)}
        />
      )}
    </>
  )
}
