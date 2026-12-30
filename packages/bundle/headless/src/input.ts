/** One bounded UTF-8 task; pipe contents never enter the command-line parser. */
const MAX_BYTES = 1024 * 1024

/** Usage failures can be reported verbatim, unlike arbitrary stream or provider errors. */
export class TaskError extends Error {}

/** The one way to say a run has no task; the command line and the runner config share it. */
export const MISSING_TASK = 'a task is required, for example: dsh --profile headless "run the tests"'

/**
 * Read through EOF only for a standalone stdin marker.
 * @param task - parsed task or marker.
 * @param input - binary standard input.
 * @param tty - whether reading would wait for interactive terminal input.
 * @returns the original nonblank text, including trailing newlines.
 */
export async function readTask(task: string, input: AsyncIterable<Uint8Array>, tty: boolean): Promise<string> {
  if (task !== '-') return task
  if (tty) throw new TaskError(MISSING_TASK)
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of input) {
    size += chunk.byteLength
    if (size > MAX_BYTES) throw new TaskError('stdin exceeds 1 MiB')
    chunks.push(chunk)
  }
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size))
  if (text.trim() === '') throw new TaskError(MISSING_TASK)
  return text
}
