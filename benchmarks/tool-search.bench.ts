/**
 * `grep` / `glob` cost through the real tool registry, subprocess seam, and
 * packaged ripgrep: large single-file grep results (the Host-side result
 * pipeline), a tree with a large ignored subtree (the two-pass ignore-respecting
 * `glob`), the requested modification-time order, and the event-loop delay a
 * big result imposes on the rest of the Host.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalSpillStore from '@deepseek-ai/dsh-spill-local'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { median, rounded } from './support/measurements.ts'

const SAMPLES = 5
/** Matching lines in the two single-file grep workloads. */
const GREP_SMALL = 10_000
const GREP_LARGE = 100_000
/** Tracked source files in the tree workload. */
const TREE_SOURCE_FILES = 10_000
/** Ignored generated files in the same tree. */
const TREE_GENERATED_FILES = 30_000

/**
 * Reference medians on the reference machine (Linux, local disk, packaged
 * ripgrep 15): grep 10k ≈ 110 ms, grep 100k ≈ 760 ms, glob ≈ 80 ms, loop
 * delay ≈ 15 ms except ≈ 600 ms for grep 100k, whose registry-side result
 * finalization is one synchronous block. The budgets leave room for CI
 * variance while still failing on the Host-side regressions the search
 * pipeline work removed (grep 100k measured 3,059 ms before it).
 */
const BUDGETS = {
  grepSmallMs: 400,
  grepLargeMs: 1_000,
  globMs: 1_000,
  loopDelayMs: 150,
  /** The one synchronous result-finalization block of the largest workload. */
  grepLargeLoopDelayMs: 1_000,
} as const

interface Sample {
  readonly totalMs: number
  readonly processMs: number | undefined
  readonly parseMs: number | undefined
  readonly finalizeMs: number | undefined
  readonly artifactMs: number | undefined
  readonly loopDelayMs: number
}

let scratch = ''
/** The spill root stays outside the searched tree, like a real DSH home. */
let artifacts = ''
let ctx: Context
let diagnostics: string[] = []

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'harniverse-tool-search-benchmark-'))
  artifacts = await mkdtemp(join(tmpdir(), 'harniverse-tool-search-artifacts-'))
  await mkdir(join(scratch, '.git'), { recursive: true })
  await mkdir(join(scratch, 'src'), { recursive: true })
  await mkdir(join(scratch, 'generated'), { recursive: true })
  await writeFile(join(scratch, '.gitignore'), 'generated/\n')
  await writeFile(join(scratch, 'some.txt'), 'let word = "matched data";\n'.repeat(GREP_SMALL))
  await writeFile(join(scratch, 'many.txt'), 'let word = "matched data";\n'.repeat(GREP_LARGE))
  let index = 0
  for (; index < TREE_SOURCE_FILES; index++) {
    await writeFile(join(scratch, 'src', `source-${index}.ts`), 'const value = 1\n')
  }
  for (let generated = 0; generated < TREE_GENERATED_FILES; generated++) {
    await writeFile(join(scratch, 'generated', `page-${generated}.html`), '<div>generated</div>\n')
  }

  ctx = new Context()
  diagnostics = []
  ctx.logger.info = ((message: unknown) => { diagnostics.push(String(message)) }) as typeof ctx.logger.info
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalSpillStore, { root: artifacts, cleanupPeriodDays: 0 })
  await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: false, diagnostics: true })
})

afterAll(async () => {
  if (scratch !== '') await rm(scratch, { recursive: true, force: true })
  if (artifacts !== '') await rm(artifacts, { recursive: true, force: true })
})

/** Run one search and time it, sampling the event-loop delay it causes for other work. */
async function search(name: 'glob' | 'grep', args: Record<string, unknown>): Promise<Sample> {
  let callId = 0
  const agent = { session: { header: { id: 'tool-search-benchmark', cwd: scratch } } }
  const run = async (): Promise<Sample> => {
    let delayMs = 0
    const started = performance.now()
    let lastTick = started
    const ticker = setInterval(() => {
      const now = performance.now()
      delayMs = Math.max(delayMs, now - lastTick - 10)
      lastTick = now
    }, 10)
    diagnostics = []
    try {
      const result = await ctx.tools.execute({
        signal: new AbortController().signal,
        callId: CallId(`bench-${name}-${++callId}`),
        name,
        arguments: args,
        agent: agent as never,
      })
      if (result.isError) throw new Error(result.content[0]?.type === 'text' ? result.content[0].text : 'search failed')
    } finally {
      clearInterval(ticker)
    }
    const line = diagnostics.find(entry => entry.startsWith('tool-fs-search:'))
    const fields = Object.fromEntries((line ?? '').replace(/^tool-fs-search: /, '').split(' ').map(field => field.split('=')))
    const duration = (key: string): number | undefined => (fields[key] === undefined ? undefined : Number(fields[key]))
    return {
      totalMs: performance.now() - started,
      processMs: duration('process_ms'),
      parseMs: duration('parse_ms'),
      finalizeMs: duration('finalize_ms'),
      artifactMs: duration('artifact_ms'),
      loopDelayMs: delayMs,
    }
  }
  await run() // warm-up
  const samples: Sample[] = []
  for (let index = 0; index < SAMPLES; index++) samples.push(await run())
  const of = (pick: (sample: Sample) => number | undefined): number | undefined => {
    const values = samples.map(pick).filter((value): value is number => value !== undefined)
    return values.length === 0 ? undefined : rounded(median(values))
  }
  return {
    totalMs: rounded(median(samples.map(sample => sample.totalMs))),
    processMs: of(sample => sample.processMs),
    parseMs: of(sample => sample.parseMs),
    finalizeMs: of(sample => sample.finalizeMs),
    artifactMs: of(sample => sample.artifactMs),
    loopDelayMs: rounded(median(samples.map(sample => sample.loopDelayMs))),
  }
}

it('searches large results within budget while keeping the event loop responsive', async () => {
  const grepSmall = await search('grep', { pattern: 'word', path: 'some.txt' })
  const grepLarge = await search('grep', { pattern: 'word', path: 'many.txt' })
  const globDefault = await search('glob', { pattern: '**/*.ts' })
  const globUnignored = await search('glob', { pattern: '**/*.ts', respectIgnore: false })
  const globSorted = await search('glob', { pattern: '**/*.ts', sort: 'modified-asc' })
  const report = {
    benchmark: 'tool-search',
    workload: { samples: SAMPLES, grepSmall: GREP_SMALL, grepLarge: GREP_LARGE, treeSourceFiles: TREE_SOURCE_FILES, treeGeneratedFiles: TREE_GENERATED_FILES },
    results: { grepSmall, grepLarge, globDefault, globUnignored, globSorted },
    budgets: BUDGETS,
  }
  process.stdout.write(`HARNIVERSE_BENCHMARK_RESULT ${JSON.stringify(report)}\n`)

  expect(grepSmall.totalMs).toBeLessThanOrEqual(BUDGETS.grepSmallMs)
  expect(grepLarge.totalMs).toBeLessThanOrEqual(BUDGETS.grepLargeMs)
  expect(globDefault.totalMs).toBeLessThanOrEqual(BUDGETS.globMs)
  expect(globSorted.totalMs).toBeLessThanOrEqual(BUDGETS.globMs)
  expect(grepLarge.loopDelayMs).toBeLessThanOrEqual(BUDGETS.grepLargeLoopDelayMs)
  for (const sample of [grepSmall, globDefault, globUnignored, globSorted]) {
    expect(sample.loopDelayMs).toBeLessThanOrEqual(BUDGETS.loopDelayMs)
  }
}, 180_000)

it('lists the same tracked tree with and without the ignore rules', async () => {
  const agent = { session: { header: { id: 'tool-search-benchmark', cwd: scratch } } }
  const listed = async (args: Record<string, unknown>): Promise<string[]> => {
    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId(`bench-set-${Math.random()}`),
      name: 'glob',
      arguments: args,
      agent: agent as never,
    })
    if (result.isError) throw new Error('glob failed')
    return [...(result.value as { paths: string[] }).paths].sort()
  }
  const tracked = await listed({ pattern: '**/*.ts' })
  expect(tracked).toHaveLength(TREE_SOURCE_FILES)
  // Every tracked file is also listed when the rules are off; the ignored
  // generated subtree holds no .ts file, so the sets coincide.
  expect(await listed({ pattern: '**/*.ts', respectIgnore: false })).toEqual(tracked)
  const everything = await listed({ pattern: '**/*' })
  expect(everything).toHaveLength(TREE_SOURCE_FILES + 3) // + .gitignore, some.txt, many.txt
  expect(await listed({ pattern: '**/*', respectIgnore: false })).toHaveLength(TREE_SOURCE_FILES + TREE_GENERATED_FILES + 3)
}, 180_000)
