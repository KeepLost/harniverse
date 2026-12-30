/** Package-owned resume event invariants. */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import { isResumeMode, RESUME_DECISIONS } from './index.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-session-resume'

export const name = 'session-resume-invariant'
export const inject = ['invariants']

function validateEvent(_ctx: Context, event: SessionEvent, fail: InvariantFailure): void {
  if (event.type === 'resume/mode' && !isResumeMode(event.data.mode)) {
    fail(`resume/mode contains unknown mode ${JSON.stringify(event.data.mode)}`)
  }
  if (event.type === 'resume/decided' && !(RESUME_DECISIONS as readonly string[]).includes(event.data.decision)) {
    fail(`resume/decided contains unknown decision ${JSON.stringify(event.data.decision)}`)
  }
}

const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  for (const session of ctx.sessions.list()) {
    for (const event of session.events) validateEvent(ctx, event, fail)
  }
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    validateEvent(ctx, (args as [Session, SessionEvent])[1], fail)
  }, { global: true })
}, { inject: ['sessions'] })

export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
