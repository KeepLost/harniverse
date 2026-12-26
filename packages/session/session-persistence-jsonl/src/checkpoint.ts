/**
 * Checkpoint record of one JSONL session log.
 *
 * The record names the first sequence of a window, the byte where that
 * window's first frame starts, and the state a live session captured at the
 * boundary. The bytes before the window are bound to the record by a hash
 * chain: one link per fixed-size segment, so extending a record hashes only
 * what was appended since, and a cold open re-reads only the partial segment
 * after the last link. Frames carry their own checksums once decoded; the
 * chain covers the bytes a windowed open never decodes.
 *
 * The record is derived. Losing or damaging it costs a complete replay of the
 * log and a fresh record; it never changes what the log itself says.
 *
 * @module @deepseek-ai/dsh-session-persistence-jsonl/checkpoint
 */

import { createHash } from 'node:crypto'
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SessionTurnBoundary } from '@deepseek-ai/dsh-session'

/** Name of the record beside its log. */
export const CHECKPOINT_FILENAME = 'session.checkpoint.json'
/** The only record version this backend reads. */
export const CHECKPOINT_VERSION = 1 as const
/** Bytes per chain link; a link boundary is always a multiple of this size. */
export const CHECKPOINT_CHAIN_SEGMENT_BYTES = 4 * 1024 * 1024
/** Bytes read per pass while hashing. */
const HASH_READ_BYTES = 1024 * 1024
/** Digest every chain starts from, so the first link differs from a bare segment hash. */
const GENESIS_CHAIN_HASH = createHash('sha256').update('dsh-jsonl-checkpoint-chain-v1').digest('hex')

/** The checkpoint record of one log. */
export interface LogCheckpoint {
  readonly version: typeof CHECKPOINT_VERSION
  readonly sessionId: string
  /** First sequence of the window. */
  readonly baseSeq: number
  /** Byte offset where the window's first frame starts; the hashed prefix ends here. */
  readonly prefixBytes: number
  /** Byte offset of the last chain link at or below `prefixBytes`. */
  readonly chainBytes: number
  /** Chain hash of the bytes `[0, chainBytes)`. */
  readonly chainHash: string
  /** Hash of the chain hash followed by the bytes `[chainBytes, prefixBytes)`. */
  readonly prefixHash: string
  /** State the live session captured at the boundary. */
  readonly boundary: SessionTurnBoundary
}

/**
 * Path of the record that belongs to a log.
 * @param logPath - absolute path of the session log.
 * @returns the record path beside that log.
 */
export function checkpointPath(logPath: string): string {
  return join(dirname(logPath), CHECKPOINT_FILENAME)
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function isByteOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Whether a parsed value is a record this version reads. The boundary must
 * describe the window the record names.
 * @param value - a value parsed from a record file.
 * @returns whether the value is a well-formed record.
 */
export function isLogCheckpoint(value: unknown): value is LogCheckpoint {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<Record<keyof LogCheckpoint, unknown>>
  return record.version === CHECKPOINT_VERSION
    && typeof record.sessionId === 'string'
    && isByteOffset(record.baseSeq) && record.baseSeq > 0
    && isByteOffset(record.prefixBytes)
    && isByteOffset(record.chainBytes)
    && record.chainBytes <= record.prefixBytes
    && record.chainBytes % CHECKPOINT_CHAIN_SEGMENT_BYTES === 0
    && isHash(record.chainHash)
    && isHash(record.prefixHash)
    && typeof record.boundary === 'object' && record.boundary !== null
    && (record.boundary as { baseSeq?: unknown }).baseSeq === record.baseSeq
}

/**
 * Read the record of a log. An absent or unreadable record is a cache miss.
 * @param path - record file to read.
 * @returns the record, or undefined when there is none this version reads.
 */
export async function readCheckpoint(path: string): Promise<LogCheckpoint | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    // An absent record is the ordinary state of a log that has none yet.
    return undefined
  }
  try {
    const value: unknown = JSON.parse(text)
    return isLogCheckpoint(value) ? value : undefined
  } catch {
    // A damaged record is discarded; the next boundary writes a fresh one.
    return undefined
  }
}

/**
 * Write a record so a reader finds either the previous one or the whole new one.
 * @param path - record file to write.
 * @param record - the record to store.
 */
export async function writeCheckpoint(path: string, record: LogCheckpoint): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temporary, 'r+')
    await handle.sync()
  } finally {
    await handle?.close()
  }
  await rename(temporary, path)
}

/**
 * Remove the record of a log, for instance together with the log itself.
 * @param path - record file to remove.
 */
export async function removeCheckpoint(path: string): Promise<void> {
  await rm(path, { force: true })
}

/**
 * The offset of the last chain link at or below a prefix end.
 * @param prefixBytes - byte length of the stored prefix.
 * @returns the byte offset where the chain segment in progress begins.
 */
export function chainOffset(prefixBytes: number): number {
  return Math.floor(prefixBytes / CHECKPOINT_CHAIN_SEGMENT_BYTES) * CHECKPOINT_CHAIN_SEGMENT_BYTES
}

/**
 * Hash the bytes of `[from, to)` after an optional seed digest.
 * @param path - log file to read.
 * @param from - first byte to hash.
 * @param to - byte after the last one to hash.
 * @param seed - digest the hash starts from, when the bytes extend a chain.
 * @returns the lowercase hex digest.
 */
export async function hashBytes(path: string, from: number, to: number, seed?: string): Promise<string> {
  const hash = createHash('sha256')
  if (seed !== undefined) hash.update(Buffer.from(seed, 'hex'))
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(Math.min(HASH_READ_BYTES, Math.max(to - from, 1)))
    for (let offset = from; offset < to;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, to - offset), offset)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

/**
 * Chain hash of the bytes `[0, chainBytes)`. A previous record whose last link
 * precedes the target lets the chain start there instead of at the first byte.
 * @param path - log file to read.
 * @param chainBytes - target link offset.
 * @param previous - the log's earlier record, when it has one.
 * @returns the chain hash at `chainBytes`.
 */
export async function chainHash(path: string, chainBytes: number, previous: LogCheckpoint | undefined): Promise<string> {
  let offset = 0
  let hash = GENESIS_CHAIN_HASH
  if (previous !== undefined && previous.chainBytes <= chainBytes) {
    offset = previous.chainBytes
    hash = previous.chainHash
  }
  while (offset < chainBytes) {
    const end = Math.min(offset + CHECKPOINT_CHAIN_SEGMENT_BYTES, chainBytes)
    hash = await hashBytes(path, offset, end, hash)
    offset = end
  }
  return hash
}
