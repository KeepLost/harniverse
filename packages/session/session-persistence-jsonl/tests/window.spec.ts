import { existsSync } from 'node:fs'
import { appendFile, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { logPath } from '../src/format.ts'
import { CHECKPOINT_FILENAME, checkpointPath, readCheckpoint } from '../src/checkpoint.ts'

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
