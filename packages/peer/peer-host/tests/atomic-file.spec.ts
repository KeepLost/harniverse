/** Atomic home-file replacement: unique staging, Windows rename retry, and failure naming. */

import { mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFileAtomic, writeFailureName } from '../src/atomic-file.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename) }
})

const directories: string[] = []
afterEach(async () => {
  vi.mocked(rename).mockClear()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function home(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'peer-atomic-'))
  directories.push(path)
  return path
}

function refusal(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code })
}

describe('writeFileAtomic', () => {
  it('replaces the target and leaves no staging file behind', async () => {
    const root = await home()
    const target = join(root, 'peers.json')

    await writeFileAtomic(target, 'first\n')
    await writeFileAtomic(target, 'second\n')

    expect(await readFile(target, 'utf8')).toBe('second\n')
    expect(await readdir(root)).toEqual(['peers.json'])
  })

  it('retries a rename another handle momentarily refuses, for EPERM and for EBUSY', async () => {
    const root = await home()
    const target = join(root, 'peers.json')
    vi.mocked(rename)
      .mockRejectedValueOnce(refusal('EPERM'))
      .mockRejectedValueOnce(refusal('EBUSY'))

    await writeFileAtomic(target, 'kept\n')

    expect(await readFile(target, 'utf8')).toBe('kept\n')
    expect(rename).toHaveBeenCalledTimes(3)
  })

  it('reports a rename that stays refused after the last attempt', async () => {
    const root = await home()
    vi.mocked(rename).mockRejectedValue(refusal('EPERM'))

    await expect(writeFileAtomic(join(root, 'peers.json'), 'x\n')).rejects.toThrow('EPERM')

    expect(rename).toHaveBeenCalledTimes(5)
  })

  it('does not retry a rejection that carries no errno code', async () => {
    const root = await home()
    const target = join(root, 'peers.json')
    vi.mocked(rename)
      .mockRejectedValueOnce('EPERM')
      .mockRejectedValueOnce(null)
      .mockRejectedValueOnce(Object.assign(new Error('numeric'), { code: 42 }))

    await expect(writeFileAtomic(target, 'x\n')).rejects.toBe('EPERM')
    await expect(writeFileAtomic(target, 'x\n')).rejects.toBe(null)
    await expect(writeFileAtomic(target, 'x\n')).rejects.toThrow('numeric')

    expect(rename).toHaveBeenCalledTimes(3)
  })

  it('does not retry a failure that is not a held target', async () => {
    const root = await home()
    vi.mocked(rename).mockRejectedValueOnce(new Error('ENOENT'))

    await expect(writeFileAtomic(join(root, 'peers.json'), 'x\n')).rejects.toThrow('ENOENT')

    expect(rename).toHaveBeenCalledTimes(1)
  })
})

describe('writeFailureName', () => {
  it('names the error class and its errno code, or the class alone', () => {
    expect(writeFailureName(refusal('EPERM'))).toBe('Error EPERM')
    expect(writeFailureName(new TypeError('boom'))).toBe('TypeError')
    expect(writeFailureName(Object.assign(new Error('numeric'), { code: 42 }))).toBe('Error')
    expect(writeFailureName('not an error')).toBe('write failed')
  })
})
