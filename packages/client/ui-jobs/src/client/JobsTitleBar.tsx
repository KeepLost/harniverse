/**
 * The title bar the popover and the pinned panel share: the surface's name at
 * the left and, at the far right end, the pin control whose pressed state is
 * the pinned fact.
 */
import { IconPinOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { JobTranslate } from './jobs-model.ts'
import css from './Jobs.module.css'

/** Props of the title bar: the pinned fact, the verb that flips it, and the translator. */
export interface JobsTitleBarProps {
  /** True while the panel is pinned. */
  readonly pinned: boolean
  /** Pin the panel, or unpin it while it is pinned. */
  readonly onToggle: () => void
  /** Namespace translator. */
  readonly t: JobTranslate
}

/**
 * Render the surface's title bar.
 * @param props - see {@link JobsTitleBarProps}.
 * @returns the title text and the pin control.
 */
export function JobsTitleBar({ pinned, onToggle, t }: JobsTitleBarProps) {
  const pinLabel = pinned ? t('pin.pressed') : t('pin')
  return (
    <div className={css.titleBar}>
      <span className={css.title}>{t('title')}</span>
      <button
        type="button"
        className={css.pin}
        aria-pressed={pinned}
        aria-label={pinLabel}
        title={pinLabel}
        onClick={onToggle}
      >
        <IconPinOutline16 />
      </button>
    </div>
  )
}
