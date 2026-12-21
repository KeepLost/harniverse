import { IconFolderOpen16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkbenchOpenHooks, WorkspaceWorkbenchButtonInjected } from './contract/slots.ts'
import css from './WorkspaceWorkbenchButton.module.css'

type WorkbenchButtonProps = PropsRuntime<'conversation.session.header.utilities'>
  & InjectFace<Omit<WorkspaceWorkbenchButtonInjected, 'hooks'>>
  & WorkbenchOpenHooks
  & PropsLocale<'workspace'>

/**
 * Session-header entry point: an icon button that opens the workbench
 * without starting an inspection request and shows the column's open fact
 * as its pressed state.
 * @param props - the open verb, the workbench-open selector hook, and locale.
 * @returns the workbench button.
 */
export function WorkspaceWorkbenchButton(props: WorkbenchButtonProps) {
  const open = props.useWorkbenchOpen(open => open)
  return (
    <button
      type="button"
      className={css.workbenchButton}
      aria-label={props.t('workbench.open')}
      aria-pressed={open}
      title={props.t('workbench.open')}
      onClick={() => { props.openWorkbench() }}
    >
      <IconFolderOpen16 />
    </button>
  )
}
