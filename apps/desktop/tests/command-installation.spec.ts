/** Reversible command ownership on the filesystem; no elevation, real home or system path is touched. */

import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { executableFile, installFileCommand, inspectFileCommand, removeFileCommand, type FileCommandInstallation } from '../src/command-installation.ts'
import { commandStatus } from '../src/command-management.ts'

// Fault injection for the rollback paths: each hook sees the real operation and may fail or race it.
const barrier = vi.hoisted(() => ({
  receiptRead: false, receiptStat: false,
  rename: undefined as ((to: string) => Promise<void>) | undefined,
  refuseRename: undefined as ((from: string, to: string) => Error | undefined) | undefined,
  link: undefined as ((destination: string) => Error | undefined) | undefined,
  unlink: undefined as ((path: string) => Error | undefined) | undefined,
  write: undefined as ((path: string) => Error | undefined) | undefined,
}))
const denied = (code: string): Error => Object.assign(new Error(code), { code })
const pathText = (value: Parameters<typeof import('node:fs').lstat>[0]): string =>
  typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : value.href
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  function fail(error: Error | undefined): void { if (error !== undefined) throw error }
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (barrier.receiptStat && args[0].toString().endsWith('.harniverse-command.json')) throw denied('EACCES')
      return actual.lstat(...args)
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (barrier.receiptRead && pathText(args[0]).endsWith('.harniverse-command.json')) throw denied('EIO')
      return actual.readFile(...args)
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const error = barrier.write?.(pathText(args[0]))
      if (error !== undefined) throw error
      return actual.writeFile(...args)
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      fail(barrier.refuseRename?.(pathText(args[0]), pathText(args[1])))
      await actual.rename(...args)
      await barrier.rename?.(pathText(args[1]))
    },
    link: async (...args: Parameters<typeof actual.link>) => {
      fail(barrier.link?.(pathText(args[1])))
      return actual.link(...args)
    },
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      fail(barrier.unlink?.(args[0].toString()))
      return actual.unlink(...args)
    },
  }
})

const roots: string[] = []
const json = (text: string): Record<string, unknown> => JSON.parse(text) as Record<string, unknown>
const posix = process.platform !== 'win32'
const RECEIPT = '.harniverse-command.json'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'harniverse-command-'))
  roots.push(root)
  const bin = join(root, 'bin')
  const destination = join(bin, 'dsh')
  const receipt = join(bin, RECEIPT)
  const location = async (name: string): Promise<string> => {
    const target = join(root, name, 'Harniverse')
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, '#!/bin/sh\n')
    await chmod(target, 0o755)
    return target
  }
  const installation = (target: string, overrides: Partial<FileCommandInstallation> = {}): FileCommandInstallation => ({
    destination, target, script: `#!/bin/sh\n# ${target}\n`, targetAvailable: path => executableFile(path), ...overrides,
  })
  const foreign = async (content: string): Promise<void> => {
    await mkdir(bin, { recursive: true })
    await writeFile(destination, content)
    await chmod(destination, 0o755)
  }
  const backupName = async (): Promise<string> => {
    const [name] = (await readdir(bin)).filter(item => item.startsWith('.harniverse-command-backup-'))
    return name
  }
  const inspect = (target: string) => inspectFileCommand(installation(target))
  const install = (target: string) => inspect(target).then(state => installFileCommand(installation(target), state.fingerprint))
  const remove = (target: string) => inspect(target).then(state => removeFileCommand(installation(target), state.fingerprint))
  return { root, bin, destination, receipt, location, installation, foreign, backupName, inspect, install, remove }
}

afterEach(async () => {
  barrier.receiptRead = false
  barrier.receiptStat = false
  barrier.rename = barrier.refuseRename = barrier.link = barrier.unlink = barrier.write = undefined
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it.skipIf(!posix)('reports a free destination as not installed and installs an executable launcher it owns', async () => {
  const f = await fixture()
  const target = await f.location('a')
  const before = await f.inspect(target)
  expect(before).toEqual({
    fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown, destination: f.destination,
    occupied: false, managed: false, available: false, current: false,
  })
  expect(commandStatus(before)).toBe('not-installed')
  const installed = await installFileCommand(f.installation(target), before.fingerprint)
  expect(installed).toMatchObject({
    destination: before.destination, occupied: false, managed: true, available: true, current: true, target, restored: false,
  })
  expect(commandStatus(installed)).toBe('installed')
  expect(await readFile(f.destination, 'utf8')).toBe(f.installation(target).script)
  expect((await stat(f.destination)).mode & 0o777).toBe(0o755)
  expect(json(await readFile(f.receipt, 'utf8'))).toEqual({ schemaVersion: 1, target, installedFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown })
})

it.skipIf(!posix)('binds the decision to the inspected facts and refuses an unavailable installation', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await expect(installFileCommand(f.installation(target), '0'.repeat(64))).rejects.toMatchObject({ code: 'ESTALE' })
  await expect(removeFileCommand(f.installation(target), '0'.repeat(64))).rejects.toMatchObject({ code: 'ESTALE' })
  expect(await readdir(f.root)).not.toContain('bin')
  await rm(target)
  await expect(installFileCommand(f.installation(target), (await f.inspect(target)).fingerprint)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readdir(f.root)).not.toContain('bin')
})

it.skipIf(!posix)('keeps a foreign command and restores it byte for byte on removal', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await f.foreign('#!/bin/sh\necho other dsh\n')
  const before = await f.inspect(target)
  expect(before).toMatchObject({ occupied: true, managed: false })
  const installed = await installFileCommand(f.installation(target), before.fingerprint)
  expect(installed.preservedBackup).toBeUndefined()
  expect(await readFile(join(f.bin, await f.backupName()), 'utf8')).toBe('#!/bin/sh\necho other dsh\n')
  const removed = await removeFileCommand(f.installation(target), installed.fingerprint)
  expect(removed).toMatchObject({ restored: true, managed: false, occupied: true })
  expect(await readFile(f.destination, 'utf8')).toBe('#!/bin/sh\necho other dsh\n')
  expect(await readdir(f.bin)).toEqual(['dsh'])
})

it.skipIf(!posix)('reports a missing installation as broken and repairs toward the current one', async () => {
  const f = await fixture()
  const old = await f.location('old')
  const installed = await f.install(old)
  await rm(old)
  const current = await f.location('current')
  const other = await f.inspect(current)
  expect(other).toMatchObject({ managed: true, available: false, current: false, target: old })
  expect(commandStatus(other)).toBe('broken')
  const repaired = await installFileCommand(f.installation(current), other.fingerprint)
  expect(repaired).toMatchObject({ managed: true, available: true, current: true, target: current, restored: false })
  expect(commandStatus(repaired)).toBe('installed')
  // Repairing an owned launcher leaves no stale backup behind.
  expect((await readdir(f.bin)).sort()).toEqual([RECEIPT, 'dsh'])
  expect(installed.fingerprint).not.toBe(repaired.fingerprint)
})

it.skipIf(!posix)('reports another installation while the launcher still runs the previous location', async () => {
  const f = await fixture()
  const first = await f.location('first')
  await f.install(first)
  const second = await f.location('second')
  const state = await f.inspect(second)
  expect(state).toMatchObject({ managed: true, available: true, current: false, target: first })
  expect(commandStatus(state)).toBe('other-installation')
  const removed = await removeFileCommand(f.installation(second), state.fingerprint)
  expect(removed).toEqual({
    fingerprint: expect.any(String) as unknown, destination: f.destination,
    occupied: false, managed: false, available: false, current: false, restored: false,
  })
  expect(await readdir(f.bin)).toEqual([])
})

it.skipIf(!posix)('refuses to move the installation that itself occupies the command path', async () => {
  const f = await fixture()
  await mkdir(f.bin, { recursive: true })
  await writeFile(f.destination, '#!/bin/sh\n')
  await expect(inspectFileCommand(f.installation(f.destination))).rejects.toMatchObject({ code: 'EIMAGECONFLICT', message: f.destination })
  // An installation path that cannot be resolved at all surfaces that failure.
  const other = await f.location('other')
  await expect(inspectFileCommand(f.installation(join(other, 'child')))).rejects.toMatchObject({ code: 'ENOTDIR' })
  // A missing installation location is reported through the observation instead of a comparison failure.
  await expect(inspectFileCommand(f.installation(join(f.root, 'gone')))).resolves.toMatchObject({ occupied: true, managed: false })
  // A destination below a file surfaces the file system failure.
  await expect(inspectFileCommand({ ...f.installation(other), destination: join(other, 'child', 'dsh') })).rejects.toMatchObject({ code: 'ENOTDIR' })
})

it.skipIf(!posix)('refuses a destination that is not a file or symbolic link', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await mkdir(f.destination, { recursive: true })
  await expect(f.install(target)).rejects.toMatchObject({ code: 'EUNSUPPORTED' })
})

it.skipIf(!posix)('restores the previous command when the ownership record cannot be written', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await f.foreign('#!/bin/sh\necho previous\n')
  // A directory at the receipt path makes the receipt write fail after the launcher is linked.
  const before = await f.inspect(target)
  const racing = f.installation(target, { targetAvailable: async (path) => {
    await mkdir(f.receipt, { recursive: true })
    return executableFile(path)
  } })
  await expect(installFileCommand(racing, before.fingerprint)).rejects.toThrow()
  expect(await readFile(f.destination, 'utf8')).toBe('#!/bin/sh\necho previous\n')
  expect((await readdir(f.bin)).sort()).toEqual([RECEIPT, 'dsh'])
  // When the previous command cannot be moved back either, the failure names where it is preserved.
  await rm(f.receipt, { recursive: true })
  barrier.refuseRename = (from, to) => to === f.destination ? denied('EPERM') : undefined
  await expect(installFileCommand(racing, before.fingerprint)).rejects.toThrow(AggregateError)
  expect(await readFile(join(f.bin, await f.backupName()), 'utf8')).toBe('#!/bin/sh\necho previous\n')
  await expect(readFile(f.destination, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(!posix)('drops the linked launcher when the launcher cannot be written or linked', async () => {
  const f = await fixture()
  const target = await f.location('a')
  barrier.write = path => path.includes('.harniverse-command-new-') ? denied('ENOSPC') : undefined
  await expect(f.install(target)).rejects.toMatchObject({ code: 'ENOSPC' })
  barrier.write = undefined
  barrier.link = path => path === f.destination ? denied('EPERM') : undefined
  await expect(f.install(target)).rejects.toMatchObject({ code: 'EPERM' })
  expect(await readdir(f.bin)).toEqual([])
})

it.skipIf(!posix)('declines a command that changed after confirmation and leaves it in place', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await f.foreign('#!/bin/sh\necho before\n')
  const before = await f.inspect(target)
  const racing = f.installation(target, { targetAvailable: async (path) => {
    await f.foreign('#!/bin/sh\necho after\n')
    return executableFile(path)
  } })
  await expect(installFileCommand(racing, before.fingerprint)).rejects.toMatchObject({ code: 'ESTALE' })
  expect(await readFile(f.destination, 'utf8')).toBe('#!/bin/sh\necho after\n')
  expect((await readdir(f.bin)).sort()).toEqual(['dsh'])
  // When the changed command cannot be moved back either, the failure names where it is preserved.
  barrier.refuseRename = (from, to) => to === f.destination ? denied('EPERM') : undefined
  const failure: unknown = await installFileCommand(racing, (await f.inspect(target)).fingerprint).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).errors[0]).toMatchObject({ code: 'EPERM' })
  expect(await readFile(join(f.bin, await f.backupName()), 'utf8')).toBe('#!/bin/sh\necho after\n')
})

it.skipIf(!posix)('refuses removal when the recorded backup changed', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await f.foreign('#!/bin/sh\necho original\n')
  const installed = await f.install(target)
  const backup = join(f.bin, await f.backupName())
  await writeFile(backup, '#!/bin/sh\necho tampered\n')
  await expect(removeFileCommand(f.installation(target), installed.fingerprint)).rejects.toMatchObject({ code: 'EOWNERSHIP' })
  expect(await readFile(f.destination, 'utf8')).toBe(f.installation(target).script)
})

it.skipIf(!posix)('keeps an externally replaced command and reports the preserved older backup', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await f.foreign('#!/bin/sh\necho original\n')
  await f.install(target)
  const backup = join(f.bin, await f.backupName())
  await f.foreign('#!/bin/sh\necho replacement\n')
  const replaced = await f.inspect(target)
  expect(replaced).toMatchObject({ managed: false, occupied: true })
  const removed = await removeFileCommand(f.installation(target), replaced.fingerprint)
  expect(removed).toMatchObject({ restored: false, managed: false, preservedBackup: backup })
  expect(await readFile(f.destination, 'utf8')).toBe('#!/bin/sh\necho replacement\n')
  expect((await readdir(f.bin)).sort()).toEqual([await f.backupName(), 'dsh'].sort())
})

it.skipIf(!posix)('drops a record whose launcher and backup are both gone', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await f.foreign('#!/bin/sh\necho original\n')
  await f.install(target)
  await rm(f.destination)
  await rm(join(f.bin, await f.backupName()))
  const orphan = await f.inspect(target)
  expect(orphan).toMatchObject({ managed: false, occupied: false })
  expect(await removeFileCommand(f.installation(target), orphan.fingerprint)).toEqual({
    fingerprint: expect.any(String) as unknown, destination: f.destination,
    occupied: false, managed: false, available: false, current: false, restored: false,
  })
  expect(await readdir(f.bin)).toEqual([])
})

it.skipIf(!posix)('removes only the ownership record when nothing is managed', async () => {
  const f = await fixture()
  const target = await f.location('a')
  const state = await f.inspect(target)
  expect(await removeFileCommand(f.installation(target), state.fingerprint)).toEqual({ ...state, restored: false })
  expect(await readdir(f.root)).not.toContain('bin')
})

it.skipIf(!posix)('refuses to restore a backup that changes after the removal decision and puts the launcher back', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await f.foreign('#!/bin/sh\necho original\n')
  await f.install(target)
  const backup = join(f.bin, await f.backupName())
  barrier.rename = async (to) => {
    // The launcher is withdrawn first; the backup changes right after that.
    if (to.includes('.harniverse-command-backup-') && !(await readdir(f.bin)).includes('dsh')) await writeFile(backup, 'tampered\n')
  }
  await expect(removeFileCommand(f.installation(target), (await f.inspect(target)).fingerprint)).rejects.toMatchObject({ code: 'EOWNERSHIP' })
  expect(await readFile(f.destination, 'utf8')).toBe(f.installation(target).script)
  expect(await readFile(backup, 'utf8')).toBe('tampered\n')
})

/** Install over a foreign command so removal has a recorded backup to restore. */
type Installed = Awaited<ReturnType<typeof installFileCommand>>
async function installedOverForeign(): Promise<Awaited<ReturnType<typeof fixture>> & { installed: Installed; backup: string }> {
  const f = await fixture()
  const target = await f.location('a')
  await f.foreign('#!/bin/sh\necho original\n')
  const installed = await f.install(target)
  return { ...f, installed, backup: join(f.bin, await f.backupName()) }
}

it.skipIf(!posix)('puts the withdrawn launcher back when the backup cannot be moved into place', async () => {
  const f = await installedOverForeign()
  const launcher = f.installation(f.installed.target!).script
  let refusals = 1
  barrier.refuseRename = (from, to) => to === f.destination && refusals-- > 0 ? denied('EPERM') : undefined
  await expect(removeFileCommand(f.installation(f.installed.target!), f.installed.fingerprint)).rejects.toMatchObject({ code: 'EPERM' })
  expect(await readFile(f.destination, 'utf8')).toBe(launcher)
  expect(await readFile(f.backup, 'utf8')).toBe('#!/bin/sh\necho original\n')
  expect((await readdir(f.bin)).sort()).toEqual([RECEIPT, (await f.backupName()), 'dsh'].sort())
})

it.skipIf(!posix)('names the preserved launcher when neither the restore nor putting the claim back works', async () => {
  const f = await installedOverForeign()
  barrier.refuseRename = (from, to) => to === f.destination || to === f.backup ? denied('EPERM') : undefined
  const failure: unknown = await removeFileCommand(
    f.installation(f.installed.target ?? ''), f.installed.fingerprint).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).errors[0]).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).message).toContain('preserved at ' + f.bin)
  // Both the claimed backup and the withdrawn launcher stay under backup names, none at the recorded place.
  const preserved = await Promise.all((await readdir(f.bin)).filter(name => name.startsWith('.harniverse-command-backup-')).map(name => readFile(join(f.bin, name), 'utf8')))
  expect(preserved.sort()).toEqual(['#!/bin/sh\necho original\n', f.installation(f.installed.target!).script].sort())
  await expect(stat(f.backup)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(!posix)('names the raced destination when a changed backup cannot even be moved back', async () => {
  const f = await installedOverForeign()
  const target = f.installed.target!
  let raced = false
  barrier.rename = async (to) => {
    if (to === f.destination && !raced) {
      raced = true
      await writeFile(to, '#!/bin/sh\necho raced\n')
    }
  }
  // Only the move back out of the raced destination is refused.
  barrier.refuseRename = from => from === f.destination && raced ? denied('EPERM') : undefined
  const failure: unknown = await removeFileCommand(f.installation(target), f.installed.fingerprint).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).errors[0]).toBeInstanceOf(AggregateError)
  expect(((failure as AggregateError).errors[0] as AggregateError).message).toContain('preserved at ' + f.destination)
  // The raced bytes stay at the destination under the backup's identity and the withdrawn launcher is discarded.
  expect(await readFile(f.destination, 'utf8')).toBe('#!/bin/sh\necho raced\n')
  expect((await readdir(f.bin)).sort()).toEqual([RECEIPT, 'dsh'])
})

it.skipIf(!posix)('discards the withdrawn launcher when the restored backup is in place but the record cannot be dropped', async () => {
  const f = await installedOverForeign()
  barrier.unlink = path => path === f.receipt ? denied('EPERM') : undefined
  await expect(removeFileCommand(f.installation(f.installed.target!), f.installed.fingerprint)).rejects.toMatchObject({ code: 'EPERM' })
  expect(await readFile(f.destination, 'utf8')).toBe('#!/bin/sh\necho original\n')
  expect((await readdir(f.bin)).sort()).toEqual([RECEIPT, 'dsh'])
})

it.skipIf(!posix)('treats a corrupted ownership record as a foreign registration', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await mkdir(f.bin, { recursive: true })
  const valid = { schemaVersion: 1, target, installedFingerprint: 'a'.repeat(64) }
  const records = [
    '{"schemaVersion":2}\n', 'null\n', 'not json', 'x'.repeat(8193),
    JSON.stringify({ ...valid, target: 5 }), JSON.stringify({ ...valid, target: 'relative' }), JSON.stringify({ ...valid, installedFingerprint: 'zz' }),
    JSON.stringify({ ...valid, backup: 5 }),
    JSON.stringify({ ...valid, backup: { name: '../escape', fingerprint: 'a'.repeat(64) } }),
    JSON.stringify({ ...valid, backup: { name: '.harniverse-command-backup-x', fingerprint: 'zz' } }),
  ]
  for (const record of records) {
    await writeFile(f.receipt, record)
    await expect(f.inspect(target)).rejects.toMatchObject({ code: 'EOWNERSHIP' })
  }
  await rm(f.receipt)
  await mkdir(f.receipt)
  await expect(f.inspect(target)).rejects.toMatchObject({ code: 'EOWNERSHIP' })
  await rm(f.receipt, { recursive: true })
  await writeFile(f.receipt, JSON.stringify(valid) + '\n')
  barrier.receiptRead = true
  await expect(f.inspect(target)).rejects.toMatchObject({ code: 'EIO' })
  barrier.receiptRead = false
  barrier.receiptStat = true
  await expect(f.inspect(target)).rejects.toMatchObject({ code: 'EACCES' })
})

it.skipIf(!posix)('preserves the older backup when an external replacement is replaced in turn', async () => {
  const f = await fixture()
  const target = await f.location('a')
  await f.foreign('#!/bin/sh\necho first\n')
  await f.install(target)
  const first = join(f.bin, await f.backupName())
  await f.foreign('#!/bin/sh\necho second\n')
  const replaced = await installFileCommand(f.installation(target), (await f.inspect(target)).fingerprint)
  expect(replaced.preservedBackup).toBe(first)
  expect(await readFile(first, 'utf8')).toBe('#!/bin/sh\necho first\n')
  // A repair of a managed launcher never reports a preserved backup.
  const repaired = await installFileCommand(f.installation(target), (await f.inspect(target)).fingerprint)
  expect(repaired.preservedBackup).toBeUndefined()
  const second = (await readdir(f.bin)).find(name => name.startsWith('.harniverse-command-backup-') && name !== basename(first))!
  await rm(join(f.bin, second))
  await f.foreign('#!/bin/sh\necho third\n')
  const again = await installFileCommand(f.installation(target), (await f.inspect(target)).fingerprint)
  expect(again.preservedBackup).toBeUndefined()
})

it.skipIf(!posix)('refuses a backup that changes while it is restored', async () => {
  const f = await installedOverForeign()
  const target = f.installed.target!
  let raced = false
  barrier.rename = async (to) => {
    // The backup lands on the destination and changes right after that, once.
    if (to === f.destination && !raced) {
      raced = true
      await writeFile(to, '#!/bin/sh\necho raced\n')
    }
  }
  await expect(removeFileCommand(f.installation(target), f.installed.fingerprint)).rejects.toMatchObject({ code: 'EOWNERSHIP' })
  // The raced bytes move back to the recorded backup place and the withdrawn launcher returns.
  expect(await readFile(f.destination, 'utf8')).toBe(f.installation(target).script)
  expect(await readFile(f.backup, 'utf8')).toBe('#!/bin/sh\necho raced\n')
  expect((await readdir(f.bin)).sort()).toEqual([RECEIPT, basename(f.backup), 'dsh'].sort())
})

it.skipIf(!posix)('follows a symbolic link at the destination without treating it as an owned launcher', async () => {
  const f = await fixture()
  const target = await f.location('a')
  const other = join(f.root, 'other-dsh')
  await writeFile(other, '#!/bin/sh\n')
  await mkdir(f.bin, { recursive: true })
  await symlink(other, f.destination)
  const state = await f.inspect(target)
  expect(state).toMatchObject({ managed: false, occupied: true })
  const installed = await installFileCommand(f.installation(target), state.fingerprint)
  expect(commandStatus(installed)).toBe('installed')
  const removed = await removeFileCommand(f.installation(target), installed.fingerprint)
  expect(removed.restored).toBe(true)
  expect(await readFile(f.destination, 'utf8')).toBe('#!/bin/sh\n')
})

it('probes executability per platform and propagates unrelated failures', async () => {
  const f = await fixture()
  const target = await f.location('a')
  expect(await executableFile(target, 'linux')).toBe(true)
  expect(await executableFile(f.destination, 'linux')).toBe(false)
  expect(await executableFile(target, 'win32')).toBe(true)
  expect(await executableFile(join(target, 'child'), 'linux')).toBe(false)
  expect(await executableFile(f.bin, 'linux')).toBe(false)
})
