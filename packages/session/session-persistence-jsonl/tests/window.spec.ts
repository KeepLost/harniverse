import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionMessageProjectionContext, SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { LogFrames } from '../src/frames.ts'
import { compressZstdFrame } from '../src/zstd.ts'
import { logPath } from '../src/format.ts'
import { CHECKPOINT_CHAIN_SEGMENT_BYTES, CHECKPOINT_FILENAME, checkpointPath, readCheckpoint } from '../src/checkpoint.ts'

const WORK = '/work'
const dirs: string[] = []

async function freshRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-jsonl-window-'))
  dirs.push(dir)
  return dir
}

/** Mount a session store with the JSONL backend on an existing root. */
async function mount(root: string, compression: 'zstd' | 'none' = 'zstd') {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const fiber = await ctx.plugin(JsonlSessionPersistence, { root, compression })
  return { ctx, persistence: ctx.sessionPersistence, dispose: () => fiber.dispose() }
}

/** Append one completed turn holding a single user message. */
function turn(session: Session, number: number, text: string): void {
  session.append('turn/start', { turn: number })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('turn/end', { turn: number, reason: { kind: 'completed' } })
}

interface Stored {
  readonly id: SessionId
  readonly root: string
  /** Exactly the stored events, as the live session logged them. */
  readonly events: readonly SessionEvent[]
  /** A detached session over the same events, for derived-message checks. */
  readonly source: Session
}

interface StoreOptions {
  /** Log one further event after the completed turns. */
  readonly trailing?: boolean
  /** Register listeners before the session exists. */
  readonly contribute?: (ctx: Context) => void
  /** Store without a live owner, so no boundary is recorded. */
  readonly detached?: boolean
}

/**
 * Store completed turns, one durable frame each, then unmount so the log is
 * cold. A detached store goes through the service API alone, so no boundary
 * is recorded.
 */
async function storeTurns(count: number, compression: 'zstd' | 'none' = 'zstd', options: StoreOptions = {}): Promise<Stored> {
  const root = await freshRoot()
  const id = SessionId(`windowed-${String(count)}-${compression}-${String(Object.keys(options).length)}-${options.trailing === true ? 'trailing' : 'closed'}`)
  const mounted = await mount(root, compression)
  try {
    options.contribute?.(mounted.ctx)
    const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1 }
    if (options.detached === true) {
      const draft = Session.create(id)
      for (let number = 1; number <= count; number += 1) turn(draft, number, `message ${String(number)}`)
      if (options.trailing === true) draft.append('request/context', { provider: 'mock', model: 'mock' })
      await mounted.persistence.create({ ...draft.header, cwd: WORK })
      for (const event of draft.events) await mounted.persistence.append(id, [event])
      return { id, root, events: draft.events, source: Session.create(id, draft.events, header) }
    }
    const live = mounted.ctx.sessions.create(id, { meta: { cwd: WORK } })
    for (let number = 1; number <= count; number += 1) {
      turn(live, number, `message ${String(number)}`)
      await mounted.ctx.sessions.flush(live)
    }
    if (options.trailing === true) {
      live.append('request/context', { provider: 'mock', model: 'mock' })
      await mounted.ctx.sessions.flush(live)
    }
    const events = structuredClone(live.events)
    return { id, root, events, source: Session.create(id, events, header) }
  } finally {
    await mounted.dispose()
  }
}

function recordPath(stored: Stored): string {
  return checkpointPath(logPath(stored.root, WORK, stored.id, 'zstd'))
}

/** Rewrite a record file with one field changed. */
async function damageRecord(stored: Stored, patch: Record<string, unknown>): Promise<void> {
  const path = recordPath(stored)
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  await writeFile(path, JSON.stringify({ ...record, ...patch }))
}

afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }) })

describe('JSONL window restore', () => {
  it('records each completed turn and opens the next cold session at the last one', async () => {
    const stored = await storeTurns(2)
    const record = await readCheckpoint(recordPath(stored))
    expect(record?.baseSeq).toBe(6)
    expect(record?.boundary.summary.countByType).toEqual({ 'turn/start': 2, 'user/message': 2, 'turn/end': 2 })
    const mounted = await mount(stored.root)
    try {
      using preparation = await mounted.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(6)
      expect(preparation.session.historicalReadCount).toBe(0)
      expect(JSON.stringify(preparation.session.deriveMessages())).toBe(JSON.stringify(stored.source.deriveMessages()))
      expect(preparation.session.historicalReadCount).toBe(2)
      expect(preparation.session.events.slice(0, stored.events.length)).toEqual(stored.events)
      expect(preparation.session.eventsFrom(6).map(event => event.seq)).toEqual([6])
    } finally {
      await mounted.dispose()
    }
  })

  it('reads the suffix after the boundary from its first frame and the stored prefix only on demand', async () => {
    const stored = await storeTurns(2, 'zstd', { trailing: true })
    const mounted = await mount(stored.root)
    try {
      using preparation = await mounted.persistence.prepare(stored.id)
      const { session } = preparation
      expect(session.firstResidentSeq).toBe(6)
      expect(session.eventsFrom(6).map(event => event.type)).toEqual(['request/context', 'session/end-seed'])
      expect(session.latestEvent(['user/message'], 6)?.seq).toBe(4)
      expect(session.historicalReadCount).toBe(1)
      expect(session.countOfEvent('turn/end')).toBe(2)
      expect(session.hasEvent('request/header')).toBe(false)
      expect(session.historicalReadCount).toBe(1)
      const visited: number[] = []
      session.readEvents(0, 3, (event) => { visited.push(event.seq) })
      expect(visited).toEqual([0, 1, 2])
      expect(session.events.slice(0, stored.events.length)).toEqual(stored.events)
      expect((await mounted.persistence.readFrom(stored.id, 4)).events.map(event => event.seq)).toEqual([4, 5, 6])
    } finally {
      await mounted.dispose()
    }
  })

  it('replays a log without a record completely, then records its last completed turn', async () => {
    const stored = await storeTurns(2, 'zstd', { detached: true })
    expect(existsSync(recordPath(stored))).toBe(false)
    const first = await mount(stored.root)
    try {
      using preparation = await first.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(0)
    } finally {
      await first.dispose()
    }
    expect((await readCheckpoint(recordPath(stored)))?.baseSeq).toBe(6)
    const second = await mount(stored.root)
    try {
      using preparation = await second.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(6)
    } finally {
      await second.dispose()
    }
  })

  it('treats a damaged record as a cache miss and replaces it', async () => {
    const stored = await storeTurns(2)
    await damageRecord(stored, { prefixHash: '0'.repeat(64) })
    const first = await mount(stored.root)
    try {
      using preparation = await first.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(0)
    } finally {
      await first.dispose()
    }
    const record = await readCheckpoint(recordPath(stored))
    expect(record?.baseSeq).toBe(6)
    expect(record?.prefixHash).not.toBe('0'.repeat(64))
    const second = await mount(stored.root)
    try {
      using preparation = await second.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(6)
    } finally {
      await second.dispose()
    }
  })

  it('rejects a record whose log was cut back, then records the turn that remains', async () => {
    const stored = await storeTurns(2)
    const record = await readCheckpoint(recordPath(stored))
    // Cut into the last frame: what remains of it is a torn tail.
    await truncate(logPath(stored.root, WORK, stored.id, 'zstd'), (record?.prefixBytes ?? 0) - 20)
    const first = await mount(stored.root)
    try {
      using preparation = await first.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(0)
      expect(preparation.session.events.slice(0, 3)).toEqual(stored.events.slice(0, 3))
    } finally {
      await first.dispose()
    }
    expect((await readCheckpoint(recordPath(stored)))?.baseSeq).toBe(3)
    const second = await mount(stored.root)
    try {
      using preparation = await second.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(3)
    } finally {
      await second.dispose()
    }
  })

  it('repairs a torn tail before opening the window', async () => {
    const stored = await storeTurns(2)
    const path = logPath(stored.root, WORK, stored.id, 'zstd')
    const complete = (await readFile(path)).length
    await appendFile(path, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x00]))
    const mounted = await mount(stored.root)
    try {
      using preparation = await mounted.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(6)
      expect((await readFile(path)).length).toBe(complete)
    } finally {
      await mounted.dispose()
    }
  })

  it('refuses a window whose stored prefix no longer matches its record', async () => {
    const stored = await storeTurns(2)
    const path = logPath(stored.root, WORK, stored.id, 'zstd')
    const bytes = await readFile(path)
    // Flip one payload byte of the second frame: its checksum no longer holds.
    bytes[bytes.length - 10] = bytes[bytes.length - 10] === 0 ? 1 : 0
    await writeFile(path, bytes)
    const mounted = await mount(stored.root)
    try {
      await expect(mounted.persistence.prepare(stored.id)).rejects.toThrow()
    } finally {
      await mounted.dispose()
    }
  })

  it('restores the service states stored at the boundary', async () => {
    const stored = await storeTurns(2, 'zstd', {
      contribute: (ctx) => {
        ctx.on('session/event', (session: Session, event: SessionEvent) => {
          if (event.type === 'turn/end') session.setCheckpointState('meter', { through: session.seq })
        })
      },
    })
    const mounted = await mount(stored.root)
    try {
      using preparation = await mounted.persistence.prepare(stored.id)
      expect(preparation.session.checkpointState('meter')).toEqual({ through: 6 })
      expect(preparation.session.checkpointState('absent')).toBeUndefined()
    } finally {
      await mounted.dispose()
    }
  })

  it('keeps plain logs on the complete path', async () => {
    const stored = await storeTurns(2, 'none')
    expect(existsSync(join(logPath(stored.root, WORK, stored.id, 'none'), '..', CHECKPOINT_FILENAME))).toBe(false)
    const mounted = await mount(stored.root, 'none')
    try {
      using preparation = await mounted.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(0)
    } finally {
      await mounted.dispose()
    }
  })

  it('treats a record whose window lies past the stored events as a cache miss', async () => {
    const stored = await storeTurns(2)
    const record = await readCheckpoint(recordPath(stored))
    await damageRecord(stored, { baseSeq: 7, boundary: { ...record?.boundary, baseSeq: 7 } })
    const first = await mount(stored.root)
    try {
      using preparation = await first.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(0)
    } finally {
      await first.dispose()
    }
    expect((await readCheckpoint(recordPath(stored)))?.baseSeq).toBe(6)
  })

  it('relinks a record whose chain link no longer matches a prefix that grew past it', async () => {
    const root = await freshRoot()
    const id = SessionId('windowed-chain')
    const reference = { id, root } as Stored
    let events: SessionEvent[] = []
    const mounted = await mount(root)
    try {
      const live = mounted.ctx.sessions.create(id, { meta: { cwd: WORK } })
      live.append('turn/start', { turn: 1 })
      // Incompressible text, so the stored prefix runs past the first chain link.
      live.append('user/message', createUserMessage({
        content: [{ type: 'text', text: randomBytes(5_000_000).toString('base64') }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      live.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await mounted.ctx.sessions.flush(live)
      turn(live, 2, 'after the large turn')
      await mounted.ctx.sessions.flush(live)
      events = structuredClone(live.events) as SessionEvent[]
    } finally {
      await mounted.dispose()
    }
    expect((await readCheckpoint(recordPath(reference)))?.chainBytes).toBe(CHECKPOINT_CHAIN_SEGMENT_BYTES)
    // A record that names the genesis link for a prefix two links long cannot be trusted.
    await damageRecord(reference, { chainBytes: 0 })
    const first = await mount(root)
    try {
      using preparation = await first.persistence.prepare(id)
      expect(preparation.session.firstResidentSeq).toBe(0)
    } finally {
      await first.dispose()
    }
    expect((await readCheckpoint(recordPath(reference)))?.chainBytes).toBe(CHECKPOINT_CHAIN_SEGMENT_BYTES)
    const second = await mount(root)
    try {
      using preparation = await second.persistence.prepare(id)
      expect(preparation.session.firstResidentSeq).toBe(events.length)
      expect(JSON.stringify(preparation.session.deriveMessages())).toBe(JSON.stringify(
        Session.create(id, events, { id, version: SESSION_FORMAT_VERSION, createdAt: 1 }).deriveMessages(),
      ))
    } finally {
      await second.dispose()
    }
  }, 60_000)

  it('records nothing for a boundary before every event or over a torn tail', async () => {
    const stored = await storeTurns(1)
    const before = await readCheckpoint(recordPath(stored))
    const mounted = await mount(stored.root)
    try {
      const backend = mounted.persistence as unknown as JsonlSessionPersistence
      const header = { ...stored.source.header, cwd: WORK }
      const first: SessionTurnBoundary = {
        baseSeq: 0, summary: { countByType: {}, lastSeqByType: {} }, surface: { nodes: [], replaceGeneration: 0 },
      }
      await backend.writeCheckpoint(stored.id, first, header)
      expect(await readCheckpoint(recordPath(stored))).toEqual(before)
      await appendFile(logPath(stored.root, WORK, stored.id, 'zstd'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x00]))
      await backend.writeCheckpoint(stored.id, before?.boundary as SessionTurnBoundary, header)
      expect(await readCheckpoint(recordPath(stored))).toEqual(before)
    } finally {
      await mounted.dispose()
    }
  })

  it('resolves nothing for a session it did not restore through a window, nor for a sequence that is not one', async () => {
    const stored = await storeTurns(2)
    const mounted = await mount(stored.root)
    try {
      using preparation = await mounted.persistence.prepare(stored.id)
      const backend = mounted.persistence as unknown as JsonlSessionPersistence
      expect(backend.readStoredEventAt(stored.id, 2)?.seq).toBe(2)
      // Past the end of the log the located frame simply holds no such event.
      expect(backend.readStoredEventAt(stored.id, 60)).toBeUndefined()
      expect(backend.readStoredEventAt(stored.id, 1.5)).toBeUndefined()
      expect(backend.readStoredEventAt(stored.id, -1)).toBeUndefined()
      const elsewhere = SessionId('never-windowed')
      expect(backend.readStoredEventAt(elsewhere, 0)).toBeUndefined()
      expect(() => { backend.readStoredRange(elsewhere, 0, 1, () => {}) }).toThrow('was not restored through a window')

      // A log cut back to its header frame while the window is live holds no event to locate.
      const path = logPath(stored.root, WORK, stored.id, 'zstd')
      const header = (backend as unknown as { frames: LogFrames }).frames.directorySync(path).frames[0]!
      await truncate(path, header.end)
      const visited: number[] = []
      backend.readStoredRange(stored.id, 0, 1, (event) => { visited.push(event.seq) })
      expect(backend.readStoredEventAt(stored.id, 0)).toBeUndefined()
      expect(visited).toEqual([])
      expect(await mounted.persistence.readFrom(stored.id, 0)).toEqual({ meta: preparation.session.header, events: [] })
      // A log cut back to nothing holds no header to read either.
      await truncate(path, 0)
      await expect(mounted.persistence.readFrom(stored.id, 0)).rejects.toThrow('empty or header-less Zstandard session log')
    } finally {
      await mounted.dispose()
    }
  })

  it('rereads a directory a writer changed between its two stats', async () => {
    const stored = await storeTurns(2)
    const mounted = await mount(stored.root)
    try {
      const frames = (mounted.persistence as unknown as { frames: LogFrames }).frames
      const scan = frames.directory.bind(frames)
      let appended = false
      vi.spyOn(frames, 'directory').mockImplementation(async (path, signal) => {
        const directory = await scan(path, signal)
        if (!appended) {
          appended = true
          await appendFile(path, await compressZstdFrame(`${JSON.stringify({ type: 'turn/start', seq: 6, time: 7, data: { turn: 3 } })}\n`))
        }
        return directory
      })
      expect((await mounted.persistence.readFrom(stored.id, 3)).events.map(event => event.seq)).toEqual([3, 4, 5, 6])
      expect(appended).toBe(true)
    } finally {
      vi.restoreAllMocks()
      await mounted.dispose()
    }
  })

  it('leaves a torn log without a record to the complete replay that repairs it', async () => {
    const stored = await storeTurns(2)
    await rm(recordPath(stored), { force: true })
    await appendFile(logPath(stored.root, WORK, stored.id, 'zstd'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x00]))
    const mounted = await mount(stored.root)
    try {
      using preparation = await mounted.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(0)
      // The pass after the repair is the first one with an intact log to describe.
      expect((await readCheckpoint(recordPath(stored)))?.baseSeq).toBe(6)
    } finally {
      await mounted.dispose()
    }
  })

  it('records no window after a complete replay that a later rewrite would change', async () => {
    const stored = await storeTurns(2, 'zstd', { detached: true, trailing: true })
    const mounted = await mount(stored.root)
    try {
      mounted.ctx.sessions.registerMessageProjection({
        type: 'request/context',
        project(event: SessionEvent<'request/context'>, context: SessionMessageProjectionContext) {
          const node = context.nodes[0]
          const original = node === undefined ? undefined : context.messages.get(node)
          return node === undefined || original === undefined
            ? new Map()
            : new Map([[node, freezeMessage({ ...original, content: [{ type: 'text', text: String((event.data as { model: unknown }).model) }] })]])
        },
      })
      // The complete replay heals no record: the rewrite after the last turn would replace a message
      // the window relies on, so the boundary of that turn cannot be derived exactly.
      using preparation = await mounted.persistence.prepare(stored.id)
      expect(preparation.session.firstResidentSeq).toBe(0)
      expect(existsSync(recordPath(stored))).toBe(false)
    } finally {
      await mounted.dispose()
    }
  })

  it('removes the record with its log', async () => {
    const stored = await storeTurns(2)
    expect(existsSync(recordPath(stored))).toBe(true)
    const mounted = await mount(stored.root)
    try {
      expect(await mounted.persistence.delete(stored.id)).toBe(true)
      expect(existsSync(recordPath(stored))).toBe(false)
    } finally {
      await mounted.dispose()
    }
  })
})
