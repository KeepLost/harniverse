/** Private command-management worker for elevated macOS mutations; every target is fixed before elevation. */

import { isAbsolute } from 'node:path'
import { CommandInstallationError, type CommandResult } from './command-management.ts'
import { executableFile, installFileCommand, removeFileCommand, type FileCommandInstallation } from './command-installation.ts'

/** Wire form of the fixed locations the main process passes to the worker. */
export interface CommandPlan {
  readonly destination: string
  readonly target: string
  readonly script: string
}

/** Successful workers report the resulting observation; failures report a code and exit successfully. */
export type WorkerResponse =
  | { readonly ok: true; readonly result: CommandResult }
  | { readonly ok: false; readonly code: string; readonly message: string }

const digest = /^[a-f0-9]{64}$/u

function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }

function invalidPlan(): CommandInstallationError { return new CommandInstallationError('EINVAL', 'Invalid command plan.') }

/**
 * Validate the serialized plan the elevated command line carries.
 * @param value - JSON text produced by the main process.
 * @returns absolute destination and target plus the launcher script.
 */
export function parseCommandPlan(value: string | undefined): CommandPlan {
  let parsed: unknown
  try { parsed = JSON.parse(value ?? '') } catch { /* Any malformed plan is refused below like an incomplete one. */ parsed = undefined }
  if (!record(parsed) || typeof parsed.destination !== 'string' || !isAbsolute(parsed.destination)
    || typeof parsed.target !== 'string' || !isAbsolute(parsed.target) || typeof parsed.script !== 'string' || parsed.script.length === 0) throw invalidPlan()
  return { destination: parsed.destination, target: parsed.target, script: parsed.script }
}

/**
 * Apply one confirmed operation to fixed locations and report the outcome as one JSON line.
 * @param argv - operation, the fingerprint the user confirmed, and the serialized plan.
 * @param platform - operating system running the worker.
 * @param out - receives the JSON response; the caller exits successfully so the transport returns it.
 */
export async function runCommandWorker(argv: readonly string[], platform: NodeJS.Platform, out: (text: string) => void): Promise<void> {
  let response: WorkerResponse
  try {
    const [operation, expected, plan] = argv
    if (operation !== 'install' && operation !== 'remove') throw new CommandInstallationError('EINVAL', 'Invalid command-management operation.')
    if (expected === undefined || !digest.test(expected)) throw new CommandInstallationError('EINVAL', 'Missing command confirmation.')
    /* v8 ignore next -- Whether the worker runs as root depends on the host account, not on the code path. */
    if (platform === 'linux' && process.getuid?.() === 0) throw new CommandInstallationError('EPERM', 'Manage the command as a regular desktop user.')
    if (platform !== 'darwin' && platform !== 'linux') throw new CommandInstallationError('EUNSUPPORTED', 'Command installation is unavailable on this platform.')
    const installation: FileCommandInstallation = { ...parseCommandPlan(plan), targetAvailable: path => executableFile(path, platform) }
    response = { ok: true, result: await (operation === 'install' ? installFileCommand : removeFileCommand)(installation, expected) }
  } catch (error) {
    // The elevation transport returns stdout only for a successful command, so failures also exit successfully.
    const code = error instanceof CommandInstallationError ? error.code : (error as NodeJS.ErrnoException).code ?? 'EIO'
    response = { ok: false, code, message: error instanceof Error ? error.message : 'Command management failed.' }
  }
  out(`${JSON.stringify(response)}\n`)
}
