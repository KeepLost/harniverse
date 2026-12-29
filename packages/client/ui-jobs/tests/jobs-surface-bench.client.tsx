/**
 * Stand-in for the `jobs.surface` factory occurrence in the component specs,
 * which mount the header entry and the panel without the slot renderer: it
 * renders the production background-job group under the real chrome, exactly
 * what the surface renders when nothing else contributes. The real factory,
 * contributed groups, and their ordering are covered through the slot
 * machinery in jobs-assembly.client.spec.tsx.
 */
import { createElement, type ReactNode } from 'react'
import type { IApiClient } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionListState } from '@deepseek-ai/dsh-client-runtime/client'
import type { JobId } from '../src/client/jobs-model.ts'
import { JobsGroup, type JobsGroupProps } from '../src/client/JobsGroup.tsx'
import type { RevealRequest } from '../src/client/contract.ts'
import css from '../src/client/Jobs.module.css'
import { SESSION, sourceHook, t } from './jobs-bench.client.ts'

/** What the occurrence needs from its host entry: the session mirror reader and the verbs the face carries. */
export interface SurfaceHost {
  /** Current session list state; read on every render. */
  readonly state: () => SessionListState
  readonly api: Pick<IApiClient, 'jobs'>
  readonly setJobExpanded: (jobId: JobId, expanded: boolean) => void
  readonly clearReveal: () => void
  readonly reveal: () => RevealRequest | null
}

/** One call the host entry made to the factory. */
export interface FactoryCall {
  readonly name: string
  readonly dismiss: (() => void) | undefined
}

/**
 * Build the `renderFactorySlot` stand-in for one host entry.
 * @param host - the entry's mirror reader and verbs.
 * @param calls - ledger receiving every factory call.
 * @returns the render function the component specs pass as a prop.
 */
export function surfaceStub(host: SurfaceHost, calls: FactoryCall[] = []): (name: string, props: { dismiss?: () => void }) => ReactNode {
  return (name, props) => {
    calls.push({ name, dismiss: props.dismiss })
    const group = {
      groupClass: css.group,
      headingClass: css.groupHeading,
      sessionId: SESSION,
      useSessions: sourceHook(host.state),
      api: host.api,
      setJobExpanded: host.setJobExpanded,
      clearReveal: host.clearReveal,
      useRevealRequest: sourceHook(host.reveal),
      t,
    } as unknown as JobsGroupProps
    return createElement('div', { className: css.groups }, createElement(JobsGroup, group))
  }
}
