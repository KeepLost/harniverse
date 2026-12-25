// job_output toolview registrant: third-party posture over the keyed toolview
// hole (ctx.slots.register + the slot's own props — never imports the chat
// domain).
//
// A settled job_output call carries its presentation meta: a read names the job
// and the delta it returned, an extraction names the file it wrote. The
// collapsed row titles the act and the job id; expanded, a read shows the
// job's command from the session's job mirror with the delta as a terminal
// card and the status line under it, and an extraction shows its file path
// with a copy-path control plus the line and byte counts. Any call without a
// well-formed meta — one still running, or a result whose meta does not match
// either shape — lands on the generic card.

import { useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import {
  DisclosureRow, IconInspectOutline12, IconQueueOutline14, TerminalBlock, useCopyFeedback,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { JobView, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolCallViewProps, ToolDocumentInjected } from '../../contract/slots.ts'
import {
  terminalBlockLabels, terminalChromeLabels,
} from '../models/terminal-card-model.ts'
import { leadingFor, stateStatus } from '../components/ToolRow.tsx'
import { GenericToolCard } from './GenericToolCard.tsx'
import { toolRowModel } from '../models/tool-call-model.ts'
import { unmaskedText, type SentTextMask } from '../models/text-mask.ts'
import { CONVERSATION_NS as NS } from '../../locale.ts'
import css from './job-output-row.module.css'

type JobOutputRowProps = ToolCallViewProps & PropsLocale<'conversation'> & Partial<ToolDocumentInjected>

/** Stable empty list so a session whose mirror holds no job keeps one array identity. */
const NO_JOBS: readonly JobView[] = []

/** The job status facts both job_output meta shapes carry. */
interface JobStatus {
  jobId: string
  status: string
  /** Producer-supplied status detail ('exit code: 3'). */
  detail?: string
}

/** The presentation meta of one job_output result, narrowed from wire JSON. */
type JobOutputMeta = JobStatus & (
  | { kind: 'read'; text: string }
  | { kind: 'extract'; path: string; bytes: number; lines: number }
)

/**
 * Whether a wire value is a usable identifier or status word.
 * @param value - the meta field as received.
 * @returns true for a non-blank string.
 */
function isWord(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/**
 * Whether a wire value is a count the card can state.
 * @param value - the meta field as received.
 * @returns true for a non-negative integer.
 */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * Narrow a settled job_output result's meta into the shape the card draws.
 * Every field is wire JSON and is checked rather than trusted; any mismatch
 * yields null, which sends the call to the generic card.
 * @param meta - the result node's persisted presentation meta.
 * @returns the narrowed meta, or null when it matches neither shape.
 */
function readOutputMeta(meta: unknown): JobOutputMeta | null {
  if (typeof meta !== 'object' || meta === null) return null
  const { kind, jobId, status, detail, text, path, bytes, lines } = meta as {
    kind?: unknown
    jobId?: unknown
    status?: unknown
    detail?: unknown
    text?: unknown
    path?: unknown
    bytes?: unknown
    lines?: unknown
  }
  if (!isWord(jobId) || !isWord(status)) return null
  if (detail !== undefined && !isWord(detail)) return null
  const facts = { jobId, status, ...detail === undefined ? {} : { detail } }
  if (kind === 'read') return typeof text === 'string' ? { ...facts, kind: 'read', text } : null
  if (kind === 'extract') {
    return isWord(path) && isCount(bytes) && isCount(lines)
      ? { ...facts, kind: 'extract', path, bytes, lines }
      : null
  }
  return null
}

/**
 * The model-facing status line the job controller ends every response with,
 * reproduced from the meta's status facts.
 * @param meta - the narrowed meta.
 * @returns the status line.
 */
function statusLine(meta: JobStatus): string {
  return meta.detail === undefined
    ? `[status: ${meta.status}]`
    : `[status: ${meta.status}, ${meta.detail}]`
}

/**
 * The extraction's receipt: the file path, its copy control, the Open control
 * that places the file in the workbench, and the counts.
 * @param props - the narrowed extraction meta, the locale seat, the mask, and the optional opener.
 * @returns the receipt.
 */
function ExtractionReceipt({ meta, tTool, mask, onOpen }: {
  meta: Extract<JobOutputMeta, { kind: 'extract' }>
  tTool: JobOutputRowProps['tTool']
  mask: SentTextMask
  onOpen: (() => void) | undefined
}) {
  // The control copies the path as written; only what it draws is masked.
  const { copied, onCopy } = useCopyFeedback(meta.path)
  return (
    <div className={css.receipt}>
      <span className={css.path} title={meta.path}>{mask(meta.path)}</span>
      <button type="button" className={css.control} onClick={onCopy}>
        {copied ? tTool('jobOutput.pathCopied') : tTool('jobOutput.copyPath')}
      </button>
      {onOpen !== undefined && (
        <button type="button" className={css.control} onClick={onOpen}>{tTool('jobOutput.open')}</button>
      )}
      <span className={css.facts}>
        {tTool('jobOutput.lines', { lines: meta.lines })} · {tTool('size.bytes', { bytes: meta.bytes })}
      </span>
    </div>
  )
}

/**
 * Open an extracted file as a workbench document, leaving it to the Host
 * opener when no workbench takes the request.
 * @param openDocument - the workbench document opener.
 * @param openFile - the chat view's Host opener.
 * @param sessionId - the Session whose workbench takes the request.
 * @param path - the extracted file's absolute path.
 */
function openExtraction(
  openDocument: ToolDocumentInjected['openDocument'], openFile: (path: string) => void, sessionId: SessionId, path: string,
): void {
  if (!openDocument(sessionId, path, () => { openFile(path) })) openFile(path)
}

/**
 * job_output row: the collapsed title names the read or the extraction and
 * the job id; the expanded body shows the read delta as the job's terminal,
 * or the extraction's receipt.
 * @param props - the toolview runtime share plus the standard locale seat.
 * @returns the job_output row, or the generic card for a call without a well-formed meta.
 */
export function JobOutputRow(props: JobOutputRowProps) {
  const settled = 'kind' in props.block ? props.block : undefined
  const meta = settled === undefined ? null : readOutputMeta(settled.meta)
  if (meta === null) return <GenericToolCard {...props} t={props.t} />
  return <SettledJobOutputRow {...props} meta={meta} />
}

function SettledJobOutputRow({
  toolName, block, sessionId, useSessions, openFile, openDocument, inspect, t, tTool, maskText, meta,
}: JobOutputRowProps & {
  meta: JobOutputMeta
}) {
  const jobs = useSessions(list => list.jobsBySession[sessionId]) ?? NO_JOBS
  const job = jobs.find(candidate => candidate.id === meta.jobId)
  const model = toolRowModel(toolName, block)
  const [open, setOpen] = useState(false)
  const mask = maskText ?? unmaskedText
  const status = stateStatus(model.state, t, undefined)
  const title = meta.kind === 'read' ? tTool('jobOutput.readTitle') : tTool('jobOutput.extractTitle')
  const openReceipt = meta.kind === 'extract' && openDocument !== undefined
    ? () => { openExtraction(openDocument, openFile, sessionId, meta.path) }
    : undefined
  return (
    <div className={css.root} data-tool={toolName} data-variant="others" data-state={model.state} data-sample="job-output">
      {status !== null && <span className={css.visuallyHidden}>{status}</span>}
      <DisclosureRow
        leadingClassName={css.leading}
        chevronClassName={css.chevron}
        icon={leadingFor(model.state, <IconQueueOutline14 size={14} />)}
        title={`${title} · ${meta.jobId}`}
        open={open}
        expandable
        expandOnRowClick
        keepContentWhenOpen
        onToggle={() => { setOpen(value => !value) }}
      >
        <div className={css.bodyWrap}>
          {meta.kind === 'read'
            ? (
              <TerminalBlock
                command={job?.label ?? ''}
                cwd={job?.cwd}
                output={mask(meta.text)}
                labels={{ ...terminalBlockLabels(t), ...terminalChromeLabels(tTool) }}
                className={css.terminal}
                footer={<div className={css.status}>{statusLine(meta)}</div>}
              />
            )
            : (
              <>
                <ExtractionReceipt meta={meta} tTool={tTool} mask={mask} onOpen={openReceipt} />
                <div className={css.status}>{statusLine(meta)}</div>
              </>
            )}
          {inspect !== undefined && (
            <button type="button" className={css.inspectButton} onClick={inspect}>
              <IconInspectOutline12 />
              Inspect
            </button>
          )}
        </div>
      </DisclosureRow>
    </div>
  )
}

/**
 * The view as a plain registrant plugin. Slot injection follows the chat
 * toolview declaration across independent activation and reload lifetimes.
 */
export const jobOutputToolview = {
  name: 'job-output-toolview',
  inject: ['slots'],
  /**
   * Register the job_output row into the Tool-owned keyed view slot with the
   * workbench document opener; a missing or declining opener leaves the file
   * to the Host opener.
   * @param ctx - registrant context (disposal rides ctx.effect inside slots.register).
   */
  apply(ctx: Context): void {
    // The optional service is read at click time, so composing the workbench
    // in or out takes effect without reloading this registrant.
    const injected: ToolDocumentInjected = {
      openDocument: (sessionId, path, fallback) => ctx.get('chatDocumentOpener')?.open(sessionId, path, fallback) === true,
    }
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register({ name: 'tool.call.toolview', key: 'job_output', locale: NS, inject: () => injected }, JobOutputRow))
  },
}
