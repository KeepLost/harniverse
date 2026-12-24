/**
 * Background-task plugin, browser half. It contributes three entries: the
 * session-header command-prompt button with its popover and completion toast
 * (`conversation.session.header.utilities`), the pinned panel the frame seats
 * in its `jobs` column, and the keyed Chat row of the tool-jobs completion
 * notices with its Definition. The list state arrives through the
 * `jobsBySession` frame mirror; the output viewer and the stop write through
 * the shared connection api client (`jobs.follow` / `jobs.kill` /
 * `jobs.readOutput`). Three plugin-level snapshot stores carry what the
 * entries share: the pinned fact, the jobs whose output a shown surface has
 * expanded, and the job a notice or toast asked to reveal. Export
 * discipline: packages/client/AGENTS.md.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale) into the tree.
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the `jobs` slot declaration and the layout service face into the tree.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { JobsHeaderButton } from './JobsHeaderButton.tsx'
import { JobsPanel } from './JobsPanel.tsx'
import { JobNoticeRow } from './JobNoticeRow.tsx'
import type { JobNoticeInjected, JobsInjected, RevealRequest } from './contract.ts'
import { jobNoticeDefinition } from './job-notice.ts'
import type { JobId } from './jobs-model.ts'
import { en, NS, zh, type JobKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Background-task copy. */
    'job': JobKey
  }
}

/** Required services: the slot registry, the conversation Definitions, the layout face, locale, and the wire face. */
export const inject = ['sessions', 'slots', 'locale', 'connection', 'layout', 'conversationEvents']

/**
 * Client plugin body: register the dictionaries, the notice Definition, and
 * the three entries over the plugin-level stores.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-jobs: dictionaries')
  const connection = ctx.get('connection') as ConnectionHandle
  // The panel publishes the column's open fact; the header entry reads it.
  const jobsPinned = createSnapshotStore(false)
  // Rows of a mounted list publish their expanded output; the toast reads it.
  const expandedJobs = createSnapshotStore<JobId[]>([])
  // A notice or toast names a job; the shown surface expands it and withdraws the request.
  const revealRequest = createSnapshotStore<RevealRequest | null>(null)
  let revealSeq = 0

  const revealJob = (jobId: JobId): void => {
    revealSeq += 1
    revealRequest.set({ jobId, seq: revealSeq })
  }

  const face = (): JobsInjected => ({
    api: connection.api,
    togglePinned: () => { ctx.layout.toggleJobsPinned() },
    setPinned: (pinned) => { jobsPinned.set(pinned) },
    setJobExpanded: (jobId, expanded) => {
      if (expanded) {
        expandedJobs.update((draft) => { draft.push(jobId) })
        return
      }
      expandedJobs.set(expandedJobs.getSnapshot().filter(id => id !== jobId))
    },
    revealJob,
    clearReveal: () => { revealRequest.set(null) },
    hooks: { jobsPinned, expandedJobs, revealRequest },
  })

  ctx.conversationEvents.register(jobNoticeDefinition)

  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'job-list',
    // Immediately left of the workbench button (order 20): entries render by ascending order.
    order: 10,
    locale: NS,
    inject: face,
  }, JobsHeaderButton))

  ctx.slots.inject('jobs', () => ctx.slots.register({ name: 'jobs', locale: NS, inject: face }, JobsPanel))

  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'job-notice',
    locale: NS,
    inject: (): JobNoticeInjected => ({ revealJob }),
  }, JobNoticeRow))
}
