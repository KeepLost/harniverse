/** Public, deliberately small projections of committed root-session events. */
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** Process-facing effects; no raw event, tool payload or diagnostic is serialized. */
export interface HeadlessIo {
  stdout: { write(chunk: string): unknown }
  stderr: { write(chunk: string): unknown }
  exit(code: number): void
}

/**
 * Join only user-visible text blocks for both plain and structured output.
 * @param event - committed assistant message.
 * @returns concatenated text, empty for tool-only replies.
 */
export function answer(event: SessionEvent<'assistant/message'>): string {
  return event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** Limit terminal labels to one line of printable characters. */
function label(value: string): string {
  return value.slice(0, 256).replace(/\p{Cc}/gu, '?')
}

/**
 * Extract the one public command outcome from a foreground shell result.
 * @param name - registered tool name.
 * @param value - execution-local result, discarded after projection.
 * @returns the process exit code, null for no exit code, or undefined for other results.
 */
export function shellExitCode(name: string, value: unknown): number | null | undefined {
  if ((name !== 'bash' && name !== 'pwsh') || !value || typeof value !== 'object'
    || !('kind' in value) || value.kind !== 'foreground' || !('exitCode' in value)) return undefined
  const code = value.exitCode
  return code === null || typeof code === 'number' ? code : undefined
}

/**
 * One projection shared by NDJSON and progress; omit unrecognized and internal events.
 * @param event - committed root-session event.
 * @param emit - output sink for the selected representation.
 * @param exits - command exit codes keyed by the exact root call identity.
 */
export function reportEvent(
  event: SessionEvent,
  emit: (row: { type: string; [key: string]: unknown }, progress?: string) => void,
  exits: Map<string, number | null>,
): void {
  switch (event.type) {
    case 'turn/start':
    case 'turn/end':
    case 'step/start':
    case 'step/end': {
      const phase = event.type.replace('/', '_')
      const step = 'step' in event.data ? event.data.step : undefined
      emit({ type: 'status', phase, turn: event.data.turn, step }, `${phase} ${String(step ?? event.data.turn)}`)
      return
    }
    case 'assistant/message': {
      const text = answer(event)
      if (text !== '') emit({ type: 'text', text })
      const usage = event.data.usage
      if (usage !== undefined) emit({ type: 'usage', turn: event.data.turn, step: event.data.step,
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens, reasoningTokens: usage.reasoningTokens })
      return
    }
    case 'tool/call': {
      const name = label(event.data.name)
      emit({ type: 'tool_call', id: label(event.data.callId), name }, `tool_call ${name}`)
      return
    }
    case 'tool/result': {
      const block = event.data.message.content[0]
      const status = block.isError === true ? 'error' : 'completed'
      const error = event.data.error
      const exitCode = exits.get(block.toolCallId)
      exits.delete(block.toolCallId)
      emit({ type: 'tool_result', id: label(block.toolCallId), status, exitCode,
        code: error === undefined ? undefined : label(error.code) }, `tool_result ${status}`)
      return
    }
    default: return // SessionEventMap is extensible. Never forward a new event by default.
  }
}
