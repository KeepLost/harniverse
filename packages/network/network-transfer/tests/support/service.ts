/** The service as the suites mount it: the real service behind three seams, each one a protected member a test replaces. */
import type { Mock } from 'vitest'
import { vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import * as Transfer from '../../src/index.ts'
import type { Staging, TransferFiles } from '../../src/fs.ts'
import type { TransferId } from '../../src/types.ts'

/** Chunk buffers one transfer holds at one moment, and the most it ever held. */
export interface MemoryCount {
  live: number
  high: number
}

/** The service with its memory, free-space, and filesystem seams exposed to a test. */
export class SeamedTransfer extends Transfer.default {
  /** Chunk buffers held per transfer, with the high-water mark of each. */
  readonly counts = new Map<TransferId, MemoryCount>()
  /** Free bytes by path; a path with no entry is probed for real. */
  readonly free = new Map<string, bigint | undefined>()
  /** What the next chunk append throws before writing anything. */
  appendFailure: Error | undefined = undefined
  /** What the next object placement throws before placing anything. */
  placeFailure: Error | undefined = undefined
  /** What the next export resolution throws before touching the filesystem. */
  resolveFailure: Error | undefined = undefined
  /** Runs after the destination digested a complete staging and before it commits. */
  onDigest: (() => void | Promise<void>) | undefined = undefined
  /** Runs after the source read a chunk from its pin and before it answers or records the transfer as copying. */
  onRead: (() => void | Promise<void>) | undefined = undefined

  protected override holdChunk(id: TransferId, bytes: number): void {
    super.holdChunk(id, bytes)
    this.count(id).live += 1
  }

  protected override releaseChunk(id: TransferId, bytes: number): void {
    super.releaseChunk(id, bytes)
    this.count(id).live -= 1
  }

  protected override freeBytesOf(path: string): Promise<bigint | undefined> {
    return this.free.has(path) ? Promise.resolve(this.free.get(path)) : super.freeBytesOf(path)
  }

  protected override openFiles(collections: ReadonlyMap<string, string>, chunkBytes: number): TransferFiles {
    const files = super.openFiles(collections, chunkBytes)
    const digest = files.digest.bind(files)
    files.digest = async (path) => {
      const staged = await digest(path)
      const hook = this.onDigest
      this.onDigest = undefined
      await hook?.()
      return staged
    }
    const open = files.openStaging.bind(files)
    files.openStaging = async (id, grid, size): Promise<Staging> => {
      const staging = await open(id, grid, size)
      const append = staging.append.bind(staging)
      staging.append = async (chunk, digest) => {
        const failure = this.appendFailure
        this.appendFailure = undefined
        if (failure !== undefined) throw failure
        await append(chunk, digest)
      }
      return staging
    }
    const readChunk = files.readChunk.bind(files)
    files.readChunk = async (pin, offset, into) => {
      const digest = await readChunk(pin, offset, into)
      const hook = this.onRead
      this.onRead = undefined
      await hook?.()
      return digest
    }
    const exportPath = files.exportPath.bind(files)
    files.exportPath = async (ref) => {
      const failure = this.resolveFailure
      this.resolveFailure = undefined
      if (failure !== undefined) throw failure
      return exportPath(ref)
    }
    const place = files.place.bind(files)
    files.place = async (dataPath, target) => {
      const failure = this.placeFailure
      this.placeFailure = undefined
      if (failure !== undefined) throw failure
      await place(dataPath, target)
    }
    return files
  }

  private count(id: TransferId): MemoryCount {
    let count = this.counts.get(id)
    if (count === undefined) {
      count = { live: 0, high: 0 }
      this.counts.set(id, count)
    }
    if (count.live > count.high) count.high = count.live
    return count
  }

  /** The file provider of this home, for a test that stages a crash by hand. */
  get provider(): TransferFiles {
    return this.files
  }

  /** The most chunk buffers one transfer held at once here. */
  high(id: TransferId): number {
    return this.counts.get(id)?.high ?? 0
  }

  /** Chunk buffers of one transfer still held here; zero once every request and copy let go of theirs. */
  live(id: TransferId): number {
    return this.counts.get(id)?.live ?? 0
  }
}

/** The service as the Loader mounts it; the seams ride the subclass. */
export const Seamed = { ...Transfer, default: SeamedTransfer }

/** The mounted service of one home as its seams see it. */
export function seamed(ctx: Context): SeamedTransfer {
  return ctx.networkTransfer as SeamedTransfer
}

/** Watch the pin release of every service in this process: the handle itself is visible only through a descriptor table. */
export function pinReleases(): Mock<(id: TransferId) => Promise<void>> {
  return vi.spyOn(SeamedTransfer.prototype as unknown as { releasePin(id: TransferId): Promise<void> }, 'releasePin')
}

/** A filesystem error as Node reports a full medium. */
export function enospc(message = 'disk full'): Error {
  return Object.assign(new Error(message), { code: 'ENOSPC' })
}

/** A filesystem error as Node reports a name that already exists. */
export function eexist(): Error {
  return Object.assign(new Error('file already exists'), { code: 'EEXIST' })
}
