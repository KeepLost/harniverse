/**
 * Background-task plugin, browser half. It contributes the session-header
 * command-prompt button with its popover and completion toast
 * (`conversation.session.header.utilities`), the pinned panel the frame seats
 * in its `jobs` column, and the keyed Chat row of the tool-jobs completion
 * notices with its Definition. The popover and the panel render one grouped
 * body, the `jobs.surface` factory: its `jobs.group` list carries one entry
 * per group, the built-in 后台作业 group at order 20 and the groups other
 * plugins contribute on either side of it. The list state arrives through the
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
import { JobNoticeRow } from './JobNoticeRow.tsx'
import { JobsGroup } from './JobsGroup.tsx'
import { JobsHeaderButton } from './JobsHeaderButton.tsx'
import { JobsPanel } from './JobsPanel.tsx'
import { JobsSurface } from './JobsSurface.tsx'
import type {
  JobNoticeInjected, JobsGroupChrome, JobsGroupInjected, JobsGroupOwnerProps, JobsInjected, RevealRequest,
} from './contract.ts'
import { jobNoticeDefinition } from './job-notice.ts'
import type { JobId } from './jobs-model.ts'
import { en, NS, zh, type JobKey } from './locales.ts'
import { registerJobsShortcuts } from './shortcuts.ts'
import css from './Jobs.module.css'

export type { JobsGroupChrome, JobsGroupOwnerProps } from './contract.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Background-task copy. */
    'job': JobKey
  }
  interface SlotMap {
    /**
     * One group of the background-task surface — the body the header popover
     * and the pinned panel both render. Register with an `id`, an `order`
     * (entries render by ascending order; the built-in background-job group
     * sits at 20, so a group before it takes a lower order and one after it a
     * higher), and the group's own `locale` and inject face. The component
     * receives the session kit (`sessionId`, `useSession`, `useSessions`), the
     * group chrome through the slot-level inject face (`groupClass`,
     * `headingClass`: the classes of the built-in group's root and heading, so
     * every group reads alike), and the owner share: `dismiss`, present only
     * on the popover occurrence, closes the popover for a group that
     * navigates away. Render a section with a heading; a group with nothing
     * to show renders nothing. Absent contributions leave the surface with
     * the built-in group alone.
     */
    'jobs.group': {
      kind: 'list'
      scope: 'session'
      owner: JobsGroupOwnerProps
      inject: JobsGroupChrome
    }
  }
  interface SlotFactoryMap {
    /**
     * The grouped background-task body, rendered once per shown surface
     * (the popover and the pinned column). An occurrence passes
     * `dismiss` only when it is a transient surface.
     */
    'jobs.surface': {
      scope: 'session'
      props: JobsGroupOwnerProps
      children: {
        'jobs.group': { kind: 'list'; scope: 'session'; inject: JobsGroupChrome }
      }
    }
  }
}

/** Required services: the slot registry, the conversation Definitions, the layout face, locale, and the wire face. */
export const inject = ['sessions', 'slots', 'locale', 'connection', 'layout', 'conversationEvents']

/** List position of the built-in background-job group; contributed groups order around it. */
const JOBS_GROUP_ORDER = 20

/** The group chrome every `jobs.group` entry receives through the slot-level inject face. */
const GROUP_CHROME: JobsGroupChrome = { groupClass: css.group as string, headingClass: css.groupHeading as string }

/**
 * Client plugin body: register the dictionaries, the notice Definition, the
 * grouped surface factory with its built-in group, and the entries over the
 * plugin-level stores.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-jobs: dictionaries')
  registerJobsShortcuts(ctx)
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
    togglePinned: () => { ctx.layout.toggleJobsPinned() },
    setPinned: (pinned) => { jobsPinned.set(pinned) },
    revealJob,
    hooks: { jobsPinned, expandedJobs, revealRequest },
  })

  const groupFace = (): JobsGroupInjected => ({
    api: connection.api,
    setJobExpanded: (jobId, expanded) => {
      if (expanded) {
        expandedJobs.update((draft) => { draft.push(jobId) })
        return
      }
      expandedJobs.set(expandedJobs.getSnapshot().filter(id => id !== jobId))
    },
    clearReveal: () => { revealRequest.set(null) },
    hooks: { revealRequest },
  })

  ctx.conversationEvents.register(jobNoticeDefinition)

  ctx.slots.registerFactory({
    name: 'jobs.surface',
    scope: 'session',
    children: { 'jobs.group': { kind: 'list', scope: 'session', inject: GROUP_CHROME } },
  }, JobsSurface)

  ctx.slots.register({
    name: 'jobs.group',
    id: 'jobs',
    order: JOBS_GROUP_ORDER,
    locale: NS,
    inject: groupFace,
  }, JobsGroup)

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
