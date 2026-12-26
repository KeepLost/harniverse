# @deepseek-ai/dsh-session-persistence-jsonl

English | [中文](README.zh.md)

The JSONL durable session-persistence backend — a concrete `SessionPersistence` (the `dsh-session-persistence` seam). Each session has one append-only logical JSONL log, stored as `.jsonl.zstd` by default or raw `.jsonl` when compression is disabled.

## On-disk layout

```
<root>/
  --<normalized-cwd>--/          # readable project directory (or _no-cwd/)
    <encoded-id>/                # session-owned directory
      session.jsonl.zstd         # default: checksummed header frame + append frames
      session.jsonl              # only with compression: 'none'
      session.checkpoint.json        # derived turn checkpoint beside a zstd log; see Window restore
      session.lock               # POSIX kernel write-lease file; see Cross-process write lease
```

- The first logical line is the immutable `SessionHeader` tagged `{ type: 'session', version, id, cwd?, createdAt, parentSession?, seedLength?, origin?, delegationDepth, agentPreset? }`. `delegationDepth` is required on disk and is `0` for a top-level session; a missing or invalid value rejects the log. `agentPreset` is durable because it decides the resumed session's tools and prompt — restoring a different composition would replay history the model can no longer act on. Every subsequent logical line is one storage record; `assistant/chunk` events are never dropped, and `seq` stays contiguous across the decoded log (`events[i].seq === i`).
- A storage record is a `SessionEvent` JSON verbatim, or — for an eligible run when `packChunks` is enabled — a **packed chunk row** (`text-chunks` / `reasoning-chunks` / `tool-call-chunks`; bare slash-less tags like the header's `session`, so row tags cannot be confused with event types): one line holding a run of ≥3 consecutive same-block `assistant/chunk` delta events, `seq0`/`time0` plus per-member `dt` gaps reconstructing every member's `seq`/`time` exactly. The lossless codec lives in `@deepseek-ai/dsh-session` (`packChunkRuns`/`decodeStorageRecord`) and whitelists exact shapes — anything unrecognized stores verbatim. Reading is layout-blind: `load` always decodes rows, so packed, unpacked, and mixed files load identically.
- The project directory keeps the normalized cwd readable for navigation and is bounded for filesystem component limits. Separator replacement and truncation are intentionally lossy, so cwd strings that normalize alike share a project directory; session ids still select distinct session directories. On a case-insensitive filesystem, identity validation accepts an alternate path spelling only when filesystem canonicalization resolves both spellings to the same transcript. The configured root remains deployment-controlled: it may be project-local, shared, temporary, or centralized. The [project-session directory decision](../../../.agents/notes/implemented/architecture/2026-07-24-project-session-directories.md) records this tradeoff.
- Session ids are unvalidated branded strings, so they are injectively escaped to a single safe path segment before use (no traversal, no collision). The resulting directory is reserved for additional session-owned artifacts; discovery reads only the fixed transcript filename.

## Config

| Key | Type | Notes |
|---|---|---|
| `root` | `string` (required) | Root directory for all session files. **No default** — a `process.cwd()` default would scatter files as the process's cwd changes (bash calls, subprocesses). An existing root must be a readable directory; an absent root is created on first materialization. |
| `packChunks` | `boolean` (default `true`) | Write eligible delta-chunk runs as packed rows (~60% smaller logical logs measured on a real coding session). Set `false` for one-event-per-line diagnostics; reading packed rows works regardless of this write-side switch. |
| `compression` | `'zstd' \| 'none'` | Defaults to `'zstd'`; `'none'` retains newline-delimited UTF-8 text. |
| `preparedSessionCacheSize` | positive integer (default `5`) | Maximum unpublished Sessions retained after cold history inspection for reuse by resume. |
| `writeBatchMaxDelayMs` | positive integer (default `200`) | Fixed coalescing window after an idle live-event queue receives work. Later events do not reset it; flush and teardown bypass it. It does not bound event-loop, serialized-operation, or backend latency. At most Node's `2_147_483_647` ms timer limit. |

`locate(meta)` returns `{ kind: 'jsonl', path }` for the fixed transcript inside the resolved project/session directories. It performs no filesystem I/O: the target can be returned before the directory or file exists, and an existing file contains only the last flushed prefix.

`readHistoryPage()` reads complete raw lines from the tail of an uncompressed artifact or complete Zstandard frames from the end of a compressed artifact. `readRawEventPage()` uses the same stable tail reader but stops after decoding the requested number of raw events. Both return only the bounded page; malformed or legacy input falls back to the full validated-prefix reader.

## Physical encoding

The default artifact is a standard concatenation of independent [Zstandard frames](../../../.agents/notes/implemented/architecture/2026-07-19-zstandard-jsonl-session-logs.md): one checksummed frame containing only the header line, followed by one checksummed frame per durable append batch. The backend uses Node's built-in Zstandard API with its default compression level and exposes no level knob. Listing reads and validates only the header frame; a session whose compressed header frame is corrupt (bad magic or checksum) is omitted from `list()` instead of failing the whole listing, while targeted reads of that session still reject as corruption and never rewrite the damaged bytes. `compression: 'none'` keeps the same logical lines in the original raw representation.

Reading a compressed log keeps the Host event loop responsive. The decoder hands plaintext over in slices of at most 1 MiB; the reader parses one slice, and once a slice ends past a 16 ms time budget it yields to the event loop and observes cancellation before continuing. Loading a session is therefore a series of short turns rather than one synchronous decode plus parse. A corrupt frame still fails the whole read: its checksum is validated at the frame's last slice.

The package root also exports the container's whole-artifact reader for consumers that read the same framing outside a store, such as archival import of official logs: `isZstdArtifact(bytes)` tests for the frame magic, and `decodeZstdArtifact(bytes)` decodes and checksum-validates every complete frame in order, drops an EOF-torn final frame, and rejects structurally invalid bytes. Node's one-shot decoder stops after the first frame, which is why multi-frame artifacts need this reader.

A root belongs to one encoding. Startup discovery and targeted lookup reject the opposite suffix with an error naming the incompatible artifact and instructing the caller to select the matching mode or a separate root. Flat `<project>/<id>.jsonl*` artifacts are also rejected instead of ignored. There is no migration, mixed-root fallback, or dual write. The first listing reuses the encoding check's own traversal: one walk selects every Session log, the Session directories of a project are probed together, and the headers are read concurrently.

## Durability and crash semantics

- **Bound storage identity.** Lookup requires one matching session directory across the readable project directories, then verifies that the header id equals the requested id and that the header's id/cwd derive the selected transcript path. Listing applies the same path check and rejects duplicate ids. Identity failures occur before repair or append. A listing parses a log's header only when the file's stat identity changed since the previous listing, so repeated listings walk the directories and stat the logs without opening unchanged ones.
- **Lazy materialization.** `create(meta)` writes nothing; on the first `append`, the backend writes and `fsync`s the encoded header and first batch in a temporary file. POSIX publishes it without overwrite via a hard link and `fsync`s the parent directory. Windows publishes it without overwrite via `MoveFileExW(..., MOVEFILE_WRITE_THROUGH)` and creates missing directories through the same write-through pattern. A created-but-never-appended session leaves nothing on disk and is absent from `list`.
- **Append-only.** Flushed events are never rewritten. Subsequent raw batches append lines; compressed batches append one frame. Both paths `fsync`, and a caught write or sync failure rolls the file back to its prior byte length.
- **Crash recovery — preserve valid tail work.** `load` validates every complete compressed frame and scans their decompressed JSONL. If the last frame is structurally incomplete, the reader keeps its complete decoded records, truncates from that frame's start, and re-encodes those records with the synthetic tool, step, and turn closers required by the shared [persistence contract](../../../.agents/notes/implemented/architecture/2026-06-14-session-persistence.md). Raw mode truncates from its first incomplete line. An existing compressed artifact with no complete header frame, a checksum/decompression failure in a complete frame, or a defect at or before the last committed `turn/end` is corruption and rejects.
- **Non-mutating inspection.** `inspect()` returns an immutable balanced logical view and may synthesize recovery closers in memory, without truncating an incomplete tail or changing the lightweight revision.
- **Cold deletion.** `delete(id)` resolves the unique transcript, validates its header and derived path with the same identity checks as reads, unlinks only that file, and `fsync`s its containing directory on POSIX before returning. It never recursively removes the session directory and never follows a link-shaped path. The shared coordinator rejects live or exclusively prepared identities and serializes deletion against same-id operations.
- **Contiguous-seq.** `append` rejects a batch whose first `seq` does not continue the stored log, and rejects non-JSON-serializable `event.data` naming the offending event type.
- **Lightweight revisions.** `listSnapshots(signal?)` identifies a log by its device, inode, size, and nanosecond timestamps, avoiding a full-log parse while changing after append, repair, replacement, or store changes. A full-prefix read requires the same identity before and after reading the bytes, and `readStoredRevision()` uses that identity to validate retained preparations without loading the log. Snapshot listing forwards the exact signal through artifact discovery and checks cancellation around every `stat`; because filesystem `stat` is not interruptible, cancellation waits for the active call to settle, then rejects without starting another.

## Write path

The plugin copies frozen session events into one controller per live session. The first pending event starts the configured fixed batching window, and later events join without resetting it. Expiry starts one durable append; events admitted during that write form a separately bounded follow-up batch. `session/flush` cancels the wait and drains current and pending batches. A per-session cursor prevents resumed sessions from re-appending stored events, and live sessions are seeded when the plugin loads. The owning backend instance serializes operations for one session; disposal drains every retained controller before teardown. Every logical event remains present: batching only lets one compressed frame or raw fsync carry more records.

## Cross-process write lease

Every durable write — append, crash repair, or deletion — holds one kernel-arbitrated write lease for the session's directory, taken lazily at the first durable write and kept until the coordinator retires or deletes the session or the backend disposes. POSIX takes a non-blocking exclusive `flock(2)` on `session.lock` beside the log (raw descriptor, closed only by the explicit release); Windows holds a named kernel semaphore derived from the lock path (`Local\dsh-session-lock-<sha256 of the lowercased resolved path>`), never a file lock, so readers and directory listing proceed freely. While another live process holds the lease, any write or repair rejects with `SessionAlreadyOwnedError` (`@deepseek-ai/dsh-session-persistence`) before touching the artifact; deleting the stored log takes the lease the same way.

There is deliberately no expiry and no heartbeat: the kernel releases the lease when the holder's descriptor or last semaphore handle closes — including on any process death — so a crashed holder never blocks its successor, whose first write then runs the normal torn-tail recovery. A live but wedged holder keeps the lease until its process exits, because expropriating a stalled writer whose resumed appends would tear the log is worse than waiting. POSIX locks name an inode, so after locking, the holder verifies the locked inode still matches the lock path (bounded retries against a recreated file); manually removing a live session's `session.lock` therefore forfeits exclusion on POSIX — nothing in the harness does this. Release never removes the lock file: it preserves the stable inode later lockers verify against. The lease primitives are injectable per acquire, keeping each platform's protocol testable on every host.

## Window restore and frame directory

A `zstd` log opens at a window instead of replaying completely. The backend scans frame headers without decoding them to keep an offset-to-frame directory in memory, and a derived sidecar `session.checkpoint.json` beside the log names the window: the first sequence after the latest completed turn, the surface and per-type facts there, the projection rewrites and service states in force, the byte offset of the stored prefix, and a hash chain over the raw compressed bytes.

- **Writing.** After each durable append the coordinator hands the session's latest completed-turn boundary to the backend, which rewrites the record; the chain extends by hashing only the bytes appended since its last link, one link per 4 MiB.
- **Opening.** The backend reads the record, repairs a torn tail, checks the prefix offset against the frame directory, re-hashes only the segment after the last chain link, and decodes from the frame that holds the base sequence to the end. A missing, stale, or damaged record, a prefix that no longer matches, or a window that does not start at its base sequence is a cache miss: the log replays completely, and the backend then records the turn that replay reached.
- **On demand.** `readStoredEventAt` locates the frame by binary search and decodes that one frame; `readStoredRange` streams a range frame by frame; `loadStoredFrom` seeks to its first frame; history and raw-event pages read only the tail bytes they need.
- **Plain logs.** With `compression: 'none'` no window opens and every path stays complete.

## Model Experience

### Resumed conversation history

#### What the model sees

JSONL storage contributes no live prompt or schema. Loading restores stored surface history and preserves prior request headers for reconstruction; the new loop composes its current envelope. Recovery balances an assistant request without a durable call with `TOOL_NOT_STARTED`; a durable call without a result becomes `TOOL_OUTCOME_UNKNOWN`, which tells the model to retry only read-only or idempotent work and to verify possible side effects or ask the user. Raw `assistant/chunk` records do not duplicate messages.

#### Token effect

Zero live-request tokens. A resumed agent pays for retained history and its current envelope, plus the quoted repair result for each interrupted call.

#### KV Cache effect

JSONL storage does not mutate live request prefixes. A resumed loop can reuse provider cache only when its reconstructed history, current envelope, and model route match; crash-repair results append.

## Known Limitations and Deferred Work

- **Only the configured encoding and current `SESSION_FORMAT_VERSION` (v0) load** — changing compression requires a separate/fresh root or selecting the legacy raw mode; the pre-release format has no migration.
- **The flat-file storage layout does not load** — use a separate root or move pre-release artifacts into the project/session directory layout before loading.
- **Compressed files are not directly line-readable** — use the backend to load them, or select `compression: 'none'` before writing a fresh root when external line readers are required.
- **Decoding and parsing stay on the main thread** — slices bound each turn, but the work itself does not move to a worker thread. One JSON record larger than a slice (a huge tool output) is parsed in one turn; `compression: 'none'` logs, `decodeZstdArtifact`, and torn-final-frame recovery parse in one synchronous step. A worker-thread decoder measured no main-thread saving on a 55 MiB log (structured-clone deserialization costs about what `JSON.parse` costs) at twice the wall time; revisit only if the governor's event-loop monitor shows restores still starving the Host.
- **One live writer per session** — writes are kernel-arbitrated per session directory: a second backend instance or process writing the same session rejects with `SessionAlreadyOwnedError` until the holder retires, deletes, or dies (see [Cross-process write lease](#cross-process-write-lease)). A wedged live holder keeps the lease until process exit; on POSIX, removing `session.lock` manually forfeits its exclusion.
- **POSIX materialization requires hard-link support** — first append uses `link()` so same-id races fail instead of overwriting a committed log; Windows uses write-through rename without replacement.
- **Chain links are trusted once written** — a cold open re-hashes only the bytes after the last 4 MiB link; a log edited behind that link together with a consistent record passes the chain check, and the canonical validation of the window still applies.
- **Plain logs have no window** — `compression: 'none'` keeps complete replay on every restore; the frame directory and the checkpoint record exist only for `zstd` logs.
