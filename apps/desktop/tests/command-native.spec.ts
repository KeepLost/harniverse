/** Native registration effects against temp dirs and a replaced child-process boundary. */

import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { linuxAppImageCommandScript, nodeCommandScript, windowsCommandPathScript, windowsCommandScript } from '../src/command-launcher.ts'
import {
  bundledCliVersion, commandPlan, elevationArguments, lookupEnvironment, nativeCommandAdapter, parseObservation, parseShellLookup,
  parseWindowsResponse, parseWorkerResponse, type CommandFacts, type DesktopCommandPlan, type ProcessResult, type Run,
} from '../src/command-native.ts'
import { inspectFileCommand } from '../src/command-installation.ts'
import { parseCommandPlan, runCommandWorker } from '../src/command-worker.ts'
import { createDesktopCommandManager, desktopCommandFacts, runProcess } from '../src/command-native.ts'
import { en } from '../src/locale.ts'

const external = vi.hoisted(() => ({ shell: undefined as string | null | Error | undefined }))
const electron = vi.hoisted(() => ({
  isPackaged: false,
  app: { isPackaged: false, getAppPath: () => '/app', getPath: () => '/data' },
}))
vi.mock('electron', () => ({ app: electron.app }))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return {
    ...actual,
    userInfo: () => {
      if (external.shell instanceof Error) throw external.shell
      return { ...actual.userInfo(), shell: external.shell ?? null }
    },
  }
})
const barrier = vi.hoisted(() => ({
  mkdir: undefined as ((path: string) => unknown) | undefined, rmdir: undefined as ((path: string) => unknown) | undefined,
  lstat: undefined as ((path: string) => unknown) | undefined,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const error = barrier.lstat?.(pathText(args[0]))
      if (error !== undefined) throw error
      return actual.lstat(...args)
    },
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      const error = barrier.mkdir?.(pathText(args[0]))
      if (error !== undefined) throw error
      return actual.mkdir(...args)
    },
    rmdir: async (...args: Parameters<typeof actual.rmdir>) => {
      const error = barrier.rmdir?.(pathText(args[0]))
      if (error !== undefined) throw error
      return actual.rmdir(...args)
    },
  }
})

const roots: string[] = []
const FINGERPRINT = 'a'.repeat(64)
/** Whether this POSIX host runs the tests as the superuser, which the worker refuses; Windows has no uid. */
const superuser = typeof process.getuid === 'function' && process.getuid() === 0
const windows = process.platform === 'win32'
/** How a valid worker command line ends here: Windows is unsupported, the POSIX superuser is refused, a regular user proceeds. */
const refusal = (regular: string): string => windows ? 'EUNSUPPORTED' : superuser ? 'EPERM' : regular
const denied = (code: string): Error => Object.assign(new Error(code), { code })
const json = (text: string): Record<string, unknown> => JSON.parse(text) as Record<string, unknown>
const pathText = (value: Parameters<typeof import('node:fs').lstat>[0]): string =>
  typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : value.href

/** POSIX-shaped installation facts; the plan derives from paths alone, so no files are created. */
const posixFacts = (overrides: Partial<CommandFacts> = {}): CommandFacts => ({
  platform: 'linux', packaged: true, appPath: '/opt/Harniverse/resources/app', execPath: '/opt/Harniverse/harniverse',
  userData: '/home/user/.config/harniverse', home: '/home/user', environment: {}, workerEntry: '/opt/Harniverse/resources/app/lib/command-manager-entry.js',
  ...overrides,
})
const POSIX_ENTRY = '/opt/Harniverse/resources/app/node_modules/@deepseek-ai/dsh/lib/bin.js'

function capture(action: () => unknown): unknown {
  try { action() } catch (error) { return error }
  throw new Error('expected the action to throw')
}

async function temporary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'harniverse-command-native-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  external.shell = undefined
  barrier.mkdir = barrier.rmdir = undefined
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const facts = async (overrides: Partial<CommandFacts> = {}): Promise<CommandFacts> => {
  const root = await temporary()
  const appPath = join(root, 'resources', 'app')
  await mkdir(join(appPath, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
  await writeFile(join(appPath, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), '{"name":"@deepseek-ai/dsh","version":"1.0.0-rc.4"}\n')
  await writeFile(join(root, 'Harniverse'), '')
  return {
    platform: 'linux', packaged: true, appPath, execPath: join(root, 'Harniverse'), userData: join(root, 'user-data'), home: join(root, 'home'),
    environment: { LOCALAPPDATA: join(root, 'local'), SystemRoot: join(root, 'system') }, workerEntry: join(root, 'lib', 'command-manager.js'), ...overrides,
  }
}

it('derives no plan for an unpackaged launch and refuses unsupported platforms', async () => {
  const f = await facts()
  expect(commandPlan({ ...f, packaged: false })).toBeUndefined()
  expect(capture(() => commandPlan({ ...f, platform: 'aix' }))).toMatchObject({ code: 'EUNSUPPORTED' })
})

// POSIX launcher paths are not absolute on win32, where commandPlan refuses them up front.
it.skipIf(windows)('plans an unpacked Linux installation around the Electron executable in Node mode', () => {
  const f = posixFacts()
  expect(commandPlan(f)).toEqual({
    platform: 'linux', destination: '/home/user/.local/bin/dsh', target: f.execPath, script: nodeCommandScript(f.execPath, POSIX_ENTRY), workerEntry: f.workerEntry,
  })
})

// POSIX launcher paths are not absolute on win32, where commandPlan refuses them up front.
it.skipIf(windows)('plans an AppImage installation that re-mounts the image the environment names', () => {
  const image = "/home/o'brien/Downloads/$& beta.AppImage"
  const f = posixFacts({ environment: { APPIMAGE: image } })
  expect(commandPlan(f)).toEqual({
    platform: 'linux', destination: '/home/user/.local/bin/dsh', target: image,
    script: linuxAppImageCommandScript(image, 'harniverse', 'resources/app/node_modules/@deepseek-ai/dsh/lib/bin.js'), workerEntry: f.workerEntry,
  })
  // A relative value cannot name an installation and is ignored.
  expect(commandPlan({ ...f, environment: { APPIMAGE: 'relative.AppImage' } })?.target).toBe(f.execPath)
})

// POSIX launcher paths are not absolute on win32, where commandPlan refuses them up front.
it.skipIf(windows)('plans the macOS application-bundle installation at /usr/local/bin', () => {
  const f = posixFacts({ platform: 'darwin', execPath: '/Applications/Harniverse.app/Contents/MacOS/Harniverse', appPath: '/Applications/Harniverse.app/Contents/Resources/app' })
  expect(commandPlan(f)).toEqual({
    platform: 'darwin', destination: '/usr/local/bin/dsh', target: f.execPath,
    script: nodeCommandScript(f.execPath, '/Applications/Harniverse.app/Contents/Resources/app/node_modules/@deepseek-ai/dsh/lib/bin.js'), workerEntry: f.workerEntry,
  })
})

it('plans a per-user Windows launcher directory and refuses missing system directories', async () => {
  const local = 'C:\\Users\\user\\AppData\\Local'
  const f = await facts({ platform: 'win32', execPath: 'C:\\Users\\user\\AppData\\Local\\Programs\\Harniverse\\Harniverse.exe',
    appPath: 'C:\\Users\\user\\AppData\\Local\\Programs\\Harniverse\\resources\\app', userData: 'C:\\Users\\user\\AppData\\Roaming\\harniverse', environment: { LOCALAPPDATA: local, SystemRoot: 'C:\\Windows' } })
  expect(commandPlan(f)).toEqual({
    platform: 'win32', directory: join(local, 'Harniverse', 'bin'), destination: join(local, 'Harniverse', 'bin', 'dsh.cmd'), target: f.execPath,
    entry: join(f.appPath, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    powerShell: join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), powerShellScript: join(f.userData, 'command-path.ps1'),
  })
  expect(capture(() => commandPlan({ ...f, environment: { SystemRoot: 'C:\\Windows' } }))).toMatchObject({ code: 'ENOENT', message: expect.stringContaining('local application data') as unknown })
  expect(capture(() => commandPlan({ ...f, environment: { LOCALAPPDATA: 'relative', SystemRoot: 'C:\\Windows' } }))).toMatchObject({ code: 'ENOENT', message: expect.stringContaining('local application data') as unknown })
  expect(capture(() => commandPlan({ ...f, environment: { LOCALAPPDATA: local } }))).toMatchObject({ code: 'ENOENT', message: expect.stringContaining('system directory') as unknown })
  // WINDIR names the same directory when SystemRoot is absent.
  expect(commandPlan({ ...f, environment: { LOCALAPPDATA: local, WINDIR: 'C:\\Win' } })?.powerShell).toBe(join('C:\\Win', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
})

it('reads the bundled dsh version only from a well-formed manifest', async () => {
  const f = await facts()
  expect(bundledCliVersion(f.appPath)).toBe('1.0.0-rc.4')
  expect(bundledCliVersion(f.home)).toBeUndefined()
  await writeFile(join(f.appPath, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'not json')
  expect(bundledCliVersion(f.appPath)).toBeUndefined()
  await writeFile(join(f.appPath, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), '[1]')
  expect(bundledCliVersion(f.appPath)).toBeUndefined()
  await writeFile(join(f.appPath, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), '{"version":"next"}')
  expect(bundledCliVersion(f.appPath)).toBeUndefined()
})

it('keeps credentials and Node overrides out of the login-shell lookup', () => {
  expect(lookupEnvironment({ PATH: '/bin', DEEPSEEK_API_KEY: 'k', GITHUB_TOKEN: 't', NODE_OPTIONS: '--x', NODE_PATH: '/p', SSH_AUTH_SOCK: '/s', HOME: '/h' }))
    .toEqual({ PATH: '/bin', SSH_AUTH_SOCK: '/s', HOME: '/h' })
})

it('parses the terminal resolution and falls back to unknown', () => {
  expect(parseShellLookup('noise\0HARNIVERSE_COMMAND\0/usr/local/bin/dsh\0\0')).toEqual({ activeCommand: '/usr/local/bin/dsh' })
  expect(parseShellLookup('\0HARNIVERSE_COMMAND\0\0')).toEqual({})
  expect(parseShellLookup('no markers')).toEqual({ selectionUnknown: true })
  expect(parseShellLookup('\0HARNIVERSE_COMMAND\0dsh\0')).toEqual({ selectionUnknown: true })
  expect(parseShellLookup('\0HARNIVERSE_COMMAND\0/usr/local/bin/dsh\nalias\0')).toEqual({ selectionUnknown: true })
})

it('validates observations and responses that crossed a process boundary', () => {
  const valid = { fingerprint: FINGERPRINT, destination: '/usr/local/bin/dsh', occupied: false, managed: true, available: true, current: true, target: '/a', activeCommand: '/b', selectionUnknown: true }
  expect(parseObservation(valid)).toEqual(valid)
  expect(parseObservation({ ...valid, target: undefined, activeCommand: undefined, selectionUnknown: undefined })).not.toHaveProperty('target')
  for (const broken of [null, [], { ...valid, managed: 'yes' }, { ...valid, fingerprint: 'zz' }, { ...valid, destination: 'relative' }, { ...valid, target: 5 }, { ...valid, activeCommand: 'relative' }, { ...valid, selectionUnknown: 'no' }]) {
    expect(() => parseObservation(broken)).toThrow('Invalid command observation.')
  }
  const result = { ...valid, restored: true, preservedBackup: '/usr/local/bin/.harniverse-command-backup-x' }
  expect(parseWorkerResponse(`${JSON.stringify({ ok: true, result })}\n`)).toEqual(result)
  expect(parseWorkerResponse(JSON.stringify({ ok: true, result: { ...valid, restored: false } }))).not.toHaveProperty('preservedBackup')
  expect(() => parseWorkerResponse(JSON.stringify({ ok: false, code: 'ESTALE', message: 'changed' }))).toThrow(expect.objectContaining({ code: 'ESTALE', message: 'changed' }))
  expect(() => parseWorkerResponse(JSON.stringify({ ok: false }))).toThrow(expect.objectContaining({ code: 'EIO', message: 'Command management failed.' }))
  for (const broken of ['', 'no json', 'null', '{"ok":"yes"}', JSON.stringify({ ok: true, result: valid }), JSON.stringify({ ok: true, result: { ...result, preservedBackup: 'relative' } })]) {
    expect(() => parseWorkerResponse(broken)).toThrow('Invalid command-manager response.')
  }
})

it('validates the Windows registration response', () => {
  const state = { fingerprint: FINGERPRINT, managed: true, onPath: true, target: 'C:\\Programs\\Harniverse\\Harniverse.exe', activeCommand: null }
  expect(parseWindowsResponse(JSON.stringify({ ok: true, state }))).toEqual({
    fingerprint: FINGERPRINT, managed: true, onPath: true, target: state.target,
  })
  const unmanaged = JSON.stringify({ ok: true, state: { ...state, managed: false, onPath: false, target: null } })
  expect(parseWindowsResponse(unmanaged)).toEqual({ fingerprint: FINGERPRINT, managed: false, onPath: false })
  expect(() => parseWindowsResponse(JSON.stringify({ ok: false, code: 'ESTALE', message: 'PATH changed' }))).toThrow(expect.objectContaining({ code: 'ESTALE', message: 'PATH changed' }))
  expect(() => parseWindowsResponse(JSON.stringify({ ok: false }))).toThrow(expect.objectContaining({ code: 'EIO', message: 'Command management failed.' }))
  for (const broken of ['', 'x', '{"ok":1}', 'null', JSON.stringify({ ok: true, state: { ...state, fingerprint: 'zz' } }), JSON.stringify({ ok: true, state: { ...state, onPath: 'yes' } }),
    JSON.stringify({ ok: true, state: { ...state, target: 'relative' } }), JSON.stringify({ ok: true, state: { ...state, activeCommand: 5 } })]) {
    expect(() => parseWindowsResponse(broken)).toThrow('Invalid command-manager response.')
  }
})

it('fixes every elevated target before administrator authorization', () => {
  const plan = { destination: '/usr/local/bin/dsh', target: '/Applications/Harniverse.app/Contents/MacOS/Harniverse', script: '#!/bin/sh\n' }
  const args = elevationArguments('/Applications/Harniverse.app/Contents/MacOS/Harniverse', '/Applications/Harniverse.app/Contents/Resources/app/lib/command-manager.js', 'install', FINGERPRINT, plan)
  expect(args).toEqual(['-e', expect.stringContaining('with administrator privileges') as unknown, '/Applications/Harniverse.app/Contents/MacOS/Harniverse',
    '/Applications/Harniverse.app/Contents/Resources/app/lib/command-manager.js', 'install', FINGERPRINT, JSON.stringify(plan)])
  expect(args[1]).toContain('/usr/bin/env -i ELECTRON_RUN_AS_NODE=1 " & quoted form of (item 1 of argv) & " " & quoted form of (item 2 of argv)')
})

/** A fake login shell printing the markers around the content of `selected`. */
async function fakeShell(root: string, options: { selected?: string; fail?: boolean } = {}): Promise<string> {
  const shell = join(root, 'lookup-shell')
  await writeFile(shell, ['#!/bin/sh', ...options.fail ? ['echo "rc failed" >&2', 'exit 1'] : [],
    'test -z "${DEEPSEEK_API_KEY+x}" && test -n "${PATH+x}" || exit 2',
    'printf "\\0HARNIVERSE_COMMAND\\0"', 'cat "$(dirname "$0")/selected"', 'printf "\\0"'].join('\n'), { mode: 0o755 })
  await writeFile(join(root, 'selected'), `${options.selected ?? ''}\n`)
  external.shell = shell
  return shell
}

const posixPlan = async (platform: 'linux' | 'darwin'): Promise<Extract<DesktopCommandPlan, { platform: 'linux' | 'darwin' }>> => {
  const f = await facts({ platform })
  return { ...(commandPlan(f) as Extract<DesktopCommandPlan, { platform: 'linux' | 'darwin' }>), destination: join(f.home, 'bin', 'dsh') }
}

it.skipIf(process.platform === 'win32')('inspects, installs and removes a Linux registration and resolves the terminal command through the login shell', async () => {
  const plan = await posixPlan('linux')
  await chmod(plan.target, 0o755)
  await fakeShell(dirname(plan.target))
  const adapter = nativeCommandAdapter({ plan: () => plan, version: '1.0.0-rc.4', appImage: undefined })
  expect(await adapter.inspect()).toEqual({
    fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown, destination: plan.destination,
    managed: false, occupied: false, available: false, current: false,
  })
  const installed = await adapter.install((await adapter.inspect()).fingerprint)
  expect(installed).toMatchObject({ managed: true, available: true, current: true, target: plan.target, restored: false })
  expect(await readFile(plan.destination, 'utf8')).toBe(plan.script)
  await fakeShell(dirname(plan.target), { selected: plan.destination })
  expect(await adapter.inspect()).toMatchObject({ managed: true, activeCommand: plan.destination })
  const removed = await adapter.remove((await adapter.inspect()).fingerprint)
  expect(removed).toMatchObject({ managed: false, restored: false })
  expect(await readdir(dirname(plan.destination))).toEqual([])
})

it.skipIf(process.platform === 'win32')('reports an unknown terminal resolution when the login shell cannot be consulted', async () => {
  const plan = await posixPlan('linux')
  await chmod(plan.target, 0o755)
  const adapter = nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined })
  await fakeShell(dirname(plan.target), { fail: true })
  expect(await adapter.inspect()).toMatchObject({ selectionUnknown: true })
  external.shell = new Error('ENOENT: no passwd entry')
  expect(await adapter.inspect()).toMatchObject({ selectionUnknown: true })
  external.shell = null
  expect(await adapter.inspect()).toMatchObject({ selectionUnknown: true })
  external.shell = ''
  expect(await adapter.inspect()).toMatchObject({ selectionUnknown: true })
})

/** Replace the child-process boundary; responses are keyed by file or first argument. */
function recorder(responses: Record<string, ProcessResult> = {}) {
  const calls: { file: string; args: string[]; options: { input?: string; env?: NodeJS.ProcessEnv; timeout: number } }[] = []
  let respond = (file: string, args: readonly string[]): ProcessResult | undefined => responses[args[0] ?? file] ?? responses[file]
  const run: Run = async (file, args, options) => {
    calls.push({ file, args: [...args], options })
    const response = respond(file, args)
    if (response === undefined) throw new Error(`Unexpected child process: ${file}`)
    return response
  }
  return { calls, run, respondWith: (next: (file: string, args: readonly string[]) => ProcessResult | undefined) => { respond = next } }
}

async function darwinPlan(): Promise<Extract<DesktopCommandPlan, { platform: 'linux' | 'darwin' }>> {
  const plan = await posixPlan('darwin')
  await chmod(plan.target, 0o755)
  external.shell = null
  return plan
}

const elevated = (plan: Extract<DesktopCommandPlan, { platform: 'linux' | 'darwin' }>, result: unknown, failed = false, stderr = ''): Run => recorder({
  '/usr/bin/osascript': { stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr, failed },
}).run

it.skipIf(process.platform === 'win32')('reruns a refused macOS mutation under administrator authorization', async () => {
  const plan = await darwinPlan()
  const state = {
    fingerprint: FINGERPRINT, destination: plan.destination, occupied: false, managed: true, available: true, current: true,
    target: plan.target,
  }
  const f = recorder({ '/usr/bin/osascript': { stdout: `${JSON.stringify({ ok: true, result: { ...state, restored: false } })}\n`, stderr: '', failed: false } })
  barrier.mkdir = path => path === dirname(plan.destination) ? denied('EACCES') : undefined
  const adapter = nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined, run: f.run })
  const before = await adapter.inspect()
  expect(before).toMatchObject({ selectionUnknown: true, managed: false })
  expect(await adapter.install(before.fingerprint)).toEqual({ ...state, restored: false })
  expect(f.calls.filter(call => call.file === '/usr/bin/osascript')).toHaveLength(1)
  expect(f.calls.at(-1)!.args).toEqual(elevationArguments(process.execPath, plan.workerEntry, 'install', before.fingerprint, { destination: plan.destination, target: plan.target, script: plan.script }))
  expect(f.calls.at(-1)!.options.timeout).toBe(180_000)
  // A refusal that is not about permissions never escalates, and EPERM escalates like EACCES.
  await expect(adapter.install('f'.repeat(64))).rejects.toMatchObject({ code: 'ESTALE' })
  expect(f.calls.filter(call => call.file === '/usr/bin/osascript')).toHaveLength(1)
  barrier.mkdir = path => path === dirname(plan.destination) ? denied('EPERM') : undefined
  await expect(adapter.install(before.fingerprint)).resolves.toEqual({ ...state, restored: false })
  expect(f.calls.filter(call => call.file === '/usr/bin/osascript')).toHaveLength(2)
})

it.skipIf(process.platform === 'win32')('reports a cancelled authorization silently and an unsuccessful elevation as an I/O failure', async () => {
  const plan = await darwinPlan()
  barrier.mkdir = path => path === dirname(plan.destination) ? denied('EACCES') : undefined
  const adapter = nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined, run: elevated(plan, {}) })
  const fingerprint = (await adapter.inspect()).fingerprint
  await expect(nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined,
    run: recorder({ '/usr/bin/osascript': { stdout: '', stderr: 'execution error: User canceled. (-128)\n', failed: true } }).run }).install(fingerprint)).rejects.toMatchObject({ code: 'ECANCELED' })
  await expect(nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined,
    run: recorder({ '/usr/bin/osascript': { stdout: '', stderr: 'execution error: boom (1)', failed: true } }).run }).install(fingerprint)).rejects.toMatchObject({ code: 'EIO', message: expect.stringContaining('administrator privileges') as unknown })
  await expect(nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined,
    run: elevated(plan, { ok: false }) }).install(fingerprint)).rejects.toThrow('Invalid command observation.')
})

it.skipIf(process.platform === 'win32')('never elevates on Linux and refuses an unpackaged plan', async () => {
  const plan = await posixPlan('linux')
  await chmod(plan.target, 0o755)
  external.shell = null
  const f = recorder()
  barrier.mkdir = path => path === dirname(plan.destination) ? denied('EACCES') : undefined
  const adapter = nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined, run: f.run })
  await expect(adapter.install((await adapter.inspect()).fingerprint)).rejects.toMatchObject({ code: 'EACCES' })
  expect(f.calls).toEqual([])
  const unpackaged = nativeCommandAdapter({ plan: () => undefined, version: undefined, appImage: undefined })
  await expect(unpackaged.inspect()).rejects.toThrow('not packaged')
  await expect(unpackaged.install(FINGERPRINT)).rejects.toThrow('not packaged')
  await expect(unpackaged.remove(FINGERPRINT)).rejects.toThrow('not packaged')
})

const windowsPlan = async (): Promise<Extract<DesktopCommandPlan, { platform: 'win32' }>> => {
  const f = await facts({ platform: 'win32' })
  return commandPlan({ ...f, execPath: join(f.home, 'Harniverse.exe'), userData: f.home, environment: { LOCALAPPDATA: f.home, SystemRoot: f.home } }) as Extract<DesktopCommandPlan, { platform: 'win32' }>
}

const windowsState = (overrides: Record<string, unknown> = {}) => ({ fingerprint: FINGERPRINT, directory: 'ignored', managed: false, target: null, onPath: false, activeCommand: null, ...overrides })

it('registers the Windows launcher directory on the user PATH and removes only that registration', async () => {
  const plan = await windowsPlan()
  await mkdir(plan.directory, { recursive: true })
  await writeFile(plan.target, '')
  const state: Record<string, unknown> = { managed: true, onPath: true, target: plan.target, activeCommand: plan.destination }
  const f = recorder()
  f.respondWith(() => ({ stdout: JSON.stringify({ ok: true, state: windowsState(state) }), stderr: '', failed: false }))
  const adapter = nativeCommandAdapter({ plan: () => plan, version: '1.0.0-rc.4', appImage: undefined, run: f.run })
  const before = await adapter.inspect()
  // The PATH registration exists but the launcher file is missing: broken until repaired.
  expect(before).toMatchObject({
    destination: plan.destination, managed: true, available: false, current: true, target: plan.target,
    activeCommand: plan.destination, occupied: false,
  })
  expect(await adapter.install(before.fingerprint)).toMatchObject({ managed: true, available: true, current: true, restored: false })
  expect(await readFile(plan.destination, 'utf8')).toBe(windowsCommandScript(plan.target, plan.entry))
  expect(await readFile(plan.powerShellScript, 'utf8')).toBe(windowsCommandPathScript)
  expect(f.calls[0].args).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', plan.powerShellScript])
  expect(json(f.calls[0].options.input!)).toEqual({ operation: 'inspect', expected: '', directory: plan.directory, target: plan.target })
  expect(json(f.calls[1].options.input!)).toEqual({ operation: 'install', expected: FINGERPRINT, directory: plan.directory, target: plan.target })
  expect(f.calls[1].options.timeout).toBe(60_000)
  expect(f.calls[1].file).toBe(plan.powerShell)
  Object.assign(state, { managed: false, onPath: false, target: null, activeCommand: null })
  expect(await adapter.remove(FINGERPRINT)).toMatchObject({ managed: false, occupied: false, restored: false })
  expect(json(f.calls[3].options.input!)).toEqual({ operation: 'remove', expected: FINGERPRINT, directory: plan.directory, target: plan.target })
  await expect(stat(plan.directory)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('reports broken and foreign Windows registrations from the PATH state and the launcher file', async () => {
  const plan = await windowsPlan()
  const state: Record<string, unknown> = {}
  const f = recorder()
  f.respondWith(() => ({ stdout: JSON.stringify({ ok: true, state: windowsState(state) }), stderr: '', failed: false }))
  const adapter = nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined, run: f.run })
  expect(await adapter.inspect()).toMatchObject({ managed: false, occupied: false, available: false, current: false })
  expect(await adapter.inspect()).not.toHaveProperty('target')
  await mkdir(plan.directory, { recursive: true })
  await writeFile(plan.destination, 'foreign')
  Object.assign(state, { activeCommand: String.raw`C:\Tools\dsh.cmd` })
  expect(await adapter.inspect()).toMatchObject({ managed: false, occupied: true, activeCommand: String.raw`C:\Tools\dsh.cmd` })
  Object.assign(state, { managed: true, onPath: true, target: plan.target })
  expect(await adapter.inspect()).toMatchObject({ managed: true, occupied: false, available: false, current: true, target: plan.target })
  await writeFile(plan.target, '')
  expect(await adapter.inspect()).toMatchObject({ available: true })
  Object.assign(state, { target: join(dirname(plan.directory), 'old', 'Harniverse.exe') })
  expect(await adapter.inspect()).toMatchObject({ managed: true, available: false, current: false })
  Object.assign(state, { onPath: false, target: plan.target })
  expect(await adapter.inspect()).toMatchObject({ managed: true, available: false, current: true })
  Object.assign(state, { onPath: true, target: null })
  const unowned = await adapter.inspect()
  expect(unowned).toMatchObject({ managed: true, available: false, current: false })
  expect(unowned).not.toHaveProperty('target')
  await rm(plan.target)
  Object.assign(state, { target: plan.target })
  expect(await adapter.inspect()).toMatchObject({ available: false })
  // A destination whose metadata cannot be read surfaces that failure instead of counting as absent.
  Object.assign(state, { managed: false, target: null })
  barrier.lstat = path => path === plan.destination ? denied('EACCES') : undefined
  await expect(adapter.inspect()).rejects.toMatchObject({ code: 'EACCES' })
})

it('maps Windows script refusals and transport failures to codes', async () => {
  const plan = await windowsPlan()
  const refused = recorder({ [plan.powerShell]: { stdout: JSON.stringify({ ok: false, code: 'ESTALE', message: 'PATH changed after confirmation.' }), stderr: '', failed: true } })
  await expect(nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined, run: refused.run }).install(FINGERPRINT)).rejects.toMatchObject({ code: 'ESTALE', message: 'PATH changed after confirmation.' })
  const crashed = recorder({ [plan.powerShell]: { stdout: 'PowerShell is not available', stderr: '', failed: true } })
  await expect(nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined, run: crashed.run }).inspect()).rejects.toMatchObject({ code: 'EIO', message: expect.stringContaining('did not complete') as unknown })
  const garbage = recorder({ [plan.powerShell]: { stdout: 'no json', stderr: '', failed: false } })
  await expect(nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined, run: garbage.run }).inspect()).rejects.toThrow('Invalid command-manager response.')
})

it('tolerates a launcher directory that is gone or still used, and reports other cleanup failures', async () => {
  const plan = await windowsPlan()
  const f = recorder({ [plan.powerShell]: { stdout: JSON.stringify({ ok: true, state: windowsState() }), stderr: '', failed: false } })
  const adapter = nativeCommandAdapter({ plan: () => plan, version: undefined, appImage: undefined, run: f.run })
  // Nothing was ever written: the directory is simply absent.
  expect(await adapter.remove(FINGERPRINT)).toMatchObject({ restored: false })
  await mkdir(plan.directory, { recursive: true })
  await writeFile(join(plan.directory, 'unrelated.txt'), '')
  expect(await adapter.remove(FINGERPRINT)).toMatchObject({ restored: false })
  expect(await readdir(plan.directory)).toEqual(['unrelated.txt'])
  barrier.rmdir = path => path === plan.directory ? denied('EPERM') : undefined
  await expect(adapter.remove(FINGERPRINT)).rejects.toMatchObject({ code: 'EPERM' })
})

it('passes the dialog facts through', () => {
  const adapter = nativeCommandAdapter({ plan: () => undefined, version: '1.2.3', appImage: '/home/user/Downloads/Harniverse.AppImage' })
  expect(adapter.version).toBe('1.2.3')
  expect(adapter.appImage).toBe('/home/user/Downloads/Harniverse.AppImage')
})

it('runs real children with a deadline, stdin and optional environment', async () => {
  const node = process.execPath
  expect(await runProcess(node, ['-e', 'process.stdout.write("out"); process.stderr.write("err")'], { timeout: 20_000 })).toEqual({ stdout: 'out', stderr: 'err', failed: false })
  expect(await runProcess(node, ['-e', 'process.stdin.once("data", chunk => process.stdout.write(chunk))'], { input: 'hello', timeout: 20_000, env: { PATH: process.env.PATH } }))
    .toEqual({ stdout: 'hello', stderr: '', failed: false })
  expect(await runProcess(node, ['-e', 'process.exit(3)'], { timeout: 20_000 })).toMatchObject({ failed: true })
  expect(await runProcess(node, ['-e', 'setTimeout(() => {}, 10000)'], { timeout: 200 })).toMatchObject({ failed: true })
  expect(await runProcess(join(await temporary(), 'missing'), [], { timeout: 20_000 })).toMatchObject({ failed: true })
})

it('applies confirmed operations in-process and maps failures to codes', async () => {
  const root = await temporary()
  const target = join(root, 'Harniverse')
  await writeFile(target, '')
  await chmod(target, 0o755)
  const installation = { destination: join(root, 'bin', 'dsh'), target, script: '#!/bin/sh\n', targetAvailable: () => Promise.resolve(true) }
  const plan = JSON.stringify({ destination: installation.destination, target, script: installation.script })
  const lines: string[] = []
  const out = (text: string) => { lines.push(text) }
  const last = (): Record<string, unknown> => json(lines.at(-1) ?? '')
  const observe = async (): Promise<string> => (await inspectFileCommand(installation)).fingerprint
  await runCommandWorker(['inspect'], 'darwin', out)
  expect(last()).toMatchObject({ ok: false, code: 'EINVAL' })
  await runCommandWorker(['install', 'zz', plan], 'darwin', out)
  expect(last()).toMatchObject({ ok: false, code: 'EINVAL' })
  await runCommandWorker(['install', FINGERPRINT], 'darwin', out)
  expect(last()).toMatchObject({ ok: false, code: 'EINVAL' })
  await runCommandWorker(['remove', FINGERPRINT, plan], 'darwin', out)
  expect(last()).toMatchObject({ ok: false, code: 'ESTALE' })
  await runCommandWorker(['remove', await observe(), plan], 'darwin', out)
  expect(last()).toMatchObject({ ok: true, result: { managed: false, restored: false } })
  await runCommandWorker(['install', await observe(), plan], 'darwin', out)
  expect(last()).toMatchObject({ ok: true, result: { managed: true, restored: false } })
  await runCommandWorker(['remove', await observe(), plan], 'darwin', out)
  expect(last()).toMatchObject({ ok: true, result: { managed: false, restored: false } })
  barrier.mkdir = path => path === join(root, 'bin') ? denied('EPERM') : undefined
  await runCommandWorker(['install', await observe(), plan], 'darwin', out)
  expect(last()).toMatchObject({ ok: false, code: 'EPERM', message: 'EPERM' })
  barrier.mkdir = path => path === join(root, 'bin') ? new Error('no code') : undefined
  await runCommandWorker(['install', await observe(), plan], 'darwin', out)
  expect(last()).toMatchObject({ ok: false, code: 'EIO', message: 'no code' })
  barrier.mkdir = path => path === join(root, 'bin') ? 'boom' : undefined
  await runCommandWorker(['install', await observe(), plan], 'darwin', out)
  expect(last()).toMatchObject({ ok: false, code: 'EIO', message: 'Command management failed.' })
})

it('validates serialized plans field by field', async () => {
  const target = join(await temporary(), 'Harniverse')
  const valid = { destination: join(target, '..', 'bin', 'dsh'), target, script: '#!/bin/sh\n' }
  expect(parseCommandPlan(JSON.stringify(valid))).toEqual(valid)
  for (const broken of [undefined, '', 'null', '[]', '{}', JSON.stringify({ ...valid, destination: 5 }), JSON.stringify({ ...valid, destination: 'relative' }),
    JSON.stringify({ ...valid, target: 5 }), JSON.stringify({ ...valid, target: 'relative' }), JSON.stringify({ ...valid, script: 5 }), JSON.stringify({ ...valid, script: '' })]) {
    expect(() => parseCommandPlan(broken)).toThrow('Invalid command plan.')
  }
})

it('builds the production manager from Electron and the process environment', async () => {
  const show = vi.fn(async (_options: Electron.MessageBoxOptions) => ({ response: 0 }))
  electron.app.isPackaged = false
  const unpackaged = createDesktopCommandManager({ messages: () => en, show, isInstalling: () => false, isQuitting: () => false })
  await unpackaged.show()
  expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: en.cliCommandInstallApp }))
  expect(desktopCommandFacts('/x/command-manager.js')).toMatchObject({ platform: process.platform, packaged: false, appPath: '/app', userData: '/data', workerEntry: '/x/command-manager.js' })
})

// macOS would inspect the fixed /usr/local/bin location of the real machine, and Windows would run a real registry script.
it.skipIf(process.platform !== 'linux')('shows the bundled dsh version of a packaged Linux installation', async () => {
  const show = vi.fn(async (_options: Electron.MessageBoxOptions) => ({ response: 0 }))
  const root = await temporary()
  electron.app.isPackaged = true
  electron.app.getAppPath = () => root
  await mkdir(join(root, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  await writeFile(join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), '{"version":"9.9.9"}\n')
  vi.stubEnv('APPIMAGE', '/home/user/Downloads/Harniverse.AppImage')
  vi.stubEnv('HOME', root)
  try {
    const packaged = createDesktopCommandManager({
      messages: () => en, show: show.mockResolvedValueOnce({ response: 1 }), isInstalling: () => false, isQuitting: () => false,
    })
    await packaged.show()
    const detail = show.mock.calls.at(-1)![0].detail
    expect(detail).toContain(en.cliCommandVersion.replace('{version}', '9.9.9'))
    expect(detail).toContain('AppImage: ')
    expect(show.mock.calls.at(-1)![0].buttons).toEqual([en.cliCommandInstall, en.cancel])
  } finally { vi.unstubAllEnvs(); electron.app.isPackaged = false; electron.app.getAppPath = () => '/app' }
})

// Windows reaches its registration only through the PowerShell script named by the environment; an unusable
// script location is reported as a failed registration instead of touching the real registry.
it.skipIf(process.platform !== 'win32')('reports a Windows registration whose PowerShell cannot run', async () => {
  const show = vi.fn(async (_options: Electron.MessageBoxOptions) => ({ response: 0 }))
  const root = await temporary()
  electron.app.isPackaged = true
  electron.app.getAppPath = () => root
  electron.app.getPath = () => root
  await mkdir(join(root, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  await writeFile(join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), '{"version":"9.9.9"}\n')
  vi.stubEnv('LOCALAPPDATA', join(root, 'local'))
  vi.stubEnv('SystemRoot', join(root, 'system'))
  try {
    await createDesktopCommandManager({
      messages: () => en, show: show.mockResolvedValueOnce({ response: 0 }), isInstalling: () => false, isQuitting: () => false,
    }).show()
    expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'error', message: en.cliCommandFailed, detail: 'The Windows command registration did not complete.',
    }))
    expect(await readFile(join(root, 'command-path.ps1'), 'utf8')).toBe(windowsCommandPathScript)
  } finally {
    vi.unstubAllEnvs()
    electron.app.isPackaged = false
    electron.app.getAppPath = () => '/app'
    electron.app.getPath = () => '/data'
  }
})

it('runs the worker entry under plain Node and reports every refusal as JSON with a successful exit', async () => {
  const root = await temporary()
  const run = (args: string[]) => new Promise<{ stdout: string; code: number }>((resolve) => {
    execFile(process.execPath, [join(import.meta.dirname, '..', 'src', 'command-manager-entry.ts'), ...args], {}, (error, stdout) => {
      resolve({ stdout, code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1 })
    })
  })
  // The running installation the launcher points at: an executable file.
  await writeFile(join(root, 'Harniverse'), '#!/bin/sh\n', { mode: 0o755 })
  const installation = { destination: join(root, 'bin', 'dsh'), target: join(root, 'Harniverse'), script: '#!/bin/sh\n', targetAvailable: async () => true }
  const plan = JSON.stringify({ destination: installation.destination, target: installation.target, script: installation.script })
  // The fingerprint the main process confirmed for this installation.
  const confirmed = (await inspectFileCommand(installation)).fingerprint
  const install = await run(['install', confirmed, plan])
  expect(install.code).toBe(0)
  // Windows never registers through the worker, the POSIX superuser is refused, a regular user installs.
  const installed: Record<string, unknown> = { ok: true, result: {
    fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown, destination: installation.destination, occupied: false,
    managed: true, available: true, current: true, target: installation.target, restored: false,
  } }
  expect(json(install.stdout)).toEqual(windows || superuser ? { ok: false, code: refusal('installed'), message: expect.any(String) as unknown } : installed)
  const missing = await run(['install', 'f'.repeat(64), plan])
  expect(missing.code).toBe(0)
  expect(json(missing.stdout)).toMatchObject({ ok: false, code: refusal('ESTALE') })
  // A malformed command line is refused before the platform, the superuser check or the plan is considered.
  for (const args of [[], ['inspect'], ['install', 'zz', plan]] as const) {
    expect(json((await run([...args])).stdout)).toMatchObject({ ok: false, code: 'EINVAL' })
  }
  // A valid command line reaches the platform, the superuser check and the plan in that order.
  for (const args of [['install', FINGERPRINT, '{}'], ['install', FINGERPRINT, 'not json']] as const) {
    expect(json((await run([...args])).stdout)).toMatchObject({ ok: false, code: refusal('EINVAL') })
  }
})

it('refuses the worker on unsupported platforms and for malformed plans', async () => {
  const lines: string[] = []
  const out = (text: string) => { lines.push(text) }
  await runCommandWorker(['install', FINGERPRINT, '{}'], 'win32', out)
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: false, code: 'EUNSUPPORTED' })
  // The platform argument alone does not refuse: this host's uid decides, then the plan.
  await runCommandWorker(['remove', FINGERPRINT, '{}'], 'linux', out)
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: false, code: superuser ? 'EPERM' : 'EINVAL' })
  expect(lines).toHaveLength(2)
})

// Windows has no process.getuid; the superuser refusal is a POSIX property of the worker.
it.skipIf(windows)('refuses the Linux superuser before touching the plan', async () => {
  const lines: string[] = []
  const out = (text: string) => { lines.push(text) }
  const getuid = vi.spyOn(process, 'getuid').mockReturnValue(0)
  try {
    await runCommandWorker(['install', FINGERPRINT, '{}'], 'linux', out)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: false, code: 'EPERM' })
    await runCommandWorker(['install', FINGERPRINT, '{}'], 'darwin', out)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: false, code: 'EINVAL' })
  } finally { getuid.mockRestore() }
  expect(lines).toHaveLength(2)
})
