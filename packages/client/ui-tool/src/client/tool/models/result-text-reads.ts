/**
 * The two wire reads that back a complete-output footer's paged viewer,
 * shaped as the viewer's `load`: one page of a spilled artifact through
 * `artifacts.read`, and one page of a job's complete stdout stream through
 * `jobs.readOutput`. A refused read rejects with the host's message, which
 * the viewer turns into its inline error.
 * @module
 */
import type { PagedTextPage, PagedTextViewerProps } from '@deepseek-ai/dsh-client-ui-primitives'
import type { JobView, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { ToolWireApi } from '../../contract/slots.ts'

type PageLoad = PagedTextViewerProps['load']

/**
 * Read one artifact page by page; the cursor of each page addresses the next.
 * @param api - the Tool wire face (its artifact read).
 * @param sessionId - session whose live Agent authorizes the read.
 * @param locator - the opaque locator the result's artifact carries.
 * @returns the viewer's `load` over the artifact.
 */
export function artifactReader(api: ToolWireApi, sessionId: SessionId, locator: string): PageLoad {
  return async (position) => {
    const response = await api.artifacts.read({
      sessionId,
      locator,
      ...position === undefined ? {} : { cursor: position },
    })
    const result = response.result
    if (!result.ok) throw new Error(result.error.message)
    const page = result.value
    return { text: page.text, ...page.nextCursor === undefined ? {} : { next: page.nextCursor } }
  }
}

/**
 * Read one job's complete stdout stream page by page; each page's whole-stream
 * byte offset addresses the next, and the text ends when a page reaches the
 * stream length.
 * @param api - the Tool wire face (its job output read).
 * @param sessionId - session whose live Agent authorizes the read.
 * @param jobId - registry-issued identity of the job.
 * @returns the viewer's `load` over the stream.
 */
export function jobOutputReader(api: ToolWireApi, sessionId: SessionId, jobId: JobView['id']): PageLoad {
  return async (position) => {
    const response = await api.jobs.readOutput({
      sessionId,
      jobId,
      stream: 'stdout',
      ...position === undefined ? {} : { offsetBytes: Number(position) },
    })
    const result = response.result
    if (!result.ok) throw new Error(result.error.message)
    const page: PagedTextPage = { text: result.value.text, total: result.value.totalBytes }
    return result.value.nextOffsetBytes < result.value.totalBytes
      ? { ...page, next: String(result.value.nextOffsetBytes) }
      : page
  }
}
