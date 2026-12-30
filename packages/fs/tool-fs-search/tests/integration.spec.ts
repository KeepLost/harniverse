/**
 * Integration tests: the REAL local subprocess service plus the PACKAGED
 * ripgrep binary (`@vscode/ripgrep`), exercised through `ctx.tools.execute()`.
 * These verify the WORLD — actual files on disk are discovered and grepped,
 * hostile patterns stay inert (they are plain argv elements; there is no
 * shell layer to escape), real `rg` stderr classifies into the
 * `SEARCH_*` vocabulary, the project's ignore rules shape both tools' scope
 * exactly as ripgrep applies them (including the whitelist override a positive
 * `--glob` would otherwise cause), the requested orders hold, and a large
 * real result streams through the pipe to a complete artifact. The binary ships inside the npm dependency, so the
 * suite runs on every platform without a system `rg` install; the
 * fake-service suite (tools.spec.ts) carries the coverage gate.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { TOOL_ABORTED_BEFORE_DISPATCH } from '@deepseek-ai/dsh-tools'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'

const testToolSignal = new AbortController().signal

let dir: string
let ctx: Context

let callCounter = 0
function call(name: string, args: unknown, agentObj?: object) {
  return ctx.tools.execute({
    signal: testToolSignal,
    callId: CallId(`it-${++callCounter}`),
    name,
    arguments: args,
    ...agentObj ? { agent: agentObj as never } : {},
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(b => b.type === 'text').map(b => b.text).join('')
}

/** The fixture workspace as a session cwd, so relative paths resolve inside `dir`. */
const agent = () => ({ session: { header: { id: 'session-int', cwd: dir } } })

describe('search tools over the real subprocess service + the packaged rg', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-search-int-'))
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, '.git'), { recursive: true })
    await mkdir(join(dir, 'spaced dir'), { recursive: true })
    await writeFile(join(dir, 'src', 'alpha.ts'), 'export const alpha = 1\n// TODO: refit alpha\n')
    await writeFile(join(dir, 'src', 'beta.ts'), 'export const beta = 2\n')
    await writeFile(join(dir, 'notes.md'), 'alpha appears here too\n')
    await writeFile(join(dir, '.hidden.ts'), 'export const hidden = 3\n')
    await writeFile(join(dir, '.git', 'config.ts'), 'never listed\n')
    await writeFile(join(dir, 'spaced dir', "wei'rd name.ts"), 'const inside = true\n')
    // Deterministic --sort=modified order: alpha oldest, beta newest.
    await utimes(join(dir, 'src', 'alpha.ts'), new Date(2000, 0, 1), new Date(2000, 0, 1))
    await utimes(join(dir, 'src', 'beta.ts'), new Date(2020, 0, 1), new Date(2020, 0, 1))

    ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: true })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  describe('glob', () => {
    it('discovers files by pattern, hidden included, .git excluded', async () => {
      const result = await call('glob', { pattern: '**/*.ts' }, agent())
      expect(result.isError).toBe(false)
      const paths = text(result).split('\n').sort()
      expect(paths).toEqual(['.hidden.ts', join('spaced dir', "wei'rd name.ts"), join('src', 'alpha.ts'), join('src', 'beta.ts')])
    })

    it('the same pattern yields the same files in the default and both requested orders, oldest and newest first', async () => {
      const unordered = await call('glob', { pattern: '**/*.ts' }, agent())
      const oldestFirst = await call('glob', { pattern: '**/*.ts', sort: 'modified-asc' }, agent())
      const newestFirst = await call('glob', { pattern: '**/*.ts', sort: 'modified-desc' }, agent())
      expect(text(unordered).split('\n').sort()).toEqual(text(oldestFirst).split('\n').sort())
      expect(text(oldestFirst).split('\n').sort()).toEqual(text(newestFirst).split('\n').sort())
      const oldest = text(oldestFirst).split('\n')
      expect(oldest.indexOf(join('src', 'alpha.ts'))).toBeLessThan(oldest.indexOf(join('src', 'beta.ts')))
      const newest = text(newestFirst).split('\n')
      expect(newest.indexOf(join('src', 'beta.ts'))).toBeLessThan(newest.indexOf(join('src', 'alpha.ts')))
    })

    it('scopes to a directory search root (path arg)', async () => {
      const result = await call('glob', { pattern: '*.ts', path: 'src' }, agent())
      expect(text(result).split('\n').sort()).toEqual([join('src', 'alpha.ts'), join('src', 'beta.ts')])
    })

    it('reports zero discoveries as No files found', async () => {
      expect(text(await call('glob', { pattern: '*.nomatch' }, agent()))).toBe('No files found')
    })

    it('excludes VCS internals even when the search root IS the VCS directory', async () => {
      // The prune glob alone never matches root-prefixed paths when rg is
      // rooted at .git; the paired contents glob keeps the exclusion airtight.
      expect(text(await call('glob', { pattern: '*', path: '.git' }, agent()))).toBe('No files found')
    })

    it('classifies an invalid glob as SEARCH_INVALID_PATTERN', async () => {
      const result = await call('glob', { pattern: '[' }, agent())
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_INVALID_PATTERN' } })
    })
  })

  describe('grep', () => {
    it('greps a directory tree with grouped, line-numbered output', async () => {
      const result = await call('grep', { pattern: 'alpha' }, agent())
      expect(result.isError).toBe(false)
      const output = text(result)
      expect(output).toContain('Found 3 matches')
      expect(output).toContain(`${join('src', 'alpha.ts')}\nLine 1: export const alpha = 1\nLine 2: // TODO: refit alpha`)
      expect(output).toContain('notes.md\nLine 1: alpha appears here too')
    })

    it('greps a single FILE target', async () => {
      const result = await call('grep', { pattern: 'alpha', path: 'notes.md' }, agent())
      expect(text(result)).toBe('Found 1 match\n\nnotes.md\nLine 1: alpha appears here too')
    })

    it('bounds a 24 MiB matching line at the producer and keeps its read recovery location', async () => {
      const exact = `needle${'x'.repeat(2000 - 'needle'.length)}`
      await writeFile(join(dir, 'exact.txt'), exact)
      await writeFile(join(dir, 'giant.txt'), `needle${'x'.repeat(24 * 1024 * 1024 - 'needle'.length)}\n`)

      const result = await call('grep', { pattern: 'needle' }, agent())

      expect(result.isError).toBe(false)
      if (result.isError) throw new Error('expected giant-line grep success')
      expect(result.error).toBeUndefined()
      const value = result.value as { matches: Array<{ path: string; lineNumber: number; line: string }> }
      const exactMatch = value.matches.find(match => match.path === 'exact.txt')
      const giantMatch = value.matches.find(match => match.path === 'giant.txt')
      expect(exactMatch).toEqual({ path: 'exact.txt', lineNumber: 1, line: exact })
      expect(giantMatch).toMatchObject({ path: 'giant.txt', lineNumber: 1 })
      expect(giantMatch?.line).toContain('omitted end of long line')
      expect(Buffer.byteLength(giantMatch?.line ?? '', 'utf8')).toBeLessThan(2200)
      expect(text(result)).toContain('giant.txt\nLine 1: needle')
      expect(text(result)).toContain('(line truncated)')
      expect(text(result)).not.toContain('SEARCH_RAW_OUTPUT_OVERFLOW')
    })

    it('greps a directory target with an include filter', async () => {
      const result = await call('grep', { pattern: 'alpha', path: '.', include: '*.ts' }, agent())
      const output = text(result)
      expect(output).toContain('alpha.ts')
      expect(output).not.toContain('notes.md')
    })

    it('a hostile pattern stays inert (a plain argv element, the world untouched)', async () => {
      // There is no shell layer between the argv vector and rg, so the pattern
      // is a literal regex — but the world-untouched guarantee is the shipped
      // contract, and a future shell-wrapping change must not reintroduce it.
      // The canary name carries no path so the regex stays valid on every
      // platform (a Windows path's backslashes would be regex escapes).
      const canary = join(dir, 'pwned')
      const result = await call('grep', { pattern: '$(touch pwned)' }, agent())
      expect(result.isError).toBe(false) // exit 1: found nothing, executed nothing
      expect(text(result)).toBe('No matches found')
      expect(existsSync(canary)).toBe(false)
    })

    it('a leading-dash pattern is a pattern, not a flag', async () => {
      await writeFile(join(dir, 'dashes.txt'), 'value --flag value\n')
      const result = await call('grep', { pattern: '--flag', path: 'dashes.txt' }, agent())
      expect(text(result)).toBe('Found 1 match\n\ndashes.txt\nLine 1: value --flag value')
    })

    it('classifies a real rg regex error as SEARCH_INVALID_PATTERN', async () => {
      const result = await call('grep', { pattern: '(unclosed' })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { code: 'SEARCH_INVALID_PATTERN' } })
    })

    it('classifies a missing target as SEARCH_FAILED', async () => {
      const result = await call('grep', { pattern: 'x', path: 'no-such-dir' })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { code: 'SEARCH_FAILED' } })
    })
  })

  describe('project ignore rules', () => {
    /** A git workspace whose root and one subdirectory carry ignore rules. */
    let repo: string
    const repoAgent = () => ({ session: { header: { id: 'session-int', cwd: repo } } })
    const lines = (result: { content: { type: string; text?: string }[] }): string[] => text(result).split('\n')

    beforeEach(async () => {
      repo = await mkdtemp(join(tmpdir(), 'dsh-search-ignore-'))
      await mkdir(join(repo, '.git'), { recursive: true })
      await mkdir(join(repo, 'build'), { recursive: true })
      await mkdir(join(repo, 'sub'), { recursive: true })
      await writeFile(join(repo, '.gitignore'), 'ignored.ts\nbuild/\n*.log\n!keep.log\n')
      await writeFile(join(repo, 'sub', '.gitignore'), 'local.txt\n')
      for (const file of ['source.ts', 'ignored.ts', '.hidden.ts', 'build/generated.ts', 'keep.log', 'other.log', 'sub/kept.ts', 'sub/local.txt', 'sub/ignored.ts']) {
        await writeFile(join(repo, file), 'sample needle\n')
      }
      await writeFile(join(repo, '.git', 'config.ts'), 'needle\n')
    })

    afterEach(async () => {
      await rm(repo, { recursive: true, force: true })
    })

    it('glob skips ignored files and directories that the pattern would otherwise re-include', async () => {
      // A positive --glob is a whitelist in ripgrep: without the candidate
      // pass, `ignored.ts` and `sub/ignored.ts` would come back.
      const result = await call('glob', { pattern: '*.ts' }, repoAgent())
      expect(result.isError).toBe(false)
      expect(lines(result).sort()).toEqual(['.hidden.ts', join('sub', 'kept.ts'), 'source.ts'].sort())
      const everything = await call('glob', { pattern: '*' }, repoAgent())
      // Every file that is not ignored, at any depth.
      expect(lines(everything).sort()).toEqual(['.gitignore', '.hidden.ts', 'keep.log', 'source.ts', join('sub', '.gitignore'), join('sub', 'kept.ts')].sort())
    })

    it('glob honors ignore rules in a subdirectory and outside a git repository', async () => {
      const sub = await call('glob', { pattern: '*.txt', path: 'sub' }, repoAgent())
      expect(text(sub)).toBe('No files found')
      // The same workspace without its .git directory: the .gitignore files still apply.
      await rm(join(repo, '.git'), { recursive: true, force: true })
      // Without the rules, sub/local.txt would be listed.
      const noGit = await call('glob', { pattern: '*.txt' }, repoAgent())
      expect(text(noGit)).toBe('No files found')
    })

    it('glob with respectIgnore false lists the ignored files too, in one exact search', async () => {
      const result = await call('glob', { pattern: '*.ts', respectIgnore: false }, repoAgent())
      expect(lines(result).sort()).toEqual(['.hidden.ts', join('build', 'generated.ts'), join('sub', 'ignored.ts'), join('sub', 'kept.ts'), 'ignored.ts', 'source.ts'].sort())
      // VCS metadata stays excluded even when the rules are off.
      expect(lines(result)).not.toContain(join('.git', 'config.ts'))
    })

    it('grep with an include filter skips ignored files that the filter would otherwise re-include', async () => {
      const result = await call('grep', { pattern: 'needle', include: '*.ts' }, repoAgent())
      expect(result.isError).toBe(false)
      expect(text(result)).toContain('Found 3 matches\n\n')
      for (const file of ['.hidden.ts', join('sub', 'kept.ts'), 'source.ts']) expect(text(result)).toContain(`${file}\nLine 1: sample needle`)
      expect(text(result)).not.toContain('ignored.ts')
      expect(text(result)).not.toContain('generated.ts')
    })

    it('grep searches hidden files, skips ignored files, and never descends into VCS metadata', async () => {
      const result = await call('grep', { pattern: 'needle' }, repoAgent())
      expect(result.isError).toBe(false)
      expect(text(result)).toContain('.hidden.ts\nLine 1: sample needle')
      expect(text(result)).toContain('keep.log\nLine 1: sample needle')
      expect(text(result)).not.toContain('other.log')
      expect(text(result)).not.toContain('ignored.ts')
      expect(text(result)).not.toContain('config.ts')
    })

    it('grep with respectIgnore false searches the ignored files too', async () => {
      const result = await call('grep', { pattern: 'needle', respectIgnore: false, include: '*.txt' }, repoAgent())
      expect(text(result)).toContain('local.txt\nLine 1: sample needle')
      expect(text(result)).not.toContain('config.ts')
    })

    it('an explicitly named ignored file is still searched', async () => {
      const result = await call('grep', { pattern: 'needle', path: 'ignored.ts' }, repoAgent())
      expect(text(result)).toBe('Found 1 match\n\nignored.ts\nLine 1: sample needle')
    })

    it('a failing search reports a ripgrep error without the ignore rules hiding it', async () => {
      const result = await call('grep', { pattern: 'x', path: 'no-such-dir' }, repoAgent())
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { code: 'SEARCH_FAILED' } })
    })
  })

  describe('large results through the real pipe', () => {
    it('a grep with more matches than the inline cap keeps every match in the value and the complete artifact', async () => {
      const total = 5_000
      await writeFile(join(dir, 'many.txt'), 'needle\n'.repeat(total))
      const { ctx: wide } = await (async () => {
        const ctx = new Context()
        await ctx.plugin(SystemPrompt)
        await ctx.plugin(ToolRuntime)
        await ctx.plugin(LocalSubprocessRuntime)
        const { SpillLocator } = await import('@deepseek-ai/dsh-spill')
        void SpillLocator
        const { default: LocalSpill } = await import('@deepseek-ai/dsh-spill-local')
        await ctx.plugin(LocalSpill, { root: join(dir, 'artifacts'), cleanupPeriodDays: 0 })
        await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: true })
        return { ctx }
      })()
      const result = await wide.tools.execute({
        signal: testToolSignal,
        callId: CallId('it-many'),
        name: 'grep',
        arguments: { pattern: 'needle', path: 'many.txt' },
        agent: agent() as never,
      })
      expect(result.isError).toBe(false)
      const value = result.value as { matches: unknown[] }
      expect(value.matches).toHaveLength(total)
      expect(text(result)).toContain(`Found 250 of ${total} matches`)
      expect(text(result)).toContain('Full grep result stored at:')
      expect(result.artifact).toBeUndefined()
    })

    it('a search whose raw output passes the byte cap fails at once with SEARCH_RAW_OUTPUT_OVERFLOW', async () => {
      await writeFile(join(dir, 'many.txt'), 'needle\n'.repeat(2_000))
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(LocalSubprocessRuntime)
      await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: true, rawOutputMaxBytes: 1_000 })
      const started = performance.now()
      const result = await ctx.tools.execute({
        signal: testToolSignal,
        callId: CallId('it-overflow'),
        name: 'grep',
        arguments: { pattern: 'needle', path: 'many.txt' },
        agent: agent() as never,
      })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { code: 'SEARCH_RAW_OUTPUT_OVERFLOW' } })
      // The search was stopped as the cap was passed, not run to completion.
      expect(performance.now() - started).toBeLessThan(5_000)
    })
  })

  describe('per-session cwd', () => {
    it('resolves the search in the SESSION workspace, not the process cwd', async () => {
      const sessionDir = await mkdtemp(join(tmpdir(), 'dsh-search-session-'))
      try {
        await writeFile(join(sessionDir, 'only-here.ts'), 'const sessionFile = true\n')
        const agentObj = { session: { header: { id: 'session-int', cwd: sessionDir } } }
        const globbed = await call('glob', { pattern: '*.ts' }, agentObj)
        expect(text(globbed)).toBe('only-here.ts')
        const grepped = await call('grep', { pattern: 'sessionFile' }, agentObj)
        expect(text(grepped)).toContain('only-here.ts\nLine 1: const sessionFile = true')
      } finally {
        await rm(sessionDir, { recursive: true, force: true })
      }
    })
  })

  describe('pre-dispatch cancellation and spawn failures', () => {
    it('a pre-aborted registry call is ABORTED_BEFORE_DISPATCH', async () => {
      const controller = new AbortController()
      controller.abort()
      const result = await ctx.tools.execute({
        callId: CallId(`it-${++callCounter}`),
        name: 'grep',
        arguments: { pattern: 'x' },
        signal: controller.signal,
      })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH } })
    })

    it('an unusable session cwd (spawn failure) is SEARCH_FAILED', async () => {
      const gone = join(dir, 'deleted-session-dir')
      const result = await call('glob', { pattern: '*' }, { session: { header: { id: 'session-int', cwd: gone } } })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_FAILED' } })
      expect(text(result)).toContain('could not start')
    })
  })
})
