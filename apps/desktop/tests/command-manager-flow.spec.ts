/** Dialog decisions cross to the adapter; the adapter is the only replaced boundary. */

import { expect, it, vi } from 'vitest'
import {
  CommandInstallationError, DesktopCommandManager, needsSwitchConfirmation,
  type CommandAdapter, type CommandObservation, type CommandResult, type CommandStatus,
} from '../src/command-management.ts'
import { en, zh, type ShellCopy } from '../src/locale.ts'

const FINGERPRINT = 'a'.repeat(64)
const TARGET = '/Applications/Harniverse.app/Contents/MacOS/Harniverse'

function observation(overrides: Partial<CommandObservation> = {}): CommandObservation {
  return { fingerprint: FINGERPRINT, destination: '/usr/local/bin/dsh', occupied: false, managed: false, available: false, current: false, ...overrides }
}

function fixture(options: {
  platform?: NodeJS.Platform
  packaged?: boolean
  messages?: ShellCopy
  installing?: () => boolean
  quitting?: () => boolean
  /** Facts shown before the decision; later inspections return `after`. */
  observed?: CommandObservation
  after?: CommandObservation
  result?: CommandResult
  adapter?: Partial<CommandAdapter>
} = {}) {
  let inspections = 0
  const inspect = vi.fn(async (): Promise<CommandObservation> =>
    ++inspections === 1 ? observation(options.observed) : observation(options.after ?? options.observed))
  const install = vi.fn(async (): Promise<CommandResult> => options.result
    ?? { ...observation({ managed: true, available: true, current: true, target: TARGET }), restored: false })
  const remove = vi.fn(async (): Promise<CommandResult> => ({ ...observation(), restored: false }))
  const adapter: CommandAdapter = { version: '1.0.0-rc.4', inspect, install, remove, ...options.adapter }
  const show = vi.fn(async (_options: Electron.MessageBoxOptions) => ({ response: 0 }))
  const manager = new DesktopCommandManager({
    platform: options.platform ?? 'darwin', packaged: options.packaged ?? true, adapter, messages: () => options.messages ?? en, show,
    isInstalling: options.installing ?? (() => false), isQuitting: options.quitting ?? (() => false),
  })
  return { adapter, inspect, install, remove, show, manager }
}

const button = (index: number) => ({ response: index })

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let settle: ((value: T) => void) | undefined
  const promise = new Promise<T>((resolve) => { settle = resolve })
  return { promise, resolve: (value) => { settle?.(value) } }
}

it('explains an unpackaged launch and an running update without touching the registration', async () => {
  const unpackaged = fixture({ packaged: false })
  await unpackaged.manager.show()
  expect(unpackaged.show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'info', message: en.cliCommandInstallApp, buttons: [en.cliCommandClose] }))
  const updating = fixture({ installing: () => true })
  await updating.manager.show()
  expect(updating.show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'info', message: en.cliCommandUpdating }))
  expect(unpackaged.inspect).not.toHaveBeenCalled()
  expect(updating.inspect).not.toHaveBeenCalled()
})

it('installs on request with the displayed fingerprint and shows the running installation facts', async () => {
  const f = fixture({ observed: observation({ occupied: true }) })
  f.show.mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0))
  await f.manager.show()
  expect(f.show.mock.calls[0][0].detail).toContain(en.cliCommandVersion.replace('{version}', '1.0.0-rc.4'))
  expect(f.show.mock.calls[0][0].detail).toContain(en.cliCommandOccupied)
  expect(f.show.mock.calls[1][0]).toMatchObject({
    message: en.cliCommandSwitch, buttons: [en.cliCommandContinue, en.cancel], defaultId: 1, cancelId: 1,
  })
  expect(f.show.mock.calls[1][0].detail).toContain(en.cliCommandPreserve)
  expect(f.install).toHaveBeenCalledExactlyOnceWith(FINGERPRINT)
  expect(f.show.mock.calls[2][0]).toMatchObject({ type: 'info', message: en.cliCommandInstalled, buttons: [en.cliCommandClose] })
  expect(f.show.mock.calls[2][0].detail).toBe(en.cliCommandNewTerminal)
})

it('leaves the registration alone when the user cancels', async () => {
  const f = fixture()
  f.show.mockResolvedValueOnce(button(1))
  await f.manager.show()
  expect(f.install).not.toHaveBeenCalled()
  expect(f.show).toHaveBeenCalledOnce()
  const occupied = fixture({ observed: observation({ occupied: true }) })
  occupied.show.mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(1))
  await occupied.manager.show()
  expect(occupied.install).not.toHaveBeenCalled()
})

it.each([['en', en], ['zh', zh]] as const)('repairs an owned selected command without a switch confirmation in %s', async (_locale, messages) => {
  const f = fixture({ messages, observed: observation({ managed: true, available: true, current: true, target: TARGET, activeCommand: '/usr/local/bin/dsh' }) })
  f.show.mockResolvedValueOnce(button(1)).mockResolvedValueOnce(button(0))
  await f.manager.show()
  expect(f.show).toHaveBeenCalledTimes(2)
  expect(f.install).toHaveBeenCalledExactlyOnceWith(FINGERPRINT)
  expect(f.show.mock.calls[0][0].detail).toContain(messages.cliCommandTarget.replace('{path}', TARGET))
})

it('removes on request and reports whether the previous command came back', async () => {
  const restored = fixture({ observed: observation({ managed: true, available: true, current: true, target: TARGET }) })
  restored.remove.mockImplementation(async () => ({ ...observation({ occupied: true }), restored: true }))
  restored.show.mockResolvedValueOnce(button(2)).mockResolvedValueOnce(button(0))
  await restored.manager.show()
  expect(restored.remove).toHaveBeenCalledExactlyOnceWith(FINGERPRINT)
  expect(restored.show.mock.calls[1][0]).toMatchObject({ type: 'info', message: en.cliCommandRemoved })
  expect(restored.show.mock.calls[1][0].detail).toBe(en.cliCommandPreviousRestored)
  const kept = fixture({ observed: observation({ managed: true, available: true, current: true, target: TARGET }) })
  kept.show.mockResolvedValueOnce(button(2)).mockResolvedValueOnce(button(0))
  await kept.manager.show()
  expect(kept.show.mock.calls[1][0].detail).toBe(en.cliCommandOtherKept)
})

it('warns when another command still takes precedence after installation', async () => {
  const f = fixture({
    observed: observation({ occupied: true, activeCommand: '/opt/homebrew/bin/dsh' }),
    after: observation({ managed: true, available: true, current: true, target: TARGET, activeCommand: '/opt/homebrew/bin/dsh' }),
    result: { ...observation({ managed: true, available: true, current: true, target: TARGET }), restored: false, preservedBackup: '/usr/local/bin/.harniverse-command-backup-x' },
  })
  f.show.mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0))
  await f.manager.show()
  const result = f.show.mock.calls[2][0]
  expect(result.type).toBe('warning')
  expect(result.detail).toContain([
    en.cliCommandNewTerminal,
    en.cliCommandLocation.replace('{path}', '/usr/local/bin/dsh'),
    en.cliCommandSelected.replace('{path}', '/opt/homebrew/bin/dsh'),
    en.cliCommandShadowed,
    en.cliCommandBackupKept.replace('{path}', '/usr/local/bin/.harniverse-command-backup-x'),
  ].join('\n\n'))
})

it('hints at PATH on Linux when the terminal does not resolve the command and admits an unverifiable resolution', async () => {
  const linux = fixture({ platform: 'linux', after: observation({ managed: true, available: true, current: true, target: TARGET }) })
  linux.show.mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0))
  await linux.manager.show()
  expect(linux.show.mock.calls[1][0].detail).toContain(en.cliCommandPathHint.replace('{path}', '/usr/local/bin'))
  const unknown = fixture({
    observed: observation({ selectionUnknown: true }),
    after: observation({ managed: true, available: true, current: true, target: TARGET, selectionUnknown: true }),
  })
  unknown.show.mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0))
  await unknown.manager.show()
  expect(unknown.show.mock.calls[1][0]).toMatchObject({ message: en.cliCommandSwitch })
  expect(unknown.show.mock.calls[1][0].detail).toContain(en.cliCommandSelectionUnknown)
  expect(unknown.show.mock.calls[2][0].detail).toContain(en.cliCommandSelectionUnknown)
})

it('asks before replacing a command the terminal relies on', () => {
  const installed = observation({ managed: true, available: true, current: true, target: TARGET })
  expect(needsSwitchConfirmation(observation(), 'darwin')).toBe(false)
  expect(needsSwitchConfirmation(observation({ occupied: true }), 'darwin')).toBe(true)
  expect(needsSwitchConfirmation(observation({ activeCommand: '/opt/homebrew/bin/dsh' }), 'darwin')).toBe(true)
  expect(needsSwitchConfirmation({ ...installed, activeCommand: '/USR/local/bin/dsh' }, 'linux')).toBe(true)
  expect(needsSwitchConfirmation({ ...installed, activeCommand: 'C:\\Tools\\DSH' , destination: 'c:\\tools\\dsh' }, 'win32')).toBe(false)
  expect(needsSwitchConfirmation(installed, 'darwin')).toBe(false)
  expect(needsSwitchConfirmation({ ...installed, activeCommand: '/usr/local/bin/dsh' }, 'darwin')).toBe(false)
  expect(needsSwitchConfirmation({ ...installed, activeCommand: '/usr/local/bin/dsh', selectionUnknown: true }, 'darwin')).toBe(true)
})

it.each([
  ['ESTALE', 'cliCommandChanged'], ['EOWNERSHIP', 'cliCommandOwnershipError'], ['ENOENT', 'cliCommandFailed'],
] as const)('reports a refused %s operation without a retry loop', async (code, message) => {
  const f = fixture()
  f.install.mockImplementation(async () => { throw new CommandInstallationError(code, 'worker declined') })
  f.show.mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0))
  await f.manager.show()
  expect(f.show.mock.calls[1][0]).toMatchObject({ type: 'error', message: en[message], detail: 'worker declined', buttons: [en.cliCommandClose] })
})

it('names the installation that occupies the command path', async () => {
  const f = fixture({ platform: 'linux' })
  f.install.mockImplementation(async () => { throw new CommandInstallationError('EIMAGECONFLICT', '/home/user/.local/bin/dsh') })
  f.show.mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0))
  await f.manager.show()
  expect(f.show.mock.calls[1][0]).toMatchObject({ type: 'error', message: en.cliCommandImageConflict, detail: en.cliCommandMoveImage.replace('{path}', '/home/user/.local/bin/dsh') })
})

it('stays silent when administrator authorization is cancelled and reports other failures with their message', async () => {
  const cancelled = fixture()
  cancelled.adapter.install = vi.fn(async () => { throw new CommandInstallationError('ECANCELED', 'cancelled') })
  cancelled.show.mockResolvedValueOnce(button(0))
  await cancelled.manager.show()
  expect(cancelled.show).toHaveBeenCalledOnce()
  const failed = fixture()
  failed.adapter.install = vi.fn(async () => { throw new Error('EACCES: permission denied') })
  failed.show.mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0))
  await failed.manager.show()
  expect(failed.show.mock.calls[1][0]).toMatchObject({ type: 'error', message: en.cliCommandFailed, detail: 'EACCES: permission denied' })
})

it('stops at the decision once the application is quitting', async () => {
  let quitting = false
  const f = fixture({ quitting: () => quitting })
  f.show.mockResolvedValueOnce(async () => { quitting = true; return button(0) })
  await f.manager.show()
  expect(f.install).not.toHaveBeenCalled()
  expect(f.show).toHaveBeenCalledOnce()
})

it('skips the result dialog when the application quits during the mutation', async () => {
  let quitting = false
  const f = fixture({ quitting: () => quitting })
  f.install.mockImplementation(async () => {
    quitting = true
    return { ...observation({ managed: true, available: true, current: true, target: TARGET }), restored: false }
  })
  f.show.mockResolvedValueOnce(button(0))
  await f.manager.show()
  expect(f.install).toHaveBeenCalledOnce()
  expect(f.show).toHaveBeenCalledOnce()
})

it('skips the failure dialog when the application quits while the decision is shown', async () => {
  let quitting = false
  const f = fixture({ quitting: () => quitting })
  f.install.mockImplementation(async () => { throw new CommandInstallationError('ESTALE', 'stale') })
  f.show.mockResolvedValueOnce(async () => { quitting = true; return button(0) })
  await f.manager.show()
  expect(f.show).toHaveBeenCalledOnce()
})

it('omits the version and AppImage lines when the running installation does not report them', async () => {
  const bare = fixture({ adapter: { version: undefined } })
  bare.show.mockResolvedValueOnce(button(1))
  await bare.manager.show()
  expect(bare.show.mock.calls[0][0].detail).not.toContain('dsh version')
  const image = fixture({ platform: 'linux', adapter: { appImage: '/home/user/Downloads/Harniverse.AppImage' } })
  image.show.mockResolvedValueOnce(button(1))
  await image.manager.show()
  expect(image.show.mock.calls[0][0].detail).toContain(en.cliCommandAppImage.replace('{path}', '/home/user/Downloads/Harniverse.AppImage').split('\n')[0])
})

it('skips the result dialog when the application quits during the second inspection', async () => {
  let quitting = false
  const f = fixture({ quitting: () => quitting })
  let inspections = 0
  f.inspect.mockImplementation(async () => { if (++inspections > 1) quitting = true; return observation() })
  f.show.mockResolvedValueOnce(button(0))
  await f.manager.show()
  expect(f.install).toHaveBeenCalledOnce()
  expect(f.show).toHaveBeenCalledOnce()
})

it('skips the failure dialog when the application quits during the mutation', async () => {
  let quitting = false
  const f = fixture({ quitting: () => quitting })
  f.install.mockImplementation(async () => { quitting = true; throw new CommandInstallationError('ESTALE', 'stale') })
  f.show.mockResolvedValueOnce(button(0))
  await f.manager.show()
  expect(f.show).toHaveBeenCalledOnce()
})

it('reports a non-Error failure without detail text', async () => {
  const f = fixture()
  f.install.mockImplementation(async () => { throw 'boom' })
  f.show.mockResolvedValueOnce(button(0)).mockResolvedValueOnce(button(0))
  await f.manager.show()
  expect(f.show.mock.calls[1][0]).toMatchObject({ type: 'error', message: en.cliCommandFailed, detail: '' })
})

it('coalesces repeated menu clicks into one operation', async () => {
  const f = fixture()
  const shown = deferred<{ response: number }>()
  f.show.mockImplementationOnce(() => shown.promise)
  const first = f.manager.show()
  expect(f.manager.show()).toBe(first)
  await vi.waitFor(() => { expect(f.show).toHaveBeenCalledOnce() })
  shown.resolve(button(1))
  await first
  f.show.mockResolvedValueOnce(button(1))
  await f.manager.show()
  expect(f.show).toHaveBeenCalledTimes(2)
})

it('maps every status to its message', async () => {
  const statuses: CommandStatus[] = ['not-installed', 'installed', 'broken', 'other-installation']
  const messages = [en.cliCommandNotInstalled, en.cliCommandInstalled, en.cliCommandBroken, en.cliCommandOtherInstallation]
  for (const [index, status] of statuses.entries()) {
    const managed = status !== 'not-installed'
    const f = fixture({ observed: observation({ managed, available: status !== 'broken', current: status === 'installed', ...managed ? { target: TARGET } : {} }) })
    f.show.mockResolvedValueOnce(button(0))
    await f.manager.show()
    expect(f.show.mock.calls[0][0].message).toBe(messages[index])
  }
})
