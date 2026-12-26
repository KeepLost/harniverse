import { randomBytes } from 'node:crypto'
import { appendFile, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { packChunkRuns } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { LogFrames } from '../src/frames.ts'
import { compressZstdFrame } from '../src/zstd.ts'

const dirs: string[] = []

async function freshLog(frames: readonly Buffer[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-jsonl-frames-'))
  dirs.push(dir)
  const path = join(dir, 'session.jsonl.zstd')
  await writeFile(path, Buffer.concat(frames))
  return path
}

/** One event frame whose plaintext is the given record lines, each newline-terminated. */
async function frame(lines: readonly string[]): Promise<Buffer> {
  return compressZstdFrame(`${lines.join('\n')}\n`)
}

function event(seq: number): string {
  return JSON.stringify({ type: 'turn/start', seq, time: seq + 1, data: { turn: 1 } })
}

const seqs = (events: readonly SessionEvent[]): number[] => events.map(event => event.seq)

afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }) })

describe('LogFrames', () => {
  it('locates a sequence by its frame, extends the directory as the log grows, and rebuilds it after a cut', async () => {
    const first = await frame([event(0), event(1)])
    const second = await frame([event(2), event(3), event(4)])
    const path = await freshLog([first, second])
    const frames = new LogFrames()
    const directory = frames.directorySync(path)
    expect(directory.frames.map(range => range.end - range.start)).toEqual([first.length, second.length])
    expect(frames.directorySync(path)).toBe(directory)
    expect(await frames.directory(path)).toBe(directory)
    expect(frames.frameIndexFor(directory, 1)).toBe(0)
    expect(frames.frameIndexFor(directory, 2)).toBe(1)
    expect(frames.windowStart(directory, 0)).toEqual({ index: 0, prefixBytes: 0 })
    expect(frames.windowStart(directory, 2)).toEqual({ index: 1, prefixBytes: first.length })
    expect(seqs(frames.rangeSync(path, directory, 1, 2, 4).events)).toEqual([2, 3])
    expect(seqs(frames.rangeSync(path, directory, 0, 1).events)).toEqual([1, 2, 3, 4])
    expect(seqs((await frames.suffix(path, directory, 1, 3)).events)).toEqual([3, 4])

    const third = await frame([event(5)])
    await appendFile(path, third)
    const grown = await frames.directory(path)
    expect(grown.frames).toHaveLength(3)
    // A window inside a frame the log continues past starts at that frame's first byte.
    expect(frames.windowStart(grown, 3)).toEqual({ index: 1, prefixBytes: first.length })
    // A window that opens inside the last frame starts at its first byte; one that opens after it ends it.
    expect(frames.windowStart(grown, 5)).toEqual({ index: 2, prefixBytes: first.length + second.length })
    expect(frames.windowStart(grown, 6)).toEqual({ index: 2, prefixBytes: first.length + second.length + third.length })
    const fourth = await frame([event(6)])
    await appendFile(path, fourth)
    expect(frames.directorySync(path).frames).toHaveLength(4)
    await truncate(path, first.length)
    expect(frames.directorySync(path).frames).toHaveLength(1)
    await appendFile(path, second)
    expect((await frames.directory(path)).frames).toHaveLength(2)
  })

  it('refuses a frame cut back after its directory was read', async () => {
    const path = await freshLog([await frame([event(0), event(1)]), await frame([event(2)])])
    const frames = new LogFrames()
    const directory = frames.directorySync(path)
    const second = directory.frames[1]!
    expect(seqs((await frames.suffix(path, directory, 1, 2)).events)).toEqual([2])
    await truncate(path, second.start + 4)
    expect(() => frames.rangeSync(path, directory, 1, 2)).toThrow(`frame at byte ${String(second.start)} is short`)
    await expect(frames.suffix(path, directory, 1, 2)).rejects.toThrow(`frame at byte ${String(second.start)} is short`)
  })

  it('reports a frame the log only partly holds and keeps the complete frames it had', async () => {
    const path = await freshLog([await frame([event(0)])])
    const frames = new LogFrames()
    const complete = frames.directorySync(path)
    await appendFile(path, (await frame([event(1)])).subarray(0, 12))
    const torn = frames.directorySync(path)
    expect(torn.torn).toBe(true)
    expect(torn.frames).toEqual(complete.frames)
    expect(frames.directorySync(path)).toBe(torn)
  })

  it('reads the first sequence of a packed chunk row and of a record without a newline, and skips blank lines', async () => {
    const chunks = [0, 1, 2].map(seq => ({
      type: 'assistant/chunk', seq, time: 10 + seq,
      data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'x' } },
    })) as unknown as SessionEvent[]
    const packed = packChunkRuns(chunks).map(row => JSON.stringify(row))
    expect(JSON.parse(packed[0]!) as { type: string }).toMatchObject({ type: 'text-chunks' })
    const path = await freshLog([
      await compressZstdFrame(`${packed.join('\n')}\n`),
      await frame([event(3), '', event(4), '']),
      await compressZstdFrame(event(5)),
    ])
    const frames = new LogFrames()
    const directory = frames.directorySync(path)
    expect(frames.frameIndexFor(directory, 1)).toBe(0)
    expect(frames.frameIndexFor(directory, 4)).toBe(1)
    expect(frames.frameIndexFor(directory, 5)).toBe(2)
    expect(seqs(frames.rangeSync(path, directory, 0, 0).events)).toEqual([0, 1, 2, 3, 4])
    expect(seqs((await frames.suffix(path, directory, 1, 3)).events)).toEqual([3, 4])
  })

  it('scans a frame larger than one read, and reports a torn tail longer than one', async () => {
    // Incompressible text, so the frame takes more than one scan read.
    const large = await compressZstdFrame(randomBytes(1_500_000).toString('base64'))
    expect(large.length).toBeGreaterThan(1024 * 1024)
    const path = await freshLog([await frame([event(0)]), large])
    const frames = new LogFrames()
    const directory = await frames.directory(path)
    expect(directory.torn).toBe(false)
    expect(directory.frames.map(range => range.end - range.start)).toEqual([directory.frames[0]!.end, large.length])
    expect(frames.directorySync(path)).toBe(directory)
    await appendFile(path, (await compressZstdFrame(randomBytes(1_500_000).toString('base64'))).subarray(0, 1_200_000))
    const torn = frames.directorySync(path)
    expect(torn.torn).toBe(true)
    expect(torn.frames).toEqual(directory.frames)
    await appendFile(path, await frame([event(1)]))
    // The partial frame is still cut: only the complete frames after it count when it is repaired elsewhere.
    expect(frames.directorySync(path).torn).toBe(true)
  })

  it('refuses a frame whose first record has no sequence and a frame with a sequence gap', async () => {
    const frames = new LogFrames()
    const unnumbered = await freshLog([await frame([event(0)]), await frame(['{"type":"turn/start","time":1,"data":{}}'])])
    expect(() => frames.frameIndexFor(frames.directorySync(unnumbered), 1)).toThrow('first record of a frame has no sequence')
    const gapped = await freshLog([await frame([event(0)]), await frame([event(2), event(4)])])
    expect(() => frames.rangeSync(gapped, frames.directorySync(gapped), 1, 2)).toThrow('seq gap at 4 (expected 3)')
  })

  it('yields to the event loop once a slice budget passes and observes cancellation there', async () => {
    const path = await freshLog([await frame([event(0)]), await frame([event(1)])])
    const frames = new LogFrames()
    const directory = frames.directorySync(path)
    // Every reading of the clock jumps past the deadline the previous one set.
    let clock = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 1e12))
    try {
      expect(seqs((await frames.suffix(path, directory, 0, 0)).events)).toEqual([0, 1])
      const controller = new AbortController()
      controller.abort()
      await expect(frames.suffix(path, directory, 0, 0, controller.signal)).rejects.toThrow()
    } finally {
      now.mockRestore()
    }
  })
})
