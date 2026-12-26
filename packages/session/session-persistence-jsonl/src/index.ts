/**
 * JSONL durable session-persistence backend. It stores a header and contiguous
 * events in one append-only file per session, and delegates orchestration to
 * {@link PersistenceCoordinator}. Its side-effect-free locator returns the
 * absolute per-session log target before materialization.
 * @module @deepseek-ai/dsh-session-persistence-jsonl
 */

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { readdirSync, type Stats } from 'node:fs'
import { open, mkdir, readFile, readdir, realpath, link, rm, stat, truncate, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import { StringDecoder } from 'node:string_decoder'
import { randomBytes } from 'node:crypto'
import {
  DEFAULT_PREPARED_SESSION_CACHE_SIZE, DEFAULT_WRITE_BATCH_MAX_DELAY_MS, MAX_WRITE_BATCH_DELAY_MS,
  SessionPersistence, SessionPersistenceRevision, PersistenceCoordinator, SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  paginateRawEventPage, paginateSessionHistory, replacementCheckpointStart, CHECKPOINT_SEARCH_MESSAGE_BUDGET,
  type PersistenceBackend, type SessionLocation, type SessionPersistenceSnapshot,
  type SessionInspection, type SessionPersistenceRevision as PersistenceRevision, type SessionRawArtifact,
  type SessionHistoryPageRequest, type SessionHistoryPage, type SessionRawEventPage,
  type SessionRawEventPageRequest, type StoredHistoryPage, type StoredRawEventPage, type StoredPrefix,
  type StoredSuffix, type StoredWindow,
} from '@deepseek-ai/dsh-session-persistence'
import { decodeStorageRecord, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { EpochHeader, SessionEvent, SessionId, SessionHeader, SessionPreparation, SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import {
  encodeSegment, eventLines, logPath, logSuffix, parseHeaderMeta, projectDir, scanLog, sessionDir,
  SessionLogScanner, toHeaderLine,
  type JsonlCompression,
} from './format.ts'
import {
  compressZstdFrame, createZstdFrameDecoder, decodeZstdFramePrefix, decompressZstdFrame, scanZstdFrames,
} from './zstd.ts'
import type { ZstdDecodeSlice } from './zstd.ts'
import { SessionWriteLease } from './lease.ts'
import { LogFrames, readFrame, type FrameDirectory } from './frames.ts'
import {
  CHECKPOINT_VERSION, chainHash, chainOffset, checkpointPath, hashBytes, readCheckpoint, removeCheckpoint, writeCheckpoint,
} from './checkpoint.ts'
import { ensureDurableDirectoryWin32, publishNewFileWin32 } from './win32.ts'

export type { JsonlCompression } from './format.ts'
export { decodeZstdArtifact, isZstdArtifact } from './zstd.ts'

const DEFAULT_PACK_CHUNKS = true
const DEFAULT_COMPRESSION: JsonlCompression = 'zstd'

/** Decode complete storage records from a plaintext body in reverse order. */
function* reverseStorageRecords(body: Buffer): Generator<SessionEvent[]> {
  let end = body.length
  if (end > 0 && body[end - 1] !== 0x0A) {
    const newline = body.lastIndexOf(0x0A)
    if (newline === -1) return
    end = newline + 1
  }
  while (end > 0) {
    const lineEnd = end - 1
    const lineStart = body.lastIndexOf(0x0A, lineEnd - 1) + 1
    const line = body.subarray(lineStart, lineEnd)
    end = lineStart
    if (line.length === 0) continue
    const decoded = decodeStorageRecord(JSON.parse(line.toString('utf8')))
    yield decoded
  }
}

/** Select one backward page from reverse-decoded storage records. */
async function pageFromReverseRecords(
  records: Iterable<SessionEvent[]> | AsyncIterable<SessionEvent[]>,
  request: SessionHistoryPageRequest,
): Promise<SessionHistoryPage> {
  const selected: SessionEvent[][] = []
  const upper = request.beforeSeq
  let count = 0
  let cut = 0
  let lowestSeq = Number.MAX_SAFE_INTEGER
  let complete = false
  let checkpointCut: number | undefined
  const searchLimit = request.maxMessages + CHECKPOINT_SEARCH_MESSAGE_BUDGET
  for await (const record of records) {
    selected.unshift(record)
    const first = record[0] as SessionEvent
    lowestSeq = Math.min(lowestSeq, first.seq)
    const searching = upper === undefined
      && request.preferLatestCheckpoint === true
      && count < searchLimit
    if (checkpointCut !== undefined || (count >= request.maxMessages && !searching)) {
      complete = lowestSeq <= cut
      if (complete) break
      continue
    }
    for (let index = record.length - 1; index >= 0; index -= 1) {
      const event = record[index] as SessionEvent
      if (upper !== undefined && event.seq >= upper) continue
      // A checkpoint may sit just past the message quota, so the search passes
      // it by CHECKPOINT_SEARCH_MESSAGE_BUDGET messages — never to the head.
      // Searching to the head reverse-decoded whole compaction-free artifacts
      // (measured 16s+ on a 203k-event log) on every title click.
      if (upper === undefined && request.preferLatestCheckpoint === true && count < searchLimit) {
        checkpointCut = replacementCheckpointStart(event)
        if (checkpointCut !== undefined) {
          cut = checkpointCut
          complete = lowestSeq <= cut
          break
        }
      }
      if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
      if (!isAppendSurfaceEvent(event)) continue
      count += 1
      if (count > request.maxMessages) continue
      const sources = (event as { sourceEventSeqs?: number[] }).sourceEventSeqs
      cut = event.seq
      if (sources !== undefined) {
        for (const source of sources) {
          if (source < cut) cut = source
        }
      }
      if (
        count >= request.maxMessages
        && !(upper === undefined && request.preferLatestCheckpoint === true)
      ) {
        complete = lowestSeq <= cut
        break
      }
    }
    if (complete) break
  }
  if (count < request.maxMessages && checkpointCut === undefined) cut = 0
  return {
    events: selected.flat().filter(event => event.seq >= cut && (upper === undefined || event.seq < upper)),
    hasMore: cut > 0,
  }
}

/** Select one bounded raw-event page from reverse-decoded storage records. */
async function rawEventPageFromReverseRecords(
  records: Iterable<SessionEvent[]> | AsyncIterable<SessionEvent[]>,
  request: SessionRawEventPageRequest,
): Promise<SessionRawEventPage> {
  const selected: SessionEvent[] = []
  const upper = request.beforeSeq
  for await (const record of records) {
    for (let index = record.length - 1; index >= 0; index -= 1) {
      const event = record[index] as SessionEvent
      if (upper !== undefined && event.seq >= upper) continue
      selected.push(event)
      if (selected.length > request.maxEvents) {
        return { events: selected.slice(0, request.maxEvents).reverse(), hasMore: true }
      }
    }
  }
  return { events: selected.reverse(), hasMore: false }
}
/**
 * Internal scheduling constant, not deployment configuration: the main-thread
 * time budget for decoding and parsing session-log slices. A slice holds at
 * most 1 MiB of plaintext, so a budget overrun costs at most one more slice
 * before the reader yields the event loop.
 */
const LOG_SLICE_BUDGET_MS = 16

/** The plaintext of each decode slice after the header frame, in log order. */
function* slicePlaintexts(slices: Iterable<ZstdDecodeSlice>): Generator<Buffer, void, void> {
  for (const slice of slices) yield slice.plaintext
}

/** Assert that the independently decodable first frame contains only the header record. */
function assertZstdHeaderFrame(plaintext: Buffer): void {
  if (plaintext.length === 0 || plaintext.indexOf(0x0A) !== plaintext.length - 1) {
    throw new Error('corrupt Zstandard session log: first frame is not exactly one header line')
  }
}

/** Loader schema for the JSONL artifact's physical encoding. */
export const JsonlCompressionSchema: z<JsonlCompression> = z.union([
  z.const('zstd'),
  z.const('none'),
]).default(DEFAULT_COMPRESSION)

/** Plugin config: where the JSONL backend keeps its session logs, and the packed-row write switch. */
export interface Config {
  /**
   * Root directory for all session files. Required (no default): a default of
   * `process.cwd()` would scatter session files as the process's cwd changes
   * (bash calls, subprocesses). Sessions group under human-readable project
   * directories, then per-session directories. An existing root must be a
   * readable directory; an absent root is created on first materialization.
   */
  root: string
  /**
   * Write runs of consecutive `assistant/chunk` delta events as packed
   * `text-chunks`/`reasoning-chunks`/`tool-call-chunks` rows (lossless,
   * ~60% smaller logs measured on a real session). Defaults to true; false
   * keeps one `SessionEvent` per line for diagnostics. Reading packed rows is
   * unconditional: a log's layout never depends on this switch.
   */
  packChunks?: boolean
  /** Physical encoding; defaults to checksummed Zstandard frames. */
  compression?: JsonlCompression
  /** Maximum cold Session preparations retained for history-to-resume reuse. */
  preparedSessionCacheSize?: number
  /** Fixed live-event coalescing window; not a backend completion deadline. */
  writeBatchMaxDelayMs?: number
}

/** Opaque coordinator token for replacing bytes recovered from a torn frame. */
interface JsonlTornMarker {
  truncateTo: number
  recovered: readonly SessionEvent[]
}

interface FileRevisionIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

/** Build the listing cache key of one log from its plain stat: any append, rewrite, or replacement moves it. */
function statIdentity(identity: Stats): string {
  return [identity.dev, identity.ino, identity.size, identity.mtimeMs, identity.ctimeMs].join(':')
}

/** Build the source-qualified revision shared by full and lightweight reads. */
function fileRevision(identity: FileRevisionIdentity): PersistenceRevision {
  return SessionPersistenceRevision([
    identity.dev,
    identity.ino,
    identity.size,
    identity.mtimeNs,
    identity.ctimeNs,
  ].join(':'))
}

/** Whether a filesystem error means absence; every non-ENOENT failure must surface. */
function isENOENT(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * The JSONL persistence backend. Load as a plugin; it registers as
 * `ctx.sessionPersistence` and (via the coordinator) installs the write-path
 * listeners. Its torn-tail marker carries the byte offset and any events
 * recovered from an incomplete final Zstandard frame.
 */
export class JsonlSessionPersistence extends SessionPersistence implements PersistenceBackend<JsonlTornMarker> {
  override readonly supportsRawArtifacts = true

  static inject = ['sessions']

  static Config: z<Config> = z.object({
    root: z.string().required(),
    packChunks: z.boolean().default(DEFAULT_PACK_CHUNKS),
    compression: JsonlCompressionSchema,
    preparedSessionCacheSize: z.number().step(1).min(1).default(DEFAULT_PREPARED_SESSION_CACHE_SIZE),
    writeBatchMaxDelayMs: z.number().step(1).min(1).max(MAX_WRITE_BATCH_DELAY_MS)
      .default(DEFAULT_WRITE_BATCH_MAX_DELAY_MS),
  })

  /**
   * Backend label for coordinator diagnostics and effects. It shadows
   * `Service.name` without changing the service key captured by the base
   * constructor.
   */
  override readonly name = 'session-persistence-jsonl'

  private root: string
  private packChunks: boolean
  private compression: JsonlCompression
  private coordinator: PersistenceCoordinator<JsonlTornMarker>
  private rootEncodingCheck: Promise<void> | undefined
  /** Held cross-process write leases, one per session this backend has written. */
  private readonly leases = new Map<SessionId, SessionWriteLease>()
  /** Parsed header of each listed log, valid until the log's stat identity moves. */
  private readonly listedHeaders = new Map<string, { identity: string; header: SessionHeader | undefined }>()
  /** Frame directories and on-demand reads of the logs this backend serves. */
  private readonly frames = new LogFrames()
  /** Log path of each session restored through a window, for the synchronous resolver hooks. */
  private readonly windowPaths = new Map<SessionId, string>()

  constructor(ctx: Context, public config: Config) {
    super(ctx)
    // Resolve once so later process.cwd() changes cannot split one backend across roots.
    this.root = resolve(config.root)
    // Programmatic wrappers may construct the backend without Schemastery normalization.
    const preparedSessionCacheSize = config.preparedSessionCacheSize
      ?? DEFAULT_PREPARED_SESSION_CACHE_SIZE
    const writeBatchMaxDelayMs = config.writeBatchMaxDelayMs
      ?? DEFAULT_WRITE_BATCH_MAX_DELAY_MS
    this.packChunks = config.packChunks ?? DEFAULT_PACK_CHUNKS
    this.compression = config.compression ?? DEFAULT_COMPRESSION
    this.assertUsableRoot()
    this.coordinator = new PersistenceCoordinator<JsonlTornMarker>(this.ctx, this, {
      preparedSessionCacheSize,
      writeBatchMaxDelayMs,
    })
  }

  // Each backend keeps the typed service API beside its storage hooks;
  // extracting these trivial forwards would add an inheritance layer.
  /* jscpd:ignore-start */
  // --- SessionPersistence service API (delegated to the coordinator) ---

  /** Resolve the absolute target path without touching the filesystem. */
  locate(meta: SessionHeader): SessionLocation {
    return { kind: 'jsonl', path: logPath(this.root, meta.cwd, meta.id, this.compression) }
  }

  create(meta: SessionHeader): Promise<void> {
    return this.coordinator.create(meta)
  }

  append(id: SessionId, events: readonly SessionEvent[]): Promise<void> {
    return this.coordinator.append(id, events)
  }

  delete(id: SessionId): Promise<boolean> {
    return this.coordinator.delete(id)
  }

  override prepare(id: SessionId, signal?: AbortSignal): Promise<SessionPreparation> {
    return this.coordinator.prepare(id, signal)
  }

  load(id: SessionId): Promise<SessionInspection> {
    return this.coordinator.load(id)
  }

  inspect(id: SessionId, signal?: AbortSignal): Promise<SessionInspection> {
    return this.coordinator.inspect(id, signal)
  }

  // The coordinator reads a suffix through this backend's `loadStoredFrom`
  // hook on Zstandard logs and skips forward on plain ones.
  readFrom(id: SessionId, fromSeq: number, signal?: AbortSignal): Promise<{ meta: SessionHeader; events: SessionEvent[] }> {
    return this.coordinator.readFrom(id, fromSeq, signal)
  }

  override readRequestHeader(id: SessionId, signal?: AbortSignal): Promise<EpochHeader | undefined> {
    return this.coordinator.readRequestHeader(id, signal)
  }

  override readHistoryPage(
    id: SessionId,
    request: SessionHistoryPageRequest,
    signal?: AbortSignal,
  ): Promise<SessionHistoryPage & { readonly meta: SessionHeader }> {
    return this.coordinator.readHistoryPage(id, request, signal)
  }

  override readRawEventPage(
    id: SessionId,
    request: SessionRawEventPageRequest,
    signal?: AbortSignal,
  ): Promise<StoredRawEventPage> {
    return this.coordinator.readRawEventPage(id, request, signal)
  }

  // One method serves both public `list` and the backend hook; delegating it to
  // the coordinator would call this hook recursively.

  /* jscpd:ignore-end */
  // --- PersistenceBackend hooks (the file-bytes storage primitives) ---

  /** Read a stored prefix by id across all project directories when cwd is unknown. */
  async loadStored(id: SessionId, signal?: AbortSignal): Promise<StoredPrefix<JsonlTornMarker> | undefined> {
    signal?.throwIfAborted()
    await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const path = await this.findLog(id, signal)
    if (path === undefined) return undefined
    return this.readPrefix(path, id, signal)
  }

  /**
   * Read a backward page by decoding storage records from the artifact tail.
   * A Zstandard log yields its frames newest first, so only the records needed
   * to locate the message boundary are read and decoded.
   */
  async loadHistoryPage(
    id: SessionId,
    request: SessionHistoryPageRequest,
    signal?: AbortSignal,
  ): Promise<StoredHistoryPage | undefined> {
    signal?.throwIfAborted()
    await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const path = await this.findLog(id, signal)
    if (path === undefined) return undefined
    try {
      const { meta, records } = await this.reverseRecords(path, id, signal)
      return { meta, ...await pageFromReverseRecords(records, request) }
    } catch {
      if (signal?.aborted) signal.throwIfAborted()
      // Preserve the existing full-prefix validation and torn-tail behavior
      // for malformed or legacy records that the bounded reader cannot decode.
      const stored = await this.readPrefix(path, id, signal)
      return { meta: stored.meta, ...paginateSessionHistory(stored.events, request) }
    }
  }

  /**
   * Read a bounded raw-event page by decoding only the newest records needed
   * for the requested sequence window.
   */
  async loadRawEventPage(
    id: SessionId,
    request: SessionRawEventPageRequest,
    signal?: AbortSignal,
  ): Promise<StoredRawEventPage | undefined> {
    signal?.throwIfAborted()
    await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const path = await this.findLog(id, signal)
    if (path === undefined) return undefined
    try {
      const { meta, records } = await this.reverseRecords(path, id, signal)
      return { meta, ...await rawEventPageFromReverseRecords(records, request) }
    } catch {
      if (signal?.aborted) signal.throwIfAborted()
      const stored = await this.readPrefix(path, id, signal)
      return { meta: stored.meta, ...paginateRawEventPage(stored.events, request) }
    }
  }

  /**
   * Newest-first storage records of a log with its parsed header. A plain log
   * is read whole; a Zstandard log is read one frame at a time from its tail.
   * @param path - log file to read.
   * @param id - the session the log must belong to.
   * @param signal - optional cancellation observed between frames.
   * @returns the header and the reversed record stream.
   */
  private async reverseRecords(
    path: string,
    id: SessionId,
    signal?: AbortSignal,
  ): Promise<{ meta: SessionHeader; records: Iterable<SessionEvent[]> | AsyncIterable<SessionEvent[]> }> {
    if (this.compression === 'none') {
      const { buffer } = await this.readStableFile(path, signal)
      const headerEnd = buffer.indexOf(0x0A)
      if (headerEnd === -1) throw new Error('empty or header-less session log')
      return {
        meta: this.headerOf(buffer.subarray(0, headerEnd).toString('utf8'), path, id),
        records: reverseStorageRecords(buffer.subarray(headerEnd + 1)),
      }
    }
    const directory = await this.frames.directory(path, signal)
    const headerFrame = directory.frames[0]
    if (headerFrame === undefined) throw new Error('empty or header-less Zstandard session log')
    const meta = this.headerOf((await this.frames.decodeFrame(path, headerFrame)).subarray(0, -1).toString('utf8'), path, id)
    return {
      meta,
      records: (async function* () {
        const handle = await open(path, 'r')
        try {
          for (const frame of directory.frames.slice(1).reverse()) {
            signal?.throwIfAborted()
            yield* reverseStorageRecords(await decompressZstdFrame(await readFrame(handle, frame)))
          }
        } finally {
          await handle.close()
        }
      })(),
    }
  }

  private headerOf(line: string, path: string, id: SessionId): SessionHeader {
    const meta = parseHeaderMeta(line)
    if (meta === undefined || meta.id !== id) throw new Error(`corrupt session log: invalid header line in "${path}"`)
    return meta
  }

  /**
   * Read one log's stat-derived revision without loading its event bytes.
   * Resolving an id with unknown cwd still scans the project directories.
   */
  async readStoredRevision(id: SessionId, signal?: AbortSignal): Promise<PersistenceRevision | undefined> {
    signal?.throwIfAborted()
    await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const path = await this.findLog(id, signal)
    if (path === undefined) return undefined
    try {
      const identity = await stat(path, { bigint: true })
      signal?.throwIfAborted()
      return fileRevision(identity)
    } catch (error: unknown) {
      signal?.throwIfAborted()
      if (isENOENT(error)) return undefined
      throw error
    }
  }

  // --- window hooks: a completed turn lets a cold open start at its boundary ---

  /**
   * Read the stored events from `fromSeq` to the end. A Zstandard log decodes
   * only the frames from the one that holds `fromSeq`; a plain log is read
   * whole and cut at the sequence.
   */
  async loadStoredFrom(id: SessionId, fromSeq: number, signal?: AbortSignal): Promise<StoredSuffix | undefined> {
    signal?.throwIfAborted()
    await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const path = await this.findLog(id, signal)
    if (path === undefined) return undefined
    if (this.compression !== 'zstd') {
      const stored = await this.readPrefix(path, id, signal)
      return { meta: stored.meta, events: stored.events.filter(event => event.seq >= fromSeq) }
    }
    const { directory } = await this.stableDirectory(path, signal)
    const index = this.frames.frameIndexFor(directory, fromSeq)
    if (index < 1) return { meta: await this.headerFrom(path, directory, id, signal), events: [] }
    const meta = await this.headerFrom(path, directory, id, signal)
    return { meta, events: (await this.frames.suffix(path, directory, index, fromSeq, signal)).events }
  }

  /**
   * The window of a recorded completed turn: the record is accepted only when
   * the bytes before the window still hash to it and the tail is intact, so a
   * damaged or stale record is a cache miss that leads to a complete replay.
   */
  async loadStoredWindow(id: SessionId, signal?: AbortSignal): Promise<StoredWindow<JsonlTornMarker> | undefined> {
    signal?.throwIfAborted()
    await this.ensureRootEncoding()
    if (this.compression !== 'zstd') return undefined
    const path = await this.findLog(id, signal)
    if (path === undefined) return undefined
    const record = await readCheckpoint(checkpointPath(path))
    if (record === undefined || record.sessionId !== id) return undefined
    const { directory, revision } = await this.stableDirectory(path, signal)
    if (directory.torn) return undefined
    const start = this.frames.windowStart(directory, record.baseSeq)
    if (start.prefixBytes !== record.prefixBytes) return undefined
    if (chainOffset(start.prefixBytes) !== record.chainBytes) return undefined
    if (await hashBytes(path, record.chainBytes, start.prefixBytes, record.chainHash) !== record.prefixHash) return undefined
    const meta = await this.headerFrom(path, directory, id, signal)
    const read = await this.frames.suffix(path, directory, start.index, record.baseSeq, signal)
    // An empty window is valid only exactly at the end of the stored events.
    if (read.events.length === 0 ? read.endsAt !== record.baseSeq : read.events[0]?.seq !== record.baseSeq) return undefined
    this.windowPaths.set(id, path)
    return { meta, revision, events: read.events, baseSeq: record.baseSeq, surface: record.boundary.surface, boundary: record.boundary }
  }

  /** Absolute lookup for a live windowed session: one frame is located and decoded. */
  readStoredEventAt(id: SessionId, seq: number): SessionEvent | undefined {
    const path = this.windowPaths.get(id)
    if (path === undefined || !Number.isSafeInteger(seq) || seq < 0) return undefined
    const directory = this.frames.directorySync(path)
    const index = this.frames.frameIndexFor(directory, seq)
    if (index < 1) return undefined
    const event = this.frames.rangeSync(path, directory, index, seq, seq + 1).events[0]
    return event?.seq === seq ? event : undefined
  }

  /** Stream a stretch of stored events for a live windowed session, decoding each frame once. */
  readStoredRange(id: SessionId, fromSeq: number, toSeq: number, visit: (event: SessionEvent) => void): void {
    const path = this.windowPaths.get(id)
    if (path === undefined) throw new Error(`session "${id}" was not restored through a window`)
    const directory = this.frames.directorySync(path)
    const index = this.frames.frameIndexFor(directory, fromSeq)
    if (index < 1) return
    for (const event of this.frames.rangeSync(path, directory, index, fromSeq, toSeq).events) visit(event)
  }

  /**
   * Record a completed turn once its events are stored. The chain hash of the
   * bytes before the window extends the log's earlier record when there is
   * one, so each byte is hashed once into the chain.
   */
  async writeCheckpoint(id: SessionId, boundary: SessionTurnBoundary, meta: SessionHeader): Promise<void> {
    await this.ensureRootEncoding()
    if (this.compression !== 'zstd') return
    const path = logPath(this.root, meta.cwd, meta.id, this.compression)
    const { directory } = await this.stableDirectory(path)
    if (directory.torn) return
    // The first completed turn ends at sequence 1 at the earliest; nothing before it is a window.
    if (boundary.baseSeq < 1) return
    const start = this.frames.windowStart(directory, boundary.baseSeq)
    const previous = await readCheckpoint(checkpointPath(path))
    const chainBytes = chainOffset(start.prefixBytes)
    const linked = await chainHash(path, chainBytes, previous?.sessionId === id ? previous : undefined)
    await writeCheckpoint(checkpointPath(path), {
      version: CHECKPOINT_VERSION,
      sessionId: id,
      baseSeq: boundary.baseSeq,
      prefixBytes: start.prefixBytes,
      chainBytes,
      chainHash: linked,
      prefixHash: await hashBytes(path, chainBytes, start.prefixBytes, linked),
      boundary,
    })
  }

  /** Parse and check the header frame of a directory's log. */
  private async headerFrom(path: string, directory: FrameDirectory, id: SessionId, signal?: AbortSignal): Promise<SessionHeader> {
    const headerFrame = directory.frames[0]
    if (headerFrame === undefined) throw new Error('empty or header-less Zstandard session log')
    signal?.throwIfAborted()
    return this.headerOf((await this.frames.decodeFrame(path, headerFrame)).subarray(0, -1).toString('utf8'), path, id)
  }

  /**
   * The directory and revision of one unchanged file state. A writer appending
   * between the two stats would describe a different file, so the read repeats.
   */
  private async stableDirectory(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ directory: FrameDirectory; revision: PersistenceRevision }> {
    for (;;) {
      signal?.throwIfAborted()
      const before = await stat(path, { bigint: true })
      const directory = await this.frames.directory(path, signal)
      signal?.throwIfAborted()
      const after = await stat(path, { bigint: true })
      if (before.size === after.size && before.mtimeNs === after.mtimeNs && Number(after.size) === directory.size) {
        return { directory, revision: fileRevision(after) }
      }
    }
  }

  /**
   * Read a session's stored artifact text verbatim: the durable file bytes
   * decoded from this backend's physical encoding (complete zstd frames
   * concatenated, or UTF-8 plaintext). The content is the exact JSONL text the
   * backend wrote — never a reconstruction from parsed events — so packed-
   * chunk rows, key order, and line breaks survive byte-for-byte. A torn
   * final frame is omitted, matching the committed-prefix semantics of every
   * other read.
   * @param id - the persisted session to read.
   * @param signal - optional cancellation for the stat/read/decode work.
   * @returns the raw artifact text plus the header parsed from its own first
   * line, or `undefined` when the session has no stored artifact.
   */
  override async readRaw(id: SessionId, signal?: AbortSignal): Promise<SessionRawArtifact | undefined> {
    signal?.throwIfAborted()
    await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const path = await this.findLog(id, signal)
    if (path === undefined) return undefined
    const { buffer } = await this.readStableFile(path, signal)
    let content: string
    if (this.compression === 'zstd') {
      content = await this.readZstdText(buffer, signal)
    } else {
      content = buffer.toString('utf8')
    }
    const meta = parseHeaderMeta(content.split('\n', 1)[0] as string)
    if (meta === undefined || meta.id !== id) {
      throw new Error(`corrupt session log: invalid header line in "${path}"`)
    }
    // The logical artifact name is `session.jsonl` regardless of the physical
    // encoding suffix (`.jsonl.zstd` marks compression only).
    return { meta, filename: 'session.jsonl', content }
  }

  /**
   * Decode the complete frames of a Zstandard log to text, yielding to the
   * event loop between slices. A UTF-8 sequence may straddle two slices, so
   * one decoder carries the partial bytes across.
   * @param buffer - the stable bytes of the log.
   * @param signal - optional cancellation observed between slices.
   * @returns the concatenated plaintext of every complete frame.
   */
  private async readZstdText(buffer: Buffer, signal?: AbortSignal): Promise<string> {
    const { frames } = scanZstdFrames(buffer)
    if (frames.length === 0) throw new Error('empty or header-less Zstandard session log')
    const decoder = createZstdFrameDecoder()
    const text = new StringDecoder('utf8')
    const parts: string[] = []
    try {
      await this.consumeSlices(slicePlaintexts(decoder.decodeSlices(buffer, frames)), (slice) => {
        parts.push(text.write(slice))
      }, signal)
    } finally {
      decoder.close()
    }
    parts.push(text.end())
    return parts.join('')
  }

  /**
   * Consume log slices on the main thread while keeping the event loop
   * responsive: once a slice ends past the time budget, yield once and observe
   * cancellation before the next slice.
   * @param slices - plaintext slices in log order.
   * @param consume - synchronous consumer of one slice, called before the next one is produced.
   * @param signal - optional cancellation observed before the first slice and after each yield.
   */
  private async consumeSlices(
    slices: Iterable<Buffer>,
    consume: (slice: Buffer) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    let deadline = performance.now() + LOG_SLICE_BUDGET_MS
    for (const slice of slices) {
      consume(slice)
      if (performance.now() < deadline) continue
      await scheduler.yield()
      signal?.throwIfAborted()
      deadline = performance.now() + LOG_SLICE_BUDGET_MS
    }
  }

  /**
   * Read a file's bytes under a revision-stable loop: a writer appending
   * between stat and readFile would yield a torn physical file, so retry
   * while the stat revision changes.
   * @param path - the artifact file to read.
   * @param signal - optional cancellation for the stat/read work.
   * @returns the stable bytes and the revision that matched both stats.
   */
  private async readStableFile(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ buffer: Buffer; revision: PersistenceRevision }> {
    for (;;) {
      signal?.throwIfAborted()
      const before = fileRevision(await stat(path, { bigint: true }))
      const buffer = await readFile(path, { signal })
      signal?.throwIfAborted()
      const after = fileRevision(await stat(path, { bigint: true }))
      if (before === after) return { buffer, revision: after }
    }
  }

  /**
   * Read a stored prefix and convert torn-tail state to the opaque marker the
   * coordinator can round-trip without knowing the physical encoding.
   */
  private async readPrefix(
    path: string,
    expectedId?: SessionId,
    signal?: AbortSignal,
  ): Promise<StoredPrefix<JsonlTornMarker>> {
    const { buffer, revision } = await this.readStableFile(path, signal)
    let prefix: Omit<StoredPrefix<JsonlTornMarker>, 'revision'>
    try {
      if (this.compression === 'zstd') {
        prefix = await this.readZstdPrefix(buffer, signal)
      } else {
        signal?.throwIfAborted()
        const { meta, events, committedBytes } = scanLog(buffer)
        signal?.throwIfAborted()
        prefix = {
          meta,
          events,
          ...committedBytes < buffer.byteLength
            ? { tornMarker: { truncateTo: committedBytes, recovered: [] } }
            : {},
        }
      }
    } catch (error: unknown) {
      // A parse-time format refusal predates any SessionHeader, so the
      // coordinator's locate-based enrichment cannot run; attach the artifact
      // this read actually refused.
      if (error instanceof SessionFormatUnsupportedError && error.location === undefined) {
        throw new SessionFormatUnsupportedError(`${error.message} (raw log: ${path})`, { kind: 'jsonl', path })
      }
      throw error
    }
    signal?.throwIfAborted()
    await this.assertStoredIdentity(path, prefix.meta, expectedId, signal)
    signal?.throwIfAborted()
    return { ...prefix, revision }
  }

  /** Decode complete frames and retain complete JSONL records from a torn final frame. */
  private async readZstdPrefix(
    buffer: Buffer,
    signal?: AbortSignal,
  ): Promise<Omit<StoredPrefix<JsonlTornMarker>, 'revision'>> {
    signal?.throwIfAborted()
    const { frames, tornStart } = scanZstdFrames(buffer)
    signal?.throwIfAborted()
    if (frames.length === 0) throw new Error('empty or header-less Zstandard session log')

    const decoder = createZstdFrameDecoder()
    try {
      const slices = decoder.decodeSlices(buffer, frames)
      // The header record outlives the decoder's reused output buffer, so its
      // slices are copied; a header larger than one slice arrives in several.
      const headerParts: Buffer[] = []
      for (;;) {
        // A `break` out of for-of would close the slice iterator, so the
        // header frame is pulled by hand to leave the event frames in place.
        const next = slices.next()
        /* v8 ignore next -- a non-empty structural frame list makes the decoder yield its first frame or throw. */
        if (next.done) throw new Error('empty or header-less Zstandard session log')
        headerParts.push(Buffer.from(next.value.plaintext))
        if (next.value.endOfFrame) break
      }
      const headerRecord = Buffer.concat(headerParts)
      assertZstdHeaderFrame(headerRecord)
      const scanner = new SessionLogScanner(headerRecord)
      await this.consumeSlices(slicePlaintexts(slices), (slice) => {
        scanner.write(slice)
      }, signal)

      const complete = scanner.checkpoint()
      if (complete.committedBytes !== complete.inputBytes) {
        throw new Error('corrupt Zstandard session log: complete frame contains a torn JSONL record')
      }
      if (tornStart === undefined) {
        const prefix = scanner.finish()
        return { meta: prefix.meta, events: prefix.events }
      }

      signal?.throwIfAborted()
      const recoveredPlaintext = decodeZstdFramePrefix(buffer.subarray(tornStart))
      signal?.throwIfAborted()
      if (recoveredPlaintext !== undefined) scanner.write(recoveredPlaintext)
      const recoveredPrefix = scanner.finish()
      signal?.throwIfAborted()
      return {
        meta: recoveredPrefix.meta,
        events: recoveredPrefix.events,
        tornMarker: {
          truncateTo: tornStart,
          recovered: recoveredPrefix.events.slice(complete.eventCount),
        },
      }
    } catch (error) {
      /* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent */
      if (signal?.aborted) signal.throwIfAborted()
      throw error
    } finally {
      decoder.close()
    }
  }

  /** Durably append a batch, lazily materializing the file when not yet present. */
  async appendBatch(meta: SessionHeader, events: readonly SessionEvent[], isMaterialized: boolean): Promise<void> {
    await this.ensureRootEncoding()
    await this.ensureLease(meta)
    if (isMaterialized) {
      await this.appendLines(meta, events)
    } else {
      await this.materialize(meta, events)
    }
  }

  /**
   * Make a crash repair durable: truncate a torn tail, restore the complete
   * events it had already flushed as a fresh frame, then append synthetic
   * closers. Separate fsync'd steps — the seam does not require this to be
   * atomic.
   */
  async commitRepair(
    meta: SessionHeader,
    tornMarker: JsonlTornMarker | undefined,
    closers: readonly SessionEvent[],
  ): Promise<void> {
    if (tornMarker !== undefined || closers.length > 0) await this.ensureLease(meta)
    if (tornMarker !== undefined) {
      await this.repair(meta, tornMarker.truncateTo)
      if (tornMarker.recovered.length > 0) await this.appendLines(meta, tornMarker.recovered)
    }
    if (closers.length > 0) await this.appendLines(meta, closers)
  }

  /** Remove the exact validated log file; shared attachment objects are outside this backend. */
  async deleteStored(id: SessionId): Promise<boolean> {
    await this.ensureRootEncoding()
    const path = await this.findLog(id)
    if (path === undefined) return false
    // Deletion is a write: exclusion applies, and a foreign lease refuses it
    // before anything is removed. A lease this backend already holds is
    // reused (a second descriptor could not take it); the coordinator's
    // release hook drops it after the state goes away.
    /* v8 ignore start -- Windows native coverage uses a semaphore, not POSIX lock-file deletion. */
    /* c8 ignore start */
    const held = this.leases.get(id)
    const lease = held ?? await SessionWriteLease.acquire(dirname(path), id)
    try {
      await this.readPrefix(path, id)
      try {
        await unlink(path)
      } catch (error: unknown) {
        if (isENOENT(error)) return false
        throw error
      }
      this.windowPaths.delete(id)
      await removeCheckpoint(checkpointPath(path))
      if (process.platform !== 'win32') await this.syncDirPosix(dirname(path))
      return true
    } finally {
      if (held === undefined) await lease.release()
    }
    /* c8 ignore stop */
    /* v8 ignore stop */
  }

  /**
   * Drop and release this backend's write lease for one session, as the
   * coordinator requests after the id's state retires or deletes.
   * @param id - session identity whose lease this backend holds, if any.
   */
  async releaseWriteOwnership(id: SessionId): Promise<void> {
    const lease = this.leases.get(id)
    if (lease === undefined) return
    this.leases.delete(id)
    await lease.release()
  }

  /**
   * Release every lease still held at teardown (sessions written through the
   * ownerless public API keep theirs until dispose). Each lease leaves the
   * map before its release so one failure cannot wedge the rest.
   * @throws {AggregateError} naming each lease whose release failed.
   */
  async close(): Promise<void> {
    const failures: unknown[] = []
    for (const [id, lease] of [...this.leases]) {
      this.leases.delete(id)
      try {
        await lease.release()
      } catch (error: unknown) {
        failures.push(error)
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'session write-lease release failed')
  }

  /**
   * Hold this session's cross-process write lease from its first durable write
   * onward: refuse an opposite-encoding artifact before creating anything (the
   * official ordering), then take the kernel lock once and cache it. Contention
   * with another live process surfaces as `SessionAlreadyOwnedError`.
   * @param meta - header identifying the session about to be written.
   */
  private async ensureLease(meta: SessionHeader): Promise<SessionWriteLease> {
    const held = this.leases.get(meta.id)
    if (held !== undefined) return held
    await this.rejectOppositeArtifact(meta.cwd, meta.id)
    const lease = await SessionWriteLease.acquire(sessionDir(this.root, meta.cwd, meta.id), meta.id)
    this.leases.set(meta.id, lease)
    return lease
  }

  /** List valid unique stored sessions' metadata (header line only — no full-log parse). */
  async list(signal?: AbortSignal): Promise<SessionHeader[]> {
    return (await this.listArtifacts(signal)).map(artifact => artifact.header)
  }

  /** List metadata plus a stat-derived identity for each append-only log. */
  async listSnapshots(signal?: AbortSignal): Promise<SessionPersistenceSnapshot[]> {
    const snapshots: SessionPersistenceSnapshot[] = []
    for (const artifact of await this.listArtifacts(signal)) {
      signal?.throwIfAborted()
      try {
        const identity = await stat(artifact.path, { bigint: true })
        signal?.throwIfAborted()
        snapshots.push({
          header: artifact.header,
          revision: fileRevision(identity),
        })
      } catch (error: unknown) {
        signal?.throwIfAborted()
        if (!isENOENT(error)) throw error
      }
    }
    signal?.throwIfAborted()
    return snapshots
  }

  private async listArtifacts(signal?: AbortSignal): Promise<Array<{ header: SessionHeader; path: string }>> {
    signal?.throwIfAborted()
    const paths = await this.listCheckedLogs(signal)
    // Read only headers so listing scales with session count, not log size.
    // A corrupt compressed header frame isolates to its Session: omit it
    // from discovery while header I/O errors and cancellation propagate.
    const firsts = await Promise.all(paths.map(async (path) => {
      try {
        return await this.listedHeader(path, signal)
      } catch (error: unknown) {
        if (error instanceof SessionPersistenceCorruptionError) return undefined
        throw error
      }
    }))
    for (const path of this.listedHeaders.keys()) {
      if (!paths.includes(path)) this.listedHeaders.delete(path)
    }
    const artifacts: Array<{ header: SessionHeader; path: string }> = []
    const ids = new Set<SessionId>()
    for (const [index, path] of paths.entries()) {
      const meta = firsts[index]
      if (meta === undefined) continue // empty, half-written, or corrupt-headed file
      await this.assertStoredIdentity(path, meta, undefined, signal)
      if (ids.has(meta.id)) {
        throw new Error(`duplicate JSONL session id "${meta.id}" appears in multiple project directories`)
      }
      ids.add(meta.id)
      artifacts.push({ header: meta, path })
    }
    signal?.throwIfAborted()
    return artifacts
  }

  /**
   * The parsed header of one listed log.
   *
   * A log is append-only, so its first line stays the same for as long as the
   * file's stat identity does; a repeated listing reuses that header instead
   * of opening and decoding the file again. A log that changed is read once more.
   */
  private async listedHeader(path: string, signal?: AbortSignal): Promise<SessionHeader | undefined> {
    signal?.throwIfAborted()
    const identity = statIdentity(await stat(path))
    const cached = this.listedHeaders.get(path)
    if (cached !== undefined && cached.identity === identity) return cached.header
    const first = this.compression === 'zstd'
      ? await this.readFirstZstdLine(path, signal)
      : await this.readFirstLine(path, signal)
    const header = first === undefined ? undefined : parseHeaderMeta(first)
    this.listedHeaders.set(path, { identity, header })
    return header
  }

  // --- materialization / append / repair (file mechanics) ---

  /** Atomically write the header line + first batch (temp-write, fsync, publish). */
  private async materialize(meta: SessionHeader, events: readonly SessionEvent[]): Promise<void> {
    const project = projectDir(this.root, meta.cwd)
    const dir = sessionDir(this.root, meta.cwd, meta.id)
    const finalPath = logPath(this.root, meta.cwd, meta.id, this.compression)
    await this.rejectOppositeArtifact(meta.cwd, meta.id)
    const content = await this.encodeMaterialization(meta, events)
    /* v8 ignore next -- native Windows coverage exercises this platform dispatch; Linux covers the POSIX peer */
    if (process.platform === 'win32') {
      await this.materializeWin32(project, dir, finalPath, meta.id, content)
    } else {
      await this.materializePosix(project, dir, finalPath, meta.id, content)
    }
  }

  /* v8 ignore start -- Windows uses the Win32 durable-publish path; POSIX coverage exercises this peer. */
  private async materializePosix(
    project: string,
    dir: string,
    finalPath: string,
    id: SessionId,
    content: Buffer | string,
  ): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    await this.syncDirPosix(dirname(this.root))
    await mkdir(project, { recursive: true, mode: 0o700 })
    await this.syncDirPosix(this.root)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await this.syncDirPosix(project)
    await this.rejectExistingLog(finalPath, id)
    const tmp = await this.writeSyncedTempFile(finalPath, content)
    // Publish via link()+unlink(), NOT rename(): link fails with EEXIST if the
    // final path already exists, so two processes materializing the same id
    // concurrently cannot clobber each other. rename() would silently overwrite.
    let linked = false
    try {
      await link(tmp, finalPath)
      linked = true
    } finally {
      // Remove an unpublished temp on failure. After publication, defer cleanup
      // until the directory entry is durable so cleanup cannot reject a live log.
      /* v8 ignore next -- link failure is the TOCTOU/IO race guarded above; not reachable in test */
      if (!linked) await rm(tmp, { force: true })
    }
    // link() succeeded — the log is published. fsync the directory so the new
    // entry survives a power loss: the new link is not crash-durable until the
    // parent directory's metadata is synced.
    await this.syncDirPosix(dir)
    // Best-effort temp cleanup: the log is already published and durable, so a
    // failure to remove the (now-redundant) temp hard link must NOT reject the
    // append. Swallow only the rm failure; nothing else of consequence runs here.
    try {
      await rm(tmp, { force: true })
    } catch {
      /* v8 ignore next -- redundant temp link; publish already durable, rm failure is an unreachable IO edge */
    }
  }
  /* v8 ignore stop */

  /* v8 ignore start -- native Windows coverage exercises this integration path */
  private async materializeWin32(
    project: string,
    dir: string,
    finalPath: string,
    id: SessionId,
    content: Buffer | string,
  ): Promise<void> {
    await ensureDurableDirectoryWin32(this.root)
    await ensureDurableDirectoryWin32(project)
    await ensureDurableDirectoryWin32(dir)
    await this.rejectExistingLog(finalPath, id)
    const tmp = await this.writeSyncedTempFile(finalPath, content)
    try {
      await publishNewFileWin32(tmp, finalPath)
    } catch (error) {
      await rm(tmp, { force: true })
      throw error
    }
  }
  /* v8 ignore stop */

  private async rejectExistingLog(finalPath: string, id: SessionId): Promise<void> {
    // Never publish over an existing committed log: materialize is the first
    // write of a session the backend believes is new. A file here means a
    // different session shares this id on disk — reject loudly. (createCore
    // already guards the create path, so this is unreachable-in-practice TOCTOU
    // defense.)
    /* v8 ignore next 3 -- createCore guards collisions before materialize; this is a TOCTOU backstop */
    if (await this.exists(finalPath)) {
      throw new Error(`refusing to materialize "${id}": a log already exists on disk (load/resume it instead)`)
    }
  }

  private async writeSyncedTempFile(finalPath: string, content: Buffer | string): Promise<string> {
    const tmp = `${finalPath}.${randomBytes(6).toString('hex')}.tmp`
    const handle = await open(tmp, 'wx', 0o600)
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    return tmp
  }

  /** Encode the header and first batch without combining their frame boundaries. */
  private async encodeMaterialization(meta: SessionHeader, events: readonly SessionEvent[]): Promise<Buffer | string> {
    const header = JSON.stringify(toHeaderLine(meta)) + '\n'
    const body = eventLines(events, this.packChunks) + '\n'
    if (this.compression === 'none') return header + body
    const headerFrame = await compressZstdFrame(header)
    const eventFrame = await compressZstdFrame(body)
    return Buffer.concat([headerFrame, eventFrame])
  }

  /** Encode one durable append batch in the configured physical representation. */
  private async encodeEventBatch(events: readonly SessionEvent[]): Promise<Buffer | string> {
    const body = eventLines(events, this.packChunks) + '\n'
    return this.compression === 'zstd' ? compressZstdFrame(body) : body
  }

  /** fsync a POSIX directory so a just-created/renamed entry is crash-durable. */
  /* v8 ignore start -- Windows uses write-through namespace operations; POSIX coverage exercises directory fsync. */
  private async syncDirPosix(dir: string): Promise<void> {
    const handle = await open(dir, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
  /* v8 ignore stop */

  /**
   * Append and fsync event lines. On a partial write or sync failure, restore the
   * previous size before rethrowing because the unchanged cursor will retry the
   * batch; leaving partial bytes would create duplicate sequence numbers.
   */
  private async appendLines(meta: SessionHeader, events: readonly SessionEvent[]): Promise<void> {
    const content = await this.encodeEventBatch(events)
    const path = logPath(this.root, meta.cwd, meta.id, this.compression)
    const handle = await open(path, 'a')
    let closed = false
    const closeAppendHandle = async (): Promise<void> => {
      if (closed) return
      closed = true
      await handle.close()
    }

    try {
      const { size: before } = await handle.stat()
      try {
        await handle.writeFile(content)
        await handle.sync()
      } catch (error) {
        try {
          await closeAppendHandle()
          await this.rollbackAppend(path, before)
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], `failed to roll back append to "${path}"`)
        }
        throw error
      }
    } finally {
      await closeAppendHandle()
    }
  }

  private async rollbackAppend(path: string, size: number): Promise<void> {
    const handle = await open(path, 'r+')
    try {
      await handle.truncate(size)
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  /** Truncate the log file to `offset` bytes and fsync (discard the crash tail). */
  private async repair(meta: SessionHeader, offset: number): Promise<void> {
    const path = logPath(this.root, meta.cwd, meta.id, this.compression)
    await truncate(path, offset)
    const handle = await open(path, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  // --- discovery helpers ---

  /**
   * Read the first newline-terminated line of a file without loading the whole
   * file. Returns undefined if the file is empty or has no complete first line.
   * Reads in bounded chunks so a huge log costs only the header read.
   */
  private async readFirstLine(path: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted()
    const handle = await open(path, 'r')
    try {
      signal?.throwIfAborted()
      const chunks: Buffer[] = []
      const buf = Buffer.alloc(8192)
      for (;;) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buf, 0, buf.length, null)
        signal?.throwIfAborted()
        if (bytesRead === 0) return undefined // EOF with no newline → no complete line
        const slice = buf.subarray(0, bytesRead)
        const nl = slice.indexOf(0x0a)
        if (nl !== -1) {
          chunks.push(slice.subarray(0, nl))
          signal?.throwIfAborted()
          return Buffer.concat(chunks).toString('utf8')
        }
        chunks.push(Buffer.from(slice))
      }
    } finally {
      await handle.close()
    }
  }

  /** Read only the header frame; compression failures reject as corruption, while I/O and cancellation propagate. */
  private async readFirstZstdLine(path: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted()
    const handle = await open(path, 'r')
    try {
      signal?.throwIfAborted()
      let content = Buffer.alloc(0)
      const chunk = Buffer.alloc(8192)
      for (;;) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
        signal?.throwIfAborted()
        if (bytesRead === 0) return undefined
        signal?.throwIfAborted()
        content = Buffer.concat([content, chunk.subarray(0, bytesRead)])
        signal?.throwIfAborted()
        try {
          const first = scanZstdFrames(content, 1).frames[0]
          if (first === undefined) continue
          const plaintext = await decompressZstdFrame(content.subarray(first.start, first.end))
          signal?.throwIfAborted()
          assertZstdHeaderFrame(plaintext)
          return plaintext.subarray(0, -1).toString('utf8')
        } catch (error) {
          /* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent */
          if (signal?.aborted) signal.throwIfAborted()
          throw new SessionPersistenceCorruptionError(
            `corrupt Zstandard session log: header frame failed validation: ${String(error)} (raw log: ${path})`,
            { cause: error },
          )
        }
      }
    } finally {
      await handle.close()
    }
  }

  /** Find the unique physical log for an id across every project directory. */
  private async findLog(id: SessionId, signal?: AbortSignal): Promise<string | undefined> {
    const matches: string[] = []
    for (const project of await this.listProjectDirs(signal)) {
      signal?.throwIfAborted()
      await this.rejectLegacyFlatArtifact(project, id, signal)
      signal?.throwIfAborted()
      const dir = join(project, encodeSegment(id))
      const path = join(dir, `session${logSuffix(this.compression)}`)
      const opposite = join(dir, `session${logSuffix(this.oppositeCompression())}`)
      const oppositeExists = await this.exists(opposite)
      signal?.throwIfAborted()
      if (oppositeExists) throw this.encodingMismatch(opposite)
      const pathExists = await this.exists(path)
      signal?.throwIfAborted()
      if (pathExists) matches.push(path)
    }
    if (matches.length > 1) {
      throw new Error(`duplicate JSONL session id "${id}" appears in multiple project directories`)
    }
    signal?.throwIfAborted()
    return matches[0]
  }

  /** Require an existing configured root to be a readable directory. */
  private assertUsableRoot(): void {
    try {
      readdirSync(this.root)
    } catch (error) {
      if (isENOENT(error)) return
      throw error
    }
  }

  /** Reject metadata that does not identify the selected physical log. */
  private async assertStoredIdentity(
    path: string,
    meta: SessionHeader,
    expectedId?: SessionId,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    if (expectedId !== undefined && meta.id !== expectedId) {
      throw new Error(`corrupt session log "${path}": requested id "${expectedId}" does not match header id "${meta.id}"`)
    }
    let expectedPath: string
    try {
      expectedPath = logPath(this.root, meta.cwd, meta.id, this.compression)
    } catch (error) {
      throw new Error(`corrupt session log "${path}": header id cannot name a storage path`, { cause: error })
    }
    if (path !== expectedPath && !await this.sameFile(path, expectedPath, signal)) {
      throw new Error(`corrupt session log "${path}": header id "${meta.id}" and cwd identify "${expectedPath}"`)
    }
    signal?.throwIfAborted()
  }

  /**
   * Whether two path spellings resolve to the same physical file. This admits
   * case aliases on case-insensitive filesystems without weakening identity
   * checks on case-sensitive stores.
   */
  private async sameFile(path: string, expectedPath: string, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted()
    try {
      const [actual, expected] = await Promise.all([realpath(path), realpath(expectedPath)])
      signal?.throwIfAborted()
      return actual === expected
    } catch (error) {
      signal?.throwIfAborted()
      /* v8 ignore else -- non-ENOENT realpath failures require an external permission or I/O fault */
      if (isENOENT(error)) return false
      /* v8 ignore next -- non-ENOENT realpath failures are external I/O faults, propagated unchanged */
      throw error
    }
  }

  /** The human-readable project directories under the configured root. */
  private async listProjectDirs(signal?: AbortSignal): Promise<string[]> {
    try {
      signal?.throwIfAborted()
      const entries = await readdir(this.root, { withFileTypes: true })
      signal?.throwIfAborted()
      return entries.filter(e => e.isDirectory()).map(e => join(this.root, e.name))
    } catch (error) {
      // Only an absent root means no sessions; rethrow every other I/O failure.
      if (isENOENT(error)) return []
      throw error
    }
  }

  /** List session-owned directories and reject the obsolete flat-file layout. */
  private async listSessionDirs(project: string, signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted()
    const entries = await readdir(project, { withFileTypes: true })
    signal?.throwIfAborted()
    const legacy = entries.find(entry =>
      entry.isFile() && (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zstd')))
    if (legacy !== undefined) throw this.legacyLayout(join(project, legacy.name))
    return entries.filter(entry => entry.isDirectory()).map(entry => join(project, entry.name))
  }

  /** Reject a root that already belongs to the other physical encoding. */
  private ensureRootEncoding(): Promise<void> {
    return this.rootEncodingCheck ?? this.checkRootEncoding().checked
  }

  /**
   * Start the one root encoding check. Its traversal is a complete log
   * selection, which the listing that starts the check reuses.
   * @returns the check and the selection it traversed.
   */
  private checkRootEncoding(): { readonly checked: Promise<void>; readonly logs: Promise<string[]> } {
    const logs = this.selectLogs()
    this.rootEncodingCheck = logs.then(() => {})
    return { checked: this.rootEncodingCheck, logs }
  }

  /**
   * Select every Session directory's configured log once the root encoding
   * check passes. A listing that starts the check returns the check's
   * traversal, which ignores `signal`; later listings traverse again, so no
   * result predates its listing's pending-Session snapshot.
   * @param signal - optional cancellation.
   * @returns the selected logs in traversal order.
   */
  private async listCheckedLogs(signal?: AbortSignal): Promise<string[]> {
    if (this.rootEncodingCheck !== undefined) {
      await this.rootEncodingCheck
      signal?.throwIfAborted()
      return await this.selectLogs()
    }
    const { checked, logs } = this.checkRootEncoding()
    await checked
    signal?.throwIfAborted()
    return await logs
  }

  /**
   * One root traversal: every Session directory is probed once for the
   * opposite encoding's log and once for its own, both probes of a project in
   * flight together. An opposite-encoding log fails the whole traversal.
   * @returns the configured logs, in traversal order.
   */
  private async selectLogs(): Promise<string[]> {
    const logs: string[] = []
    for (const project of await this.listProjectDirs()) {
      const dirs = await this.listSessionDirs(project)
      const probes = await Promise.all(dirs.map(dir => this.probeSessionDir(dir)))
      for (const { opposite, path } of probes) {
        if (opposite !== undefined) throw this.encodingMismatch(opposite)
        if (path !== undefined) logs.push(path)
      }
    }
    return logs
  }

  /** Probe one Session directory for both encodings' logs; neither read ever rejects. */
  private async probeSessionDir(dir: string): Promise<{ opposite?: string; path?: string }> {
    const opposite = join(dir, `session${logSuffix(this.oppositeCompression())}`)
    const path = join(dir, `session${logSuffix(this.compression)}`)
    const [oppositeExists, pathExists] = await Promise.all([this.exists(opposite), this.exists(path)])
    return { ...(oppositeExists ? { opposite } : {}), ...(pathExists ? { path } : {}) }
  }

  private async rejectLegacyFlatArtifact(
    project: string,
    id: SessionId,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    const encoded = encodeSegment(id)
    for (const compression of ['zstd', 'none'] as const) {
      const path = join(project, encoded + logSuffix(compression))
      const artifactExists = await this.exists(path)
      signal?.throwIfAborted()
      if (artifactExists) throw this.legacyLayout(path)
    }
  }

  private async rejectOppositeArtifact(cwd: string | undefined, id: SessionId): Promise<void> {
    const path = logPath(this.root, cwd, id, this.oppositeCompression())
    if (await this.exists(path)) throw this.encodingMismatch(path)
  }

  private oppositeCompression(): JsonlCompression {
    return this.compression === 'zstd' ? 'none' : 'zstd'
  }

  private encodingMismatch(path: string): Error {
    return new Error(
      `session artifact ${JSON.stringify(path)} uses ${logSuffix(this.oppositeCompression())}, `
      + `but this backend is configured for compression ${JSON.stringify(this.compression)}; `
      + 'use a separate root or select the matching compression mode',
    )
  }

  private legacyLayout(path: string): Error {
    return new Error(
      `session artifact ${JSON.stringify(path)} uses the unsupported flat-file layout; `
      + 'use a separate root or move it into a project/session directory before loading',
    )
  }

  private async exists(path: string): Promise<boolean> {
    try {
      const handle = await open(path, 'r')
      await handle.close()
      return true
    } catch (error) {
      // Only ENOENT means absent. A permission/I/O error must surface rather
      // than letting load or collision checks proceed under false absence.
      // Windows reports ENOENT, not ENOTDIR, for `regular-file/child`; verify
      // the immediate parent so a blocked session directory remains a storage fault.
      /* v8 ignore else -- Windows reports file-valued parents as ENOENT; POSIX covers direct ENOTDIR. */
      if (isENOENT(error)) {
        await this.assertLogParentAllowsAbsence(path)
        return false
      }
      /* v8 ignore next -- Windows repairs ENOTDIR from ENOENT above; POSIX covers direct ENOTDIR. */
      throw error
    }
  }

  /* v8 ignore start -- native Windows coverage exercises this repair; POSIX open reports ENOTDIR before this point. */
  private async assertLogParentAllowsAbsence(path: string): Promise<void> {
    try {
      const parent = dirname(path)
      const info = await stat(parent)
      if (info.isDirectory()) return
      const error = new Error(`ENOTDIR: parent path exists but is not a directory: ${parent}`) as NodeJS.ErrnoException
      error.code = 'ENOTDIR'
      error.path = parent
      throw error
    } catch (error) {
      if (isENOENT(error)) return
      throw error
    }
  }
  /* v8 ignore stop */
}

export default JsonlSessionPersistence
