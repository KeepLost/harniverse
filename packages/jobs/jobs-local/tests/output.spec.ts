import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { resolveRunTempDir } from '@deepseek-ai/dsh-home-paths'
import { JobId } from '@deepseek-ai/dsh-jobs'
import type { JobHooks, JobOutcome, JobOutputStream, JobOutputPage } from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'

// Every test owns a private run temp directory, so its file assertions never
// race another suite's extractions in the shared OS temp directory.
const temp = vi.hoisted(() => ({ dir: '' }))

vi.mock('@deepseek-ai/dsh-home-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-home-paths')>()
  return { ...actual, resolveRunTempDir: vi.fn(() => temp.dir) }
})

const PAGE_BYTES = 256 * 1024

beforeEach(async () => {
  temp.dir = await mkdtemp(join(tmpdir(), 'dsh-jobs-local-extract-'))
})

afterEach(async () => {
  await rm(temp.dir, { recursive: true, force: true })
})

async function harness(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LocalJobRegistry)
  ctx.jobs.attachController('test-controller')
  return ctx
}

/** Start a live unowned job whose hooks expose the given streams and tap. */
function start(ctx: Context, hooks: Pick<JobHooks, 'outputStreams' | 'tapOutput'>): JobId {
  return ctx.jobs.start({
    kind: 'bash',
    label: 'paged job',
    run: () => ({ cancel() {}, done: new Promise<JobOutcome>(() => {}), ...hooks }),
  })
}

/** Extraction files present in the test's run temp directory right now. */
function extractions(): string[] {
  return readdirSync(temp.dir).filter(name => name.startsWith('dsh-job-output-')).sort()
}

/** An in-memory complete-output stream over ASCII text, paged by byte offset; records every read. */
function paged(text: () => string): { stream: JobOutputStream; reads: [offsetBytes: number, maxBytes: number][] } {
  const reads: [offsetBytes: number, maxBytes: number][] = []
  const stream: JobOutputStream = {
    totalBytes: () => text().length,
    readPage(offsetBytes, maxBytes) {
      reads.push([offsetBytes, maxBytes])
      const source = text()
      const end = Math.min(source.length, offsetBytes + maxBytes)
      return Promise.resolve({ text: source.slice(offsetBytes, end), nextOffsetBytes: end, totalBytes: source.length })
    },
  }
  return { stream, reads }
}

/** A non-consuming tap over a queue: each pump drains what was pushed since. */
function tap(): { queue: string[]; tapOutput: () => string } {
  const queue: string[] = []
  return { queue, tapOutput: () => queue.shift() ?? '' }
}

describe('LocalJobRegistry.extractOutput', () => {
  it('writes normalized stdout to one private file in the run temp directory', async () => {
    const ctx = await harness()
    const out = paged(() => '\x1b[32mbuild\x1b[0m\n10%\r50%\r100%\nwarx\bning\x07\n')
    const id = start(ctx, { outputStreams: () => ({ stdout: out.stream }) })

    const extraction = await ctx.jobs.extractOutput(id, undefined)
    expect(extraction).toEqual({ path: join(temp.dir, basename(extraction.path)), bytes: 19, lines: 3 })
    expect(basename(extraction.path)).toMatch(/^dsh-job-output-[0-9a-f]{16}\.txt$/)
    expect(await readFile(extraction.path, 'utf8')).toBe('build\n100%\nwarning\n')
    if (process.platform !== 'win32') expect((await stat(extraction.path)).mode & 0o777).toBe(0o600)
    expect(extractions()).toEqual([basename(extraction.path)])
  })

  it('appends stderr behind a [stderr] line only when stderr holds bytes', async () => {
    const ctx = await harness()
    const both = start(ctx, {
      outputStreams: () => ({ stdout: paged(() => 'out\n').stream, stderr: paged(() => 'err\n').stream }),
    })
    const written = await ctx.jobs.extractOutput(both, undefined)
    expect(await readFile(written.path, 'utf8')).toBe('out\n[stderr]\nerr\n')
    expect(written).toMatchObject({ bytes: 17, lines: 3 })

    // A stderr stream without bytes, and no stderr stream at all, add no marker.
    const emptyStderr = start(ctx, {
      outputStreams: () => ({ stdout: paged(() => 'out\n').stream, stderr: paged(() => '').stream }),
    })
    expect(await readFile((await ctx.jobs.extractOutput(emptyStderr, undefined)).path, 'utf8')).toBe('out\n')
    const stdoutOnly = start(ctx, { outputStreams: () => ({ stdout: paged(() => 'out\n').stream }) })
    expect(await readFile((await ctx.jobs.extractOutput(stdoutOnly, undefined)).path, 'utf8')).toBe('out\n')
  })

  it('starts the [stderr] line on its own line and writes it first when stdout is empty', async () => {
    const ctx = await harness()
    const unterminated = start(ctx, {
      outputStreams: () => ({ stdout: paged(() => 'partial').stream, stderr: paged(() => 'err').stream }),
    })
    const written = await ctx.jobs.extractOutput(unterminated, undefined)
    expect(await readFile(written.path, 'utf8')).toBe('partial\n[stderr]\nerr')
    expect(written).toMatchObject({ bytes: 20, lines: 2 })

    const stderrOnly = start(ctx, {
      outputStreams: () => ({ stdout: paged(() => '').stream, stderr: paged(() => 'err\n').stream }),
    })
    expect(await readFile((await ctx.jobs.extractOutput(stderrOnly, undefined)).path, 'utf8')).toBe('[stderr]\nerr\n')
  })

  it('extracts a running job again as it grows, leaving every read cursor untouched', async () => {
    const ctx = await harness()
    let stdout = 'part'
    const source = tap()
    const id = start(ctx, { tapOutput: source.tapOutput, outputStreams: () => ({ stdout: paged(() => stdout).stream }) })
    source.queue.push('part')

    const first = await ctx.jobs.extractOutput(id, undefined)
    expect(await readFile(first.path, 'utf8')).toBe('part')
    expect(first).toMatchObject({ bytes: 4, lines: 0 })

    stdout = 'partial\n'
    source.queue.push('ial\n')
    const second = await ctx.jobs.extractOutput(id, undefined)
    expect(second.path).not.toBe(first.path)
    expect(await readFile(second.path, 'utf8')).toBe('partial\n')
    expect(second).toMatchObject({ bytes: 8, lines: 1 })
    expect(extractions()).toHaveLength(2)

    // Neither extraction consumed the model's delta nor moved a follower's offset.
    expect(ctx.jobs.read(id)).toMatchObject({ text: 'partial\n', emittedChars: 8 })
    expect(ctx.jobs.follow(id).text).toBe('partial\n')
  })

  it('reads successive 256 KiB pages from offset 0 through one normalizer', async () => {
    const ctx = await harness()
    // Page one ends right after 'abc'; the carriage return that redraws it lands in page two.
    const out = paged(() => `${'x'.repeat(PAGE_BYTES - 4)}abc\rdef\n`)
    const id = start(ctx, { outputStreams: () => ({ stdout: out.stream }) })

    const extraction = await ctx.jobs.extractOutput(id, undefined)
    expect(out.reads).toEqual([[0, PAGE_BYTES], [PAGE_BYTES, PAGE_BYTES]])
    expect(await readFile(extraction.path, 'utf8')).toBe('def\n')
    expect(extraction).toMatchObject({ bytes: 4, lines: 1 })
  })

  it('resolves the run temp directory once per registry', async () => {
    vi.mocked(resolveRunTempDir).mockClear()
    const ctx = await harness()
    const id = start(ctx, { outputStreams: () => ({ stdout: paged(() => 'out\n').stream }) })
    await ctx.jobs.extractOutput(id, undefined)
    await ctx.jobs.extractOutput(id, undefined)
    expect(vi.mocked(resolveRunTempDir)).toHaveBeenCalledTimes(1)

    const other = await harness()
    const otherId = start(other, { outputStreams: () => ({ stdout: paged(() => 'out\n').stream }) })
    await other.jobs.extractOutput(otherId, undefined)
    expect(vi.mocked(resolveRunTempDir)).toHaveBeenCalledTimes(2)
  })

  it('removes the partial file when the signal aborts', async () => {
    const ctx = await harness()
    let release!: (page: JobOutputPage) => void
    let requested!: () => void
    const firstPageRequested = new Promise<void>((resolve) => { requested = resolve })
    let seenWhilePending: string[] = []
    const slow: JobOutputStream = {
      totalBytes: () => 7,
      readPage() {
        // The exclusively created file is already on disk when the first page is requested.
        seenWhilePending = extractions()
        requested()
        return new Promise<JobOutputPage>((resolve) => { release = resolve })
      },
    }
    const id = start(ctx, { outputStreams: () => ({ stdout: slow }) })

    const controller = new AbortController()
    const extraction = ctx.jobs.extractOutput(id, undefined, controller.signal)
    await firstPageRequested
    controller.abort()
    release({ text: 'partial', nextOffsetBytes: 7, totalBytes: 7 })
    await expect(extraction).rejects.toMatchObject({ name: 'AbortError' })
    expect(seenWhilePending).toHaveLength(1)
    expect(extractions()).toEqual([])

    // A signal already aborted rejects before any file is created.
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(ctx.jobs.extractOutput(id, undefined, preAborted.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(extractions()).toEqual([])
  })

  it('removes the partial file and rejects when a page is no longer recoverable', async () => {
    const ctx = await harness()
    const source = paged(() => 'first\nsecond\n')
    let reads = 0
    let seenBeforeFailure: string[] = []
    const failing: JobOutputStream = {
      totalBytes: () => source.stream.totalBytes(),
      readPage(_offsetBytes, _maxBytes) {
        reads += 1
        if (reads === 1) return source.stream.readPage(0, 6)
        seenBeforeFailure = extractions()
        return Promise.resolve(null)
      },
    }
    const id = start(ctx, { outputStreams: () => ({ stdout: failing }) })

    await expect(ctx.jobs.extractOutput(id, undefined))
      .rejects.toThrow('output before byte 6 of job bash-1 is no longer available')
    expect(seenBeforeFailure).toHaveLength(1)
    expect(extractions()).toEqual([])
  })
})
