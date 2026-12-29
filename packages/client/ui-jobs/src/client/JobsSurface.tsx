/**
 * One occurrence of the background-task surface: the grouped body the header
 * popover and the pinned panel both render through the `jobs.surface`
 * factory. It renders the `jobs.group` list and nothing else; each entry
 * brings its own heading, rows, and verbs, ordered around the built-in
 * background-job group (order 20).
 */
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots'
import css from './Jobs.module.css'

/** Full props of one surface occurrence: the caller's owner share plus the factory's framework shares. */
export type JobsSurfaceProps = FactoryComponentPropsOf<'jobs.surface'>

/**
 * Render the grouped body for one surface occurrence.
 * @param props - the occurrence's owner share (an optional dismiss verb) and the factory's render share.
 * @returns the groups in list order.
 */
export function JobsSurface({ renderSlot, dismiss }: JobsSurfaceProps) {
  return (
    <div className={css.groups}>
      {renderSlot('jobs.group', dismiss === undefined ? {} : { dismiss })}
    </div>
  )
}
