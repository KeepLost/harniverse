/**
 * The read-aloud control in an assistant message's action row: a speaker while idle, a spinner from the click until
 * sound and whenever playback waits for audio, and a stop glyph while the reply is read. A second click stops.
 * @module @deepseek-ai/dsh-client-ui-read-aloud/client/ReadAloudAction
 */

import { useEffect } from 'react'
import { IconLoadingOutline16, IconStopFill16, IconVolumeOutline16, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './ReadAloudAction.module.css'
import type { ReadAloudActionProps } from './slots.ts'

/**
 * One message's control. It is offered while the Host reports synthesis ready and stays while this message is being
 * read, so the reading can always be stopped; its unmount stops that reading.
 * @param props - the owner's message identity, the injected hooks and verbs, and the translator.
 * @returns the control, or nothing while a reading cannot start.
 */
export function ReadAloudAction({ sessionId, messageId, toggle, leave, useReader, useReadAloudStatus, t }: ReadAloudActionProps) {
  const ready = useReadAloudStatus(status => status?.state === 'ready')
  const phase = useReader(({ reading }) => reading?.sessionId === sessionId && reading.messageId === messageId ? reading.phase : undefined)
  useEffect(() => () => { leave(messageId) }, [leave, messageId])
  if (!ready && phase === undefined) return null
  const label = phase === 'loading' ? t('loading') : phase === 'playing' ? t('stop') : t('read')
  return (
    <Tooltip label={label} side="bottom">
      <button
        type="button"
        className={css.action}
        aria-label={label}
        data-read-aloud={phase ?? 'idle'}
        onClick={() => { toggle(messageId) }}
      >
        {phase === 'loading' ? <IconLoadingOutline16 className={css.loading} /> : phase === 'playing' ? <IconStopFill16 /> : <IconVolumeOutline16 />}
      </button>
    </Tooltip>
  )
}
