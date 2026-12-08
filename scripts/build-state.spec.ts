import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { invalidateStaleProjects } from './build-state.ts'

const tsc = resolve(import.meta.dirname, '..', 'node_modules', 'typescript', 'bin', 'tsc')
const temporaryRoots: string[] = []

/** A temporary directory removed after the test. */
function temporaryDirectory(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-build-state-'))
  temporaryRoots.push(root)
  return root
}

function write(root: string, path: string, content: string): void {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

type Package = 'a' | 'b' | 'p'

const REFERENCE: Record<Package, string> = {
  a: '',
  b: ', "references": [{ "path": "../a" }]',
  p: ', "references": [{ "path": "../b/tsconfig.json" }]',
}

/**
 * Three composite projects in the shape of the repository's packages: every
 * `@scope/*` import resolves to a package's source through `paths`, a package
 * lists what it imports as a reference, and `p` reaches `a` only through `b`.
 */
function workspace(root: string, sources: Record<Package, string>): void {
  write(root, 'tsconfig.base.json', JSON.stringify({
    compilerOptions: {
      target: 'es2024',
      module: 'esnext',
      moduleResolution: 'bundler',
      composite: true,
      incremental: true,
      declaration: true,
      declarationMap: true,
      strict: true,
      skipLibCheck: true,
      types: [],
      paths: { '@scope/*': ['./*/src'] },
    },
  }))
  for (const name of ['a', 'b', 'p'] as const) {
    write(root, `${name}/tsconfig.json`, `{
  "extends": "../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "lib/types" },
  "include": ["src"]${REFERENCE[name]}
}
`)
    write(root, `${name}/src/index.ts`, sources[name])
  }
}

/** Build one project the way `typecheck.ts` does. */
function build(root: string, project: Package, ...flags: string[]): { code: number; output: string } {
  const run = spawnSync(process.execPath, [tsc, '-b', config(root, project), ...flags], { encoding: 'utf8' })
  return { code: run.status ?? 1, output: `${run.stdout}${run.stderr}` }
}

function config(root: string, project: Package): string {
  return join(root, project, 'tsconfig.json')
}

function buildState(root: string, project: Package): string {
  return join(root, project, 'lib', 'tsconfig.tsbuildinfo')
}

const LIMITS: Record<Package, string> = {
  a: 'export const MAX = 5\n',
  b: "import { MAX } from '@scope/a'\nexport const limits = { max: MAX } as const\n",
  p: "import { limits } from '@scope/b'\nexport const five: 5 = limits.max\n",
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('invalidateStaleProjects', () => {
  it('rebuilds a project that reads a changed declaration through another package', () => {
    const root = temporaryDirectory()
    workspace(root, {
      a: 'export interface Box { width: number; height: number }\n',
      b: "import { Box } from '@scope/a'\nexport function wrap(box: Box): string { return String(box.width) }\n",
      p: "import { wrap } from '@scope/b'\nexport const label = wrap({ width: 1, height: 2 })\n",
    })
    expect(build(root, 'p').code).toBe(0)
    // `b` still compiles and its declaration still reads `wrap(box: Box)`.
    write(root, 'a/src/index.ts', 'export interface Box { width: string; height: number }\n')
    // Build mode keeps `p` current: it compared `p`'s sources and `b`, never `a`'s declaration.
    expect(build(root, 'p').code).toBe(0)
    expect(invalidateStaleProjects([config(root, 'p')])).toEqual([config(root, 'p')])
    const rebuilt = build(root, 'p')
    expect(rebuilt.code).toBeGreaterThan(0)
    expect(rebuilt.output).toContain("Type 'number' is not assignable to type 'string'")
  }, 60_000)

  it('rebuilds a project whose reference an earlier run rebuilt without reaching it', () => {
    const root = temporaryDirectory()
    workspace(root, LIMITS)
    expect(build(root, 'p').code).toBe(0)
    write(root, 'a/src/index.ts', 'export const MAX = 6\n')
    // A run on `b` alone rewrites `b`'s declaration to `max: 6` and never visits `p`.
    expect(build(root, 'b').code).toBe(0)
    // Build mode reads `b` through its own sources, which did not change.
    expect(build(root, 'p').code).toBe(0)
    expect(invalidateStaleProjects([config(root, 'p')])).toEqual([config(root, 'p')])
    const rebuilt = build(root, 'p')
    expect(rebuilt.code).toBeGreaterThan(0)
    expect(rebuilt.output).toContain("Type '6' is not assignable to type '5'")
    // The rebuilt state is current again.
    expect(invalidateStaleProjects([config(root, 'p')])).toEqual([])
  }, 60_000)

  it('leaves a current tree alone', () => {
    const root = temporaryDirectory()
    workspace(root, LIMITS)
    expect(build(root, 'p').code).toBe(0)
    // Every declaration carries a trailing source map comment, which the recorded versions leave out.
    expect(readFileSync(buildState(root, 'p'), 'utf8')).toContain('lib.es2024.full.d.ts')
    expect(invalidateStaleProjects([config(root, 'p')])).toEqual([])
  })

  it('leaves a project that build mode rebuilds itself alone', () => {
    const root = temporaryDirectory()
    workspace(root, LIMITS)
    expect(build(root, 'p').code).toBe(0)
    // No state yet: build mode rebuilds the project.
    rmSync(buildState(root, 'p'))
    write(root, 'a/src/index.ts', 'export const MAX = 6\n')
    expect(invalidateStaleProjects([config(root, 'p')])).toEqual([])
    // A state that cannot be parsed is rebuilt the same way.
    write(root, 'b/lib/tsconfig.tsbuildinfo', 'not a build state')
    expect(invalidateStaleProjects([config(root, 'p'), config(root, 'b')])).toEqual([])
  })

  it('fails loud on a configuration it cannot read', () => {
    const root = temporaryDirectory()
    workspace(root, LIMITS)
    expect(build(root, 'p').code).toBe(0)
    rmSync(config(root, 'b'))
    expect(() => invalidateStaleProjects([config(root, 'p')])).toThrow(config(root, 'b'))
  }, 60_000)

  it('rejects a build state whose file list it cannot read', () => {
    const root = temporaryDirectory()
    workspace(root, LIMITS)
    expect(build(root, 'p').code).toBe(0)
    write(root, 'p/lib/tsconfig.tsbuildinfo', JSON.stringify({ version: '6.0.3' }))
    expect(() => invalidateStaleProjects([config(root, 'p')])).toThrow('build-state: cannot read the file list of')
    write(root, 'p/lib/tsconfig.tsbuildinfo', JSON.stringify({ fileNames: ['../src/index.ts', 7] }))
    expect(() => invalidateStaleProjects([config(root, 'p')])).toThrow('build-state: cannot read the file list of')
  }, 60_000)
})
