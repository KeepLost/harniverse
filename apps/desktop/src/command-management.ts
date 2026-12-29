/** Native command-management dialogs; only fixed installation locations reach the adapter. */

import { dirname, normalize, win32 } from 'node:path'
import type { MessageBoxOptions } from 'electron'
import type { ShellCopy } from './locale.ts'

/** Status of the dsh command registration shown before a decision. */
export type CommandStatus = 'not-installed' | 'installed' | 'broken' | 'other-installation'

/** Facts about the command entry; the fingerprint binds a later decision to exactly these facts. */
export interface CommandObservation {
  readonly fingerprint: string
  /** Absolute path the user types, expanded to the platform command file. */
  readonly destination: string
  /** A command this registration does not own occupies the destination. */
  readonly occupied: boolean
  /** This registration owns the command entry. */
  readonly managed: boolean
  /** The owned entry can start: its launcher and target are present and, on Windows, its directory is on PATH. */
  readonly available: boolean
  /** The owned entry runs the current installation. */
  readonly current: boolean
  /** Installation location the owned entry runs; defined while managed. */
  readonly target?: string
  /** Terminal command currently found earlier than or at the destination. */
  readonly activeCommand?: string
  /** The terminal's resolution could not be observed. */
  readonly selectionUnknown?: boolean
}

/** Observation enriched with the facts the dialog shows about the running installation. */
export type CommandPresentation = CommandObservation & { readonly version?: string; readonly appImage?: string }

/** Outcome of one mutation; `restored` reports a previous command put back by removal. */
export type CommandResult = CommandObservation & { readonly restored: boolean; readonly preservedBackup?: string }

/** A declined stale operation or a command entry outside this registration's ownership. */
export class CommandInstallationError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/**
 * Reduce observed facts to the status the dialog names.
 * @param state - observed registration facts.
 * @returns the status; availability and currency apply only to a managed entry.
 */
export function commandStatus(state: CommandObservation): CommandStatus {
  if (!state.managed) return 'not-installed'
  if (!state.available) return 'broken'
  return state.current ? 'installed' : 'other-installation'
}

/**
 * Compare command paths with the platform's lookup semantics.
 * @param left - first absolute path.
 * @param right - second absolute path.
 * @param platform - command lookup semantics of the host operating system.
 * @returns whether both paths name the same command file.
 */
export function sameCommand(left: string, right: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase()
  return normalize(left) === normalize(right)
}

function format(text: string, path: string): string { return text.replace('{path}', () => path) }

function version(text: string, value: string): string { return text.replace('{version}', () => value) }

/**
 * Describe the registration using Desktop-owned copy.
 * @param state - observed registration and running installation.
 * @param copy - the locale-picked shell copy.
 * @param platform - command lookup semantics of the host operating system.
 * @returns native dialog with stable Close/Repair/Remove or Install/Cancel indices.
 */
export function presentCommandManagement(state: CommandPresentation, copy: ShellCopy, platform: NodeJS.Platform): MessageBoxOptions {
  const status = commandStatus(state)
  const shadowed = state.activeCommand !== undefined && !sameCommand(state.activeCommand, state.destination, platform)
  const detail = [
    format(copy.cliCommandLocation, state.destination),
    ...platform === 'linux' && state.appImage !== undefined ? [format(copy.cliCommandAppImage, state.appImage)] : [],
    ...state.version === undefined ? [] : [version(copy.cliCommandVersion, state.version)],
    ...state.occupied ? [copy.cliCommandOccupied] : [],
    ...state.activeCommand === undefined ? [] : [format(copy.cliCommandSelected, state.activeCommand)],
    ...state.target === undefined ? [] : [format(copy.cliCommandTarget, state.target)],
    ...shadowed ? [copy.cliCommandShadowed] : [],
    ...state.selectionUnknown ? [copy.cliCommandSelectionUnknown] : [],
  ].join('\n\n')
  return {
    type: shadowed ? 'warning' : 'info', title: copy.cliCommandTitle,
    message: {
      'not-installed': copy.cliCommandNotInstalled, installed: copy.cliCommandInstalled,
      broken: copy.cliCommandBroken, 'other-installation': copy.cliCommandOtherInstallation,
    }[status],
    detail,
    buttons: status === 'not-installed' ? [copy.cliCommandInstall, copy.cancel] : [copy.cliCommandClose, copy.cliCommandRepair, copy.cliCommandRemove],
    defaultId: 0, cancelId: status === 'not-installed' ? 1 : 0, noLink: true,
  }
}

/**
 * Decide whether installing replaces a command the user currently relies on.
 * @param state - observed registration facts.
 * @param platform - command lookup semantics of the host operating system.
 * @returns whether the switch confirmation is required before installing.
 */
export function needsSwitchConfirmation(state: CommandObservation, platform: NodeJS.Platform): boolean {
  const ownsSelection = state.managed
    && (state.activeCommand === undefined || sameCommand(state.activeCommand, state.destination, platform))
  return state.selectionUnknown === true || (!ownsSelection && (state.occupied || state.activeCommand !== undefined))
}

/** Platform effects for one fixed installation; paths never come from the renderer. */
export interface CommandAdapter {
  /** Version of the bundled dsh package; undefined when the running installation cannot be read. */
  readonly version?: string
  /** Running AppImage on Linux. */
  readonly appImage?: string
  inspect(): Promise<CommandObservation>
  install(expected: string): Promise<CommandResult>
  remove(expected: string): Promise<CommandResult>
}

/** Shell-owned access to the running installation, locale and native dialogs. */
export interface CommandManagerOptions {
  readonly platform: NodeJS.Platform
  readonly packaged: boolean
  readonly adapter: CommandAdapter
  readonly messages: () => ShellCopy
  readonly show: (options: MessageBoxOptions) => Promise<{ response: number }>
  readonly isInstalling: () => boolean
  readonly isQuitting: () => boolean
}

type Operation = keyof Pick<CommandAdapter, 'install' | 'remove'>

/** One visible operation; repeated menu clicks join it. */
export class DesktopCommandManager {
  private readonly options: CommandManagerOptions
  private operation: Promise<void> | undefined

  /** @param options - running installation adapter and shell-owned UI callbacks. */
  constructor(options: CommandManagerOptions) { this.options = options }

  /** Open or join the command-management operation. */
  show(): Promise<void> {
    return this.operation ??= this.run().finally(() => { this.operation = undefined })
  }

  private async run(): Promise<void> {
    const { platform, adapter } = this.options
    const copy = this.options.messages()
    const close = (options: MessageBoxOptions): MessageBoxOptions => ({
      buttons: [copy.cliCommandClose], defaultId: 0, cancelId: 0, noLink: true, ...options,
    })
    if (!this.options.packaged) {
      await this.options.show(close({ type: 'info', title: copy.cliCommandTitle, message: copy.cliCommandInstallApp }))
      return
    }
    if (this.options.isInstalling()) {
      await this.options.show(close({ type: 'info', title: copy.cliCommandTitle, message: copy.cliCommandUpdating }))
      return
    }
    try {
      const state = await adapter.inspect()
      const status = commandStatus(state)
      const choice = await this.options.show(presentCommandManagement(
        {
          ...state, ...adapter.version === undefined ? {} : { version: adapter.version },
          ...adapter.appImage === undefined ? {} : { appImage: adapter.appImage },
        },
        copy, platform))
      const operation: Operation | undefined = status === 'not-installed' ? (choice.response === 0 ? 'install' : undefined)
        : choice.response === 1 ? 'install' : choice.response === 2 ? 'remove' : undefined
      if (operation === undefined || this.options.isQuitting()) return
      if (operation === 'install' && needsSwitchConfirmation(state, platform)) {
        const confirmation = await this.options.show({
          type: 'warning', title: copy.cliCommandTitle, message: copy.cliCommandSwitch,
          detail: (state.selectionUnknown ? copy.cliCommandSelectionUnknown
            : format(copy.cliCommandSelected, state.activeCommand ?? state.destination)) + '\n\n' + copy.cliCommandPreserve,
          buttons: [copy.cliCommandContinue, copy.cancel], defaultId: 1, cancelId: 1, noLink: true,
        })
        if (confirmation.response !== 0 || this.options.isQuitting()) return
      }
      const result = await adapter[operation](state.fingerprint)
      if (this.options.isQuitting()) return
      const current = await adapter.inspect()
      if (this.options.isQuitting()) return
      const shadowed = current.activeCommand !== undefined && !sameCommand(current.activeCommand, current.destination, platform)
      await this.options.show(close({
        type: shadowed && operation === 'install' ? 'warning' : 'info', title: copy.cliCommandTitle,
        message: operation === 'remove' ? copy.cliCommandRemoved : copy.cliCommandInstalled,
        detail: [
          operation === 'install' ? copy.cliCommandNewTerminal : result.restored ? copy.cliCommandPreviousRestored : copy.cliCommandOtherKept,
          ...platform === 'linux' && operation === 'install' && !current.activeCommand
            ? [format(copy.cliCommandPathHint, dirname(current.destination))] : [],
          ...shadowed && operation === 'install'
            ? [format(copy.cliCommandLocation, current.destination), format(copy.cliCommandSelected, current.activeCommand),
              copy.cliCommandShadowed]
            : [],
          ...current.selectionUnknown && operation === 'install' ? [copy.cliCommandSelectionUnknown] : [],
          ...result.preservedBackup === undefined ? [] : [format(copy.cliCommandBackupKept, result.preservedBackup)],
        ].join('\n\n'),
      }))
    } catch (error) {
      if (this.options.isQuitting()) return
      const code = error instanceof CommandInstallationError ? error.code : 'EIO'
      if (code === 'ECANCELED') return
      const conflict = code === 'EIMAGECONFLICT'
      const detail = error instanceof Error ? error.message : ''
      await this.options.show(close({
        type: 'error', title: copy.cliCommandTitle,
        message: conflict ? copy.cliCommandImageConflict : code === 'ESTALE' ? copy.cliCommandChanged
          : code === 'EOWNERSHIP' ? copy.cliCommandOwnershipError : copy.cliCommandFailed,
        detail: conflict && detail !== '' ? format(copy.cliCommandMoveImage, detail) : detail,
      }))
    }
  }
}
