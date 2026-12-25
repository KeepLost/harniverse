/**
 * The tool-jobs completion notice as its own transcript row. The notice is a
 * `user/message` whose plugin source names the job it reports; the Definition
 * claims that event exclusively for the chat target, so the generic context
 * row never draws it. The notice is a single-event Context: its state is the
 * event's own coordinates and the job it names, and everything human-facing
 * about the job (its command, outcome, and duration) is read from the job
 * mirror at render time.
 */
import type { SessionEvent } from '@deepseek-ai/dsh-client-connection/client'
import type {
  ChatConversationViewNode, ConversationNodeContext, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-runtime/client'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-client-runtime/client'

/** Final keyed Chat payload of one tool-jobs completion notice. */
export interface JobNoticeChatData {
  /** Seq of the notice's `user/message` event. */
  readonly seq: number
  /** Unix epoch ms of the notice's `user/message` event. */
  readonly time: number
  /** Registry-issued identity of the job the notice reports. */
  readonly jobId: string
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ChatNodeDataMap {
    /** tool-jobs' completion notice for one background job. */
    'job-notice': JobNoticeChatData
  }
}

/** State of one notice Context: the keyed Chat payload itself. */
interface JobNoticeState extends JobNoticeChatData {}

/** An append-origin user message: the transcript's durable source material. */
type AppendUserMessage = SessionEvent<'user/message'> & { surfaceOp: 'append' }

/**
 * Narrow a logged event to an append-origin user message.
 * @param event - the logged event.
 * @returns the message, or null for any other event; a replacement copy of the surface stays model-only.
 */
function appendUserMessage(event: SessionEvent): AppendUserMessage | null {
  return event.type === 'user/message' && isAppendSurfaceEvent(event) ? event : null
}

/**
 * The job a user message reports, or null when it is not a tool-jobs notice
 * about a job.
 * @param message - an append-origin user message.
 * @returns the job id the notice names, or null for any other message.
 */
function noticedJob(message: AppendUserMessage): string | null {
  const source = message.data.source
  if (source.kind !== 'plugin' || source.plugin !== 'tool-jobs' || source.form !== 'notice') return null
  const subject = source.subject
  return subject?.kind === 'job' ? subject.id : null
}

/**
 * Build the notice's final Chat node from its Context.
 * @param context - the assembled Context.
 * @returns the visible node, or null for a Context that never started.
 */
function buildNoticeNode(context: ConversationNodeContext<JobNoticeState>): ChatConversationViewNode | null {
  const state = context.state
  if (state === undefined) return null
  return {
    key: context.key,
    kind: 'job-notice',
    id: context.id,
    target: 'chat',
    anchorSeq: state.seq,
    location: context.start?.location ?? { kind: 'unresolved' },
    visibility: 'visible',
    data: { seq: state.seq, time: state.time, jobId: state.jobId },
  }
}

/** tool-jobs completion notices, each folded into one keyed Chat row. */
export const jobNoticeDefinition: ConversationNodeDefinition<JobNoticeState> = {
  kind: 'job-notice',
  target: 'chat',
  match: (event) => {
    const message = appendUserMessage(event)
    if (message === null) return null
    const jobId = noticedJob(message)
    return jobId === null ? null : { id: String(message.data.id), role: 'start', exclusive: true }
  },
  start: (_context, match) => {
    const message = appendUserMessage(match.event)
    const jobId = message === null ? null : noticedJob(message)
    if (jobId === null) throw new Error('job-notice start requires a tool-jobs job notice')
    return { seq: match.event.seq, time: match.event.time, jobId }
  },
  update: context => context.state,
  buildViewNode: buildNoticeNode,
}
