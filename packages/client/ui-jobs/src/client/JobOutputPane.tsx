/**
 * One job's output as an expanded row body: a terminal card over the retained
 * ring and, once the ring holds less than the producer emitted, a footer that
 * opens the paged viewer over the complete stream. The pane owns nothing but
 * its accumulated window: every poll is a fresh non-consuming read from the
 * last returned offset, so the model's consuming cursor is never disturbed.
 * A read failure renders inline and the poll keeps trying while the job is
 * live, so a reconnect self-heals.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { IApiClient, SessionId } from '@deepseek-ai/dsh-client-connection/client'
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import { PagedTextViewer, TerminalBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PagedTextViewerProps } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  isLive, terminalLabels, viewerLabels, type JobId, type JobTranslate,
} from './jobs-model.ts'
import css from './Jobs.module.css'

/** Poll cadence of the live output follow, in milliseconds. */
const FOLLOW_INTERVAL_MS = 500

/** Page budget of one complete-output read, in bytes. */
const PAGE_BYTES = 65_536

/** Byte budget of the probe that decides whether a stderr stream exists. */
const PROBE_BYTES = 1

/** A complete-output stream the viewer can read. */
type Stream = 'stdout' | 'stderr'

/** Display name of each stream. */
const STREAM_LABELS: Record<Stream, 'output.stdout' | 'output.stderr'> = {
  stdout: 'output.stdout',
  stderr: 'output.stderr',
}

/**
 * The paged viewer's `load` over one complete-output stream: each page's
 * whole-stream byte offset addresses the next, and the text ends when a page
 * reaches the stream length. A refused read rejects with the host's message,
 * which the viewer turns into its inline error.
 * @param api - wire face carrying the complete-output read.
 * @param sessionId - session whose live Agent authorizes the read.
 * @param jobId - registry-issued identity of the job.
 * @param stream - the stream to page through.
 * @returns the viewer's `load` over the stream.
 */
function streamReader(
  api: Pick<IApiClient, 'jobs'>,
  sessionId: SessionId,
  jobId: JobId,
  stream: Stream,
): PagedTextViewerProps['load'] {
  return async (position) => {
    const response = await api.jobs.readOutput({
      sessionId,
      jobId,
      stream,
      maxBytes: PAGE_BYTES,
      ...position === undefined ? {} : { offsetBytes: Number(position) },
    })
    const result = response.result
    if (!result.ok) throw new Error(result.error.message)
    const page = result.value
    return {
      text: page.text,
      total: page.totalBytes,
      ...page.nextOffsetBytes < page.totalBytes ? { next: String(page.nextOffsetBytes) } : {},
    }
  }
}

/** Props of the expanded row's output viewer. */
export interface JobOutputPaneProps {
  /** The record whose output the pane draws. */
  readonly job: JobView
  /** Wire face carrying the follow and the complete-output read. */
  readonly api: Pick<IApiClient, 'jobs'>
  /** Session whose live Agent authorizes the reads. */
  readonly sessionId: SessionId
  /** Namespace translator. */
  readonly t: JobTranslate
}

/**
 * Render one job's retained output ring as a terminal card, polling while the
 * job is live and reading once more after it settles.
 * @param props - the record, the wire face, identities, and the translator.
 * @returns the card, its inline error, and the open viewer if any.
 */
export function JobOutputPane({ job, api, sessionId, t }: JobOutputPaneProps) {
  const live = isLive(job)
  const [text, setText] = useState('')
  const [error, setError] = useState<string | undefined>(undefined)
  const [truncated, setTruncated] = useState(false)
  const [unread, setUnread] = useState(0)
  const [stderrBytes, setStderrBytes] = useState<number | undefined>(undefined)
  const [stream, setStream] = useState<Stream>('stdout')
  const [viewerStream, setViewerStream] = useState<Stream | undefined>(undefined)
  const offset = useRef(0)
  // The complete streams matter only once the ring is not the whole story.
  const needsFooter = truncated || unread > 0
  const hasStderr = (stderrBytes ?? 0) > 0

  // One read at a time, each from the offset the last one returned: a slow
  // response delays the next poll instead of letting two reads share an offset.
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const pull = async (): Promise<void> => {
      try {
        const response = await api.jobs.follow({ sessionId, jobId: job.id, offsetBytes: offset.current })
        if (!active) return
        const result = response.result
        if (result.ok) {
          setError(undefined)
          offset.current = result.value.nextOffsetBytes
          if (result.value.text !== '') setText(current => current + result.value.text)
          if (result.value.truncated) setTruncated(true)
          setUnread(Math.max(0, result.value.totalBytes - result.value.nextOffsetBytes))
        } else {
          setError(result.error.message)
        }
      } catch (error: unknown) {
        // A transport failure renders inline; the next poll reads the same offset again.
        if (active) setError(error instanceof Error ? error.message : String(error))
      }
      if (active && live) timer = setTimeout(() => { void pull() }, FOLLOW_INTERVAL_MS)
    }
    void pull()
    return () => {
      active = false
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [api, sessionId, job.id, live])

  // A probe decides whether a second stream exists before any tab promises
  // one; it runs again when the job settles, since stderr may arrive late. A
  // probe that outlives its effect never overrides a newer answer.
  useEffect(() => {
    if (!needsFooter) return
    let current = true
    setStderrBytes(undefined)
    void api.jobs.readOutput({
      sessionId, jobId: job.id, stream: 'stderr', offsetBytes: 0, maxBytes: PROBE_BYTES,
    }).then(
      (response) => {
        if (!current) return
        const result = response.result
        setStderrBytes(result.ok ? result.value.totalBytes : undefined)
      },
      () => {
        // A probe that cannot read leaves the stream tabs unoffered rather than promising a stream it cannot show.
        if (current) setStderrBytes(undefined)
      },
    )
    return () => {
      current = false
    }
  }, [api, sessionId, job.id, needsFooter, live])

  const labels = useMemo(() => terminalLabels(job, t), [job, t])

  const footer = (
    <div className={css.footerBar}>
      {hasStderr && (
        <div className={css.streams} role="tablist" aria-label={t('output.streams')}>
          <button
            type="button"
            role="tab"
            className={css.streamTab}
            aria-selected={stream === 'stdout'}
            onClick={() => { setStream('stdout') }}
          >
            {t('output.stdout')}
          </button>
          <button
            type="button"
            role="tab"
            className={css.streamTab}
            aria-selected={stream === 'stderr'}
            onClick={() => { setStream('stderr') }}
          >
            {t('output.stderr')}
          </button>
        </div>
      )}
      <button type="button" className={css.viewFull} onClick={() => { setViewerStream(stream) }}>
        {t('output.viewFull')}
      </button>
    </div>
  )

  return (
    <>
      {error !== undefined && (
        <p className={css.outputError} role="alert">{t('output.error', { message: error })}</p>
      )}
      <TerminalBlock
        className={css.terminal}
        command={job.label}
        cwd={job.cwd}
        output={text}
        running={live}
        exitCode={live ? undefined : (job.exitCode ?? undefined)}
        signal={live ? undefined : (job.signal ?? undefined)}
        labels={labels}
        footer={needsFooter ? footer : undefined}
      />
      {viewerStream !== undefined && (
        <PagedTextViewer
          key={viewerStream}
          title={hasStderr
            ? t('output.viewerTitleStream', { stream: t(STREAM_LABELS[viewerStream]) })
            : t('output.viewerTitle')}
          load={streamReader(api, sessionId, job.id, viewerStream)}
          labels={viewerLabels(t)}
          onClose={() => { setViewerStream(undefined) }}
        />
      )}
    </>
  )
}
