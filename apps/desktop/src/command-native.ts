/** Native command-registration effects: fixed installation locations, login-shell lookup, elevation and Windows PATH. */

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { app } from 'electron'
import { lstat, mkdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, posix, relative, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CommandInstallationError, DesktopCommandManager,
  type CommandAdapter, type CommandManagerOptions, type CommandObservation, type CommandResult,
} from './command-management.ts'
import { linuxAppImageCommandScript, nodeCommandScript, windowsCommandPathScript, windowsCommandScript } from './command-launcher.ts'
import { executableFile, inspectFileCommand, installFileCommand, removeFileCommand, type FileCommandInstallation } from './command-installation.ts'
import type { CommandPlan } from './command-worker.ts'

/** Fixed locations of the running installation; the main process derives them from Electron and its environment. */
export type DesktopCommandPlan =
  | {
    readonly platform: 'linux' | 'darwin'
    readonly destination: string
    readonly target: string
    readonly script: string
    readonly workerEntry: string
  }
  | {
    readonly platform: 'win32'
    readonly directory: string
    readonly destination: string
    readonly target: string
    readonly entry: string
    readonly powerShell: string
    readonly powerShellScript: string
  }

/** Facts of the running process the plan is derived from. */
export interface CommandFacts {
  readonly platform: NodeJS.Platform
  readonly packaged: boolean
  readonly appPath: string
  readonly execPath: string
  readonly userData: string
  readonly home: string
  readonly environment: NodeJS.ProcessEnv
  /** Node-mode bundle that performs an elevated macOS mutation. */
  readonly workerEntry: string
}

/** Result of one child process; `failed` covers a non-zero exit, a signal and a spawn failure alike. */
export interface ProcessResult { readonly stdout: string; readonly stderr: string; readonly failed: boolean }

/** Inputs of a child run: optional stdin text, environment and the deadline in milliseconds. */
export interface RunOptions { input?: string; env?: NodeJS.ProcessEnv; timeout: number }

/** Run one child to completion; never rejects, so callers decide what a failure means. */
export type Run = (file: string, args: readonly string[], options: RunOptions) => Promise<ProcessResult>

/** Run a child through `execFile`, closing its stdin after the optional input. */
export const runProcess: Run = (file, args, options) => new Promise((resolve) => {
  const child = execFile(file, [...args], {
    timeout: options.timeout, killSignal: 'SIGKILL', maxBuffer: 65536, windowsHide: true, ...options.env === undefined ? {} : { env: options.env },
  }, (error, stdout, stderr) => { resolve({ stdout, stderr, failed: error !== null }) })
  child.stdin?.end(options.input)
})

const CLI_ENTRY = ['node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'] as const
/** Whether a path is rooted on the platform it belongs to; validation does not depend on the checking host. */
const absolute = (value: string): boolean => win32.isAbsolute(value) || posix.isAbsolute(value)
const digest = /^[a-f0-9]{64}$/u

function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }

/**
 * Derive the fixed registration locations from the running installation.
 * @param facts - packaged state, Electron paths and the process environment.
 * @returns the plan, or undefined for an unpackaged development launch.
 */
export function commandPlan(facts: CommandFacts): DesktopCommandPlan | undefined {
  if (!facts.packaged) return undefined
  if (facts.platform !== 'win32' && facts.platform !== 'linux' && facts.platform !== 'darwin') {
    throw new CommandInstallationError('EUNSUPPORTED', 'Command installation is unavailable on this platform.')
  }
  const entry = join(facts.appPath, ...CLI_ENTRY)
  if (facts.platform === 'win32') {
    const local = facts.environment.LOCALAPPDATA
    const systemRoot = facts.environment.SystemRoot ?? facts.environment.WINDIR
    if (local === undefined || !absolute(local)) throw new CommandInstallationError('ENOENT', 'The Windows local application data directory is unavailable.')
    if (systemRoot === undefined) throw new CommandInstallationError('ENOENT', 'Windows system directory is unavailable.')
    const directory = join(local, 'Harniverse', 'bin')
    return {
      platform: 'win32', directory, destination: join(directory, 'dsh.cmd'), target: facts.execPath, entry,
      powerShell: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), powerShellScript: join(facts.userData, 'command-path.ps1'),
    }
  }
  // An AppImage mount disappears with the desktop process, so its launcher re-mounts the image per invocation.
  const image = facts.platform === 'linux' ? facts.environment.APPIMAGE : undefined
  const appImage = image !== undefined && absolute(image) ? image : undefined
  return {
    platform: facts.platform, destination: facts.platform === 'darwin' ? '/usr/local/bin/dsh' : join(facts.home, '.local', 'bin', 'dsh'),
    target: appImage ?? facts.execPath,
    script: appImage === undefined ? nodeCommandScript(facts.execPath, entry)
      : linuxAppImageCommandScript(appImage, basename(facts.execPath), relative(dirname(dirname(facts.appPath)), entry)),
    workerEntry: facts.workerEntry,
  }
}

/**
 * Collect the facts of this packaged process.
 * @param workerEntry - Node-mode bundle beside the running main bundle.
 * @returns paths and environment the plan is derived from.
 */
export function desktopCommandFacts(workerEntry: string): CommandFacts {
  return {
    platform: process.platform, packaged: app.isPackaged, appPath: app.getAppPath(), execPath: process.execPath,
    userData: app.getPath('userData'), home: homedir(), environment: process.env, workerEntry,
  }
}

/**
 * Version of the bundled dsh package shown in the dialog.
 * @param appPath - packaged application root holding `node_modules`.
 * @returns the semantic version, or undefined when the manifest is absent or malformed.
 */
export function bundledCliVersion(appPath: string): string | undefined {
  let manifest: unknown
  try { manifest = JSON.parse(readFileSync(join(appPath, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')) }
  catch {
    // An unreadable manifest leaves the version line out of the dialog.
    return undefined
  }
  const version = record(manifest) ? manifest.version : undefined
  return typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(version) ? version : undefined
}

/** Environment for the login-shell lookup: credentials the desktop holds never reach rc files. */
export function lookupEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const privateNames = /KEY|SECRET|TOKEN|PASSWORD|^NODE_OPTIONS$|^NODE_PATH$/iu
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !privateNames.test(name)))
}

/**
 * Extract the terminal's current dsh resolution from the lookup output.
 * @param stdout - login-shell output including anything rc files printed around the markers.
 * @returns the resolved path, nothing for an absent command, or an unknown selection.
 */
export function parseShellLookup(stdout: string): Pick<CommandObservation, 'activeCommand' | 'selectionUnknown'> {
  const value = stdout.split('\0HARNIVERSE_COMMAND\0')[1]?.split('\0')[0]?.trim()
  if (value === undefined) return { selectionUnknown: true }
  if (value === '') return {}
  return absolute(value) && !/[\r\n]/u.test(value) ? { activeCommand: value } : { selectionUnknown: true }
}

function accountShell(): string | undefined {
  try {
    const shell = userInfo().shell
    return shell === null || shell === '' ? undefined : shell
  } catch { /* Without an account record the terminal's shell is unknown. */ return undefined }
}

async function lookupShellCommand(run: Run): Promise<Pick<CommandObservation, 'activeCommand' | 'selectionUnknown'>> {
  const shell = accountShell()
  if (shell === undefined) return { selectionUnknown: true }
  const result = await run(shell, ['-ilc', "printf '\\0HARNIVERSE_COMMAND\\0'; command -v dsh; printf '\\0'"], { env: lookupEnvironment(process.env), timeout: 5000 })
  return result.failed ? { selectionUnknown: true } : parseShellLookup(result.stdout)
}

/**
 * Validate an observation that crossed a process boundary.
 * @param value - parsed JSON.
 * @returns the observation with only declared fields.
 */
export function parseObservation(value: unknown): CommandObservation {
  if (!record(value)) throw new Error('Invalid command observation.')
  if (typeof value.occupied !== 'boolean' || typeof value.managed !== 'boolean' || typeof value.available !== 'boolean' || typeof value.current !== 'boolean'
    || typeof value.fingerprint !== 'string' || !digest.test(value.fingerprint) || typeof value.destination !== 'string' || !absolute(value.destination)) {
    throw new Error('Invalid command observation.')
  }
  for (const name of ['target', 'activeCommand'] as const) {
    if (value[name] !== undefined && (typeof value[name] !== 'string' || !absolute(value[name]))) throw new Error('Invalid command observation.')
  }
  if (value.selectionUnknown !== undefined && typeof value.selectionUnknown !== 'boolean') throw new Error('Invalid command observation.')
  return {
    fingerprint: value.fingerprint, destination: value.destination,
    occupied: value.occupied, managed: value.managed, available: value.available, current: value.current,
    ...typeof value.target === 'string' ? { target: value.target } : {},
    ...typeof value.activeCommand === 'string' ? { activeCommand: value.activeCommand } : {},
    ...value.selectionUnknown === true ? { selectionUnknown: true } : {},
  }
}

type Mutation = (installation: FileCommandInstallation, expected: string) => Promise<CommandResult>

const ELEVATION = 'on run argv\nset cmd to "/usr/bin/env -i ELECTRON_RUN_AS_NODE=1 " & quoted form of (item 1 of argv) & " " & quoted form of (item 2 of argv) & " " & quoted form of (item 3 of argv) & " " & quoted form of (item 4 of argv) & " " & quoted form of (item 5 of argv)\ndo shell script cmd with administrator privileges\nend run'

/**
 * Build the administrator-authorization invocation whose targets are fixed before elevation.
 * @param executable - Electron executable that runs the worker in Node mode.
 * @param workerEntry - Node-mode bundle applying the operation.
 * @param operation - confirmed operation.
 * @param expected - fingerprint the user confirmed.
 * @param plan - serialized fixed locations.
 * @returns osascript arguments.
 */
export function elevationArguments(executable: string, workerEntry: string, operation: 'install' | 'remove', expected: string, plan: CommandPlan): string[] {
  return ['-e', ELEVATION, executable, workerEntry, operation, expected, JSON.stringify(plan)]
}

/**
 * Validate a worker response.
 * @param stdout - single JSON line printed by the worker.
 * @returns the resulting observation on success.
 */
export function parseWorkerResponse(stdout: string): CommandResult {
  let value: unknown
  try { value = JSON.parse(stdout.trim()) } catch { /* Malformed output is refused like an incomplete response. */ value = undefined }
  if (!record(value) || typeof value.ok !== 'boolean') throw new Error('Invalid command-manager response.')
  if (!value.ok) {
    throw new CommandInstallationError(typeof value.code === 'string' ? value.code : 'EIO', typeof value.message === 'string' ? value.message : 'Command management failed.')
  }
  const observation = parseObservation(value.result)
  if (!record(value.result) || typeof value.result.restored !== 'boolean') throw new Error('Invalid command-manager response.')
  const backup = value.result.preservedBackup
  if (backup !== undefined && (typeof backup !== 'string' || !absolute(backup))) throw new Error('Invalid command-manager response.')
  return { ...observation, restored: value.result.restored, ...backup === undefined ? {} : { preservedBackup: backup } }
}

/** User PATH registration state reported by the Windows script. */
export interface WindowsPathState {
  readonly fingerprint: string
  readonly managed: boolean
  readonly onPath: boolean
  readonly target?: string
  readonly activeCommand?: string
}

/**
 * Validate the Windows registration script's response.
 * @param stdout - JSON printed by the script.
 * @returns the registration state.
 */
export function parseWindowsResponse(stdout: string): WindowsPathState {
  let value: unknown
  try { value = JSON.parse(stdout.trim()) } catch { /* Malformed output is refused like an incomplete response. */ value = undefined }
  if (!record(value) || typeof value.ok !== 'boolean') throw new Error('Invalid command-manager response.')
  if (!value.ok) {
    throw new CommandInstallationError(typeof value.code === 'string' ? value.code : 'EIO', typeof value.message === 'string' ? value.message : 'Command management failed.')
  }
  const state = value.state
  if (!record(state) || typeof state.fingerprint !== 'string' || !digest.test(state.fingerprint)
    || typeof state.managed !== 'boolean' || typeof state.onPath !== 'boolean') throw new Error('Invalid command-manager response.')
  for (const name of ['target', 'activeCommand']) {
    if (state[name] !== null && state[name] !== undefined && (typeof state[name] !== 'string' || !absolute(state[name]))) throw new Error('Invalid command-manager response.')
  }
  return {
    fingerprint: state.fingerprint, managed: state.managed, onPath: state.onPath,
    ...typeof state.target === 'string' ? { target: state.target } : {},
    ...typeof state.activeCommand === 'string' ? { activeCommand: state.activeCommand } : {},
  }
}

async function present(path: string): Promise<boolean> {
  try { await lstat(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

type PosixPlan = Extract<DesktopCommandPlan, { platform: 'linux' | 'darwin' }>
type Win32Plan = Extract<DesktopCommandPlan, { platform: 'win32' }>
type Operation = 'inspect' | 'install' | 'remove'

async function windowsRequest(plan: Win32Plan, request: { operation: Operation; expected?: string }, run: Run): Promise<WindowsPathState> {
  await mkdir(dirname(plan.powerShellScript), { recursive: true })
  // Rewritten before every use so an edited copy in the user profile never runs.
  await writeFile(plan.powerShellScript, windowsCommandPathScript)
  const result = await run(plan.powerShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', plan.powerShellScript], {
    input: JSON.stringify({ operation: request.operation, expected: request.expected ?? '', directory: plan.directory, target: plan.target }), timeout: 60_000,
  })
  // The script reports a refused operation as JSON on stdout before exiting non-zero.
  if (result.failed && !result.stdout.trim().startsWith('{')) throw new CommandInstallationError('EIO', 'The Windows command registration did not complete.')
  return parseWindowsResponse(result.stdout)
}

async function inspectWindows(plan: Win32Plan, run: Run): Promise<CommandObservation> {
  const path = await windowsRequest(plan, { operation: 'inspect' }, run)
  const managed = path.managed
  const available = managed && path.onPath && await executableFile(plan.destination, 'win32') && path.target !== undefined && await executableFile(path.target, 'win32')
  return {
    fingerprint: path.fingerprint, destination: plan.destination, managed, available, current: managed && path.target === plan.target,
    occupied: !managed && await present(plan.destination),
    ...path.target === undefined ? {} : { target: path.target },
    ...path.activeCommand === undefined ? {} : { activeCommand: path.activeCommand },
  }
}

async function writeLauncher(path: string, content: string): Promise<void> {
  const temporary = `${path}.${Date.now()}.tmp`
  await writeFile(temporary, content)
  try { await rename(temporary, path) } finally { await rm(temporary, { force: true }) }
}

async function installWindows(plan: Win32Plan, expected: string, run: Run): Promise<CommandResult> {
  await mkdir(plan.directory, { recursive: true })
  await writeLauncher(plan.destination, windowsCommandScript(plan.target, plan.entry))
  await windowsRequest(plan, { operation: 'install', expected }, run)
  return { ...(await inspectWindows(plan, run)), restored: false }
}

async function removeWindows(plan: Win32Plan, expected: string, run: Run): Promise<CommandResult> {
  await windowsRequest(plan, { operation: 'remove', expected }, run)
  await rm(plan.destination, { force: true })
  try { await rmdir(plan.directory) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOTEMPTY' && code !== 'ENOENT') throw error
  }
  return { ...(await inspectWindows(plan, run)), restored: false }
}

/** Inputs of {@link nativeCommandAdapter}; `run` defaults to a real child process. */
export interface CommandAdapterOptions {
  /** Fixed locations of the running installation; undefined for an unpackaged launch. */
  readonly plan: () => DesktopCommandPlan | undefined
  readonly version: string | undefined
  readonly appImage: string | undefined
  readonly run?: Run
}

/**
 * Connect fixed installation locations to their platform effects.
 * @param options - plan source, dialog facts and the child-process runner.
 * @returns the adapter the dialog flow drives.
 */
export function nativeCommandAdapter(options: CommandAdapterOptions): CommandAdapter {
  const run = options.run ?? runProcess
  const required = (): DesktopCommandPlan => {
    const plan = options.plan()
    if (plan === undefined) throw new Error('The running installation is not packaged.')
    return plan
  }
  const mutatePosix = async (plan: PosixPlan, operation: 'install' | 'remove', expected: string): Promise<CommandResult> => {
    const installation: FileCommandInstallation = {
      destination: plan.destination, target: plan.target, script: plan.script, targetAvailable: path => executableFile(path, plan.platform),
    }
    const mutate: Mutation = operation === 'install' ? installFileCommand : removeFileCommand
    try { return await mutate(installation, expected) } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (plan.platform !== 'darwin' || (code !== 'EACCES' && code !== 'EPERM')) throw error
      // /usr/local/bin is root-owned on default macOS installations; the same operation reruns under authorization.
      const result = await run('/usr/bin/osascript', elevationArguments(process.execPath, plan.workerEntry, operation, expected, {
        destination: plan.destination, target: plan.target, script: plan.script,
      }), { timeout: 180_000 })
      if (result.failed) {
        if (/\(-128\)\s*$/u.test(result.stderr)) throw new CommandInstallationError('ECANCELED', 'Command authorization was cancelled.')
        throw new CommandInstallationError('EIO', 'The command manager could not run with administrator privileges.')
      }
      return parseWorkerResponse(result.stdout)
    }
  }
  return {
    ...options.version === undefined ? {} : { version: options.version },
    ...options.appImage === undefined ? {} : { appImage: options.appImage },
    async inspect(): Promise<CommandObservation> {
      const plan = required()
      if (plan.platform === 'win32') return inspectWindows(plan, run)
      const installation: FileCommandInstallation = {
        destination: plan.destination, target: plan.target, script: plan.script,
        targetAvailable: path => executableFile(path, plan.platform),
      }
      return { ...await inspectFileCommand(installation), ...await lookupShellCommand(run) }
    },
    async install(expected: string): Promise<CommandResult> {
      const plan = required()
      return plan.platform === 'win32' ? installWindows(plan, expected, run) : mutatePosix(plan, 'install', expected)
    },
    async remove(expected: string): Promise<CommandResult> {
      const plan = required()
      return plan.platform === 'win32' ? removeWindows(plan, expected, run) : mutatePosix(plan, 'remove', expected)
    },
  }
}

/**
 * Construct the production manager from this process and Electron's state.
 * @param shell - shell-owned UI callbacks.
 * @returns the dialog flow for the application menu.
 */
export function createDesktopCommandManager(shell: Pick<CommandManagerOptions, 'messages' | 'show' | 'isInstalling' | 'isQuitting'>): DesktopCommandManager {
  let cached: CommandFacts | undefined
  const facts = (): CommandFacts => cached ??= desktopCommandFacts(join(dirname(fileURLToPath(import.meta.url)), 'command-manager-entry.js'))
  const packaged = app.isPackaged
  return new DesktopCommandManager({
    ...shell, platform: process.platform, packaged,
    adapter: nativeCommandAdapter({
      plan: () => commandPlan(facts()),
      version: packaged ? bundledCliVersion(app.getAppPath()) : undefined,
      appImage: process.platform === 'linux' && process.env.APPIMAGE !== undefined && absolute(process.env.APPIMAGE) ? process.env.APPIMAGE : undefined,
    }),
  })
}
