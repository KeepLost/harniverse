/**
 * Shared contracts of the background-task entries: the plugin-level reactive
 * facts every entry reads through the reserved `hooks` compartment, and the
 * verbs the apply world hands the components. Components consume the hooks as
 * `useJobsPinned`, `useExpandedJobs`, and `useRevealRequest`.
 */
import type { IApiClient } from '@deepseek-ai/dsh-client-connection/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { JobId } from './jobs-model.ts'

/** A request to reveal one job in a shown background-task surface; `seq` makes a repeated request a new one. */
export interface RevealRequest {
  readonly jobId: JobId
  readonly seq: number
}

/**
 * Reserved reactive compartment shared by the background-task entries. A type
 * alias rather than an interface: the renderer recognizes a hooks compartment
 * only when it satisfies the `HooksSources` record.
 */
export type JobsHooks = {
  /** True while the jobs column shows. */
  readonly jobsPinned: HostObservable<boolean>
  /** Jobs whose output is expanded in a mounted list. */
  readonly expandedJobs: HostObservable<readonly JobId[]>
  /** The reveal request waiting for a shown list; null while none waits. */
  readonly revealRequest: HostObservable<RevealRequest | null>
}

/** Business face the apply world hands the header entry and the panel occupant. */
export interface JobsInjected {
  /** Wire face carrying the human follow, stop, and output verbs. */
  readonly api: Pick<IApiClient, 'jobs'>
  /** Pin the jobs column, or unpin it while it shows. */
  readonly togglePinned: () => void
  /** Publish the column's open fact to the header entry. */
  readonly setPinned: (pinned: boolean) => void
  /** Record whether one job's output is expanded in a mounted list. */
  readonly setJobExpanded: (jobId: JobId, expanded: boolean) => void
  /** Ask a shown surface to reveal one job, opening the popover when the panel is unpinned. */
  readonly revealJob: (jobId: JobId) => void
  /** Withdraw the reveal request once a shown list took it. */
  readonly clearReveal: () => void
  /** Reserved reactive compartment. */
  readonly hooks: JobsHooks
}

/** Business face the apply world hands the transcript notice row. */
export interface JobNoticeInjected {
  /** Reveal the noticed job in a shown surface, opening the popover when the panel is unpinned. */
  readonly revealJob: (jobId: JobId) => void
}
