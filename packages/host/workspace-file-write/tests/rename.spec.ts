/**
 * Service-level rename specs for the workspace file-editing Remote: rename
 * and move of a file or a directory through one byte-level rename, the
 * intermediate-directory walk, the `exists` / same-entry / into-itself
 * refusals, and the containment fences, over the real local fs and a
 * controlled workspace-registry stub.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import WorkspaceFileWriteService from '../src/index.ts'
import type { WorkspaceFileSavedEvent } from '../src/index.ts'

const execFileAsync = promisify(execFile)
const posix = process.platform !== 'win32'
/** Whether the temp volume tells `probe` from `PROBE`; macOS and Windows volumes do not. */
const caseSensitiveVolume = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'dsh-case-probe-'))
  try {
    writeFileSync(join(probe, 'probe'), '')
    return !existsSync(join(probe, 'PROBE'))
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
})()
/**
 * Two names of one inode that differ only in case: what a case-only
 * rename's destination resolves to. On a case-sensitive volume a second
 * hard link stands in for the second spelling.
 */
async function caseOnlyPair() {
  await writeFile(at('a.md'), 'same inode\n')
  if (caseSensitiveVolume) await link(at('a.md'), at('A.md'))
}
const binary = Buffer.from([0x00, 0xff, 0xfe, 0x00, 0x13, 0x37, 0x00, 0x42])
let root: string | undefined
let ctx: Context | undefined
let savedEvents: WorkspaceFileSavedEvent[]

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-workspace-file-rename-'))
  savedEvents = []
})

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

const at = (path: string): string => join(root ?? '.', path)

/** Boot the service over the real local backend plus a controlled registry stub. */
async function harness() {
  ctx = new Context()
  await ctx.plugin(LocalFileSystem, { cwd: root as string })
  const canonical = realpathSync.native(root as string)
  ctx.provide('workspaceRegistry', {
    get: (id: string) => (id === 'ws-0' ? { id: 'ws-0', path: canonical } : undefined),
  })
  await ctx.plugin(WorkspaceFileWriteService)
  ctx.on('workspace-file/saved', (event) => { savedEvents.push(event) })
  return { service: ctx.workspaceFileWrite, ws: WorkspaceId('ws-0'), signal: () => new AbortController().signal }
}

/** A directory with a nested text file and a binary one, as a move's subtree. */
async function subtree() {
  await mkdir(at('notes/guide'), { recursive: true })
  await writeFile(at('notes/guide/part.md'), '# Part\n')
  await writeFile(at('notes/pixel.png'), binary)
}

describe('workspace-file-write rename', () => {
  it('renames a file inside its directory and the source is gone', async () => {
    await writeFile(at('old.md'), '# Notes\n')
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'old.md', 'new.md', signal())).resolves.toEqual({ renamed: true })
    expect(existsSync(at('old.md'))).toBe(false)
    expect(readFileSync(at('new.md'), 'utf8')).toBe('# Notes\n')
    // The renamed file opens through the editing Remote like any edited file.
    const opened = await service.open(ws, 'new.md', signal())
    expect(opened.content).toBe('# Notes\n')
  })

  it('moves a file under absent intermediate directories, creating them one segment at a time', async () => {
    await writeFile(at('notes.md'), 'body\n')
    const { service, ws, signal } = await harness()
    await service.rename(ws, 'notes.md', 'src/deep/notes.md', signal())
    expect(statSync(at('src')).isDirectory()).toBe(true)
    expect(statSync(at('src/deep')).isDirectory()).toBe(true)
    expect(existsSync(at('notes.md'))).toBe(false)
    expect(readFileSync(at('src/deep/notes.md'), 'utf8')).toBe('body\n')
  })

  it('carries the bytes over untouched, byte order mark included', async () => {
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# 标题\r\n', 'utf8')])
    await writeFile(at('bom.md'), withBom)
    const { service, ws, signal } = await harness()
    await service.rename(ws, 'bom.md', 'moved/bom.md', signal())
    expect(readFileSync(at('moved/bom.md'))).toEqual(withBom)
  })

  it.skipIf(!posix)('keeps the file mode of the source', async () => {
    await writeFile(at('mode.txt'), 'x')
    await chmod(at('mode.txt'), 0o640)
    const { service, ws, signal } = await harness()
    await service.rename(ws, 'mode.txt', 'mode2.txt', signal())
    expect(statSync(at('mode2.txt')).mode & 0o777).toBe(0o640)
  })

  it('renames a binary file like any other entry, bytes untouched', async () => {
    await writeFile(at('binary.bin'), binary)
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'binary.bin', 'assets/binary.bin', signal())).resolves.toEqual({ renamed: true })
    expect(existsSync(at('binary.bin'))).toBe(false)
    expect(readFileSync(at('assets/binary.bin'))).toEqual(binary)
  })

  it.skipIf(!posix)('moves the entry itself, not a copy: a hard link keeps naming the moved inode', async () => {
    await writeFile(at('origin.bin'), binary)
    await link(at('origin.bin'), at('twin.bin'))
    const inode = statSync(at('origin.bin')).ino
    const { service, ws, signal } = await harness()
    await service.rename(ws, 'origin.bin', 'moved.bin', signal())
    expect(statSync(at('moved.bin')).ino).toBe(inode)
    expect(readFileSync(at('twin.bin'))).toEqual(binary)
  })

  it('renames a directory with its whole subtree', async () => {
    await subtree()
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'notes', 'manual', signal())).resolves.toEqual({ renamed: true })
    expect(existsSync(at('notes'))).toBe(false)
    expect(statSync(at('manual')).isDirectory()).toBe(true)
    expect(readFileSync(at('manual/guide/part.md'), 'utf8')).toBe('# Part\n')
    expect(readFileSync(at('manual/pixel.png'))).toEqual(binary)
  })

  it('moves a directory under absent intermediate directories with its subtree', async () => {
    await subtree()
    const { service, ws, signal } = await harness()
    await service.rename(ws, 'notes', 'content/v2/notes', signal())
    expect(statSync(at('content/v2')).isDirectory()).toBe(true)
    expect(readFileSync(at('content/v2/notes/guide/part.md'), 'utf8')).toBe('# Part\n')
    expect(existsSync(at('notes'))).toBe(false)
  })

  it('moves a directory out of its parent chain under a new name', async () => {
    await subtree()
    const { service, ws, signal } = await harness()
    await service.rename(ws, 'notes/guide', 'guide', signal())
    expect(statSync(at('guide')).isDirectory()).toBe(true)
    expect(readFileSync(at('notes/pixel.png'))).toEqual(binary)
    expect(existsSync(at('notes/guide'))).toBe(false)
  })

  it.each([
    ['existing file', async () => { await writeFile(at('taken.md'), 'keep\n') }, 'taken.md'],
    ['existing directory', async () => { await mkdir(at('dir')) }, 'dir'],
    ['symlink at the final path', async () => {
      await writeFile(at('real.txt'), 'keep\n')
      await symlink(at('real.txt'), at('linked.txt'))
    }, 'linked.txt'],
  ])('refuses an existing destination (%s) with exists and never overwrites', async (_name, arrange, path) => {
    await arrange()
    await writeFile(at('source.md'), 'move me\n')
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'source.md', path, signal())).rejects.toMatchObject({ code: 'exists' })
    expect(readFileSync(at('source.md'), 'utf8')).toBe('move me\n')
    if (path === 'taken.md') expect(readFileSync(at('taken.md'), 'utf8')).toBe('keep\n')
    if (path === 'linked.txt') expect(readFileSync(at('real.txt'), 'utf8')).toBe('keep\n')
  })

  it('refuses an existing destination for a directory source and leaves the subtree in place', async () => {
    await subtree()
    await mkdir(at('taken'))
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'notes', 'taken', signal())).rejects.toMatchObject({ code: 'exists' })
    expect(readFileSync(at('notes/guide/part.md'), 'utf8')).toBe('# Part\n')
    expect(readdirSync(at('taken'))).toEqual([])
  })

  it.each([
    ['the identical path', 'a.md', 'a.md'],
    ['a dot-normalized spelling of the source', 'src/a.md', 'src/../src/a.md'],
  ])('refuses %s with path-invalid', async (_name, source, destination) => {
    await mkdir(at('src'))
    await writeFile(at(source), 'x')
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, source, destination, signal())).rejects.toMatchObject({ code: 'path-invalid' })
  })

  it('refuses a directory destination that names the directory itself with path-invalid', async () => {
    await subtree()
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'notes', './notes', signal())).rejects.toMatchObject({ code: 'path-invalid' })
    expect(existsSync(at('notes/guide/part.md'))).toBe(true)
  })

  it.each([
    ['a direct child', 'notes/inner'],
    ['a deeper descendant', 'notes/guide/deeper/leaf'],
    ['a dot-segment spelling of a child', 'notes/guide/../inner'],
  ])('refuses moving a directory into %s with path-invalid and creates nothing inside it', async (_name, destination) => {
    await subtree()
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'notes', destination, signal())).rejects.toMatchObject({ code: 'path-invalid' })
    expect(readdirSync(at('notes')).sort()).toEqual(['guide', 'pixel.png'])
    expect(readdirSync(at('notes/guide'))).toEqual(['part.md'])
  })

  it('moves a directory under a sibling whose name shares its prefix', async () => {
    await subtree()
    const { service, ws, signal } = await harness()
    await service.rename(ws, 'notes', 'notes-v2', signal())
    expect(readFileSync(at('notes-v2/guide/part.md'), 'utf8')).toBe('# Part\n')
    expect(existsSync(at('notes'))).toBe(false)
  })

  it.each([
    ['a missing source', 'missing.md', 'not-found'],
    ['a symbolic-link source', 'linked.md', 'symlink'],
  ])('refuses %s', async (_name, source, code) => {
    await mkdir(at('dir'))
    await writeFile(at('real.md'), 'x')
    await symlink(at('real.md'), at('linked.md'))
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, source, 'dest.md', signal())).rejects.toMatchObject({ code })
  })

  it.skipIf(!posix)('refuses a special file source with not-regular', async () => {
    await execFileAsync('mkfifo', [at('pipe')])
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'pipe', 'moved-pipe', signal())).rejects.toMatchObject({ code: 'not-regular' })
    expect(existsSync(at('pipe'))).toBe(true)
  })

  it.each([
    ['.git destination', 'a.md', '.git/config', 'git-dir'],
    ['escaping destination', 'a.md', '../outside.md', 'path-invalid'],
    ['absolute destination', 'a.md', '/tmp/elsewhere.md', 'path-invalid'],
    ['empty destination', 'a.md', '', 'path-invalid'],
    ['workspace root destination', 'a.md', '.', 'path-invalid'],
    ['.git source', '.git/config', 'b.md', 'git-dir'],
    ['.git inside a directory destination', 'notes', '.git/notes', 'git-dir'],
  ])('refuses a %s', async (_name, source, destination, code) => {
    await writeFile(at('a.md'), 'x')
    await mkdir(at('.git'))
    await writeFile(at('.git/config'), '[core]')
    await mkdir(at('notes'))
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, source, destination, signal())).rejects.toMatchObject({ code })
  })

  it('refuses a destination below a symlinked intermediate directory with symlink', async () => {
    await mkdir(at('real-dir'))
    await symlink(at('real-dir'), at('linked-dir'))
    await writeFile(at('a.md'), 'x')
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'a.md', 'linked-dir/b.md', signal())).rejects.toMatchObject({ code: 'symlink' })
  })

  it('refuses a destination below a non-directory intermediate segment with path-invalid', async () => {
    await writeFile(at('blocker'), 'x')
    await writeFile(at('a.md'), 'x')
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'a.md', 'blocker/b.md', signal())).rejects.toMatchObject({ code: 'path-invalid' })
  })

  it.skipIf(!caseSensitiveVolume)('refuses a destination that is another hard link of the source with exists', async () => {
    await writeFile(at('a.md'), 'same inode\n')
    await link(at('a.md'), at('b.md'))
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'a.md', 'b.md', signal())).rejects.toMatchObject({ code: 'exists' })
    expect(readFileSync(at('a.md'), 'utf8')).toBe('same inode\n')
    expect(readFileSync(at('b.md'), 'utf8')).toBe('same inode\n')
  })

  it('renames an entry to a case-only spelling of its own name, leaving no hop behind', async () => {
    await caseOnlyPair()
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'a.md', 'A.md', signal())).resolves.toEqual({ renamed: true })
    expect(readdirSync(root as string)).toEqual(['A.md'])
    expect(readFileSync(at('A.md'), 'utf8')).toBe('same inode\n')
  })

  it('refuses an unknown workspace', async () => {
    await writeFile(at('a.md'), 'x')
    const { service, signal } = await harness()
    await expect(service.rename(WorkspaceId('ws-none'), 'a.md', 'b.md', signal())).rejects.toMatchObject({ code: 'workspace-unknown' })
  })

  it('stops before the move once the request is aborted', async () => {
    await writeFile(at('a.md'), 'x')
    const { service, ws } = await harness()
    const controller = new AbortController()
    controller.abort()
    await expect(service.rename(ws, 'a.md', 'b.md', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(existsSync(at('a.md'))).toBe(true)
  })

  it('emits no saved event for a rename', async () => {
    await writeFile(at('a.md'), 'x')
    const { service, ws, signal } = await harness()
    await service.rename(ws, 'a.md', 'b.md', signal())
    expect(savedEvents).toHaveLength(0)
  })
})
