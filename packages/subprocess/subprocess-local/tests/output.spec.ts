import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { encodeForWrite } from '@deepseek-ai/dsh-fs-codec'
import type { SubprocessOutputPage } from '@deepseek-ai/dsh-subprocess'
import { OutputCollector } from '../src/output.ts'
import type { SpillOptions } from '../src/output.ts'

/** One-shot `node:fs` faults; a test arms one and the next matching call fails. */
const faults = vi.hoisted(() => ({
  failNextClose: false,
  failNextOpen: false,
  failNextRead: false,
  stallNextWrite: false,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const failure = (operation: string, code: string) => Object.assign(new Error(`simulated ${code} on ${operation}`), { code })
  const take = (operation: 'Close' | 'Open' | 'Read'): boolean => {
    const armed = `failNext${operation}` as keyof typeof faults
    if (!faults[armed]) return false
    faults[armed] = false
    return true
  }
  return {
    ...actual,
    closeSync(fd: number): void {
      if (take('Close')) throw failure('close', 'EIO')
      actual.closeSync(fd)
    },
    openSync(path: import('node:fs').PathLike, flags: import('node:fs').OpenMode, mode?: import('node:fs').Mode | null): number {
      if (take('Open')) throw failure('open', 'ENOSPC')
      return actual.openSync(path, flags, mode)
    },
    readSync(fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number): number {
      if (take('Read')) throw failure('read', 'EIO')
      return actual.readSync(fd, buffer, offset, length, position)
    },
    writeSync(...args: Parameters<typeof actual.writeSync>): number {
      if (faults.stallNextWrite) {
        faults.stallNextWrite = false
        return 0
      }
      return actual.writeSync(...args)
    },
  }
})

/** The platform temp directory before any test stubs the environment variables it reads. */
const realTmpdir = tmpdir()

const spillRoot = mkdtempSync(join(realTmpdir, 'dsh-subprocess-page-'))

afterAll(() => {
  rmSync(spillRoot, { recursive: true, force: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
  faults.failNextClose = false
  faults.failNextOpen = false
  faults.failNextRead = false
  faults.stallNextWrite = false
})

/** Point every variable `os.tmpdir()` consults at a directory that does not exist. */
function stubMissingTemp(): void {
  const missing = join(realTmpdir, 'dsh-missing-temp', 'deeper')
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, missing)
}

/** A fresh private spill directory, so a test's file counts are exact. */
function spillDirOf(name: string): string {
  const dir = join(spillRoot, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Spill options capped at `maxBytes` per file; failures are collected for assertions. */
function spillOptions(maxBytes: number, dir: string): { options: SpillOptions; failures: { error: unknown; label: string }[] } {
  const failures: { error: unknown; label: string }[] = []
  return { options: { maxBytes, dir, onFailure: (error, label) => { failures.push({ error, label }) } }, failures }
}

/** Push `bytes` in fixed-size chunks, so file and page boundaries fall inside chunks. */
function pushInChunks(collector: OutputCollector, bytes: Buffer, chunkSize: number): void {
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    collector.push(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)))
  }
}

/** `count` numbered lines of the form `line-0001\n`. */
function numberedLines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line-${String(index + 1).padStart(4, '0')}\n`).join('')
}

/** The concatenation of every spill file in byte order. */
function spillContent(paths: readonly string[]): string {
  return paths.map(path => readFileSync(path, 'utf8')).join('')
}

/** One page with the whole-stream offset it was read from. */
type LocatedPage = SubprocessOutputPage & { offset: number }

/** Read successive pages from offset 0 until the stream ends. */
async function readAllPages(collector: OutputCollector, budget: number): Promise<LocatedPage[]> {
  const pages: LocatedPage[] = []
  let offset = 0
  for (;;) {
    const page = await collector.readPage(offset, budget)
    if (page === null) throw new Error(`bytes at ${offset} are not recoverable`)
    if (page.text.length > 0) pages.push({ ...page, offset })
    if (page.nextOffsetBytes <= offset) return pages
    offset = page.nextOffsetBytes
  }
}

/** A collector whose stream `aaaabbbb` was spilled in full and sealed. */
function settledSpill(name: string): { collector: OutputCollector; paths: readonly string[] } {
  const { options } = spillOptions(100, spillDirOf(name))
  const collector = new OutputCollector(4, name, options)
  collector.push(Buffer.from('aaaa'))
  collector.push(Buffer.from('bbbb'))
  return { collector, paths: collector.finalize().spillPaths! }
}

describe('OutputCollector — rolling spill files', () => {
  it('keeps one intact file that is both spillPath and spillPaths[0]', () => {
    const { options } = spillOptions(100, spillDirOf('single'))
    const collector = new OutputCollector(4, 'single', options)
    collector.push(Buffer.from('aaaa'))
    collector.push(Buffer.from('bbbb'))

    const read = collector.readFrom(0)
    expect(read.lossy).toBe(true)
    expect(read.spillPaths).toEqual([read.spillPath])

    const out = collector.finalize()
    expect(out).toEqual({ text: 'bbbb', truncated: true, spillPath: read.spillPath, spillPaths: [read.spillPath] })
    expect(readFileSync(out.spillPath!, 'utf8')).toBe('aaaabbbb')
  })

  it('rolls to a further file at the cap and keeps every file', () => {
    const { options } = spillOptions(8, spillDirOf('roll'))
    const collector = new OutputCollector(4, 'roll', options)
    collector.push(Buffer.from('aaaa'))
    collector.push(Buffer.from('bbbb'))
    const first = collector.readFrom(0).spillPath!
    collector.push(Buffer.from('c'))
    collector.push(Buffer.from('dddd'))

    const out = collector.finalize()
    expect(out.text).toBe('dddd')
    expect(out.truncated).toBe(true)
    expect(out.spillPath).toBe(first)
    expect(out.spillPaths).toHaveLength(2)
    expect(spillContent(out.spillPaths!)).toBe('aaaabbbbcdddd')
    const second = out.spillPaths![1]!
    if (process.platform !== 'win32') {
      expect(statSync(first).mode & 0o777).toBe(0o600)
      expect(statSync(second).mode & 0o777).toBe(0o600)
    }
    expect(basename(second)).toMatch(/^dsh-subprocess-\d+-\d+-[0-9a-f]{12}-roll\.log$/)
  })

  it('leaves exactly three intact files for a stream of about three caps, before and after sealing', async () => {
    const dir = spillDirOf('three-caps')
    const stream = Buffer.from(numberedLines(290))
    const collector = new OutputCollector(50, 'three-caps', spillOptions(1_000, dir).options)
    pushInChunks(collector, stream, 37)

    const live = await collector.readPage(0, 1_000_000)
    expect(live).toEqual({ text: stream.toString(), nextOffsetBytes: 2_900, totalBytes: 2_900 })

    const out = collector.finalize()
    expect(out.spillPaths).toHaveLength(3)
    expect(out.spillPaths!.map(path => statSync(path).size)).toEqual([1_000, 1_000, 900])
    expect(spillContent(out.spillPaths!)).toBe(stream.toString())
    expect(readdirSync(dir)).toHaveLength(3)
    await expect(collector.readPage(0, 1_000_000)).resolves.toEqual(live)
  })

  it('splits a chunk larger than the cap across files', () => {
    const dir = spillDirOf('split')
    const collector = new OutputCollector(4, 'split', spillOptions(4, dir).options)
    collector.push(Buffer.from('abcdefgh'))

    const out = collector.finalize()
    expect(out.text).toBe('efgh')
    expect(out.spillPaths).toHaveLength(2)
    expect(out.spillPaths!.map(path => statSync(path).size)).toEqual([4, 4])
    expect(spillContent(out.spillPaths!)).toBe('abcdefgh')
  })

  it('pages seamlessly across file boundaries and into the in-memory tail', async () => {
    // 150 lines of 12 bytes (é is two bytes): 1_800 bytes, six files of 300.
    const stream = Buffer.from(Array.from({ length: 150 }, (_, index) => `héllo-${String(index + 1).padStart(4, '0')}\n`).join(''))
    const collector = new OutputCollector(50, 'pages', spillOptions(300, spillDirOf('pages')).options)
    pushInChunks(collector, stream, 37)

    const pages = await readAllPages(collector, 128)
    expect(pages.map(page => page.text).join('')).toBe(stream.toString())
    expect(pages.at(-1)).toMatchObject({ offset: 1_680, nextOffsetBytes: 1_800, totalBytes: 1_800 })
    // Every page but the last stops right after a line break inside its budget.
    expect(pages.slice(0, -1).every(page => page.text.endsWith('\n') && Buffer.byteLength(page.text) <= 128)).toBe(true)
    expect(pages.some(page => page.offset < 300 && page.nextOffsetBytes > 300)).toBe(true)
    // The tail starts at byte 1_750: one page crosses from the last spill file into memory.
    expect(pages.some(page => page.offset < 1_750 && page.nextOffsetBytes > 1_750)).toBe(true)
  })

  it('ends a mid-stream page right after the last line break inside the budget', async () => {
    const collector = new OutputCollector(100, 'line-cut', undefined)
    collector.push(Buffer.from('aaaa\nbbbb\ncccc\ndddd\n'))

    await expect(collector.readPage(0, 12)).resolves.toEqual({ text: 'aaaa\nbbbb\n', nextOffsetBytes: 10, totalBytes: 20 })
    await expect(collector.readPage(0, 3)).resolves.toEqual({ text: 'aaa', nextOffsetBytes: 3, totalBytes: 20 })
    await expect(collector.readPage(10, 12)).resolves.toEqual({ text: 'cccc\ndddd\n', nextOffsetBytes: 20, totalBytes: 20 })
  })

  it('ends a page without a line break at a character boundary', async () => {
    const collector = new OutputCollector(100, 'char-cut', undefined)
    collector.push(Buffer.from('你好世界'))

    await expect(collector.readPage(0, 4)).resolves.toEqual({ text: '你', nextOffsetBytes: 3, totalBytes: 12 })
    await expect(collector.readPage(3, 4)).resolves.toEqual({ text: '好', nextOffsetBytes: 6, totalBytes: 12 })
    await expect(collector.readPage(6, 100)).resolves.toEqual({ text: '世界', nextOffsetBytes: 12, totalBytes: 12 })
  })

  it('keeps an incomplete trailing sequence of a live stream for the next page', async () => {
    // "héllo ÿ" is 9 bytes; the cut leaves the lead byte of ÿ (at 7) incomplete.
    const bytes = Buffer.from('héllo ÿ')
    const collector = new OutputCollector(100, 'live-end', undefined)
    collector.push(bytes.subarray(0, bytes.length - 1))
    await expect(collector.readPage(0, 100)).resolves.toEqual({ text: 'héllo ', nextOffsetBytes: 7, totalBytes: 8 })

    collector.push(bytes.subarray(bytes.length - 1))
    await expect(collector.readPage(7, 100)).resolves.toEqual({ text: 'ÿ', nextOffsetBytes: 9, totalBytes: 9 })
  })

  it('releases a held-back sequence once the stream ended', async () => {
    const collector = new OutputCollector(100, 'settled-end', undefined)
    collector.push(Buffer.from('ok\n'))
    collector.push(Buffer.from([0xc3]))
    collector.seal()
    await expect(collector.readPage(0, 100)).resolves.toEqual({ text: 'ok\n\ufffd', nextOffsetBytes: 4, totalBytes: 4 })
  })

  it('decodes a page under mixed decoding line by line', async () => {
    const encoded = encodeForWrite('老机器输出第一行\n', 'gb18030')
    if (!encoded.ok) throw new Error('fixture not encodable in gb18030')
    const collector = new OutputCollector(1 << 16, 'mixed-page', undefined, { kind: 'mixed', legacy: ['gb18030'] })
    collector.push(Buffer.concat([Buffer.from(encoded.bytes), Buffer.from('plain utf8 line\n')]))

    await expect(collector.readPage(0, 1_000)).resolves.toMatchObject({ text: '老机器输出第一行\nplain utf8 line\n' })
  })
})

describe('OutputCollector — paged reads', () => {
  it('serves a short stream from memory and reports the stream length', async () => {
    const collector = new OutputCollector(1_000, 'memory', undefined)
    collector.push(Buffer.from('hello\nworld\n'))

    expect(collector.totalBytes()).toBe(12)
    await expect(collector.readPage(0, 5)).resolves.toEqual({ text: 'hello', nextOffsetBytes: 5, totalBytes: 12 })
    await expect(collector.readPage(5, 100)).resolves.toEqual({ text: '\nworld\n', nextOffsetBytes: 12, totalBytes: 12 })
  })

  it('resolves an empty page at or past the end of the stream, and for an empty budget', async () => {
    const collector = new OutputCollector(1_000, 'empty-page', undefined)
    collector.push(Buffer.from('hello\nworld\n'))

    await expect(collector.readPage(12, 10)).resolves.toEqual({ text: '', nextOffsetBytes: 12, totalBytes: 12 })
    await expect(collector.readPage(50, 10)).resolves.toEqual({ text: '', nextOffsetBytes: 50, totalBytes: 12 })
    await expect(collector.readPage(0, 0)).resolves.toEqual({ text: '', nextOffsetBytes: 0, totalBytes: 12 })
  })

  it('resolves null before the in-memory tail of a stream that never spilled', async () => {
    const collector = new OutputCollector(4, 'tail-only', undefined)
    collector.push(Buffer.from('aaaa'))
    collector.push(Buffer.from('bbbb'))

    await expect(collector.readPage(0, 10)).resolves.toBeNull()
    await expect(collector.readPage(4, 10)).resolves.toEqual({ text: 'bbbb', nextOffsetBytes: 8, totalBytes: 8 })
  })

  it('resolves null before the tail after a spill open failure, and still serves the tail', async () => {
    const removed = join(spillRoot, 'removed')
    mkdirSync(removed)
    rmSync(removed, { recursive: true })
    const { options, failures } = spillOptions(100, removed)
    const collector = new OutputCollector(4, 'enoent-page', options)
    collector.push(Buffer.from('aaaa'))
    collector.push(Buffer.from('bbbb'))
    collector.push(Buffer.from('cc'))

    expect(failures).toHaveLength(1)
    await expect(collector.readPage(0, 10)).resolves.toBeNull()
    // The tail holds the last four bytes (the end of "bbbb" and "cc").
    await expect(collector.readPage(6, 10)).resolves.toEqual({ text: 'bbcc', nextOffsetBytes: 10, totalBytes: 10 })
    const read = collector.readFrom(0)
    expect(read.lossy).toBe(true)
    expect(read.spillPath).toBeUndefined()
    expect(read.spillPaths).toBeUndefined()
  })

  it('keeps earlier files page-readable after a later file fails to open, and stops at the gap', async () => {
    const dir = spillDirOf('gap')
    const { options, failures } = spillOptions(4, dir)
    const collector = new OutputCollector(4, 'gap', options)
    collector.push(Buffer.from('aaaa'))
    collector.push(Buffer.from('bbbb'))
    collector.push(Buffer.from('cccc'))
    const intact = collector.readFrom(0).spillPaths!
    expect(intact).toHaveLength(3)

    faults.failNextOpen = true
    collector.push(Buffer.from('dddd'))
    expect(failures).toHaveLength(1)
    expect((failures[0]!.error as NodeJS.ErrnoException).code).toBe('ENOSPC')
    expect(failures[0]!.label).toBe('gap')

    collector.push(Buffer.from('eeee'))
    expect(failures).toHaveLength(1)
    // No file set holds the complete stream, so nothing is advertised as the full output.
    expect(collector.finalize()).toEqual({ text: 'eeee', truncated: true })
    expect(readdirSync(dir)).toHaveLength(3)
    expect(spillContent(intact)).toBe('aaaabbbbcccc')

    await expect(collector.readPage(0, 100)).resolves.toEqual({ text: 'aaaabbbbcccc', nextOffsetBytes: 12, totalBytes: 20 })
    await expect(collector.readPage(12, 100)).resolves.toBeNull()
    await expect(collector.readPage(16, 100)).resolves.toEqual({ text: 'eeee', nextOffsetBytes: 20, totalBytes: 20 })
  })

  it('stops paging at a file whose final close failed', async () => {
    const dir = spillDirOf('seal-fail')
    const collector = new OutputCollector(4, 'seal-fail', spillOptions(10, dir).options)
    collector.push(Buffer.from('aaaaaaaaaa'))
    collector.push(Buffer.from('bbbbbbbbbb'))
    collector.push(Buffer.from('ccddd'))
    const tracked = collector.readFrom(0).spillPaths!
    expect(tracked).toHaveLength(3)

    faults.failNextClose = true
    expect(collector.finalize()).toEqual({ text: 'cddd', truncated: true })
    expect(readdirSync(dir)).toHaveLength(3)

    // The two sealed files page; the dropped one covers byte 20, which the four-byte tail (from 21) does not.
    await expect(collector.readPage(0, 100)).resolves.toEqual({ text: 'aaaaaaaaaabbbbbbbbbb', nextOffsetBytes: 20, totalBytes: 25 })
    await expect(collector.readPage(20, 100)).resolves.toBeNull()
    await expect(collector.readPage(21, 100)).resolves.toEqual({ text: 'cddd', nextOffsetBytes: 25, totalBytes: 25 })
    expect(statSync(tracked[0]!).size).toBe(10)
  })
})

describe('OutputCollector — spill fault containment', () => {
  it('fails the spill once when a write makes no progress, and keeps collecting', () => {
    const dir = spillDirOf('stall')
    const { options, failures } = spillOptions(100, dir)
    const collector = new OutputCollector(4, 'stall', options)
    collector.push(Buffer.from('aaaa'))

    faults.stallNextWrite = true
    collector.push(Buffer.from('bbbb'))
    expect(failures).toHaveLength(1)
    expect((failures[0]!.error as Error).message).toBe('spill write made no progress')
    expect(readdirSync(dir)).toEqual([])

    collector.push(Buffer.from('cc'))
    expect(failures).toHaveLength(1)
    expect(collector.finalize()).toEqual({ text: 'bbcc', truncated: true })
  })

  it('fails the spill once for a non-positive cap, and keeps collecting', () => {
    const dir = spillDirOf('zero-cap')
    const { options, failures } = spillOptions(0, dir)
    const collector = new OutputCollector(4, 'zero-cap', options)

    collector.push(Buffer.from('aaaa'))
    collector.push(Buffer.from('bbbb'))
    expect(failures).toHaveLength(1)
    expect((failures[0]!.error as Error).message).toBe('spill maxBytes must be positive, got 0')
    expect(readdirSync(dir)).toEqual([])
    expect(collector.finalize()).toEqual({ text: 'bbbb', truncated: true })
  })

  it('retries the failed close of a discarded file once at seal', () => {
    for (const retryFails of [false, true]) {
      const name = retryFails ? 'stray-retry-fails' : 'stray-retry-ok'
      const { options, failures } = spillOptions(100, spillDirOf(name))
      const collector = new OutputCollector(4, name, options)
      collector.push(Buffer.from('aaaa'))

      // The stalled write discards the open file; its close fails and is retained for seal.
      faults.failNextClose = true
      faults.stallNextWrite = true
      collector.push(Buffer.from('bbbb'))
      expect(failures).toHaveLength(1)

      faults.failNextClose = retryFails
      expect(() => { collector.finalize() }).not.toThrow()
      expect(faults.failNextClose).toBe(false)

      // The retained descriptor is released: a later seal closes nothing.
      faults.failNextClose = true
      collector.seal()
      expect(faults.failNextClose).toBe(true)
    }
  })
})

describe('OutputCollector — paging fault handling', () => {
  it('resolves null once a spill file was removed, while the tail stays readable', async () => {
    const { collector, paths } = settledSpill('removed-file')
    unlinkSync(paths[0]!)

    await expect(collector.readPage(0, 4)).resolves.toBeNull()
    await expect(collector.readPage(4, 10)).resolves.toEqual({ text: 'bbbb', nextOffsetBytes: 8, totalBytes: 8 })
  })

  it('resolves null once a spill file no longer holds its byte range', async () => {
    const { collector, paths } = settledSpill('short-file')
    truncateSync(paths[0]!, 2)

    await expect(collector.readPage(0, 4)).resolves.toBeNull()
  })

  it('resolves null for the read the fault hit, and serves the next one', async () => {
    const { collector } = settledSpill('read-fault')

    faults.failNextRead = true
    await expect(collector.readPage(0, 4)).resolves.toBeNull()
    await expect(collector.readPage(0, 4)).resolves.toEqual({ text: 'aaaa', nextOffsetBytes: 4, totalBytes: 8 })
  })

  it('keeps the page when the read descriptor fails to close', async () => {
    const { collector } = settledSpill('close-fault')

    faults.failNextClose = true
    await expect(collector.readPage(0, 4)).resolves.toEqual({ text: 'aaaa', nextOffsetBytes: 4, totalBytes: 8 })
    expect(faults.failNextClose).toBe(false)
  })
})

describe('OutputCollector — cursor alignment under mixed decoding', () => {
  /** GB18030 bytes of `text`; `啊` starts with byte 0xB0, which lies inside the UTF-8 continuation range. */
  const legacy = (text: string): Buffer => {
    const encoded = encodeForWrite(text, 'gb18030')
    if (!encoded.ok) throw new Error(`fixture not encodable in gb18030: ${text}`)
    return Buffer.from(encoded.bytes)
  }

  it('keeps interleaved cursors aligned: a cursor resuming at its own offset still decodes through the legacy charset', () => {
    expect(legacy('啊')[0]).toBe(0xb0)
    const collector = new OutputCollector(1 << 16, 'cursors', undefined, { kind: 'mixed', legacy: ['gb18030'] })
    collector.push(legacy('第一行\n'))
    const cursor = collector.readFrom(0).nextOffset
    collector.push(legacy('啊第二行\n'))
    // Another cursor (a tap pump or a settlement re-read) moved on in between.
    collector.readFrom(0)

    expect(collector.readFrom(cursor).text).toBe('啊第二行\n')
  })

  it('judges a resume offset foreign again once newer cursors crowded it out', () => {
    const collector = new OutputCollector(1 << 16, 'crowded', undefined, { kind: 'mixed', legacy: ['gb18030'] })
    collector.push(legacy('第一行\n'))
    const forgotten = collector.readFrom(0).nextOffset
    const later = Array.from({ length: 5 }, (_, index) => `第${index}行\n`)
    for (const line of ['啊第二行\n', ...later]) {
      collector.push(legacy(line))
      collector.readFrom(0)
    }

    // The first line of the window is treated as UTF-8; the lines after it still decode through GB18030.
    expect(collector.readFrom(forgotten).text).toBe(`${legacy('啊第二行\n').toString('utf8')}${later.join('')}`)
  })
})

describe('privateSpillDir', () => {
  it('falls back to a private directory under the harness home when the OS temp area is unusable', async () => {
    const home = mkdtempSync(join(realTmpdir, 'dsh-spill-home-'))
    vi.stubEnv('DSH_HOME', home)
    stubMissingTemp()
    try {
      vi.resetModules()
      const fresh = await import('../src/output.ts')
      const dir = fresh.privateSpillDir()
      expect(dirname(dir)).toBe(join(home, 'tmp'))
      expect(basename(dir)).toMatch(/^dsh-subprocess-/)
      if (process.platform !== 'win32') expect(statSync(dir).mode & 0o777).toBe(0o700)
      // The directory is created once per process.
      expect(fresh.privateSpillDir()).toBe(dir)
    } finally {
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
