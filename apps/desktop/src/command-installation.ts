/** Reversible command ownership on the filesystem; operations never follow or overwrite a changed command entry. */

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, link, lstat, mkdir, open, readFile, readlink, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { CommandInstallationError, type CommandObservation, type CommandResult } from './command-management.ts'

/** One fixed POSIX installation of the dsh command. */
export interface FileCommandInstallation {
  readonly destination: string
  /** Installation location the launcher runs; recorded in the ownership record and compared on later inspections. */
  readonly target: string
  /** Launcher script content written to the destination. */
  readonly script: string
  /** Whether a recorded installation location can still start the bundled CLI. */
  targetAvailable(target: string): Promise<boolean>
}

type Entry =
  | { readonly kind: 'symlink'; readonly fingerprint: string; readonly target: string }
  | { readonly kind: 'file'; readonly fingerprint: string }
  | { readonly kind: 'missing' | 'unsupported'; readonly fingerprint: string }

interface Backup { readonly name: string; readonly fingerprint: string }

interface Receipt {
  readonly schemaVersion: 1
  readonly target: string
  readonly installedFingerprint: string
  readonly backup?: Backup
}

/** A recorded backup resolved to its absolute path. */
interface RecordedBackup { readonly path: string; readonly fingerprint: string }

const RECEIPT = '.harniverse-command.json'
const BACKUP_PREFIX = '.harniverse-command-backup-'
const digestPattern = /^[a-f0-9]{64}$/u

function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }

function receiptPath(options: FileCommandInstallation): string { return join(dirname(options.destination), RECEIPT) }

function invalidReceipt(): CommandInstallationError { return new CommandInstallationError('EOWNERSHIP', 'Invalid command ownership record.') }

async function readEntry(path: string): Promise<Entry> {
  let info: Awaited<ReturnType<typeof lstat>>
  try { info = await lstat(path, { bigint: true }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing', fingerprint: digest('missing') }
    throw error
  }
  const fields = [info.dev, info.ino, info.mode, info.uid, info.gid, info.size, info.mtimeNs].map(String)
  if (info.isSymbolicLink()) return { kind: 'symlink', fingerprint: digest({ kind: 'symlink', fields }), target: await readlink(path) }
  const kind = info.isFile() ? 'file' : 'unsupported'
  return { kind, fingerprint: digest({ kind, fields }) }
}

async function readReceipt(path: string): Promise<Receipt | undefined> {
  let info: Awaited<ReturnType<typeof lstat>>
  try { info = await lstat(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (!info.isFile() || info.size > 8192) throw invalidReceipt()
  let value: unknown
  try { value = JSON.parse(await readFile(path, 'utf8')) } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw invalidReceipt()
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalidReceipt()
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== 1 || typeof record.target !== 'string' || !isAbsolute(record.target)
    || typeof record.installedFingerprint !== 'string' || !digestPattern.test(record.installedFingerprint)) throw invalidReceipt()
  let backup: Backup | undefined
  if (record.backup !== undefined) {
    if (typeof record.backup !== 'object' || record.backup === null) throw new CommandInstallationError('EOWNERSHIP', 'Invalid command backup record.')
    const candidate = record.backup as Record<string, unknown>
    if (typeof candidate.name !== 'string' || !/^\.harniverse-command-backup-[a-f0-9-]{36}$/u.test(candidate.name)
      || typeof candidate.fingerprint !== 'string' || !digestPattern.test(candidate.fingerprint)) {
      throw new CommandInstallationError('EOWNERSHIP', 'Invalid command backup record.')
    }
    backup = { name: candidate.name, fingerprint: candidate.fingerprint }
  }
  return {
    schemaVersion: 1, target: record.target, installedFingerprint: record.installedFingerprint, ...backup === undefined ? {} : { backup },
  }
}

async function accessible(path: string, platform: NodeJS.Platform): Promise<boolean> {
  try { await access(path, platform === 'win32' ? constants.F_OK : constants.X_OK) }
  catch { /* Missing, refused and malformed paths alike cannot start a command. */ return false }
  return true
}

/**
 * Whether a path names a file the current user may execute.
 * @param path - installation location or launcher to probe.
 * @param platform - command lookup semantics; Windows grants execution with file access.
 * @returns false when access is refused; a path that vanishes between the probes rejects.
 */
export async function executableFile(path: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  return await accessible(path, platform) && (await stat(path)).isFile()
}

async function writeReceipt(path: string, receipt: Receipt): Promise<void> {
  const temporary = `${path}.${randomUUID()}`
  const file = await open(temporary, 'wx', 0o644)
  try { await file.writeFile(`${JSON.stringify(receipt)}\n`); await file.sync() } finally { await file.close() }
  try { await rename(temporary, path) } finally { await rm(temporary, { force: true }) }
}

/** Refuse an installation that itself occupies the command path: installing would move it away. */
async function checkInstallationLocation(options: FileCommandInstallation, entry: Entry): Promise<void> {
  if (entry.kind === 'missing') return
  const slot = join(await realpath(dirname(options.destination)), basename(options.destination))
  let installation: string
  try { installation = await realpath(options.target) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (installation === slot) throw new CommandInstallationError('EIMAGECONFLICT', options.target)
}

async function readSnapshot(options: FileCommandInstallation): Promise<{
  entry: Entry
  receipt: Receipt | undefined
  state: CommandObservation
}> {
  const entry = await readEntry(options.destination)
  const receipt = await readReceipt(receiptPath(options))
  const owned = receipt !== undefined && (entry.kind === 'file' || entry.kind === 'symlink') && entry.fingerprint === receipt.installedFingerprint
  const base = { fingerprint: digest({ entry: entry.fingerprint, receipt }), destination: options.destination }
  const state: CommandObservation = receipt !== undefined && owned
    ? {
      ...base, occupied: false, managed: true, current: receipt.target === options.target, target: receipt.target,
      available: await executableFile(options.destination) && await options.targetAvailable(receipt.target),
    }
    : { ...base, occupied: entry.kind !== 'missing', managed: false, available: false, current: false }
  return { entry, receipt, state }
}

/**
 * Read the command and its ownership record without changing either.
 * @param options - fixed command destination and the running installation.
 * @returns the facts a user decision is bound to.
 */
export async function inspectFileCommand(options: FileCommandInstallation): Promise<CommandObservation> {
  const { entry, state } = await readSnapshot(options)
  await checkInstallationLocation(options, entry)
  return state
}

/**
 * Move a backup into place atomically, which keeps a symbolic-link command identical on every
 * platform (macOS `link(2)` follows symbolic links), and verify it there; a destination that
 * changed on arrival moves back to the backup name.
 */
async function restoreEntry(source: string, destination: string): Promise<void> {
  const entry = await readEntry(source)
  await rename(source, destination)
  if ((await readEntry(destination)).fingerprint !== entry.fingerprint) {
    try { await rename(destination, source) } catch (error) { throw new AggregateError([error], 'The command backup is preserved at ' + destination) }
    throw new CommandInstallationError('EOWNERSHIP', 'The command backup changed during restoration.')
  }
}

/**
 * Move a present file or symbolic link aside under a fresh backup name, refusing one that changed
 * since the decision was made.
 */
async function withdraw(path: string, expected: { readonly fingerprint: string }): Promise<string> {
  const backup = join(dirname(path), BACKUP_PREFIX + randomUUID())
  await rename(path, backup)
  if ((await readEntry(backup)).fingerprint !== expected.fingerprint) {
    try { await restoreEntry(backup, path) } catch (error) { throw new AggregateError([error], 'The command changed; its entry is preserved at ' + backup) }
    throw new CommandInstallationError('ESTALE', 'The command changed after confirmation.')
  }
  return backup
}

/** Claim a verified backup, move it into place, and return the claim to its recorded place when that fails. */
async function restoreClaimedBackup(source: string, destination: string, expected: string): Promise<void> {
  const entry = await readEntry(source)
  if (entry.fingerprint !== expected) throw new CommandInstallationError('EOWNERSHIP', 'The command backup changed.')
  const claimed = await withdraw(source, entry)
  try { await restoreEntry(claimed, destination) } catch (error) {
    // A refused move leaves the claim in place; a refused verification already moved it back there.
    try { await rename(claimed, source) } catch (restoreError) {
      throw new AggregateError([error, restoreError], 'The command backup is preserved at ' + claimed)
    }
    throw error
  }
}

/**
 * Install or repair the launcher, keeping a replaced command available for removal.
 * @param options - fixed command destination and the running installation.
 * @param expected - fingerprint shown in the user's confirmation.
 * @returns the observed facts afterwards and any older backup preserved after an external replacement.
 */
export async function installFileCommand(options: FileCommandInstallation, expected: string): Promise<CommandResult> {
  const { state, entry, receipt } = await readSnapshot(options)
  if (state.fingerprint !== expected) throw new CommandInstallationError('ESTALE', 'The command changed after confirmation.')
  if (entry.kind === 'unsupported') throw new CommandInstallationError('EUNSUPPORTED', 'The command path is not a file or symbolic link.')
  await checkInstallationLocation(options, entry)
  if (!await options.targetAvailable(options.target)) throw new CommandInstallationError('ENOENT', 'The installed Harniverse location is unavailable.')
  await mkdir(dirname(options.destination), { recursive: true })
  const moved = entry.kind === 'missing' ? undefined : await withdraw(options.destination, entry)
  const pending = join(dirname(options.destination), `.harniverse-command-new-${randomUUID()}`)
  let created: string | undefined
  try {
    await writeFile(pending, options.script, { flag: 'wx', mode: 0o755 })
    created = (await readEntry(pending)).fingerprint
    await link(pending, options.destination)
    const backup = state.managed || moved === undefined ? receipt?.backup : { name: basename(moved), fingerprint: entry.fingerprint }
    await writeReceipt(receiptPath(options), {
      schemaVersion: 1, target: options.target, installedFingerprint: created, ...backup === undefined ? {} : { backup },
    })
  } catch (error) {
    // The linked launcher is this installation's own file, so dropping the link needs no backup.
    if (created !== undefined && (await readEntry(options.destination)).fingerprint === created) await unlink(options.destination)
    if (moved !== undefined) {
      try { await restoreClaimedBackup(moved, options.destination, entry.fingerprint) } catch (restoreError) {
        throw new AggregateError([error, restoreError], 'The previous command is preserved at ' + moved)
      }
    }
    throw error
  } finally { await rm(pending, { force: true }) }
  if (state.managed && moved !== undefined) await unlink(moved)
  const result = await inspectFileCommand(options)
  const previous = receipt?.backup === undefined || state.managed || moved === undefined
    ? undefined : join(dirname(options.destination), receipt.backup.name)
  return previous !== undefined && (await readEntry(previous)).kind !== 'missing' ? { ...result, restored: false, preservedBackup: previous } : { ...result, restored: false }
}

/**
 * Remove only the recorded launcher and restore its unchanged previous command.
 * @param options - fixed command destination and the running installation.
 * @param expected - fingerprint shown when removal was requested.
 * @returns the observed facts afterwards; an externally replaced command remains untouched.
 */
export async function removeFileCommand(options: FileCommandInstallation, expected: string): Promise<CommandResult> {
  const { state, entry, receipt } = await readSnapshot(options)
  if (state.fingerprint !== expected) throw new CommandInstallationError('ESTALE', 'The command changed after confirmation.')
  if (receipt === undefined) return { ...state, restored: false }
  const recorded: RecordedBackup | undefined = receipt.backup === undefined ? undefined
    : { path: join(dirname(options.destination), receipt.backup.name), fingerprint: receipt.backup.fingerprint }
  const finish = async (): Promise<CommandResult> => {
    const result = await inspectFileCommand(options)
    return recorded !== undefined && (await readEntry(recorded.path)).kind !== 'missing' ? { ...result, restored: false, preservedBackup: recorded.path } : { ...result, restored: false }
  }
  if (!state.managed) {
    // Another command, or nothing, occupies the path now. Keep it and the old backup.
    await unlink(receiptPath(options))
    return finish()
  }
  if (recorded !== undefined && (await readEntry(recorded.path)).fingerprint !== recorded.fingerprint) {
    throw new CommandInstallationError('EOWNERSHIP', 'The previous command backup changed or is missing.')
  }
  const removed = await withdraw(options.destination, entry)
  let restored = false
  try {
    if (recorded !== undefined) { await restoreClaimedBackup(recorded.path, options.destination, recorded.fingerprint); restored = true }
    await unlink(receiptPath(options))
  } catch (error) {
    try {
      if ((await readEntry(options.destination)).kind === 'missing') await restoreClaimedBackup(removed, options.destination, entry.fingerprint)
      else await unlink(removed)
    } catch (restoreError) { throw new AggregateError([error, restoreError], 'The Harniverse command is preserved at ' + removed) }
    throw error
  }
  await unlink(removed)
  return { ...(await inspectFileCommand(options)), restored }
}
