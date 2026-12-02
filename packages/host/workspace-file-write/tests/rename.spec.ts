/**
 * Service-level rename specs for the workspace file-editing Remote: rename
 * and move through `ctx.fs.moveFile` under `createIfAbsent`, the
 * intermediate-directory walk, the `exists` / same-entry refusals, the
 * containment fences, and the scripted-fs refusal arms, over the real local
 * fs backend, a scripted seam, and a controlled workspace-registry stub.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import WorkspaceFileWriteService from '../src/index.ts'
import type { WorkspaceFileSavedEvent } from '../src/index.ts'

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

  it('reproduces the source bytes, byte order mark included', async () => {
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# 标题\r\n', 'utf8')])
    await writeFile(at('bom.md'), withBom)
    const { service, ws, signal } = await harness()
    await service.rename(ws, 'bom.md', 'moved/bom.md', signal())
    expect(readFileSync(at('moved/bom.md'))).toEqual(withBom)
  })

  it.skipIf(process.platform === 'win32')('keeps the file mode of the source', async () => {
    await writeFile(at('mode.txt'), 'x')
    const { chmod } = await import('node:fs/promises')
    await chmod(at('mode.txt'), 0o640)
    const { service, ws, signal } = await harness()
    await service.rename(ws, 'mode.txt', 'mode2.txt', signal())
    expect(statSync(at('mode2.txt')).mode & 0o777).toBe(0o640)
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

  it.each([
    ['the identical path', 'a.md', 'a.md'],
    ['a dot-normalized spelling of the source', 'src/a.md', 'src/../src/a.md'],
  ])('refuses %s with path-invalid', async (_name, source, destination) => {
    await mkdir(at('src'))
    await writeFile(at(source), 'x')
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, source, destination, signal())).rejects.toMatchObject({ code: 'path-invalid' })
  })

  it.each([
    ['a missing source', 'missing.md', 'not-found'],
    ['a directory source', 'dir', 'not-regular'],
    ['a symbolic-link source', 'linked.md', 'symlink'],
  ])('refuses %s', async (_name, source, code) => {
    await mkdir(at('dir'))
    await writeFile(at('real.md'), 'x')
    await symlink(at('real.md'), at('linked.md'))
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, source, 'dest.md', signal())).rejects.toMatchObject({ code })
  })

  it.each([
    ['.git destination', 'a.md', '.git/config', 'git-dir'],
    ['escaping destination', 'a.md', '../outside.md', 'path-invalid'],
    ['absolute destination', 'a.md', '/tmp/elsewhere.md', 'path-invalid'],
    ['empty destination', 'a.md', '', 'path-invalid'],
    ['workspace root destination', 'a.md', '.', 'path-invalid'],
    ['.git source', '.git/config', 'b.md', 'git-dir'],
  ])('refuses a %s', async (_name, source, destination, code) => {
    await writeFile(at('a.md'), 'x')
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

  it('refuses an undecodable source with not-text and leaves it in place', async () => {
    await writeFile(at('binary.bin'), Buffer.from([0x00, 0xff, 0xfe, 0x00, 0x13, 0x37, 0x00, 0x42]))
    const { service, ws, signal } = await harness()
    await expect(service.rename(ws, 'binary.bin', 'moved.bin', signal())).rejects.toMatchObject({ code: 'not-text' })
    expect(existsSync(at('binary.bin'))).toBe(true)
    expect(existsSync(at('moved.bin'))).toBe(false)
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

/** Scripted fs for the refusal arms: a regular-file stat and a controllable move. */
function scriptedFs(move: () => Promise<unknown>) {
  return {
    async resolve(path: string): Promise<FsTarget> {
      return { targetKey: path as never, displayPath: path }
    },
    async stat(): Promise<FsInfo | undefined> {
      return { version: 'v1' as never, type: 'file' }
    },
    moveFile: move,
  }
}

async function scriptedHarness(move: () => Promise<unknown>) {
  await writeFile(at('a.md'), 'x')
  ctx = new Context()
  ctx.provide('fs', scriptedFs(move) as never)
  ctx.provide('workspaceRegistry', {
    get: (id: string) => (id === 'ws-0' ? { id: 'ws-0', path: realpathSync.native(root as string) } : undefined),
  })
  await ctx.plugin(WorkspaceFileWriteService)
  return { service: ctx.workspaceFileWrite, ws: WorkspaceId('ws-0'), signal: () => new AbortController().signal }
}

describe('workspace-file-write rename refusal mapping', () => {
  it.each([
    ['a destination that became the source', 'FS_SAME_TARGET', 'path-invalid'],
    ['an undecodable source reported by the backend', 'FS_NOT_TEXT', 'not-text'],
    ['a destination created by a racing writer', 'FS_NOT_OBSERVED', 'exists'],
    ['a destination that became a non-file', 'FS_NOT_REGULAR_FILE', 'exists'],
    ['a source removed by a racing writer', 'FS_STALE_VERSION', 'changed'],
    ['a backend I/O failure', 'FS_IO_ERROR', 'io'],
  ])('maps %s', async (_name, code, expected) => {
    const { service, ws, signal } = await scriptedHarness(async () => { throw new FsError('scripted', code as FsError['code']) })
    await expect(service.rename(ws, 'a.md', 'b.md', signal())).rejects.toMatchObject({ code: expected })
  })

  it('maps a non-fs defect onto io', async () => {
    const { service, ws, signal } = await scriptedHarness(async () => { throw new TypeError('backend defect') })
    await expect(service.rename(ws, 'a.md', 'b.md', signal())).rejects.toMatchObject({ code: 'io', message: 'workspace file "a.md" cannot be renamed to "b.md": backend defect' })
  })

  it('renders a non-Error rejection through String', async () => {
    const { service, ws, signal } = await scriptedHarness(async () => { throw 'backend refused' })
    await expect(service.rename(ws, 'a.md', 'b.md', signal())).rejects.toMatchObject({
      code: 'io', message: 'workspace file "a.md" cannot be renamed to "b.md": backend refused',
    })
  })

  it('reports a published destination whose source stayed behind as io', async () => {
    const { service, ws, signal } = await scriptedHarness(async () => ({
      sourceBefore: 'x',
      destination: { operation: 'create', version: 'v2', before: null, after: 'x' },
      sourceDeleted: false,
      sourceFailure: { code: 'FS_PERMISSION_DENIED', message: 'permission denied' },
    }))
    await expect(service.rename(ws, 'a.md', 'b.md', signal())).rejects.toMatchObject({
      code: 'io',
      message: 'workspace file "b.md" was published but "a.md" could not be removed: permission denied',
    })
  })
})
