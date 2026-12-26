import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LogCheckpoint } from '../src/checkpoint.ts'
import {
  CHECKPOINT_CHAIN_SEGMENT_BYTES,
  CHECKPOINT_VERSION,
  chainHash,
  checkpointPath,
  hashBytes,
  isLogCheckpoint,
  readCheckpoint,
  writeCheckpoint,
} from '../src/checkpoint.ts'

const dirs: string[] = []
const HASH = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)

async function temporary(content?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-jsonl-checkpoint-'))
  dirs.push(dir)
  const path = checkpointPath(join(dir, 'session.jsonl.zstd'))
  if (content !== undefined) await writeFile(path, content)
  return path
}

/** A well-formed record of this version. */
const record = (): LogCheckpoint => ({
  version: CHECKPOINT_VERSION,
  sessionId: 'windowed',
  baseSeq: 6,
  prefixBytes: 40,
  chainBytes: 0,
  chainHash: HASH,
  prefixHash: OTHER,
  boundary: { baseSeq: 6, summary: { countByType: {}, lastSeqByType: {} }, surface: { nodes: [], replaceGeneration: 0 } },
})

afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }) })

describe('checkpoint record', () => {
  it('accepts exactly a record of this version whose boundary names its window', () => {
    expect(isLogCheckpoint(record())).toBe(true)
    expect(isLogCheckpoint(null)).toBe(false)
    expect(isLogCheckpoint('record')).toBe(false)
    const drift: Record<string, unknown>[] = [
      { version: 2 },
      { sessionId: 7 },
      { baseSeq: 0 },
      { baseSeq: 1.5 },
      { prefixBytes: '40' },
      { chainBytes: -1 },
      { chainBytes: 48 },
      { chainBytes: 8 },
      { chainHash: 'not a hash' },
      { prefixHash: 5 },
      { boundary: null },
      { boundary: { baseSeq: 7 } },
    ]
    for (const patch of drift) expect(isLogCheckpoint({ ...record(), ...patch })).toBe(false)
  })

  it('reads a stored record and treats an absent, damaged, or foreign one as a miss', async () => {
    const stored = record()
    const path = await temporary()
    await writeCheckpoint(path, stored)
    expect(await readCheckpoint(path)).toEqual(stored)
    expect(checkpointPath(join(dirs[0]!, 'session.jsonl.zstd'))).toBe(join(dirs[0]!, 'session.checkpoint.json'))
    await writeFile(path, '{not json')
    expect(await readCheckpoint(path)).toBeUndefined()
    await writeFile(path, JSON.stringify({ ...stored, version: 2 }))
    expect(await readCheckpoint(path)).toBeUndefined()
    expect(await readCheckpoint(join(dirs[0]!, 'absent.json'))).toBeUndefined()
  })

  it('extends the chain link by link from a previous record and stops at the end of the file', async () => {
    const path = await temporary()
    await writeFile(path, Buffer.alloc(CHECKPOINT_CHAIN_SEGMENT_BYTES + 100, 7))
    const one = await chainHash(path, CHECKPOINT_CHAIN_SEGMENT_BYTES, undefined)
    const two = await chainHash(path, 2 * CHECKPOINT_CHAIN_SEGMENT_BYTES, undefined)
    expect(two).not.toBe(one)
    // The second link runs past the end of the file and hashes what it finds.
    const linked = await chainHash(path, 2 * CHECKPOINT_CHAIN_SEGMENT_BYTES, {
      ...record(), chainBytes: CHECKPOINT_CHAIN_SEGMENT_BYTES, chainHash: one,
    })
    expect(linked).toBe(two)
    // A record whose link lies beyond the target starts the chain over from the digest it names.
    const restarted = await chainHash(path, CHECKPOINT_CHAIN_SEGMENT_BYTES, {
      ...record(), chainBytes: 2 * CHECKPOINT_CHAIN_SEGMENT_BYTES, chainHash: two,
    })
    expect(restarted).toBe(one)
    expect(await hashBytes(path, 0, 4, HASH)).toMatch(/^[0-9a-f]{64}$/)
    expect(await hashBytes(path, 0, 0, HASH)).toBe(await hashBytes(path, 5, 5, HASH))
  })
})
