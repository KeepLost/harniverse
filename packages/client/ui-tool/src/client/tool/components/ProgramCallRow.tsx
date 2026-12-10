/** Header row of a program call: what its sub-calls do, their count, and its description, above the rows it discloses. */
import { useMemo, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  DisclosureRow, IconApiOutline14, IconBranchOutline16, IconBrowseOutline16, IconChecklistOutline14, IconClockOutline16,
  IconCodeOutline16, IconCordisPluginOutline14, IconEditOutline16, IconGlobeOutline14, IconQuestionOutline14,
  IconSearchOutline16, IconSkillOutline16, IconSparkle16, IconUserOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SentTextMask } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ToolCallBlock } from '@deepseek-ai/dsh-client-runtime/client'
import { sharedSubCallActivity, type SubCallActivity } from '../models/sub-call-activity.ts'
import { programDescription, toolRowModel } from '../models/tool-call-model.ts'
import { leadingFor, stateStatus } from './ToolRow.tsx'
import rowCss from './ToolRow.module.css'
import css from './ProgramCallRow.module.css'

/** The glyph of a program whose sub-calls share no activity, and of one that has none yet. */
const PROGRAM_ICON = <IconCodeOutline16 size={14} />

/**
 * Leading icon per activity: the glyph its Tools' own rows show. `present` has
 * no row of its own and takes the generic tool glyph.
 */
const ACTIVITY_ICONS: Record<SubCallActivity, ReactNode> = {
  read: <IconBrowseOutline16 size={14} />,
  search: <IconSearchOutline16 size={14} />,
  edit: <IconEditOutline16 size={14} />,
  commands: <IconApiOutline14 size={14} />,
  web: <IconGlobeOutline14 size={14} />,
  agents: <IconUserOutline16 size={14} />,
  plan: <IconChecklistOutline14 size={14} />,
  questions: <IconQuestionOutline14 size={14} />,
  tasks: <IconClockOutline16 size={14} />,
  sessions: <IconSearchOutline16 size={14} />,
  skills: <IconSkillOutline16 size={14} />,
  deliverables: <IconSparkle16 size={14} />,
  plugins: <IconCordisPluginOutline14 size={14} />,
  workflows: <IconBranchOutline16 size={14} />,
}

export interface ProgramCallRowProps {
  /** The conversation locale seat (run-state status text). */
  t: TranslateNS<'conversation'>
  /** The Tool-namespace seat: the activity titles and the generic program title. */
  tTool: TranslateNS<'tool'>
  /** Wire name of the program tool. */
  toolName: string
  block: ToolCallBlock
  /** The conversation's display mask; the description is drawn through it. */
  maskText: SentTextMask
  /** Whether the row shows the rows it discloses. */
  open: boolean
  /** Opens or closes the row. */
  onToggle: () => void
  /** The program's own source row and its sub-call rows. */
  children: ReactNode
}

/**
 * Render the row that names a program call and discloses its nested rows.
 * A call with sub-calls is titled by the activity they share, with that
 * activity's icon, or by the generic program title when they share none; several
 * sub-calls put their count after the title, and the description follows. A call
 * without sub-calls is titled by its description, or by the generic program title
 * when its arguments name none. The leading slot and the accessible status text
 * follow every Tool row's state rule; the description stays on the row of a failed
 * program, and its failure reads on the source row below. A preparation has no
 * disclosure.
 * @param props - Program call stage, open state, and the nested rows.
 * @returns The header row with its nested rows while open.
 */
export function ProgramCallRow({ t, tTool, toolName, block, maskText, open, onToggle, children }: ProgramCallRowProps) {
  const { state, body, output } = useMemo(() => toolRowModel(toolName, block), [toolName, block])
  const description = useMemo(() => programDescription(block, maskText), [block, maskText])
  const subCallCount = block.subCalls.length
  const activity = useMemo(() => sharedSubCallActivity(block.subCalls), [block.subCalls])
  // Before the first sub-call the description is the title; from then on the
  // activity the sub-calls share is, or the generic title when they share none.
  let icon: ReactNode = PROGRAM_ICON
  let title = description
  if (subCallCount > 0 || description === '') {
    if (activity !== undefined) icon = ACTIVITY_ICONS[activity]
    title = activity === undefined ? tTool('tool.title.generic') : tTool(`tool.activity.${activity}`)
  }
  // Nothing can be disclosed before the arguments arrive; afterwards the source
  // row, its output, or a sub-call always can.
  const expandable = state !== 'preparing' && (body !== null || output !== null || subCallCount > 0)
  const status = stateStatus(state, t, tTool('row.preparing'))
  return (
    <div className={clsx(rowCss.root, css.root)} data-program-call={toolName} data-state={state}>
      {status !== null && <span className={rowCss.visuallyHidden}>{status}</span>}
      <DisclosureRow
        rowClassName={rowCss.row}
        leadingClassName={rowCss.leading}
        titleClassName={subCallCount === 0 && description !== '' ? css.description : rowCss.title}
        chevronClassName={rowCss.chevron}
        icon={leadingFor(state, icon)}
        title={title}
        open={open && expandable}
        expandable={expandable}
        expandOnRowClick
        keepContentWhenOpen
        onToggle={onToggle}
        collapsedContent={subCallCount === 0 ? null : (
          <>
            {subCallCount > 1 && <span className={rowCss.summarySuffix}>{`×${subCallCount}`}</span>}
            {description !== '' && (
              <>
                <span className={rowCss.sep} aria-hidden />
                <span className={rowCss.summary}>{description}</span>
              </>
            )}
          </>
        )}
      >
        {children}
      </DisclosureRow>
    </div>
  )
}
