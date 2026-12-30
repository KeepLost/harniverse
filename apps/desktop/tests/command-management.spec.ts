/** Locale-owned native command-management states. */

import { expect, it } from 'vitest'
import { en, zh, type ShellCopy } from '../src/locale.ts'
import { commandStatus, presentCommandManagement, type CommandObservation, type CommandPresentation } from '../src/command-management.ts'

function observation(overrides: Partial<CommandObservation>): CommandObservation {
  return {
    fingerprint: 'a'.repeat(64), destination: '/home/user/.local/bin/dsh',
    occupied: false, managed: false, available: false, current: false, ...overrides,
  }
}

it('derives the status only from the observed registration facts', () => {
  expect(commandStatus(observation({}))).toBe('not-installed')
  expect(commandStatus(observation({ occupied: true }))).toBe('not-installed')
  expect(commandStatus(observation({ managed: true }))).toBe('broken')
  expect(commandStatus(observation({ managed: true, available: true }))).toBe('other-installation')
  expect(commandStatus(observation({ managed: true, available: true, current: true }))).toBe('installed')
})

it.each([en, zh])('offers only the actions that match the status', (messages) => {
  const missing = presentCommandManagement(observation({}), messages, 'darwin')
  expect(missing).toMatchObject({ type: 'info', message: messages.cliCommandNotInstalled, buttons: [messages.cliCommandInstall, messages.cancel], defaultId: 0, cancelId: 1 })
  const installed = presentCommandManagement(observation({ managed: true, available: true, current: true }), messages, 'darwin')
  expect(installed).toMatchObject({ type: 'info', message: messages.cliCommandInstalled, buttons: [messages.cliCommandClose, messages.cliCommandRepair, messages.cliCommandRemove], defaultId: 0, cancelId: 0 })
  expect(presentCommandManagement(observation({ managed: true }), messages, 'darwin').message).toBe(messages.cliCommandBroken)
  expect(presentCommandManagement(observation({ managed: true, available: true }), messages, 'darwin').message).toBe(messages.cliCommandOtherInstallation)
})

it('names the terminal command that shadows the registration', () => {
  const installed: CommandObservation = { managed: true, available: true, current: true, target: '/Applications/Harniverse.app/Contents/MacOS/Harniverse' }
  const shadowed = presentCommandManagement(observation({ ...installed, activeCommand: '/opt/homebrew/bin/dsh' }), en, 'darwin')
  expect(shadowed.type).toBe('warning')
  expect(shadowed.detail).toContain(en.cliCommandSelected.replace('{path}', '/opt/homebrew/bin/dsh'))
  expect(shadowed.detail).toContain(en.cliCommandShadowed)
  const own = presentCommandManagement(observation({ ...installed, activeCommand: '/home/user/.local/bin/dsh' }), en, 'darwin')
  expect(own.type).toBe('info')
  expect(own.detail).not.toContain(en.cliCommandShadowed)
  expect(presentCommandManagement(observation({ ...installed, selectionUnknown: true }), en, 'darwin').detail).toContain(en.cliCommandSelectionUnknown)
  expect(presentCommandManagement(observation({ ...installed }), en, 'darwin').detail).not.toContain(en.cliCommandSelected)
})

it.each([
  ['darwin', 'en-US', en], ['darwin', 'zh-CN', zh],
  ['linux', 'en-US', en], ['linux', 'zh-CN', zh],
  ['win32', 'en-US', en], ['win32', 'zh-CN', zh],
] as const)('records command status on %s in %s', async (platform, language, messages: ShellCopy) => {
  const destination = {
    darwin: '/usr/local/bin/dsh',
    linux: '/home/user/.local/bin/dsh',
    win32: 'C:\\Users\\user\\AppData\\Local\\Harniverse\\bin\\dsh.cmd',
  }[platform]
  const target = {
    darwin: '/Applications/Harniverse.app/Contents/MacOS/Harniverse',
    linux: '/home/测试/Downloads/$& beta.AppImage',
    win32: 'C:\\Users\\user\\AppData\\Local\\Programs\\Harniverse\\Harniverse.exe',
  }[platform]
  const other = platform === 'win32' ? 'C:\\Program Files\\nodejs\\dsh.cmd' : '/opt/homebrew/bin/dsh'
  const base = { destination, version: '1.0.0-rc.4', ...(platform === 'linux' ? { appImage: target } : {}) }
  const states: CommandPresentation[] = [
    observation(base),
    observation({ ...base, managed: true, available: true, current: true, target, activeCommand: destination }),
    observation({ ...base, managed: true, target }),
    observation({ ...base, managed: true, available: true, target: `${target}.old`, activeCommand: destination }),
    observation({ ...base, managed: true, available: true, current: true, target, activeCommand: other }),
    observation({ ...base, selectionUnknown: true }),
    observation({ ...base, occupied: true, activeCommand: destination }),
  ]
  await expect(JSON.stringify({ dialogs: states.map(state => presentCommandManagement(state, messages, platform)) }, null, 2) + '\n')
    .toMatchFileSnapshot(`./expected/command-management-${platform}-${language}.json`)
})
