/**
 * The file provider of one transfer home: controlled collections, pinned exports, free space, destination occupancy,
 * and the staging every destination copy goes through. Every digest is computed by streaming; no file is ever loaded.
 * @module @deepseek-ai/dsh-network-transfer/fs
 */
import { createHash } from 'node:crypto'
import * as promises from 'node:fs/promises'
import { constants, type Stats } from 'node:fs'
import { join, sep } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { brandString } from '@deepseek-ai/dsh-brand'
import { derivedId, NetworkError } from '@deepseek-ai/dsh-network-governance'
import type { ExportRef, TransferId, TransferManifest, TransferObject, TransferObjectId } from './types.ts'
import { manifestContinues, parseManifest, sidecarPath, stagingDir } from './wire.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
/** Bytes one streaming digest reads at a time. */
const DIGEST_BYTES = 1_048_576

/** The inode facts that tell a pinned version from a later one. */
interface FileVersion {
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

/** One exported file held open at the version that was pinned. */
export interface PinnedExport {
  readonly handle: promises.FileHandle
  readonly object: TransferObject
  readonly version: FileVersion
  /** Unix milliseconds of the pin; a pin no ticket claims for one ticket's lifetime is released. */
  readonly pinnedAt: number
}

/** The staging of one destination copy: its data file and the manifest that says how far it goes. */
export interface Staging {
  readonly dir: string
  readonly dataPath: string
  /** The manifest as last made durable. */
  readonly manifest: TransferManifest
  /**
   * Append one chunk, make its bytes durable, and publish the new manifest atomically.
   * @param chunk - the chunk's bytes.
   * @param digest - the chunk's SHA-256 as the source claimed it and the destination confirmed it.
   */
  append(chunk: Uint8Array, digest: string): Promise<void>
  /** Release the data handle; the staging stays where it is. */
  close(): Promise<void>
}

/** What stands at one destination name for one object. */
export type Occupant = 'none' | 'same' | 'different'

/** Free bytes on the filesystem holding `path`; `undefined` where the platform publishes no `statfs`. */
export type FreeBytes = (path: string) => Promise<bigint | undefined>

type Statfs = typeof promises.statfs

/** `statfs` where the platform ships it; a runtime that leaves it out skips the space check. */
const statfs: Statfs | undefined = (promises as { statfs?: Statfs }).statfs

/**
 * The free bytes of the filesystem holding one path.
 * @param path - a path on the filesystem in question.
 * @returns its free bytes, or `undefined` where the platform publishes no `statfs`.
 */
export const statfsBytes: FreeBytes = async (path) => {
  /* v8 ignore next -- Node 22 always ships `statfs`; the branch serves a runtime without it */
  if (statfs === undefined) return undefined
  const stats = await statfs(path, { bigint: true })
  return stats.bsize * stats.bfree
}

/** Whether one filesystem error says a path is missing rather than unreadable. */
function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP'
}

function versionOf(stats: Stats): FileVersion {
  return { size: stats.size, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs }
}

function sameVersion(left: FileVersion, right: FileVersion): boolean {
  return left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

async function digestHandle(handle: promises.FileHandle, size: number): Promise<string> {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(DIGEST_BYTES)
  for (let position = 0; position < size;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position)
    /* v8 ignore next -- a regular file reads its whole size unless the medium fails under the read */
    if (bytesRead === 0) break
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
  return hash.digest('base64url')
}

/**
 * Digest one regular file by streaming.
 * @param path - the file; a symlink at the path itself is refused.
 * @returns unpadded base64url SHA-256 of its bytes.
 * @throws the filesystem's own error when the file cannot be opened or is not a regular file.
 */
export async function digestFile(path: string): Promise<string> {
  const handle = await promises.open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return await digestHandle(handle, (await handle.stat()).size)
  } finally {
    await handle.close()
  }
}

/**
 * The file provider of one transfer home.
 */
export class TransferFiles {
  /**
   * @param collections - the configured collections by name.
   * @param stagingRoot - the directory every destination copy stages under.
   * @param chunkBytes - the chunk grid this home serves with.
   * @param freeBytes - the free-space probe; a platform without `statfs` is probed as unknown.
   */
  constructor(
    private readonly collections: ReadonlyMap<string, string>,
    private readonly stagingRoot: string,
    readonly chunkBytes: number,
    private readonly freeBytes: FreeBytes = statfsBytes,
  ) {}

  /**
   * Digest one regular file by streaming.
   * @param path - the file; a link at the path itself is refused.
   * @returns unpadded base64url SHA-256 of its bytes.
   */
  digest(path: string): Promise<string> {
    return digestFile(path)
  }

  /** Create the staging root; a present one stays as it is. */
  async ensureStagingRoot(): Promise<void> {
    await promises.mkdir(this.stagingRoot, { recursive: true, mode: 0o700 })
  }

  /**
   * The directory root of one configured collection.
   * @param name - the collection's configured name.
   * @returns its absolute root.
   * @throws a `NetworkError` with `NOT_FOUND` for a collection this home does not serve.
   */
  collectionRoot(name: string): string {
    const root = this.collections.get(name)
    if (root === undefined) throw new NetworkError('NOT_FOUND', `collection ${name} is not configured here`)
    return root
  }

  /**
   * Resolve one export inside its collection.
   * @param ref - the collection and the path inside it.
   * @returns the canonical path of a regular file that resolves inside the collection root.
   * @throws a `NetworkError` with `NOT_FOUND` for a missing file, `DENIED` for a path that resolves outside the root
   *   through a link, and `INVALID_COMMAND` for something that is not a regular file.
   */
  async exportPath(ref: ExportRef): Promise<string> {
    const path = await this.resolve(this.collectionRoot(ref.collection), ref.path)
    if (!path.inside) throw new NetworkError('DENIED', 'the export resolves outside its collection')
    if (!path.file) throw new NetworkError('INVALID_COMMAND', 'the export is not a regular file')
    return path.path
  }

  /** Resolve one path under a root through the filesystem's own links; a missing path is `NOT_FOUND`. */
  private async resolve(root: string, path: string): Promise<{ path: string; inside: boolean; file: boolean }> {
    let realRoot: string
    let realPath: string
    let stats: Stats
    try {
      realRoot = await promises.realpath(root)
      realPath = await promises.realpath(join(realRoot, path))
      stats = await promises.stat(realPath)
    } catch (error) {
      // The parser already refused every malformed path; a resolution that fails names a file that is not there.
      if (missing(error)) throw new NetworkError('NOT_FOUND', `the root of collection ${root} holds no ${path}`)
      throw error
    }
    return { path: realPath, inside: realPath.startsWith(`${realRoot}${sep}`), file: stats.isFile() }
  }

  /**
   * Pin one exported file: open a stable read handle, digest it by streaming, and record its version.
   * @param path - the canonical path of a regular file.
   * @param pinnedAt - the clock value the pin is recorded under.
   * @returns the pinned export.
   * @throws a `NetworkError` with `SOURCE_CHANGED` when the file changed while it was digested.
   */
  async pin(path: string, pinnedAt: number): Promise<PinnedExport> {
    const handle = await promises.open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const before = await handle.stat()
      const sha256 = await digestHandle(handle, before.size)
      const after = await handle.stat()
      if (!sameVersion(versionOf(before), versionOf(after))) throw new NetworkError('SOURCE_CHANGED', 'the export changed while it was pinned')
      return {
        handle,
        object: { objectId: brandString<TransferObjectId>(derivedId('harniverse-network-transfer-object', sha256)), size: before.size, sha256 },
        version: versionOf(after),
        pinnedAt,
      }
    } catch (error) {
      await handle.close()
      throw error
    }
  }

  /**
   * Whether one pinned export is still the version that was pinned.
   * @param pin - the pinned export.
   * @returns whether size, modification time, and change time all still read as they did.
   */
  async unchanged(pin: PinnedExport): Promise<boolean> {
    return sameVersion(versionOf(await pin.handle.stat()), pin.version)
  }

  /**
   * Read one chunk of a pinned export into the caller's buffer, from the pinned handle's absolute position.
   * @param pin - the pinned export.
   * @param offset - the chunk's offset.
   * @param into - the buffer that receives exactly one chunk.
   * @returns unpadded base64url SHA-256 of the bytes read.
   * @throws a `NetworkError` with `SOURCE_CHANGED` when the file reads shorter than its pinned version.
   */
  async readChunk(pin: PinnedExport, offset: number, into: Buffer): Promise<string> {
    let read = 0
    while (read < into.length) {
      const { bytesRead } = await pin.handle.read(into, read, into.length - read, offset + read)
      if (bytesRead === 0) break
      read += bytesRead
    }
    if (read !== into.length) throw new NetworkError('SOURCE_CHANGED', 'the export reads shorter than its pinned version')
    return createHash('sha256').update(into).digest('base64url')
  }

  /**
   * Whether every named filesystem holds at least `size` free bytes; a filesystem whose free space is unknown asks nothing.
   * @param paths - one path on each filesystem the copy needs space on.
   * @param size - the bytes the copy needs.
   * @throws a `NetworkError` with `NO_SPACE` when a known free space is shorter.
   */
  async requireSpace(paths: readonly string[], size: number): Promise<void> {
    for (const path of paths) {
      const free = await this.freeBytes(path)
      if (free !== undefined && free < BigInt(size)) {
        throw new NetworkError('NO_SPACE', `the filesystem holding ${path} has fewer than ${String(size)} bytes free`)
      }
    }
  }

  /**
   * What occupies one destination name for one object: nothing, the same object, or something else.
   * The bytes standing there decide, never a sidecar beside them: a commit point a crash left behind proves
   * nothing about what stands at the name now.
   * @param target - the destination path.
   * @param object - the object the transfer would publish.
   * @returns whether the name is free, already holds this object, or holds something this transfer must not replace.
   */
  async occupant(target: string, object: TransferObject): Promise<Occupant> {
    let stats: Stats
    try {
      stats = await promises.lstat(target)
    } catch (error) {
      if (missing(error)) return 'none'
      throw error
    }
    // A directory, a link, or any other special file is an occupant this transfer never replaces.
    if (!stats.isFile()) return 'different'
    return await digestFile(target) === object.sha256 ? 'same' : 'different'
  }

  /**
   * The transfer an existing sidecar names.
   * @param target - the object's destination path.
   * @returns the transfer id, or `undefined` when no sidecar stands there or what stands there is not one of ours.
   */
  async sidecar(target: string): Promise<TransferId | undefined> {
    let text: string
    try {
      text = await promises.readFile(sidecarPath(target), 'utf8')
    } catch (error) {
      if (missing(error)) return undefined
      throw error
    }
    try {
      const value = JSON.parse(text) as unknown
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
      const entries = Object.entries(value)
      const only = entries[0]
      return entries.length === 1 && only?.[0] === 'transferId' && typeof only[1] === 'string' && UUID.test(only[1])
        ? brandString<TransferId>(only[1])
        : undefined
    } catch {
      // Swallows the JSON parser's own error only: a sidecar that does not parse is not one of ours.
      return undefined
    }
  }

  /**
   * Publish the sidecar that names the transfer committing an object; a reader sees none or all of it.
   * @param target - the object's destination path.
   * @param transferId - the transfer.
   */
  async markCommitted(target: string, transferId: TransferId): Promise<void> {
    await writeFileAtomic(sidecarPath(target), `${JSON.stringify({ transferId })}\n`, { mode: 0o644 })
  }

  /**
   * Remove the sidecar of a commit that did not complete; a missing sidecar is nothing.
   * @param target - the object's destination path.
   */
  async unmarkCommitted(target: string): Promise<void> {
    await promises.rm(sidecarPath(target), { force: true })
  }

  /**
   * Place a staged object at its target without ever replacing what stands there: a hard link when both sit on one
   * filesystem, an exclusive copy otherwise.
   * @param dataPath - the staged data file, complete and durable.
   * @param target - the destination path.
   */
  async place(dataPath: string, target: string): Promise<void> {
    try {
      await promises.link(dataPath, target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      await promises.copyFile(dataPath, target, constants.COPYFILE_EXCL)
    }
  }

  /**
   * Remove the staging of one transfer; a staging already gone is nothing.
   * @param transferId - the transfer.
   */
  async dropStaging(transferId: TransferId): Promise<void> {
    await promises.rm(stagingDir(this.stagingRoot, transferId), { recursive: true, force: true })
  }

  /**
   * When the staging of one transfer last advanced: the modification time of its manifest, or `fallback` before any.
   * @param transferId - the transfer.
   * @param fallback - the time to answer while no manifest stands.
   * @returns the time in Unix milliseconds.
   */
  async stagingTouchedAt(transferId: TransferId, fallback: number): Promise<number> {
    try {
      return (await promises.stat(join(stagingDir(this.stagingRoot, transferId), 'manifest.json'))).mtimeMs
    } catch (error) {
      if (missing(error)) return fallback
      throw error
    }
  }

  /** The data file of one transfer's staging. */
  stagedData(transferId: TransferId): string {
    return join(stagingDir(this.stagingRoot, transferId), 'data')
  }

  /**
   * The manifest standing in the staging of one transfer.
   * @param transferId - the transfer.
   * @returns the manifest, or `undefined` when none stands, it names another transfer, or it does not parse.
   */
  stagingManifest(transferId: TransferId): Promise<TransferManifest | undefined> {
    return this.readManifest(join(stagingDir(this.stagingRoot, transferId), 'manifest.json'), transferId)
  }

  /**
   * Open the staging of one transfer. The manifest says where the copy continues; a manifest that is missing, foreign,
   * or inconsistent with the ticket starts the copy over, and a data file longer than the manifest is cut back to it.
   * @param transferId - the transfer.
   * @param chunkBytes - the ticket's chunk grid.
   * @param size - the object's size.
   * @returns the staging with its data handle open to write at the end of the data file.
   */
  async openStaging(transferId: TransferId, chunkBytes: number, size: number): Promise<Staging> {
    const dir = stagingDir(this.stagingRoot, transferId)
    const dataPath = join(dir, 'data')
    const manifestPath = join(dir, 'manifest.json')
    await promises.mkdir(dir, { recursive: true, mode: 0o700 })
    const stored = await this.readManifest(manifestPath, transferId)
    const fresh: TransferManifest = { transferId, nextOffset: 0, chunkDigests: [], receivedBytes: 0 }
    let manifest = stored !== undefined && manifestContinues(stored, chunkBytes, size) ? stored : fresh
    // The data file is created once and then opened to write at a position: a handle opened for appending cannot be
    // cut back on Windows.
    await promises.appendFile(dataPath, '')
    const handle = await promises.open(dataPath, 'r+')
    try {
      const length = (await handle.stat()).size
      // A data file shorter than its manifest lost bytes the manifest claims: the copy starts over.
      if (length < manifest.receivedBytes) manifest = fresh
      if (length !== manifest.receivedBytes) await handle.truncate(manifest.receivedBytes)
    } catch (error) {
      await handle.close()
      throw error
    }
    return {
      dir,
      dataPath,
      get manifest() {
        return manifest
      },
      append: async (chunk, digest) => {
        await handle.write(chunk, 0, chunk.byteLength, manifest.receivedBytes)
        await handle.sync()
        const next: TransferManifest = {
          transferId,
          nextOffset: manifest.receivedBytes + chunk.byteLength,
          chunkDigests: [...manifest.chunkDigests, digest],
          receivedBytes: manifest.receivedBytes + chunk.byteLength,
        }
        await writeFileAtomic(manifestPath, JSON.stringify(next), { mode: 0o600 })
        manifest = next
      },
      close: async () => {
        await handle.close()
      },
    }
  }

  /** The manifest on the medium, or `undefined` when none stands, it names another transfer, or it does not parse. */
  private async readManifest(path: string, transferId: TransferId): Promise<TransferManifest | undefined> {
    let text: string
    try {
      text = await promises.readFile(path, 'utf8')
    } catch (error) {
      if (missing(error)) return undefined
      throw error
    }
    try {
      const manifest = parseManifest(JSON.parse(text) as unknown)
      return manifest.transferId === transferId ? manifest : undefined
    } catch {
      // Swallows the parsers' own errors only: a manifest that does not parse proves nothing was received.
      return undefined
    }
  }
}
