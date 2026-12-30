/**
 * Session resume plugin, browser half — a popupSelect DECORATION hung on the
 * host `/resume` command (one flat list of the three modes over the session's
 * `resume` projection, the current mode marked active) and the restart
 * question card in the composer's `conversation.input.dock` strip. Both
 * surfaces write through the `/resume` command line, so the host owns the
 * decision and the pushed projection frame is the one confirmation.
 */
// Type-only: pulls the generated Remote API and ctx.remote merge through the Client assembly boundary.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ClientContext, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: pulls the ui-commands CommandUiContract merge and the popupSelect option type.
import type { CommandUiContract, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { ClientSessionContext } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
// Type-only: pulls the ui-conversation SlotMap merge (the input.dock list seat).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { ResumeAskCard, type ResumeAskCardInjected } from './ResumeAskCard.tsx'
import { en, NS, zh, type ResumeKey } from './locales.ts'
// Type-only: the host package's client-safe vocabulary and the `resume` SessionProjectionMap merge.
import type { ResumeMode, ResumeView } from '@deepseek-ai/dsh-session-resume/types'

export type { ResumeAskCardInjected, ResumeAskCardProps, ResumeDecision } from './ResumeAskCard.tsx'
export type { ResumeKey } from './locales.ts'
export type { ResumeMode, ResumeView } from '@deepseek-ai/dsh-session-resume/types'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Session resume copy: the /resume picker and the restart question card. */
    'resume': ResumeKey
  }
}

/** Required services (cordis fiber inject). */
export const inject = ['commandUi', 'sessions', 'slots', 'locale', 'remote', 'remote.commands']

/** Picker rows in vocabulary order. */
const MODES: readonly ResumeMode[] = ['off', 'ask', 'on']

/** A session the client has no `resume` projection row for: the product default is `off` with nothing pending. */
const NO_RESUME: ResumeView = { mode: 'off', pending: false }

/**
 * Read one session's current resume mode. A value reaches the browser only
 * once the host pushed or served the `resume` row; a fresh session whose mode
 * was never set has none, and an absent row means the default, not a missing
 * capability — the host `/resume` command gates the decoration.
 */
function resumeOf(session: ClientSessionContext, sessions: ClientContext['sessions']): ResumeView {
  const face = sessions.binding(session.sessionId)?.session.projections.faceOf('resume')
  return (face?.getSnapshot() as ResumeView | undefined) ?? NO_RESUME
}

/**
 * Client plugin body: register the /resume popup picker and the restart question card.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-session-resume: dictionaries')
  const t = ctx.locale.bind(NS)
  const command = ctx.get('commandUi') as CommandUiContract
  const sessions = ctx.sessions

  /** Submit one `/resume` line; the host's reply is the confirmation. */
  const execute = async (sessionId: SessionId, argument: string): Promise<string | null> => {
    const line = `/resume ${argument}`
    const result = await ctx.remote.commands.execute(sessionId, line, [])
    if (!result.ok) return `${result.error.message} (${result.error.code})`
    if (result.value === undefined) return `unknown command: ${line}`
    return null
  }

  ctx.effect(() => command.decorate({
    name: 'resume',
    // The host `/resume` row gates the decoration; every session it resolves for may pick.
    available: () => true,
    ui: {
      kind: 'popupSelect',
      options: (session) => {
        const value = resumeOf(session, sessions)
        const options: SelectOption[] = MODES.map(mode => ({
          id: mode,
          label: t(`mode.${mode}` as ResumeKey),
          detail: t(`mode.${mode}.detail` as ResumeKey),
          ...(mode === value.mode ? { active: true } : {}),
        }))
        return Promise.resolve(options)
      },
      onSelect: async (option, session) => {
        const failure = await execute(session.sessionId, option.id)
        if (failure !== null) throw new Error(failure)
      },
    },
  }), 'ui-session-resume: /resume decoration')

  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'resume',
    order: 5,
    locale: NS,
    inject: (sessionId): ResumeAskCardInjected => ({
      decide: decision => execute(sessionId, decision),
    }),
  }, ResumeAskCard))
}
