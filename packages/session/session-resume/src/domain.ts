/**
 * Durable state of the per-session resume: the storage domain holding one
 * running marker per ordinary session whose latest Turn a restart may have
 * interrupted, and the model-visible continuation request.
 */

import { z } from 'zod'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import type { SessionId } from '@deepseek-ai/dsh-session'

/**
 * Model-visible continuation request delivered to every session the Host resumes. It tells the model about the
 * restart, asks it to check the outcome of interrupted tool calls before repeating them, and names the interrupted
 * subagents.
 */
export const CONTINUATION_TEXT = 'The Harness was restarted while you were working in this session. The user wants you to continue the previous work. Review the conversation, check the outcome of any interrupted tool calls before repeating them, and continue from where you stopped. Subagents that were running were interrupted too and will not reply on their own; continue them or delegate again if you still need their results.'

/** Most sessions the Host restores at the same time after a restart. */
export const RESUME_CONCURRENCY = 2

const running = domainTable<SessionId, { readonly marked: true }>(
  z.object({ marked: z.literal(true) }).strict(),
)

/**
 * The `running` table holds one marker per ordinary session whose latest Turn opened; a `turn/end` for any reason
 * other than Agent disposal deletes it. The startup scan reads these markers, never the session logs.
 */
export const sessionResumeDomain = defineDomain({
  name: 'session_resume',
  version: 1,
  tables: { running },
})

/** The opened resume domain handle. */
export type SessionResumeDomain = Domain<typeof sessionResumeDomain>
