/**
 * Build-state freshness for `tsc -b`.
 *
 * Build mode reads a project as current from its root files, its configuration
 * files and its direct references. It never looks again at the other files the
 * last program read — a declaration reached through another package's
 * declaration, a `paths`-mapped source, a dependency's types — and it reads a
 * direct reference through that reference's own sources, so a reference that an
 * earlier run rebuilt without reaching this project also passes as unchanged.
 * A project whose only change arrived that way stays current, and the
 * diagnostics of its own sources wait for a cold build. The build state records
 * the content of every file the program read, so such projects are found from
 * it here.
 */

import { createHash } from 'node:crypto'
import { readFileSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import ts from 'typescript'

import { parseConfig } from './ts-project.ts'

/** One project of the reference closure, reduced to what the freshness read needs. */
interface Project {
  /** Absolute path of the project's tsconfig. */
  readonly configPath: string
  /** Absolute paths of the root files; build mode compares those itself. */
  readonly roots: ReadonlySet<string>
  /** Config paths of the direct references. */
  readonly references: readonly string[]
  /** Absolute path of the build state, for a project that writes one. */
  readonly buildInfoPath: string | undefined
}

/** The files of one build state beside the content the compiler last read. */
interface BuildInfo {
  /** Files the last program read, relative to the build state's directory. */
  readonly fileNames: readonly string[]
  /** The compiler's version of each file — the SHA-256 of its versioned text — at the same index. */
  readonly versions: readonly string[]
}

const SOURCE_MAP_COMMENT = /^\/\/[@#] source[M]appingURL=(.+)\r?\n?$/
const BLANK_OR_COMMENT = /^\s*(\/\/[@#] .*)?$/

/**
 * The text the compiler versions: a trailing source map comment, under any
 * number of blank lines, is left out. This mirrors the compiler's own read.
 * @param text - a file's text.
 * @returns the text its version was computed from.
 */
function versionedText(text: string): string {
  if (!/\/\/[@#] source[M]appingURL=(.+)\r?\n?$/.test(text)) return text
  let lineEnd = text.length
  let lineStart = text.length
  for (let position = text.length - 1; position >= 0; position--) {
    const character = text.charCodeAt(position)
    if (character === 10 && position > 0 && text.charCodeAt(position - 1) === 13) position -= 1
    const lineBreak = character === 10 || character === 13 || (character >= 127 && ts.isLineBreak(character))
    if (!lineBreak) {
      lineStart = position
      continue
    }
    const line = text.slice(lineStart, lineEnd)
    if (SOURCE_MAP_COMMENT.test(line)) return text.slice(0, lineStart)
    if (!BLANK_OR_COMMENT.test(line)) break
    lineEnd = lineStart
  }
  return text
}

/** A file's compiler version as it is on disk, or `undefined` when the file is gone. */
function fileVersion(path: string): string | undefined {
  const text = ts.sys.readFile(path)
  if (text === undefined) return undefined
  return createHash('sha256').update(versionedText(text)).digest('hex')
}

/**
 * Read one build state.
 * @param path - absolute path of the `.tsbuildinfo` file.
 * @returns the files and their versions, or `undefined` when no project was
 *   built yet or the state cannot be parsed — build mode rebuilds such a
 *   project itself.
 * @throws when the state is readable but holds no file versions: its writer is
 *   newer than this reader, and trusting it would report projects as current.
 */
function readBuildInfo(path: string): BuildInfo | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  const { fileNames, fileInfos } = typeof value === 'object' && value !== null
    ? value as Record<string, unknown>
    : {}
  const names: readonly unknown[] = Array.isArray(fileNames) ? fileNames : []
  const infos: readonly unknown[] = Array.isArray(fileInfos) ? fileInfos : []
  if (names.length === 0 || names.length !== infos.length) {
    throw new Error(`build-state: cannot read the file list of ${path}`)
  }
  const versions = infos.map((info, index) => recordedVersion(info, names[index], path))
  return { fileNames: names as readonly string[], versions }
}

/** The version one entry of a build state records, or an error naming the state. */
function recordedVersion(info: unknown, name: unknown, path: string): string {
  const version = typeof info === 'string'
    ? info
    : typeof info === 'object' && info !== null ? (info as { version?: unknown }).version : undefined
  if (typeof version !== 'string' || typeof name !== 'string') {
    throw new Error(`build-state: cannot read the file versions of ${path}`)
  }
  return version
}

/** The tsconfig a reference entry names: a file as written, a directory through its `tsconfig.json`. */
function referenceConfig(configPath: string, reference: string): string {
  const target = resolve(dirname(configPath), reference)
  return target.endsWith('.json') ? target : resolve(target, 'tsconfig.json')
}

/**
 * Where build mode writes a project's state, made absolute to the project.
 * @param project - the parsed project.
 * @param configPath - absolute path of its tsconfig.
 * @returns the absolute path, or `undefined` for a project that writes none.
 */
function buildInfoPath(project: ts.ParsedCommandLine, configPath: string): string | undefined {
  const path = ts.getTsBuildInfoEmitOutputFilePath(project.options)
  if (path === undefined) return undefined
  return isAbsolute(path) ? path : resolve(dirname(configPath), path)
}

/**
 * Parse a project and the projects it references, each once.
 * @param configPath - absolute path of the tsconfig.
 * @param cache - every project parsed so far; a placeholder `undefined` marks
 *   one being parsed, which ends a reference cycle the way build mode reports it.
 * @param extended - the shared cache of extended configurations.
 * @returns the project, or `undefined` for a reference still being parsed.
 */
function parseProject(
  configPath: string,
  cache: Map<string, Project | undefined>,
  extended: Map<string, ts.ExtendedConfigCacheEntry>,
): Project | undefined {
  if (cache.has(configPath)) return cache.get(configPath)
  cache.set(configPath, undefined)
  const parsed = parseConfig(configPath, extended)
  const references = (parsed.projectReferences ?? []).map(reference => referenceConfig(configPath, reference.path))
  for (const reference of references) parseProject(reference, cache, extended)
  const project: Project = {
    configPath,
    // The compiler names files with `/`; `resolve` gives each the platform's own separators.
    roots: new Set(parsed.fileNames.map(name => resolve(name))),
    references,
    buildInfoPath: buildInfoPath(parsed, configPath),
  }
  cache.set(configPath, project)
  return project
}

/**
 * Whether the content a project's build state recorded differs from what is on
 * disk in a file build mode never compares.
 * @param project - the project; it writes a build state.
 * @param versions - the compiler version of every file read so far, by path.
 * @returns `true` when a file the last program read, other than a root file,
 *   changed or is gone since the state was written.
 */
function isStale(project: Project, versions: Map<string, string | undefined>): boolean {
  const statePath = project.buildInfoPath
  if (statePath === undefined) return false
  const state = readBuildInfo(statePath)
  if (state === undefined) return false
  const directory = dirname(statePath)
  return state.fileNames.some((name, index) => {
    const input = resolve(directory, name)
    if (project.roots.has(input)) return false
    if (!versions.has(input)) versions.set(input, fileVersion(input))
    return versions.get(input) !== state.versions[index]
  })
}

/**
 * Delete the build state of every project under the given configurations whose
 * recorded files differ from what is on disk in a way build mode never compares,
 * so the next `tsc -b` rebuilds the project instead of reading it as current.
 * @param configs - absolute paths of the tsconfig files whose reference closure
 *   is read.
 * @returns the configurations of the projects whose build state was deleted,
 *   each after the projects it references.
 * @throws when a configuration or a build state cannot be read.
 */
export function invalidateStaleProjects(configs: readonly string[]): readonly string[] {
  const projects = new Map<string, Project | undefined>()
  const extended = new Map<string, ts.ExtendedConfigCacheEntry>()
  const versions = new Map<string, string | undefined>()
  const visited = new Set<string>()
  const stale: string[] = []
  const visit = (configPath: string): void => {
    if (visited.has(configPath)) return
    visited.add(configPath)
    const project = parseProject(configPath, projects, extended)
    if (project === undefined) return
    for (const reference of project.references) visit(reference)
    if (project.buildInfoPath !== undefined && isStale(project, versions)) {
      unlinkSync(project.buildInfoPath)
      stale.push(configPath)
    }
  }
  for (const config of configs) visit(config)
  return stale
}
