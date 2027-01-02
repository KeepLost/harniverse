/**
 * The model-facing `glob` tool: discover files whose paths match a glob
 * pattern. Execution spawns the packaged ripgrep binary (`@vscode/ripgrep`)
 * directly through the subprocess seam with a plain argv vector — this module
 * owns the model-facing schema, argument validation, argv construction, the
 * ignore-respecting candidate pass, result filtering, inline sampling, and
 * formatting; process concerns (spawn execution, tree termination, the ambient
 * environment base, output capture) stay behind `ctx.subprocess`.
 *
 * A positive `--glob` is a whitelist that overrides ripgrep's ignore rules,
 * so a search that applies those rules runs a second enumeration of the files
 * the rules let through and keeps a path only when both passes listed it.
 * @module @deepseek-ai/dsh-tool-fs-search/glob
 */

import type { Context } from '@deepseek-ai/cordis'
import { sep } from 'node:path'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, SearchResultView, ToolResult } from '@deepseek-ai/dsh-tools'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { GlobSort, SearchResultRecovery, SearchTrace } from './search-core.ts'
import {
  PathLineParser,
  SearchError,
  recoveryText,
  registerSearchPostExecute,
  runSearch,
  runTracedSearch,
  searchBudgetMs,
  searchWorkdir,
  startSearchTrace,
  toWorkdirRelative,
} from './search-core.ts'
import { globSearchMeta, searchViewFromMeta } from './presentation.ts'

/**
 * Default cap on paths retained inline by one `glob` call (the `globMaxResults`
 * config), matching Claude Code's default `GlobTool` result limit.
 */
export const GLOB_MAX_RESULTS = 100

/**
 * Directory names neither search may descend into: VCS metadata stores.
 * `--hidden` would otherwise surface them in every broad search. Each name is
 * excluded with TWO negated `--glob`s (see {@link buildGlobCommand}): an
 * any-depth directory glob that matches — and prunes — the directory during
 * traversal, and a contents glob that still excludes the internals when the
 * search root itself is at or inside the directory (an explicit `path` of
 * `.git` or `sub/.git`), where the prune glob alone never matches.
 */
export const GLOB_VCS_EXCLUDES: readonly string[] = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']

/** Every accepted `sort` value. */
const GLOB_SORTS: readonly GlobSort[] = ['none', 'modified-asc', 'modified-desc']

/** The ripgrep ordering flag of each sort mode; `none` passes none and keeps the parallel traversal. */
const SORT_ARGS: Record<GlobSort, readonly string[]> = {
  'none': [],
  'modified-asc': ['--sort=modified'],
  'modified-desc': ['--sortr=modified'],
}

/** Resolved glob-tool caps — plugin config after defaulting (see `Config` in index.ts). */
export interface GlobToolCaps {
  /** Whether over-cap pages are sampled across top-level entries instead of taking the head. */
  sampleOverCapGlobResults: boolean
  /** Max paths retained inline; later paths go to the formatted spill file. */
  maxResults: number
  /** Max bytes of serialized `presentationMeta`; trailing paths drop past it. */
  maxMetaBytes: number
  /** Cap on the complete raw `rg` stdout the tool will parse. */
  rawOutputMaxBytes: number
  /** Terminate-escalation grace period (ms) for the search process. */
  graceMs: number
  /** Cap on the retained stderr diagnostic tail. */
  stderrMaxBytes: number
  /** Cooperative tool-call budget (ms) attached as `ToolDefinition.timeoutMs`. */
  timeoutMs: number
  /** Whether each run logs its content-free stage timings. */
  diagnostics: boolean
}

/** Model-facing arguments of one `glob` call, with defaults applied. */
export interface GlobInput {
  pattern: string
  path?: string
  sort: GlobSort
  /**
   * Whether the project's ignore rules (`.gitignore`, `.ignore`, ...) apply.
   * `false` also lists ignored files.
   */
  respectIgnore: boolean
}

/** The canonical output value of one `glob` call. */
export interface GlobOutput {
  root: string
  paths: string[]
  /** Present when the time budget stopped the search: `paths` is then a lower bound. */
  incomplete?: { reason: 'timeout' }
}

/** The ripgrep invocations of one `glob` call. */
export interface GlobCommand {
  /** The pattern search. */
  argv: string[]
  /** The listing of every file the ignore rules let through; absent when the rules do not apply. */
  candidates?: string[]
}

/**
 * Validate value constraints the schema can't express: a non-blank `pattern`,
 * and a non-blank `path` when given. Throws a plain `Error` (an ordinary tool
 * argument error) otherwise.
 *
 * @param args - the schema-validated `glob` arguments.
 * @returns the accepted input; `sort` defaults to `none` and `respectIgnore` to true.
 */
export function parseGlobArgs(args: { pattern: string; path?: string; sort?: GlobSort; respectIgnore?: boolean }): GlobInput {
  if (args.pattern.trim().length === 0) throw new ToolArgsError(['pattern must be a non-empty string'])
  if (args.path !== undefined && args.path.trim().length === 0) throw new ToolArgsError(['path must be a non-empty string when given'])
  return {
    pattern: args.pattern,
    ...args.path !== undefined ? { path: args.path } : {},
    sort: args.sort ?? 'none',
    respectIgnore: args.respectIgnore ?? true,
  }
}

/** Append the search root behind `--`, so a leading-dash path can never be parsed as a flag. */
function withPath(argv: readonly string[], path: string | undefined): string[] {
  return path === undefined ? [...argv] : [...argv, '--', path]
}

/**
 * Build the ripgrep invocations of one `glob` call. Every model-controlled
 * value ({@link GlobInput.pattern}, {@link GlobInput.path}) is a plain argv
 * element — no shell layer exists, so no quoting applies. Hidden files are
 * listed. By default the project's ignore rules apply: because the pattern's
 * `--glob` overrides them, `candidates` then lists the files the rules let
 * through and the caller keeps the intersection. With `respectIgnore: false`
 * the single `--no-ignore` search is exact and no second pass runs.
 * {@link GLOB_VCS_EXCLUDES} keeps VCS metadata out of both passes, and a
 * requested modification-time order is ripgrep's own (single-threaded) sort.
 *
 * @param input - the validated arguments.
 * @returns the pattern search's argument vector and, when needed, the candidate listing's.
 */
export function buildGlobCommand(input: GlobInput): GlobCommand {
  const scope = ['--files', '--hidden', input.respectIgnore ? '--no-require-git' : '--no-ignore']
  const argv = [...scope, `--glob=${input.pattern}`, ...SORT_ARGS[input.sort], ...VCS_EXCLUDE_ARGS]
  const candidates = input.respectIgnore ? withPath([...scope, ...VCS_EXCLUDE_ARGS], input.path) : undefined
  return {
    argv: withPath(argv, input.path),
    ...candidates !== undefined ? { candidates } : {},
  }
}

/** Both VCS exclusion globs per name, as ripgrep arguments. */
const VCS_EXCLUDE_ARGS: readonly string[] = GLOB_VCS_EXCLUDES.flatMap(name => [`--glob=!**/${name}`, `--glob=!**/${name}/**`])

/**
 * The inline page of a capped `glob` result, plus how much of the complete
 * result's top level it reaches.
 */
export interface GlobSample {
  /** Paths to show inline: grouped by top-level entry, in result order within each group. */
  items: string[]
  /** Distinct top-level entries the shown paths reach. */
  shown: number
  /** Distinct top-level entries across the complete result. */
  total: number
}

/** Remove the displayed search-root prefix before choosing a top-level group. */
function relativeToSearchRoot(path: string, root: string): string {
  if (root === '.') return path.startsWith(`.${sep}`) ? path.slice(2) : path
  let rootEnd = root.length
  while (rootEnd > 0 && root[rootEnd - 1] === sep) rootEnd -= 1
  const trimmedRoot = root.slice(0, rootEnd)
  if (trimmedRoot.length === 0) return stripLeadingSeparators(path)
  if (path === trimmedRoot) return ''
  if (path.startsWith(`${trimmedRoot}${sep}`)) {
    return path.slice(trimmedRoot.length + 1)
  }
  return path
}

/** Strip only separators recognized by the execution platform. */
function stripLeadingSeparators(path: string): string {
  let start = 0
  while (path[start] === sep) start += 1
  return path.slice(start)
}

/**
 * The leading path segment of one display path — the top-level entry, relative
 * to the search root, that the path sits under. A path with no separator is its
 * own top-level entry. Leading separators are stripped first so an absolute path
 * (one outside the workdir, which {@link toWorkdirRelative} leaves untouched)
 * groups by its first real name instead of collapsing every such path into one
 * empty group.
 */
function topLevelSegment(path: string): string {
  const trimmed = stripLeadingSeparators(path)
  const cut = trimmed.indexOf(sep)
  return cut === -1 ? trimmed : trimmed.slice(0, cut)
}

/**
 * Choose the inline page of an over-cap result by round-robin across the
 * complete result's top-level entries, instead of taking its head.
 *
 * Every top-level entry receives a slot before any receives a second; exhausted
 * groups drop out. Group order and order within each group follow `paths`, so a
 * flat result reproduces the head.
 *
 * @param paths - the complete result, in ripgrep's output order.
 * @param maxItems - how many paths the page may hold; the caller has already established it is smaller than `paths`.
 * @param root - the search root in the same display-path space as `paths`.
 * @returns the page grouped by top-level entry, with the shown/total top-level spread.
 */
export function sampleAcrossTopLevel(paths: readonly string[], maxItems: number, root = '.'): GlobSample {
  type ActiveGroup = { key: string; items: string[]; index: number; current: string }
  const groups = new Map<string, string[]>()
  let active: ActiveGroup[] = []
  for (const path of paths) {
    const key = topLevelSegment(relativeToSearchRoot(path, root))
    const group = groups.get(key)
    if (group === undefined) {
      const items = [path]
      groups.set(key, items)
      active.push({ key, items, index: 0, current: path })
    } else {
      group.push(path)
    }
  }
  const taken = new Map<string, string[]>()
  let count = 0
  while (active.length > 0 && count < maxItems) {
    const nextActive: ActiveGroup[] = []
    for (const { key, items, index, current } of active) {
      if (count >= maxItems) break
      count += 1
      const bucket = taken.get(key)
      if (bucket === undefined) taken.set(key, [current])
      else bucket.push(current)
      const nextIndex = index + 1
      const nextPath = items[nextIndex]
      if (nextPath !== undefined) nextActive.push({ key, items, index: nextIndex, current: nextPath })
    }
    active = nextActive
  }
  return { items: [...taken.values()].flat(), shown: taken.size, total: groups.size }
}

/** The inline page of one `glob` result: what to show and, when sampled, its top-level reach. */
function globPage(
  paths: readonly string[],
  caps: GlobToolCaps,
  root: string,
): { items: string[]; truncated: boolean; sample?: GlobSample } {
  if (paths.length <= caps.maxResults) return { items: [...paths], truncated: false }
  if (!caps.sampleOverCapGlobResults) return { items: paths.slice(0, caps.maxResults), truncated: true }
  const sample = sampleAcrossTopLevel(paths, caps.maxResults, root)
  return { items: sample.items, truncated: true, sample }
}

/** The footer's account of a sampled page: the top-level entries it reached, and what to do about the rest. */
function sampleBasis(sample: GlobSample | undefined, seen: number): string {
  // A flat result (every path its own top-level entry) makes the sample the head.
  if (sample === undefined || sample.total === seen) return ''
  return `, sampled across ${sample.shown} of the ${sample.total} top-level entries this pattern matched`
    + (sample.shown < sample.total ? '. Narrow path to inspect a specific subtree' : '')
}

/** The recovery footer facts of one `glob` result. */
function globRecovery(spillRef: SpillRef | undefined, value: Pick<GlobOutput, 'incomplete'>): SearchResultRecovery {
  return value.incomplete === undefined
    ? { spillRef, saved: 'Full result', unsaved: 'complete result', narrow: 'narrow pattern or path to see more.' }
    : { spillRef, saved: 'Observed paths', unsaved: 'observed paths', narrow: 'narrow pattern or path to retry.' }
}

/**
 * Format one `glob` result for the model: the inline page, then a footer when
 * the page is capped (the sample's reach, and the recovery locator or the
 * could-not-save explanation). An incomplete run opens with a `Search
 * incomplete` header stating the lower bound, and says when its order is not
 * the requested sort.
 *
 * @param paths - every discovered path, in result order.
 * @param caps - the resolved glob caps.
 * @param root - the search root in the same display-path space as `paths`.
 * @param recovery - the recovery footer facts.
 * @param incomplete - present when the time budget stopped the search.
 * @param sort - the requested order.
 * @returns the model-facing text.
 */
export function renderGlobPaths(
  paths: readonly string[],
  caps: GlobToolCaps,
  root: string,
  recovery: SearchResultRecovery,
  incomplete?: GlobOutput['incomplete'],
  sort: GlobSort = 'none',
): string {
  if (incomplete === undefined && paths.length === 0) return 'No files found'
  const parts: string[] = []
  if (incomplete !== undefined) {
    parts.push('Search incomplete: glob stopped at its time budget before finishing.\n'
      + (paths.length === 0
        ? 'No matching file had been found in the part that was searched; this is not proof that none exists.'
        : `At least ${paths.length} ${paths.length === 1 ? 'path was' : 'paths were'} found in the part that was searched; more may exist.`
          + (sort === 'none' ? '' : ' They are not the requested order: the listing was cut before it could be sorted.')))
  }
  const page = globPage(paths, caps, root)
  if (page.items.length > 0) parts.push(page.items.join('\n'))
  if (page.truncated) {
    parts.push(`(Showing ${page.items.length} of ${paths.length} paths${sampleBasis(page.sample, paths.length)}. ${recoveryText(recovery)})`)
  }
  if (incomplete !== undefined) parts.push('Narrow pattern or path and retry.')
  return parts.join('\n\n')
}

/** The complete formatted listing saved as the recovery artifact; an incomplete run says so in its header. */
function formatGlobArtifact(value: GlobOutput): string {
  const header = value.incomplete === undefined
    ? ''
    : `Search incomplete: glob stopped at its time budget before finishing; these are at least the ${value.paths.length} paths found.\n\n`
  return `${header}${value.paths.join('\n')}`
}

/** The displayed search root of a call: `.` for the workspace, else the workdir-relative path. */
function rootOf(path: string | undefined, workdir: string): string {
  return path === undefined ? '.' : toWorkdirRelative(path, workdir)
}

/** The order a dispatched call asked for; the schema has already validated it. */
function sortOf(args: unknown): GlobSort {
  return (args as { sort?: GlobSort }).sort ?? 'none'
}

/**
 * Pending-call presentation: a search card titled by the pattern (and root).
 *
 * @param args - the raw tool arguments; `pattern` and `path` feed the title.
 * @returns the generic card view (`kind: 'search'`) shown while the call runs.
 */
export function presentGlobCall(args: { pattern: string; path?: string }): GenericCallView {
  const where = args.path !== undefined ? ` in ${args.path}` : ''
  return { card: 'generic', title: `Glob ${args.pattern}${where}`, kind: 'search', rawInput: args.pattern }
}

/**
 * Completed-call presentation: the search card projected from the result's
 * `presentationMeta` (the discovered path list, with the truncation signal). A UI
 * without a search card falls back to the raw `tool/result` content, so the view
 * carries no result text of its own. Malformed or absent metadata (an obsolete or
 * hand-edited replayed log) and an incomplete search fall back to the generic card.
 *
 * @param _args - the raw tool arguments; unused, the view derives from the result.
 * @param result - the final model-facing tool result carrying the projected metadata.
 * @returns the search card view, or `undefined` for the generic fallback.
 */
export function presentGlobResult(_args: { pattern: string; path?: string }, result: ToolResult): SearchResultView | undefined {
  if (result.isError) return undefined
  const view = searchViewFromMeta(result.meta)
  if (view === undefined || view.shape !== 'paths') return undefined
  return view
}

/**
 * Register the `glob` tool and its system-prompt guidance.
 *
 * @param ctx - the plugin context; registrations are effects scoped to it, and
 *   execution uses its `subprocess` service.
 * @param caps - the deployment's resolved glob caps (plugin config after defaulting).
 */
export function applyGlobTool(ctx: Context, caps: GlobToolCaps): void {
  const overCapGuidance = caps.sampleOverCapGlobResults
    ? 'while a larger one is sampled across top-level entries, so it spans the tree instead of one subtree.'
    : 'while a larger one keeps the head of the listing.'
  ctx.systemPrompt.section({
    name: 'tool:glob',
    order: 103,
    tools: ['glob'],
    text: 'Use the glob tool — not shell find — to discover files by path pattern. A pattern with no "/" matches basenames at any depth, so "*" matches every file in the tree rather than its top level. '
      + 'Results are files only, never directories, and include hidden files; files and directories the project ignores (.gitignore, .ignore) are skipped unless respectIgnore is false (VCS metadata directories are always excluded). '
      + `The order is unspecified unless sort is set: a result that fits comes back whole, ${overCapGuidance} `
      + 'A result headed "Search incomplete" was cut by the time budget and lists only what it found: it never proves that a file is absent.',
  })

  const overCapDescription = caps.sampleOverCapGlobResults
    ? `a larger result instead returns ${caps.maxResults} paths sampled across top-level entries`
    : `a larger result returns the first ${caps.maxResults} paths of the listing`
  const tool = defineTool({
    name: 'glob',
    sdk: {
      module: 'files',
      guide: 'Returns `{ root, paths, incomplete? }`: matching file paths only, never directories. '
        + 'Use it for every file lookup, never shell `find` or `ls`. '
        + 'A pattern without `/` matches basenames at any depth, so `*.js` searches the whole tree. '
        + '`incomplete` means the time budget cut the search: the paths found so far, never proof that a file is absent.',
    },
    description: 'Find files whose paths match a glob pattern. Returns matching file paths — never directories — '
      + 'including hidden files, and skipping files the project ignores (.gitignore, .ignore) unless respectIgnore is false (VCS metadata directories are always excluded). '
      + `Up to ${caps.maxResults} paths come back in an unspecified order unless sort is set; ${overCapDescription}, `
      + 'says so, and reports where the complete list was saved. '
      + 'A result headed "Search incomplete" was stopped by the time budget and holds only the paths found so far. This tool does not enumerate directory entries.',
    parameters: {
      pattern: {
        type: 'string',
        required: true,
        description: 'Glob pattern to match file paths against (e.g. "**/*.ts", "src/**/*.test.js"). '
          + 'A pattern with no "/" matches the basename at any depth, so "*" and "*.ts" both search the whole tree; include a separator to anchor the depth.',
      },
      path: { type: 'string', description: 'Directory to search in. Defaults to the session workspace; a relative path resolves against it.' },
      sort: {
        type: 'string',
        enum: GLOB_SORTS,
        description: 'Order of the result. Omit for the fastest listing, in an unspecified order. '
          + '"modified-asc" lists oldest first (the order the tool used to return by default) and "modified-desc" newest first; '
          + 'both read every file\'s modification time before the first path is listed and are slower.',
      },
      respectIgnore: {
        type: 'boolean',
        description: 'Set false to also list files the project ignores (.gitignore, .ignore). Defaults to true.',
      },
    },
    timeoutMs: caps.timeoutMs,
    // Path listing records no file observation; over-cap spilling runs in model-ordered post-execute.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root: { type: 'string', required: true },
          paths: { type: 'array', required: true, items: { type: 'string' } },
          incomplete: {
            type: 'object',
            additionalProperties: false,
            properties: { reason: { type: 'string', enum: ['timeout'], required: true } },
          },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: renderGlobPaths(
          value.paths,
          caps,
          value.root,
          globRecovery(undefined, value),
          value.incomplete,
          sortOf(args),
        ),
      }],
      presentationMeta: (_args, value) => {
        const page = globPage(value.paths, caps, value.root)
        return globSearchMeta(
          { items: page.items, truncated: page.truncated, seen: value.paths.length },
          caps.maxMetaBytes,
          value.incomplete,
        )
      },
    },
    async execute(args, exec) {
      const input = parseGlobArgs(args)
      const command = buildGlobCommand(input)
      const trace: SearchTrace = startSearchTrace('glob', ctx, {
        sort: input.sort,
        respectIgnore: input.respectIgnore,
        candidates: command.candidates !== undefined,
      })
      return runTracedSearch(ctx, exec, trace, caps.diagnostics, async () => {
        const workdir = searchWorkdir(exec)
        const run = await runSearch<string[]>(ctx, exec, [
          { argv: command.argv, records: new PathLineParser(workdir) },
          ...command.candidates !== undefined ? [{ argv: command.candidates, records: new PathLineParser(workdir) }] : [],
        ], searchBudgetMs(caps.timeoutMs, caps.graceMs), caps.rawOutputMaxBytes, caps.graceMs, caps.stderrMaxBytes, trace)
        let paths = run.records
        if (command.candidates !== undefined) {
          const listed = new Set(run.results[1] as string[])
          paths = paths.filter(path => listed.has(path))
        }
        trace.records = paths.length
        trace.shown = globPage(paths, caps, '.').items.length
        const root = rootOf(input.path, run.workdir)
        if (!run.incomplete) return { root, paths }
        if (exec.parent !== undefined) {
          throw new SearchError(
            `glob stopped at its time budget before the search finished; the ${paths.length} ${paths.length === 1 ? 'path' : 'paths'} it had listed ${paths.length === 1 ? 'is' : 'are'} a lower bound`
              + ', not the complete result. Narrow pattern or path and retry.',
            'SEARCH_INCOMPLETE',
          )
        }
        return { root, paths, incomplete: { reason: 'timeout' as const } }
      })
    },
    presentCall: presentGlobCall,
    presentResult: presentGlobResult,
  })
  ctx.tools.register(tool)

  registerSearchPostExecute<GlobOutput>(ctx, tool, caps.diagnostics, {
    suggestedName: 'glob-results.txt',
    isCapped: value => value.paths.length > caps.maxResults,
    artifact: formatGlobArtifact,
    recovery: globRecovery,
    render: (exec, value, recovery) => renderGlobPaths(value.paths, caps, value.root, recovery, value.incomplete, sortOf(exec.arguments)),
  })
}
