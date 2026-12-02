/**
 * Rename refusal arms over a scripted `rename`: every errno the move maps
 * onto the typed vocabulary, a non-Error rejection, a source that vanishes
 * between its canonical resolution and its inspection, and the two hop
 * failures of a case-only rename (a restored source, and a restore that
 * fails too). Everything else about the move runs over the real local fs.
 */
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { link, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import WorkspaceFileWriteService from '../src/index.ts'

const scripted = vi.hoisted(() => ({
  failures: [] as (Error | string | null)[],
  inspections: [] as unknown[],
  // Makes the second hop replace the destination entry, the way a
  // case-insensitive volume renames an entry onto its own former spelling.
  caseInsensitiveVolume: false,
}))

// `null` in the failure queue lets one rename pass through untouched.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const failure = scripted.failures.shift()
      if (failure !== undefined && failure !== null) throw failure
      if (scripted.caseInsensitiveVolume && from.includes('.dsh-rename-')) await actual.unlink(to)
      await actual.rename(from, to)
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const failure = scripted.inspections.shift()
      if (failure !== undefined) throw failure
      return actual.lstat(...args)
    },
  }
})

let root: string | undefined
let ctx: Context | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-workspace-file-rename-faults-'))
  scripted.failures = []
  scripted.inspections = []
  scripted.caseInsensitiveVolume = false
})

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

const at = (path: string): string => join(root ?? '.', path)

/** A Node failure carrying an errno code, the shape `rename` rejects with. */
function errno(code: string, message = `scripted ${code}`): Error {
  return Object.assign(new Error(message), { code })
}

/** Boot the service over the real local backend plus a controlled registry stub. */
async function harness() {
  ctx = new Context()
  await ctx.plugin(LocalFileSystem, { cwd: root as string })
  ctx.provide('workspaceRegistry', {
    get: (id: string) => (id === 'ws-0' ? { id: 'ws-0', path: realpathSync.native(root as string) } : undefined),
  })
  await ctx.plugin(WorkspaceFileWriteService)
  return { service: ctx.workspaceFileWrite, ws: WorkspaceId('ws-0'), signal: () => new AbortController().signal }
}

/** Two names of one inode under spellings that differ only in case: a case-only rename's destination on a case-insensitive volume. */
async function caseOnlyPair() {
  await writeFile(at('a.md'), 'same inode\n')
  await link(at('a.md'), at('A.md'))
}

describe('workspace-file-write rename refusal mapping', () => {
  it.each([
    ['a source that vanished', 'ENOENT', 'not-found', 'workspace entry "a.md" was not found'],
    ['a destination occupied by a racing writer', 'EEXIST', 'exists', 'workspace entry "b.md" already exists'],
    ['a destination directory that is not empty', 'ENOTEMPTY', 'exists', 'workspace entry "b.md" already exists'],
    ['a file over a destination directory', 'ENOTDIR', 'exists', 'workspace entry "b.md" already exists'],
    ['a directory over a destination file', 'EISDIR', 'exists', 'workspace entry "b.md" already exists'],
    ['an invalid move', 'EINVAL', 'path-invalid', 'workspace path "b.md" cannot hold the entry being renamed'],
    ['a destination path that became a symbolic link', 'ELOOP', 'symlink', 'workspace path "b.md" contains a symbolic link'],
    [
      'a move across filesystems', 'EXDEV', 'io',
      'workspace entry "a.md" cannot be renamed to "b.md": the two are on different filesystems',
    ],
    ['a permission failure', 'EACCES', 'io', 'workspace entry "a.md" cannot be renamed to "b.md": scripted EACCES'],
  ])('maps %s', async (_name, code, expected, message) => {
    await writeFile(at('a.md'), 'x')
    const { service, ws, signal } = await harness()
    scripted.failures.push(errno(code))
    await expect(service.rename(ws, 'a.md', 'b.md', signal())).rejects.toMatchObject({ code: expected, message })
    expect(readFileSync(at('a.md'), 'utf8')).toBe('x')
  })

  it('maps a non-Error rejection through String', async () => {
    await writeFile(at('a.md'), 'x')
    const { service, ws, signal } = await harness()
    scripted.failures.push('backend refused')
    await expect(service.rename(ws, 'a.md', 'b.md', signal())).rejects.toMatchObject({
      code: 'io', message: 'workspace entry "a.md" cannot be renamed to "b.md": backend refused',
    })
  })

  it('reports a source that vanishes between its canonical resolution and its inspection as not-found', async () => {
    await writeFile(at('a.md'), 'x')
    const { service, ws, signal } = await harness()
    scripted.inspections.push(errno('ENOENT'))
    await expect(service.rename(ws, 'a.md', 'b.md', signal())).rejects.toMatchObject({
      code: 'not-found', message: 'workspace entry "a.md" was not found',
    })
  })
})

describe('workspace-file-write case-only rename hops', () => {
  it('completes a case-only rename through the hop on a case-insensitive volume', async () => {
    await caseOnlyPair()
    const { service, ws, signal } = await harness()
    scripted.caseInsensitiveVolume = true
    await expect(service.rename(ws, 'a.md', 'A.md', signal())).resolves.toEqual({ renamed: true })
    expect(readdirSync(root as string)).toEqual(['A.md'])
    expect(readFileSync(at('A.md'), 'utf8')).toBe('same inode\n')
  })

  it('returns the entry to its source name when the second hop fails', async () => {
    await caseOnlyPair()
    const { service, ws, signal } = await harness()
    // The first hop passes; the second fails.
    scripted.failures.push(null, errno('EIO', 'second hop'))
    await expect(service.rename(ws, 'a.md', 'A.md', signal())).rejects.toMatchObject({
      code: 'io', message: 'workspace entry "a.md" cannot be renamed to "A.md": second hop',
    })
    expect(readdirSync(root as string).sort()).toEqual(['A.md', 'a.md'])
    expect(readFileSync(at('a.md'), 'utf8')).toBe('same inode\n')
  })

  it('names the stranded hop entry when restoring the source name fails too', async () => {
    await caseOnlyPair()
    const { service, ws, signal } = await harness()
    scripted.failures.push(null, errno('EIO', 'second hop'), errno('EIO', 'restore'))
    const refusal = await service.rename(ws, 'a.md', 'A.md', signal()).then(
      () => { throw new Error('the stranded hop rename resolved') },
      (error: unknown) => error as { code: string; message: string },
    )
    expect(refusal).toMatchObject({ code: 'io' })
    expect(refusal.message).toContain('.a.md.dsh-rename-')
    expect(refusal.message).toContain('second hop')
    expect(refusal.message).toContain('restore')
    const entries = readdirSync(root as string).sort()
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatch(/^\.a\.md\.dsh-rename-[0-9a-f]{12}$/u)
    expect(entries[1]).toBe('A.md')
    expect(readFileSync(at('A.md'), 'utf8')).toBe('same inode\n')
  })
})
