/**
 * The file provider: controlled collections, pinned exports, free space, destination occupancy, and the staging every
 * destination copy goes through.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as promises from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handlesOn } from './harness.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { derivedId, NetworkError } from '@deepseek-ai/dsh-network-governance'
import { digestFile, statfsBytes, TransferFiles, type Occupant } from '../src/fs.ts'
import { parseManifest } from '../src/wire.ts'
import type { TransferId, TransferObject } from '../src/types.ts'

// A host with one filesystem refuses no link; the cross-filesystem fallback answers one that does.
vi.mock('node:fs/promises', { spy: true })

/** A name every filesystem refuses for its length: Linux past a component's 255 bytes, Windows past its 32,767-character path. */
const TOO_LONG = process.platform === 'win32' ? 40_000 : 300

const ID = '11111111-2222-4333-8444-555555555555' as TransferId
const OTHER = '99999999-8888-4777-8666-555555555555' as TransferId
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('base64url')

const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (roots.length) await rm(roots.pop() as string, { recursive: true, force: true })
})

async function temporary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'network-transfer-files-'))
  roots.push(root)
  return root
}

/** A file provider over one collection and one staging root, both under one temporary directory. */
async function fixture(free?: (path: string) => Promise<bigint | undefined>): Promise<{
  root: string
  collection: string
  staging: string
  files: TransferFiles
}> {
  const root = await temporary()
  const collection = join(root, 'collection')
  const staging = join(root, 'staging')
  await mkdir(collection)
  await mkdir(staging)
  return { root, collection, staging, files: new TransferFiles(new Map([['exports', collection]]), staging, 4096, free) }
}

function objectOf(bytes: Buffer): TransferObject {
  const sha256 = sha(bytes)
  return { objectId: brandString<TransferObject['objectId']>(derivedId('harniverse-network-transfer-object', sha256)), size: bytes.length, sha256 }
}

interface Refusal {
  readonly reason: string
  readonly detail: string
}

async function refusal(body: () => Promise<unknown>): Promise<Refusal> {
  try {
    await body()
  } catch (error) {
    if (error instanceof NetworkError) return { reason: error.reason, detail: error.detail }
    throw error
  }
  throw new Error('expected a refusal')
}

describe('controlled collections', () => {
  it('resolve an export inside its collection and refuse a missing file, an escaping link, and a non-file', async () => {
    const { collection, files } = await fixture()
    await mkdir(join(collection, 'dir'))
    await writeFile(join(collection, 'dir', 'a.bin'), 'abc')
    await symlink(join(collection, 'dir', 'a.bin'), join(collection, 'inside'))
    const hostname = join(await temporary(), 'hostname')
    await writeFile(hostname, 'host')
    await symlink(hostname, join(collection, 'outside'))
    // An export resolves to the canonical path the filesystem reports, whatever the temporary directory is aliased as.
    const canonical = await realpath(collection)
    expect(await files.exportPath({ collection: 'exports', path: 'dir/a.bin' })).toBe(join(canonical, 'dir', 'a.bin'))
    expect(await files.exportPath({ collection: 'exports', path: 'inside' })).toBe(join(canonical, 'dir', 'a.bin'))
    expect(files.collectionRoot('exports')).toBe(collection)
    expect(await refusal(() => files.exportPath({ collection: 'elsewhere', path: 'a' }))).toEqual({ reason: 'NOT_FOUND', detail: 'collection elsewhere is not configured here' })
    expect(await refusal(() => files.exportPath({ collection: 'exports', path: 'missing' }))).toMatchObject({ reason: 'NOT_FOUND' })
    expect(await refusal(() => files.exportPath({ collection: 'exports', path: 'outside' }))).toMatchObject({ reason: 'DENIED' })
    expect(await refusal(() => files.exportPath({ collection: 'exports', path: 'dir' }))).toMatchObject({ reason: 'INVALID_COMMAND' })
    expect(await refusal(() => files.exportPath({ collection: 'exports', path: 'file/under' }))).toMatchObject({ reason: 'NOT_FOUND' })
    await expect(files.exportPath({ collection: 'exports', path: `${'x'.repeat(TOO_LONG)}.bin` })).rejects.toMatchObject({ code: 'ENAMETOOLONG' })
  })

  it('answer a missing collection root as a file that is not there', async () => {
    const root = await temporary()
    const files = new TransferFiles(new Map([['gone', join(root, 'nope')]]), join(root, 'staging'), 4096)
    expect(await refusal(() => files.exportPath({ collection: 'gone', path: 'a' }))).toMatchObject({ reason: 'NOT_FOUND' })
  })
})

describe('pinned exports', () => {
  it('pin a file at its version, digest it by streaming, and read its chunks from the pinned handle', async () => {
    const { collection, files } = await fixture()
    const bytes = Buffer.alloc(10_000, 7)
    await writeFile(join(collection, 'a.bin'), bytes)
    const path = await files.exportPath({ collection: 'exports', path: 'a.bin' })
    const pin = await files.pin(path, 5)
    expect(pin.object).toEqual(objectOf(bytes))
    expect(pin.pinnedAt).toBe(5)
    expect(await files.unchanged(pin)).toBe(true)
    const chunk = Buffer.alloc(4096)
    expect(await files.readChunk(pin, 4096, chunk)).toBe(sha(bytes.subarray(4096, 8192)))
    expect(chunk).toEqual(bytes.subarray(4096, 8192))
    const last = Buffer.alloc(1808)
    expect(await files.readChunk(pin, 8192, last)).toBe(sha(bytes.subarray(8192)))
    await writeFile(join(collection, 'a.bin'), Buffer.alloc(10_000, 8))
    expect(await files.unchanged(pin)).toBe(false)
    await pin.handle.close()
  })

  it('pin an empty object, refuse a file that changes while it is digested, and refuse a chunk past a shortened file', async () => {
    const { collection, files } = await fixture()
    await writeFile(join(collection, 'empty.bin'), '')
    const empty = await files.pin(await files.exportPath({ collection: 'exports', path: 'empty.bin' }), 1)
    expect(empty.object.size).toBe(0)
    await empty.handle.close()
    await writeFile(join(collection, 'moving.bin'), 'abc')
    const path = await files.exportPath({ collection: 'exports', path: 'moving.bin' })
    const prototype = Object.getPrototypeOf(await open(path, 'r')) as promises.FileHandle
    const real: promises.FileHandle['stat'] = Reflect.get(prototype, 'stat')
    let calls = 0
    vi.spyOn(prototype, 'stat').mockImplementation(async function (this: promises.FileHandle, ...args) {
      const stats = await real.apply(this, args)
      calls += 1
      const shifted = Number(stats.ctimeMs) + 1
      return calls === 2 ? Object.assign({}, stats, { ctimeMs: shifted }) : stats
    })
    expect(await refusal(() => files.pin(path, 1))).toEqual({ reason: 'SOURCE_CHANGED', detail: 'the export changed while it was pinned' })
    vi.restoreAllMocks()
    const pin = await files.pin(path, 1)
    await truncate(path, 1)
    const chunk = Buffer.alloc(3)
    expect(await refusal(() => files.readChunk(pin, 0, chunk))).toMatchObject({ reason: 'SOURCE_CHANGED' })
    await pin.handle.close()
  })

  it('digest one file by streaming and refuse a directory or a link at the path', async () => {
    const root = await temporary()
    await writeFile(join(root, 'a.bin'), 'hello')
    await symlink(join(root, 'a.bin'), join(root, 'link'))
    expect(await digestFile(join(root, 'a.bin'))).toBe(sha(Buffer.from('hello')))
    // Windows knows no O_NOFOLLOW: there the link is followed, and its target digests.
    if (process.platform !== 'win32') await expect(digestFile(join(root, 'link'))).rejects.toMatchObject({ code: 'ELOOP' })
    // Windows opens a directory and reads nothing from it, where POSIX refuses the read.
    if (process.platform === 'win32') expect(await digestFile(root)).toBe(sha(Buffer.alloc(0)))
    else await expect(digestFile(root)).rejects.toMatchObject({ code: 'EISDIR' })
  })
})

describe('free space and occupancy', () => {
  it('refuse a reservation the collection or the staging area cannot hold, and ask nothing of an unknown free space', async () => {
    const free = new Map([[join(await temporary(), 'a'), 100n]])
    const { collection, staging, files } = await fixture(async path => free.get(path))
    await files.requireSpace([collection, staging], 10)
    free.set(collection, 10n)
    await files.requireSpace([collection], 10)
    expect(await refusal(() => files.requireSpace([collection], 11))).toMatchObject({ reason: 'NO_SPACE' })
    const unknown = new TransferFiles(new Map(), staging, 4096, async () => undefined)
    await unknown.requireSpace([collection], Number.MAX_SAFE_INTEGER)
  })

  it('probe the real free space of a directory as a bigint', async () => {
    const free = await statfsBytes(await temporary())
    expect(typeof free).toBe('bigint')
  })

  it('tell a free name, the same object, and another object apart by the bytes standing there, whatever sidecar stands beside them', async () => {
    const { collection, files } = await fixture()
    const bytes = Buffer.from('the object')
    const object = objectOf(bytes)
    const other = { ...object, sha256: sha(Buffer.from('another')) }
    const occupant = async (name: string, wanted: TransferObject = object): Promise<Occupant> =>
      await files.occupant(join(collection, name), wanted)
    expect(await occupant('free')).toBe('none')
    expect(await occupant('free/under')).toBe('none')
    await mkdir(join(collection, 'dir'))
    expect(await occupant('dir')).toBe('different')
    await writeFile(join(collection, 'plain'), bytes)
    await writeFile(join(collection, 'rival'), 'rival')
    await symlink(join(collection, 'plain'), join(collection, 'link'))
    expect(await occupant('plain')).toBe('same')
    expect(await occupant('plain', other)).toBe('different')
    expect(await occupant('rival')).toBe('different')
    expect(await occupant('link')).toBe('different')
    await files.markCommitted(join(collection, 'rival'), ID)
    expect(await occupant('rival')).toBe('different')
    await expect(files.occupant(`${collection}/${'x'.repeat(TOO_LONG)}`, object)).rejects.toMatchObject({ code: 'ENAMETOOLONG' })
  })

  it('read the sidecar of a commit, and nothing from an absent, foreign, or malformed one', async () => {
    const { collection, files } = await fixture()
    const target = join(collection, 'a.bin')
    await writeFile(target, 'a')
    expect(await files.sidecar(target)).toBeUndefined()
    await writeFile(`${target}.dsh-transfer.json`, '{ "transferId": "not-a-uuid" }\n')
    expect(await files.sidecar(target)).toBeUndefined()
    await writeFile(`${target}.dsh-transfer.json`, '{ broken')
    expect(await files.sidecar(target)).toBeUndefined()
    await writeFile(`${target}.dsh-transfer.json`, '[1]')
    expect(await files.sidecar(target)).toBeUndefined()
    await writeFile(`${target}.dsh-transfer.json`, '{ "transferId": "' + ID + '", "extra": 1 }')
    expect(await files.sidecar(target)).toBeUndefined()
    await writeFile(`${target}.dsh-transfer.json`, '{ "transferId": 7 }')
    expect(await files.sidecar(target)).toBeUndefined()
    await files.markCommitted(target, ID)
    expect(await files.sidecar(target)).toBe(ID)
    expect(await readFile(`${target}.dsh-transfer.json`, 'utf8')).toBe(`{"transferId":"${ID}"}\n`)
    await files.unmarkCommitted(target)
    expect(await files.sidecar(target)).toBeUndefined()
    await files.unmarkCommitted(target)
    await mkdir(`${target}.dsh-transfer.json`)
    await expect(files.sidecar(target)).rejects.toMatchObject({ code: 'EISDIR' })
  })
})

describe('publication', () => {
  it('place a staged file at a free name as a hard link, and refuse a name that stands', async () => {
    const { root, collection, files } = await fixture()
    const data = join(root, 'staged')
    await writeFile(data, 'staged')
    await files.place(data, join(collection, 'a.bin'))
    expect(await readFile(join(collection, 'a.bin'), 'utf8')).toBe('staged')
    expect((await stat(join(collection, 'a.bin'))).ino).toBe((await stat(data)).ino)
    await writeFile(join(collection, 'taken'), 'taken')
    await expect(files.place(data, join(collection, 'taken'))).rejects.toMatchObject({ code: 'EEXIST' })
  })

  it('copy a staged file across filesystems and still refuse a name that stands', async () => {
    const { collection, files } = await fixture()
    // A host with a single filesystem, Windows above all, answers the link as one does across two.
    const across = await crossDevice()
    const staging = across ? await mkdtemp('/dev/shm/network-transfer-') : await mkdtemp(join(tmpdir(), 'network-transfer-staged-'))
    roots.push(staging)
    const data = join(staging, 'staged')
    await writeFile(data, 'staged across filesystems')
    if (!across) vi.spyOn(promises, 'link').mockRejectedValueOnce(Object.assign(new Error('cross-device link'), { code: 'EXDEV' }))
    await files.place(data, join(collection, 'b.bin'))
    expect(await readFile(join(collection, 'b.bin'), 'utf8')).toBe('staged across filesystems')
    expect((await stat(join(collection, 'b.bin'))).ino).not.toBe((await stat(data)).ino)
    await expect(files.place(data, join(collection, 'b.bin'))).rejects.toMatchObject({ code: 'EEXIST' })
  })

  it('drop the staging of one transfer, and nothing else', async () => {
    const { staging, files } = await fixture()
    await mkdir(join(staging, ID), { recursive: true })
    await writeFile(join(staging, ID, 'data'), 'x')
    await files.dropStaging(ID)
    expect(await readdir(staging)).toEqual([])
    await files.dropStaging(ID)
  })
})

describe('staging', () => {
  it('create the staging root once and report when a staging last advanced', async () => {
    const root = await temporary()
    const files = new TransferFiles(new Map(), join(root, 'staging'), 4096)
    await files.ensureStagingRoot()
    await files.ensureStagingRoot()
    expect(await files.stagingTouchedAt(ID, 42)).toBe(42)
    await files.openStaging(ID, 4096, 10).then(async (staging) => {
      await staging.append(Buffer.from('abc'), 'digest')
      await staging.close()
    })
    const touched = await files.stagingTouchedAt(ID, 42)
    expect(touched).toBeGreaterThan(0)
    const unspeakable = new TransferFiles(new Map(), `${root}/staging/${'x'.repeat(TOO_LONG)}`, 4096)
    await expect(unspeakable.stagingTouchedAt(ID, 42)).rejects.toMatchObject({ code: 'ENAMETOOLONG' })
  })

  it('append chunks, make each one durable, and publish the manifest atomically', async () => {
    const { staging, files } = await fixture()
    const stagingHandle = await files.openStaging(ID, 4096, 6)
    expect(stagingHandle.manifest).toEqual({ transferId: ID, nextOffset: 0, chunkDigests: [], receivedBytes: 0 })
    await stagingHandle.append(Buffer.from('abc'), sha(Buffer.from('abc')))
    expect(stagingHandle.manifest).toEqual({ transferId: ID, nextOffset: 3, chunkDigests: [sha(Buffer.from('abc'))], receivedBytes: 3 })
    await stagingHandle.append(Buffer.from('def'), sha(Buffer.from('def')))
    await stagingHandle.close()
    expect(await readFile(join(staging, ID, 'data'), 'utf8')).toBe('abcdef')
    expect(parseManifest(JSON.parse(await readFile(join(staging, ID, 'manifest.json'), 'utf8')))).toEqual(stagingHandle.manifest)
    expect(await readdir(join(staging, ID))).toEqual(['data', 'manifest.json'])
    expect(await files.stagingManifest(ID)).toEqual(stagingHandle.manifest)
    expect(await files.stagingManifest(OTHER)).toBeUndefined()
    expect(files.stagedData(ID)).toBe(join(staging, ID, 'data'))
  })

  it('continue a valid staging, cut a data file back to its manifest, and start over when bytes were lost or the manifest is unusable', async () => {
    const { staging, files } = await fixture()
    const manifest = { transferId: ID, nextOffset: 3, chunkDigests: [sha(Buffer.from('abc'))], receivedBytes: 3 }
    await mkdir(join(staging, ID), { recursive: true })
    await writeFile(join(staging, ID, 'data'), 'abcdef')
    await writeFile(join(staging, ID, 'manifest.json'), JSON.stringify(manifest))
    const cut = await files.openStaging(ID, 3, 6)
    expect(cut.manifest).toEqual(manifest)
    await cut.append(Buffer.from('def'), sha(Buffer.from('def')))
    await cut.close()
    expect(await readFile(join(staging, ID, 'data'), 'utf8')).toBe('abcdef')
    await truncate(join(staging, ID, 'data'), 2)
    const lost = await files.openStaging(ID, 3, 6)
    expect(lost.manifest.receivedBytes).toBe(0)
    await lost.close()
    expect((await stat(join(staging, ID, 'data'))).size).toBe(0)
    for (const unusable of ['{ broken', JSON.stringify({ ...manifest, transferId: OTHER }), JSON.stringify({ ...manifest, receivedBytes: 99 }), JSON.stringify([])]) {
      await writeFile(join(staging, ID, 'manifest.json'), unusable)
      const over = await files.openStaging(ID, 3, 6)
      expect(over.manifest.receivedBytes).toBe(0)
      await over.close()
    }
    await rm(join(staging, ID, 'manifest.json'))
    await mkdir(join(staging, ID, 'manifest.json'))
    await expect(files.openStaging(ID, 3, 6)).rejects.toMatchObject({ code: 'EISDIR' })
    await writeFile(join(staging, OTHER), 'not a directory')
    await expect(files.openStaging(OTHER, 3, 6)).rejects.toMatchObject({ code: 'EEXIST' })
  })

  it('closes the data handle again when the staging cannot be read', async () => {
    const { staging, files } = await fixture()
    await files.openStaging(ID, 4096, 6).then(async handle => handle.close())
    const probe = await open(join(staging, ID, 'data'), 'r')
    const prototype = Object.getPrototypeOf(probe) as promises.FileHandle
    await probe.close()
    vi.spyOn(prototype, 'stat').mockRejectedValueOnce(new Error('medium gone'))
    await expect(files.openStaging(ID, 4096, 6)).rejects.toThrow('medium gone')
    expect(await handlesOn(join(staging, ID, 'data'))).toBe(0)
  })

  it('age a manifest by its modification time', async () => {
    const { staging, files } = await fixture()
    const handle = await files.openStaging(ID, 4096, 6)
    await handle.append(Buffer.from('abc'), sha(Buffer.from('abc')))
    await handle.close()
    const past = new Date(Date.now() - 100_000)
    await utimes(join(staging, ID, 'manifest.json'), past, past)
    expect(Math.round(await files.stagingTouchedAt(ID, 42))).toBe(past.getTime())
  })
})

/** Whether `/dev/shm` and the temporary directory sit on different filesystems. */
async function crossDevice(): Promise<boolean> {
  try {
    const probe = await mkdtemp('/dev/shm/network-transfer-probe-')
    const device = (await stat(probe)).dev
    await rm(probe, { recursive: true, force: true })
    return device !== (await stat(tmpdir())).dev
  } catch {
    return false
  }
}
