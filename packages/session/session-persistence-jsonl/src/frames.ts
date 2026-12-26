/**
 * Frame directory and on-demand reads for one Zstandard session log.
 *
 * The log is a concatenation of independent frames: a header frame, then one
 * frame per durable append batch. A directory lists the byte range of every
 * complete frame, found by reading frame headers only, so a reader can decode
 * the frames it needs and leave the rest of the file untouched.
 *
 * @module @deepseek-ai/dsh-session-persistence-jsonl/frames
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { scheduler } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'
import { decodeStorageRecord } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { decompressZstdFrame, scanZstdFrames } from './zstd.ts'
import type { ZstdFrameRange } from './zstd.ts'

/** Bytes read per pass while walking frame headers. */
const SCAN_CHUNK_BYTES = 1024 * 1024
/** Event-loop time budget between two yields of a suffix decode, in milliseconds. */
const SCAN_SLICE_BUDGET_MS = 16

/** The complete frames of one log, as they stand at one file size. */
export interface FrameDirectory {
  readonly path: string
  /** File size the directory describes. */
  readonly size: number
  /** Byte offset just past the last complete frame; a torn tail starts there. */
  readonly completeBytes: number
  /** Whether an incomplete frame follows the complete ones. */
  readonly torn: boolean
  /** Complete frames in file order; index 0 is the header frame. */
  readonly frames: readonly ZstdFrameRange[]
}

/** First and last event sequence of one frame. */
interface FrameSpan {
  readonly first: number
  readonly last: number
}

/** Events decoded from a sequence position on, with the sequence they end at. */
export interface SuffixRead {
  readonly events: SessionEvent[]
  /** The sequence that follows the last decoded event. */
  readonly endsAt: number
}

interface FrameScan {
  readonly frames: ZstdFrameRange[]
  readonly torn: boolean
}

/**
 * Walk the frame headers of `[from, to)` without decoding any payload. A frame
 * larger than one read starts over in a read that grows to hold it; a read that
 * already spans the end and still cuts a frame found a torn tail.
 * @param handle - open handle of the log.
 * @param from - first byte to scan.
 * @param to - byte after the last one to scan.
 * @param signal - optional cancellation observed between reads.
 * @returns the complete frames, and whether bytes remain that form none.
 */
async function scanRange(handle: FileHandle, from: number, to: number, signal?: AbortSignal): Promise<FrameScan> {
  const frames: ZstdFrameRange[] = []
  let offset = from
  let readBytes = SCAN_CHUNK_BYTES
  while (offset < to) {
    signal?.throwIfAborted()
    const remaining = to - offset
    const buffer = Buffer.allocUnsafe(Math.min(readBytes, remaining))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    /* v8 ignore next -- a log only grows between the size read and this scan */
    if (bytesRead === 0) break
    const scan = scanZstdFrames(buffer.subarray(0, bytesRead))
    for (const frame of scan.frames) frames.push({ start: offset + frame.start, end: offset + frame.end })
    if (scan.tornStart === undefined) {
      offset += bytesRead
      readBytes = SCAN_CHUNK_BYTES
      continue
    }
    offset += scan.tornStart
    if (remaining <= readBytes) break
    readBytes = Math.min(readBytes * 4, to - offset)
  }
  return { frames, torn: offset < to }
}

/** Synchronous twin of {@link scanRange} for the resolver hooks. */
function scanRangeSync(fd: number, from: number, to: number): FrameScan {
  const frames: ZstdFrameRange[] = []
  let offset = from
  let readBytes = SCAN_CHUNK_BYTES
  while (offset < to) {
    const remaining = to - offset
    const buffer = Buffer.allocUnsafe(Math.min(readBytes, remaining))
    const bytesRead = readSync(fd, buffer, 0, buffer.length, offset)
    /* v8 ignore next -- a log only grows between the size read and this scan */
    if (bytesRead === 0) break
    const scan = scanZstdFrames(buffer.subarray(0, bytesRead))
    for (const frame of scan.frames) frames.push({ start: offset + frame.start, end: offset + frame.end })
    if (scan.tornStart === undefined) {
      offset += bytesRead
      readBytes = SCAN_CHUNK_BYTES
      continue
    }
    offset += scan.tornStart
    if (remaining <= readBytes) break
    readBytes = Math.min(readBytes * 4, to - offset)
  }
  return { frames, torn: offset < to }
}

/** First event sequence of the plaintext of one event frame. */
function firstSeqOf(body: Buffer): number {
  const newline = body.indexOf(0x0A)
  const line = (newline === -1 ? body : body.subarray(0, newline)).toString('utf8')
  const record = JSON.parse(line) as { seq?: unknown; seq0?: unknown }
  const seq = record.seq ?? record.seq0
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    throw new Error('corrupt session log: first record of a frame has no sequence')
  }
  return seq
}

/** Decode the records of one frame body into events, checking that sequences run on from `expected`. */
function decodeBody(body: Buffer, expected: number): SessionEvent[] {
  const events: SessionEvent[] = []
  let start = 0
  for (let newline = body.indexOf(0x0A); newline !== -1; newline = body.indexOf(0x0A, start)) {
    const line = body.subarray(start, newline).toString('utf8')
    start = newline + 1
    if (line.length === 0) continue
    for (const event of decodeStorageRecord(JSON.parse(line))) {
      if (event.seq !== expected) {
        throw new Error(`corrupt session log: seq gap at ${String(event.seq)} (expected ${String(expected)})`)
      }
      events.push(event)
      expected += 1
    }
  }
  return events
}

/**
 * Read exactly one frame's bytes through an open handle.
 * @param handle - open handle positioned anywhere; the read starts at the frame.
 * @param frame - byte range of the frame to read.
 * @returns the frame's complete bytes.
 */
export async function readFrame(handle: FileHandle, frame: ZstdFrameRange): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(frame.end - frame.start)
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, frame.start)
  if (bytesRead !== buffer.length) throw new Error(`corrupt session log: frame at byte ${String(frame.start)} is short`)
  return buffer
}

/** Read and decode one frame synchronously. */
function decodeFrameSync(fd: number, frame: ZstdFrameRange): Buffer {
  const buffer = Buffer.allocUnsafe(frame.end - frame.start)
  const bytesRead = readSync(fd, buffer, 0, buffer.length, frame.start)
  if (bytesRead !== buffer.length) throw new Error(`corrupt session log: frame at byte ${String(frame.start)} is short`)
  return zstdDecompressSync(buffer)
}

/**
 * Frame directories of the logs a backend reads, keyed by path and refreshed
 * whenever a log grows or shrinks. Reading a directory touches frame headers
 * only; payloads are decoded when a consumer asks for events.
 */
export class LogFrames {
  private readonly directories = new Map<string, FrameDirectory>()
  /** First and last event sequence of each frame, per directory, filled on first use. */
  private readonly spans = new WeakMap<FrameDirectory, Map<number, FrameSpan>>()

  /**
   * Read the directory of a log. A cached directory is extended while the file
   * only grew, and rebuilt after it shrank.
   * @param path - log file to describe.
   * @param signal - optional cancellation observed between passes.
   * @returns the complete frames and torn state at the file's current size.
   */
  async directory(path: string, signal?: AbortSignal): Promise<FrameDirectory> {
    const handle = await open(path, 'r')
    try {
      const { size } = await handle.stat()
      const cached = this.directories.get(path)
      if (cached !== undefined && cached.size === size) return cached
      const base = cached !== undefined && size >= cached.completeBytes ? cached : undefined
      const scan = await scanRange(handle, base?.completeBytes ?? 0, size, signal)
      return this.publish(path, size, [...base?.frames ?? [], ...scan.frames], scan.torn, base)
    } finally {
      await handle.close()
    }
  }

  /**
   * Synchronous twin of {@link directory}, for the resolver hooks a live
   * windowed Session calls.
   * @param path - log file to describe.
   * @returns the complete frames and torn state at the file's current size.
   */
  directorySync(path: string): FrameDirectory {
    const fd = openSync(path, 'r')
    try {
      const { size } = fstatSync(fd)
      const cached = this.directories.get(path)
      if (cached !== undefined && cached.size === size) return cached
      const base = cached !== undefined && size >= cached.completeBytes ? cached : undefined
      const scan = scanRangeSync(fd, base?.completeBytes ?? 0, size)
      return this.publish(path, size, [...base?.frames ?? [], ...scan.frames], scan.torn, base)
    } finally {
      closeSync(fd)
    }
  }

  private publish(path: string, size: number, frames: ZstdFrameRange[], torn: boolean, base: FrameDirectory | undefined): FrameDirectory {
    const directory: FrameDirectory = Object.freeze({
      path,
      size,
      completeBytes: frames.at(-1)?.end ?? 0,
      torn,
      frames: Object.freeze(frames),
    })
    const inherited = base === undefined ? undefined : this.spans.get(base)
    this.spans.set(directory, inherited ?? new Map<number, FrameSpan>())
    this.directories.set(path, directory)
    return directory
  }

  /**
   * Decode one complete frame of a log.
   * @param path - log file to read.
   * @param frame - byte range of the frame.
   * @returns the frame's plaintext.
   */
  async decodeFrame(path: string, frame: ZstdFrameRange): Promise<Buffer> {
    const handle = await open(path, 'r')
    try {
      return await decompressZstdFrame(await readFrame(handle, frame))
    } finally {
      await handle.close()
    }
  }

  /**
   * Index of the last frame whose first sequence is at or below `seq`. The
   * header frame sits at index 0 and never holds events.
   * @param directory - the log's directory.
   * @param seq - absolute event sequence to locate.
   * @returns a frame index, 0 when the sequence precedes every event frame.
   */
  frameIndexFor(directory: FrameDirectory, seq: number): number {
    let low = 1
    let high = directory.frames.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (this.firstSeq(directory, middle) <= seq) low = middle + 1
      else high = middle
    }
    return low - 1
  }

  /** First and last event sequence of one frame, decoded once and remembered. */
  private span(directory: FrameDirectory, index: number): FrameSpan {
    const known = this.spans.get(directory)
    const cached = known?.get(index)
    if (cached !== undefined) return cached
    const frame = directory.frames[index]
    /* v8 ignore next -- every caller passes an index the directory holds */
    if (frame === undefined) throw new Error(`frame ${String(index)} is outside the directory of "${directory.path}"`)
    const fd = openSync(directory.path, 'r')
    try {
      const body = decodeFrameSync(fd, frame)
      const start = firstSeqOf(body)
      let last = start - 1
      for (const event of decodeBody(body, start)) last = event.seq
      const span: FrameSpan = { first: start, last }
      known?.set(index, span)
      return span
    } finally {
      closeSync(fd)
    }
  }

  /** First event sequence of one frame. */
  private firstSeq(directory: FrameDirectory, index: number): number {
    return this.span(directory, index).first
  }

  /**
   * Where the window that starts at a sequence begins in the file. A frame
   * that holds part of the window starts it; a last frame that lies entirely
   * before the sequence ends it, so a later append continues the same window.
   * @param directory - the log's directory.
   * @param baseSeq - first sequence of the window.
   * @returns the frame a suffix read starts from and the byte the hashed prefix ends at.
   */
  windowStart(directory: FrameDirectory, baseSeq: number): { readonly index: number; readonly prefixBytes: number } {
    const index = this.frameIndexFor(directory, baseSeq)
    const frame = directory.frames[index]
    /* v8 ignore next -- every caller names a sequence after an event frame of this directory */
    if (frame === undefined) throw new Error(`frame ${String(index)} is outside the directory of "${directory.path}"`)
    if (directory.frames[index + 1] !== undefined || this.span(directory, index).last + 1 > baseSeq) {
      return { index, prefixBytes: frame.start }
    }
    return { index, prefixBytes: frame.end }
  }

  /**
   * Decode every event from the frame that holds `fromSeq` to the end of the
   * complete frames, yielding to the event loop between frames.
   * @param path - log file to read.
   * @param directory - the log's directory.
   * @param index - first frame to decode, as located by {@link frameIndexFor}.
   * @param fromSeq - first sequence to return; earlier events of the frame are skipped.
   * @param signal - optional cancellation observed between frames.
   * @returns the events from `fromSeq` on, and the sequence they end at.
   */
  async suffix(path: string, directory: FrameDirectory, index: number, fromSeq: number, signal?: AbortSignal): Promise<SuffixRead> {
    const handle = await open(path, 'r')
    try {
      const events: SessionEvent[] = []
      let expected = this.firstSeq(directory, index)
      let deadline = performance.now() + SCAN_SLICE_BUDGET_MS
      for (const frame of directory.frames.slice(index)) {
        for (const event of decodeBody(await decompressZstdFrame(await readFrame(handle, frame)), expected)) {
          if (event.seq >= fromSeq) events.push(event)
          expected = event.seq + 1
        }
        if (performance.now() < deadline) continue
        await scheduler.yield()
        signal?.throwIfAborted()
        deadline = performance.now() + SCAN_SLICE_BUDGET_MS
      }
      return { events, endsAt: expected }
    } finally {
      await handle.close()
    }
  }

  /**
   * Decode the events of `[fromSeq, toSeq)` synchronously, starting at the
   * frame that holds `fromSeq` and stopping once the range is covered.
   * @param path - log file to read.
   * @param directory - the log's directory.
   * @param index - first frame to decode, as located by {@link frameIndexFor}.
   * @param fromSeq - first sequence to return.
   * @param toSeq - exclusive end of the range; open towards the end when omitted.
   * @returns the events of the range, and the sequence they end at.
   */
  rangeSync(path: string, directory: FrameDirectory, index: number, fromSeq: number, toSeq?: number): SuffixRead {
    const fd = openSync(path, 'r')
    try {
      const events: SessionEvent[] = []
      let expected = this.firstSeq(directory, index)
      for (const frame of directory.frames.slice(index)) {
        for (const event of decodeBody(decodeFrameSync(fd, frame), expected)) {
          if (event.seq >= fromSeq && (toSeq === undefined || event.seq < toSeq)) events.push(event)
          expected = event.seq + 1
        }
        if (toSeq !== undefined && expected >= toSeq) break
      }
      return { events, endsAt: expected }
    } finally {
      closeSync(fd)
    }
  }
}
