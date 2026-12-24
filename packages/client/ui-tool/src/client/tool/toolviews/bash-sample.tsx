// Bash toolview registrant: third-party posture over the keyed toolview hole
// (ctx.slots.register + the slot's own props — never imports the chat domain).
//
// The collapsed row is command-first. The COMMAND is the primary text —
// monospace, soft-wrapped, two lines at most, `+N 行` past that — over the
// model-authored description as one muted line. The right-hand status area
// shows an elapsed timer while the command runs, then a status dot with
// `退出码 N` / `已停止` / `已失败` and the duration. While the command runs,
// a two-press 停止 control stops its job through the connection api and the
// row names the latest non-empty output line: the job's output ring is polled
// every 500 ms, and the expanded card is the TerminalBlock over that live
// output. A settled call whose result names a `jobId` did not finish: the row
// stays running with a 后台 tag and follows that job to its own settlement.
// Execution failures that settle without terminal material keep the bounded
// generic IN/OUT fallback. Both expand through the whole summary row (click /
// Enter / Space, icon→chevron hover preview), and the expanded card
// max-height-scrolls inside its own surface with the full output.

import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import clsx from 'clsx'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import {
  IconApiOutline14, IconChevronDownOutline14, IconChevronRightOutline14, IconInspectOutline12, StateDot, TerminalBlock,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { JobView, SessionId, ToolResultArtifactView } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolCallViewProps, ToolWireApi, ToolWireInjected } from '../../contract/slots.ts'
import {
  resultContinuation, terminalBlockLabels, terminalCardModel, terminalChromeLabels, type TerminalCardModel,
} from '../models/terminal-card-model.ts'
import { bashRunStatus, isLiveJob, type BashRunStatus } from '../models/bash-row-status.ts'
import { latestOutputLine } from '../models/latest-output-line.ts'
import { isPreparingCall, toolRowModel, type ToolCallBlock, type ToolRowState } from '../models/tool-call-model.ts'
import { unmaskedText, type SentTextMask } from '../models/text-mask.ts'
import { PreparingToolRow } from '../components/PreparingToolRow.tsx'
import { TerminalFooters } from '../components/TerminalFooters.tsx'
import { CONVERSATION_NS as NS } from '../../locale.ts'
import css from './bash-sample.module.css'

/** Bash row props: the toolview runtime share, the standard locale seat, and the wire face. */
type BashRowProps = ToolCallViewProps & PropsLocale<'conversation'> & InjectFace<ToolWireInjected>

/** Poll cadence of the job output ring, in milliseconds. */
const FOLLOW_INTERVAL_MS = 500
/** How long the stop control stays in its confirm posture, in milliseconds. */
const STOP_CONFIRM_MS = 2_500
/** Clock cadence of the elapsed timer, in milliseconds. */
const CLOCK_INTERVAL_MS = 1_000
/** Command lines the collapsed row shows before it counts the rest. */
const COLLAPSED_COMMAND_LINES = 2

/** Stable empty list so a session whose mirror holds no job keeps one array identity. */
const NO_JOBS: readonly JobView[] = []

/** Text color of the status word, by row state; running and ok draw the dot alone. */
const STATUS_TEXT_CLASS: Record<ToolRowState, string | undefined> = {
  preparing: undefined,
  running: undefined,
  ok: undefined,
  error: css.errorText,
  stopped: css.warnText,
}

function leadingFor(state: ToolRowState) {
  switch (state) {
    case 'error': return <StateDot state="error" />
    case 'stopped': return <StateDot state="warning" />
    // Running keeps the icon — the row sweep carries the in-flight signal.
    default: return <IconApiOutline14 size={14} />
  }
}

/** Visually hidden status — StateDot is aria-hidden; AT needs a text label. */
function stateStatus(state: ToolRowState, t: BashRowProps['t']): string | null {
  switch (state) {
    case 'running': return t('bash.running')
    case 'error': return t('bash.failed')
    case 'stopped': return t('bash.stopped')
    default: return null
  }
}

/**
 * The clock sample of the elapsed timer: read once at mount, then once per
 * second while the command runs.
 * @param running - whether the command still runs.
 * @returns the current epoch ms sample.
 */
function useClock(running: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => { setNow(Date.now()) }, CLOCK_INTERVAL_MS)
    return () => { clearInterval(timer) }
  }, [running])
  return now
}

/** The output a followed job produced so far, tagged with the job it came from. */
interface FollowedOutput {
  jobId: JobView['id']
  text: string
}

/** Where the next ring read of one job starts. */
interface RingPosition {
  jobId: JobView['id']
  offset: number
}

/**
 * Follow one job's output ring: a non-consuming read from the last returned
 * offset at once, then every {@link FOLLOW_INTERVAL_MS} while the job is
 * polled. A read that refuses or fails renders as the error message and the
 * poll keeps trying; a settlement that lands after the follow stopped or the
 * row unmounted is dropped.
 * @param api - the connection's job face.
 * @param sessionId - session whose live Agent authorizes the read.
 * @param job - the registry record of the job; absent follows nothing.
 * @param following - whether to read the ring at all.
 * @param polling - whether to keep reading after the first pull.
 * @returns the text read for this job so far, and the latest read's error message.
 */
function useJobOutput(
  api: ToolWireApi,
  sessionId: SessionId,
  job: JobView | undefined,
  following: boolean,
  polling: boolean,
): { text: string; error: string | undefined } {
  const [output, setOutput] = useState<FollowedOutput | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  // The ring offset outlives the effect's re-runs (the read that lands on a
  // job's settlement polls no more) and starts over only for another job.
  const ring = useRef<RingPosition | undefined>(undefined)
  const jobId = job?.id
  useEffect(() => {
    if (jobId === undefined || !following) {
      // A job that left the mirror takes its last read error with it.
      setError(undefined)
      return
    }
    const previous = ring.current
    const position = previous !== undefined && previous.jobId === jobId ? previous : { jobId, offset: 0 }
    ring.current = position
    let active = true
    const pull = async (): Promise<void> => {
      try {
        const response = await api.jobs.follow({ sessionId, jobId, offsetBytes: position.offset })
        if (!active) return
        const result = response.result
        if (!result.ok) {
          setError(result.error.message)
          return
        }
        position.offset = result.value.nextOffsetBytes
        if (result.value.text !== '') {
          const chunk = result.value.text
          setOutput(current => ({
            jobId,
            text: current?.jobId === jobId ? current.text + chunk : chunk,
          }))
        }
        setError(undefined)
      } catch (reason: unknown) {
        if (active) setError(reason instanceof Error ? reason.message : String(reason))
      }
    }
    void pull()
    if (!polling) return () => { active = false }
    const timer = setInterval(() => { void pull() }, FOLLOW_INTERVAL_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [api, sessionId, jobId, following, polling])
  return { text: output !== undefined && output.jobId === jobId ? output.text : '', error }
}

/**
 * The two-press stop of one live job: the first press arms a confirmation
 * that reverts on its own timeout, the second sends the human kill. The
 * control sits inside the row's expand toggle, so its gestures never expand.
 * @param props - the wire face, the job's identities, and the Tool locale seat.
 * @returns the control and its failure alert.
 */
function StopControl({ api, sessionId, jobId, tTool }: {
  api: ToolWireApi
  sessionId: SessionId
  jobId: JobView['id']
  tTool: TranslateNS<'tool'>
}) {
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (!confirming) return
    const timer = setTimeout(() => { setConfirming(false) }, STOP_CONFIRM_MS)
    return () => { clearTimeout(timer) }
  }, [confirming])
  const stop = (): void => {
    if (!confirming) {
      setConfirming(true)
      return
    }
    setConfirming(false)
    void api.jobs.kill({ sessionId, jobId }).then((response) => {
      if (!response.result.ok) setError(response.result.error.message)
    }, (reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason))
    })
  }
  const keepActivationKeys = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
  }
  const label = confirming ? tTool('bash.stopConfirm') : tTool('bash.stop')
  return (
    <span className={css.stopArea}>
      <button
        type="button"
        className={clsx(css.stop, confirming && css.stopConfirm)}
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation()
          stop()
        }}
        onKeyDown={keepActivationKeys}
      >
        {label}
      </button>
      {error !== undefined && (
        <span className={css.stopError} role="alert">{tTool('bash.stopFailed', { message: error })}</span>
      )}
    </span>
  )
}

/**
 * The command a non-terminal bash call names in its arguments; absent when the
 * arguments carry none.
 * @param block - running or settled call.
 * @param mask - the display text mask.
 * @returns the masked command, or undefined.
 */
function argsCommand(block: ToolCallBlock, mask: SentTextMask): string | undefined {
  const raw = 'kind' in block ? block.call?.argsRaw : block.argsRaw
  if (raw === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Arguments that are not JSON (a stream cut mid-call) name no command; the row falls back to its summary.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const command = (parsed as { command?: unknown }).command
  return typeof command === 'string' && command !== '' ? mask(command) : undefined
}

/**
 * The terminal card of a background start whose result presented as a generic
 * card: the job stands in for the missing result view. Its label is the
 * command and its working directory the prompt's; the followed ring, not the
 * result's acknowledgement, is the output the row draws.
 * @param job - the registry record of the background job.
 * @param artifact - the complete-result artifact the result node carries.
 * @param mask - the display text mask.
 * @returns the card the row expands to.
 */
function jobCard(job: JobView, artifact: ToolResultArtifactView | undefined, mask: SentTextMask): TerminalCardModel {
  return {
    description: undefined,
    card: {
      command: mask(job.label), cwd: job.cwd, output: undefined,
      exitCode: undefined, signal: undefined, running: true,
    },
    jobId: job.id,
    stopped: false,
    artifact,
    truncatedPaths: [],
  }
}

/**
 * Bash row: the command first, in the two-line collapsed chrome, the whole
 * row toggling the command's terminal or generic error card. A streamed
 * preparation renders the non-expandable preparing row and touches none of
 * the session hooks or the wire face the dispatched row needs.
 * @param props - see {@link BashRowProps}.
 * @returns the bash row.
 */
export function BashRow(props: BashRowProps) {
  if (isPreparingCall(props.block)) {
    return <PreparingToolRow toolName={props.toolName} icon={<IconApiOutline14 size={14} />}
      title={toolRowModel(props.toolName, props.block).title} t={props.t}
      preparingLabel={props.tTool('row.preparing')} />
  }
  return <StartedBashRow {...props} />
}

function StartedBashRow({ toolName, block, sessionId, useSessions, inspect, t, tTool, maskText, api }: BashRowProps) {
  const model = toolRowModel(toolName, block)
  // Everything this row draws beyond the model derivation goes through the
  // conversation's mask; a host that renders the row without one draws as written.
  const mask = maskText ?? unmaskedText
  // Session workspace root: the terminal view's cwd resolves against it (an
  // omitted workdir IS the workspace), which the pure presenter cannot do.
  const cwd = useSessions(list => list.byId[sessionId]?.cwd)
  const jobs = useSessions(list => list.jobsBySession[sessionId]) ?? NO_JOBS
  const terminal = terminalCardModel(block, cwd, maskText)
  const callRunning = !('kind' in block)
  // A settled result that names a job did not finish: the command continues
  // as that background job.
  const continuation = resultContinuation(block)
  const background = continuation !== undefined
  // The registry record this call reads: the background job its result names,
  // or else its own record — the foreground record while it runs, the
  // retained one once it settled.
  const record = jobs.find(candidate => continuation === undefined
    ? candidate.toolCall?.callId === block.callId
    : candidate.id === continuation.jobId)
  const jobLive = record !== undefined && isLiveJob(record)
  // A background start presents its result as a generic card; the job then
  // stands in as the call's terminal card.
  const card = terminal
    ?? (continuation !== undefined && record !== undefined ? jobCard(record, continuation.artifact, mask) : null)
  // The ring is read while the command runs, while its job is live, and once
  // more for a continued command once the job settled, so the card keeps the
  // job's own output rather than the result's acknowledgement.
  const following = record !== undefined && (callRunning || jobLive || background)
  const followed = useJobOutput(api, sessionId, record, following, callRunning || jobLive)
  const now = useClock(callRunning || jobLive)
  const [expanded, setExpanded] = useState(false)

  // Execution failures (for example cancellation before the process reports a
  // terminal result) use the generic presenter. Keep their recorded args and
  // full error reachable instead of collapsing the row to the first line.
  const genericError = card === null
    && model.state === 'error'
    && (model.body !== null || model.output !== null)
  const expandable = card !== null || genericError
  const open = expanded && expandable
  const failureLine = model.state === 'error' ? model.errorSummary : null
  const status = bashRunStatus({
    callRunning,
    background,
    job: record,
    exitCode: card?.card.exitCode,
    signal: card?.card.signal,
    stopped: card?.stopped === true || model.state === 'stopped',
    errored: model.state === 'error',
    startedAt: background && record !== undefined ? record.startedAt : 'kind' in block ? block.callTime ?? undefined : block.time,
    finishedAt: callRunning ? undefined : background && record !== undefined ? record.finishedAt ?? record.startedAt : block.time,
    now,
  }, t, tTool)
  const command = card?.card.command ?? argsCommand(block, mask) ?? model.summary
  // Two command lines at most; the rest is counted, not drawn.
  const commandLines = command.split('\n')
  const shownCommand = commandLines.slice(0, COLLAPSED_COMMAND_LINES).join('\n')
  const hiddenLines = commandLines.length - COLLAPSED_COMMAND_LINES
  const latest = status.running ? latestOutputLine(followed.text) : null
  const toggleExpand = () => {
    setExpanded(v => !v)
  }
  const toggleFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!expandable || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    toggleExpand()
  }
  const leading = open
    ? <IconChevronDownOutline14 className={css.chevron} />
    : expandable
      ? (
        <>
          <span className={css.iconIdle}>{leadingFor(status.state)}</span>
          <IconChevronRightOutline14 className={clsx(css.chevron, css.chevronHover)} />
        </>
      )
      : leadingFor(status.state)
  const statusWord = stateStatus(status.state, t)
  const durationTitle = status.duration === undefined
    ? undefined
    : tTool(status.running ? 'bash.elapsed' : 'bash.duration', { duration: status.duration })
  return (
    <div className={css.card}>
      <div
        className={css.root}
        data-sample="bash"
        data-variant="bash"
        data-state={status.state}
        data-background={background ? '' : undefined}
        data-expandable={expandable || undefined}
        role={expandable ? 'button' : undefined}
        tabIndex={expandable ? 0 : undefined}
        aria-expanded={expandable ? open : undefined}
        onClick={expandable ? toggleExpand : undefined}
        onKeyDown={expandable ? toggleFromKeyboard : undefined}
      >
        <span className={css.leading}>{leading}</span>
        {statusWord !== null && <span className={css.visuallyHidden}>{statusWord}</span>}
        <span className={css.text}>
          <span className={css.command}>
            {shownCommand}
            {hiddenLines > 0 && <span className={css.moreLines}> {tTool('bash.moreLines', { count: hiddenLines })}</span>}
          </span>
          <span className={css.line}>
            {/* The terminal presenter's description is the contractual
                above-card summary; a failure's first line outranks both. */}
            <span className={css.title}>{model.title}</span>
            <span className={css.sep} aria-hidden />
            <span className={clsx(css.summary, failureLine !== null && css.errorSummary)}>
              {failureLine ?? card?.description ?? model.summary}
            </span>
          </span>
          {latest !== null && <span className={css.latest}>{tTool('bash.latest', { line: mask(latest) })}</span>}
        </span>
        <span className={css.statusArea}>
          {background && <span className={css.tag}>{tTool('bash.background')}</span>}
          <span className={css.statusDot}><StateDot state={status.dot} /></span>
          {status.text !== undefined && (
            <span className={clsx(css.statusText, STATUS_TEXT_CLASS[status.state])}>{status.text}</span>
          )}
          {status.duration !== undefined && (
            <span className={css.duration} title={durationTitle}>{status.duration}</span>
          )}
          {status.running && record !== undefined && jobLive && (
            <StopControl api={api} sessionId={sessionId} jobId={record.id} tTool={tTool} />
          )}
        </span>
      </div>
      {followed.error !== undefined && (
        <div className={css.followError} role="alert">{tTool('bash.outputError', { message: followed.error })}</div>
      )}
      {open && (
        /* Same hover-Inspect posture as ToolRow's expanded body, replicated
           locally per the registrant posture. */
        <div className={css.bodyWrap}>
          {card !== null
            ? (
              <BashTerminalCard
                card={card}
                status={status}
                output={following ? mask(followed.text) : card.card.output}
                job={record}
                api={api}
                sessionId={sessionId}
                t={t}
                tTool={tTool}
              />
            )
            : (
              <div className={css.ioCard}>
                {model.body !== null && (
                  <div className={css.ioSection}>
                    <span className={css.ioLabel}>IN</span>
                    <span className={css.ioText}>{model.body}</span>
                  </div>
                )}
                {model.body !== null && model.output !== null && (
                  <span className={css.ioDivider} aria-hidden />
                )}
                {model.output !== null && (
                  <div className={css.ioSection}>
                    <span className={css.ioLabel}>OUT</span>
                    <span className={css.ioText} data-error>
                      {model.output}
                    </span>
                  </div>
                )}
              </div>
            )}
          {inspect !== undefined && (
            <button type="button" className={css.inspectButton} onClick={inspect}>
              <IconInspectOutline12 />
              Inspect
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * The expanded terminal card of a bash call: the command and its output —
 * live while the row follows a job, the result view otherwise — with every
 * opt-in control, the run status the row states, and the complete-output
 * footers the result and the job record make possible.
 * @param props - the terminal model, the row status, the followed output, the job, and the shares.
 * @returns the terminal block.
 */
function BashTerminalCard({ card, status, output, job, api, sessionId, t, tTool }: {
  card: TerminalCardModel
  status: BashRunStatus
  output: string | undefined
  job: JobView | undefined
  api: ToolWireApi
  sessionId: SessionId
  t: TranslateNS<'conversation'>
  tTool: TranslateNS<'tool'>
}) {
  const labels = useMemo(
    () => ({ ...terminalBlockLabels(t), ...terminalChromeLabels(tTool) }),
    [t, tTool],
  )
  return (
    <TerminalBlock
      {...card.card}
      running={status.running}
      output={output}
      exitCode={status.exitCode}
      signal={status.signal}
      maxLines={Infinity}
      labels={labels}
      className={css.terminal}
      footer={(
        <TerminalFooters
          artifact={card.artifact}
          truncatedPaths={card.truncatedPaths}
          jobId={job?.id}
          api={api}
          sessionId={sessionId}
          title={card.card.command}
          t={t}
          tTool={tTool}
        />
      )}
    />
  )
}

/**
 * The sample as a plain registrant plugin. Slot injection follows the chat
 * toolview declaration across independent activation and reload lifetimes; the
 * wire face rides the connection the plugin declares.
 */
export const bashToolviewSample = {
  name: 'bash-toolview-sample',
  inject: ['slots', 'connection'],
  /**
   * Register the bash row into the Tool-owned keyed view slot.
   * @param ctx - registrant context (disposal rides ctx.effect inside slots.register).
   */
  apply(ctx: Context): void {
    const connection = ctx.get('connection') as ConnectionHandle
    // Built once: the inject face keeps one identity across the row's renders.
    const injected: ToolWireInjected = { api: { jobs: connection.api.jobs, artifacts: connection.api.artifacts } }
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register({ name: 'tool.call.toolview', key: 'bash', locale: NS, inject: () => injected }, BashRow))
  },
}
