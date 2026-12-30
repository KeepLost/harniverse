/** The restart question card in the `conversation.input.dock` strip: asks whether to continue the interrupted work. */
import { useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the ui-conversation SlotMap merge (the input.dock list seat).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the `resume` SessionProjectionMap merge for useProjection.
import type {} from '@deepseek-ai/dsh-session-resume/types'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { NS } from './locales.ts'
import css from './ResumeAskCard.module.css'

/** The user's answer to the restart question, as the `/resume` command accepts it. */
export type ResumeDecision = 'continue' | 'dismiss'

/** Injected business face of the restart question card. */
export interface ResumeAskCardInjected {
  /**
   * Answer the pending question through `/resume <decision>`.
   * @returns null on admitted execution; a user-visible failure line otherwise.
   */
  decide: (decision: ResumeDecision) => Promise<string | null>
}

/** Full dock-entry props: runtime share (standard kit) & injected share & the locale seat. */
export type ResumeAskCardProps =
  PropsRuntime<'conversation.input.dock'> & InjectFace<ResumeAskCardInjected> & PropsLocale<typeof NS>

/**
 * Render the restart question while the `resume` projection reports a pending question; otherwise nothing.
 * @param props - the standard kit, the decision verb, and the translator.
 * @returns the question card, or null.
 */
export function ResumeAskCard({ useProjection, decide, t }: ResumeAskCardProps) {
  const resume = useProjection('resume')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (resume === undefined || !resume.pending) return null

  const choose = (decision: ResumeDecision): void => {
    setBusy(true)
    setError(null)
    void decide(decision).then((failure) => {
      setBusy(false)
      setError(failure)
    }, (reason: unknown) => {
      setBusy(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    })
  }

  return (
    <div className={css.dock}>
      <div className={css.card} role="status">
        <span className={css.title}>{t('ask.title')}</span>
        <Button size="sm" disabled={busy} onClick={() => { choose('dismiss') }}>{t('ask.dismiss')}</Button>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => { choose('continue') }}>
          {t('ask.continue')}
        </Button>
      </div>
      {/* Failure copy stays English (error-surface policy: not localized). */}
      {error !== null && <span className={css.error} role="alert">{error}</span>}
    </div>
  )
}
