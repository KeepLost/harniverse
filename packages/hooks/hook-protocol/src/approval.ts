/**
 * Content approvals that let a discovered workspace hook file run. A hook file
 * found inside a session's repository may arrive with a cloned checkout, so the
 * executor runs it only after the user has seen and approved its exact bytes:
 * `@deepseek-ai/dsh-tool-hooks` approves what it writes in a supervised session
 * whose file was already approved or absent, and the `/hooks approve` command
 * approves a hand-written file. The record lives under the harness home, where a
 * sandboxed session cannot rewrite it.
 * @module @deepseek-ai/dsh-hook-protocol/approval
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Name of the approval record under `<home>/hooks/`. */
export const HOOK_APPROVALS_FILENAME = 'hook-approvals.json'

/** Every approved hook file: absolute path to the sha256 hex of its approved bytes. */
export interface HookApprovals {
  /** Approved digest per absolute hook-file path; a missing entry means never approved. */
  readonly digests: ReadonlyMap<string, string>
}

/** The on-disk record: a version marker and the path-to-digest map. */
interface StoredApprovals {
  readonly files?: unknown
}

function approvalsPath(home: string): string {
  return join(home, 'hooks', HOOK_APPROVALS_FILENAME)
}

/**
 * The sha256 hex of one hook file's bytes.
 * @param bytes - the file content to digest.
 * @returns the lowercase hex digest.
 */
export function hookFileDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Read the approvals under `home`; an absent, unreadable, or malformed record approves nothing.
 * @param home - harness home holding the record.
 * @returns the approved digest per absolute hook-file path.
 */
export function readHookApprovals(home: string): HookApprovals {
  try {
    const raw: unknown = JSON.parse(readFileSync(approvalsPath(home), 'utf8'))
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { digests: new Map() }
    const files = (raw as StoredApprovals).files
    const digests = new Map<string, string>()
    if (typeof files === 'object' && files !== null && !Array.isArray(files)) {
      for (const [path, digest] of Object.entries(files)) {
        if (typeof digest === 'string') digests.set(path, digest)
      }
    }
    return { digests }
  } catch {
    // Absent or unparsable: no file is approved.
    return { digests: new Map() }
  }
}

/**
 * Record the current bytes of one hook file as approved, keeping every other approval.
 * @param home - harness home holding the record.
 * @param path - absolute path of the hook file.
 * @param bytes - the exact bytes being approved.
 */
export function approveHookFile(home: string, path: string, bytes: Uint8Array): void {
  const digests = new Map(readHookApprovals(home).digests)
  digests.set(path, hookFileDigest(bytes))
  const target = approvalsPath(home)
  const staged = `${target}.${String(process.pid)}.tmp`
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(staged, `${JSON.stringify({ version: 1, files: Object.fromEntries(digests) }, null, 2)}\n`, { mode: 0o600 })
  renameSync(staged, target)
}

/**
 * Whether the bytes of the hook file at `path` are the approved ones.
 * @param approvals - the record read for the harness home.
 * @param path - absolute path of the hook file.
 * @param bytes - the file's current content.
 * @returns true when an approval exists for `path` and matches `bytes`.
 */
export function isHookFileApproved(approvals: HookApprovals, path: string, bytes: Uint8Array): boolean {
  return approvals.digests.get(path) === hookFileDigest(bytes)
}
