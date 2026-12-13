/** Atomic replacement of one home file, shared by the peer stores. */

import { randomBytes } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/** Rename attempts before a persistently refused replacement is reported. */
const RENAME_ATTEMPTS = 5
/** Delay before the first retry; each later retry doubles it. */
const RENAME_RETRY_MS = 10

/**
 * Write one file atomically with owner-only permissions: the content lands in
 * a uniquely named staging file and then replaces the target by rename. A
 * rename Windows refuses because another handle still holds the target is
 * retried with a short backoff; every other failure reports at once.
 * @param target - absolute file path.
 * @param content - the complete file content.
 */
export async function writeFileAtomic(target: string, content: string): Promise<void> {
  const staging = join(dirname(target), `.${basename(target)}.${process.pid.toString(36)}.${randomBytes(6).toString('hex')}`)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await writeFile(staging, content, { mode: 0o600 })
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(staging, target)
      return
    } catch (error) {
      const code = errnoCode(error)
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt >= RENAME_ATTEMPTS) throw error
      await delay(RENAME_RETRY_MS * 2 ** (attempt - 1))
    }
  }
}

/**
 * Name a write failure without echoing its message: the error class and, when
 * it carries one, its errno code.
 * @param error - the thrown failure.
 * @returns the classification, or a fixed label for non-Error throws.
 */
export function writeFailureName(error: unknown): string {
  if (!(error instanceof Error)) {
    /* v8 ignore next -- every filesystem failure is an Error; the label names the impossible */
    return 'write failed'
  }
  const code = errnoCode(error)
  return code === undefined ? error.name : `${error.name} ${code}`
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}
