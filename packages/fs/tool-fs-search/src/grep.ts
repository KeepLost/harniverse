/**
 * The model-facing `grep` tool: search file contents with a ripgrep regular
 * expression. Execution spawns the packaged ripgrep binary
 * (`@vscode/ripgrep`) directly through the subprocess seam with a plain argv
 * vector using a fixed line-oriented command whose NUL-separated fields keep
 * file path and line number unambiguous while ripgrep bounds line previews — this module
 * owns the model-facing schema, argument validation, argv construction, the
 * ignore-respecting candidate pass, match filtering, per-line preview
 * retention, match retention, grouping, and formatting; process concerns stay
 * behind `ctx.subprocess`.
 *
 * A positive `--glob` is a whitelist that overrides ripgrep's ignore rules,
 * so an `include` filter applied under those rules runs a second enumeration
 * of the files the rules let through and keeps a match only when its file is
 * in it.
 * @module @deepseek-ai/dsh-tool-fs-search/grep
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, SearchResultView, ToolResult } from '@deepseek-ai/dsh-tools'
import type { RetainedItems } from '@deepseek-ai/dsh-output-retention'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { GrepMatch, SearchResultRecovery, SearchTrace } from './search-core.ts'
import {
  GrepRecordParser,
  PathLineParser,
  SearchError,
  recoveryText,
  registerSearchPostExecute,
  retainGrepMatches,
  runSearch,
  runTracedSearch,
  searchBudgetMs,
  searchWorkdir,
  startSearchTrace,
} from './search-core.ts'
import { GLOB_VCS_EXCLUDES } from './glob.ts'
import { grepSearchMeta, searchViewFromMeta } from './presentation.ts'

/**
 * Default cap on flat matches retained inline by one `grep` call (the
 * `grepMaxMatches` config), matching Claude Code's default `GrepTool`
 * `head_limit`.
 */
export const GREP_MAX_MATCHES = 250

/**
 * Default cap in bytes on one matched-line preview (the `grepMaxLineBytes`
 * config); the cut preserves UTF-8 boundaries.
 */
export const GREP_MAX_LINE_BYTES = 2000

/** Resolved grep-tool caps — plugin config after defaulting (see `Config` in index.ts). */
export interface GrepToolCaps {
  /** Max flat matches retained inline; later matches go to the formatted spill file. */
  maxMatches: number
  /** Max bytes ripgrep emits per matched-line preview and the renderer retains inline. */
  maxLineBytes: number
  /** Max bytes of serialized `presentationMeta`; trailing file groups drop past it. */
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

/** Model-facing arguments of one `grep` call, with defaults applied. */
export interface GrepInput {
  pattern: string
  path?: string
  include?: string
  /**
   * Whether the project's ignore rules (`.gitignore`, `.ignore`, ...) apply.
   * `false` also searches ignored files.
   */
  respectIgnore: boolean
}

/** The canonical output value of one `grep` call. */
export interface GrepOutput {
  matches: GrepMatch[]
  /** Present when the time budget stopped the search: `matches` is then a lower bound. */
  incomplete?: { reason: 'timeout' }
}

/**
 * Reject an `include` that is not ONE positive glob filter: blank strings,
 * negated patterns (`!…`), and comma-separated lists. A comma inside a brace
 * group is fine — `*.{ts,tsx}` is one glob with alternation, not a list.
 */
function validateInclude(include: string): void {
  if (include.trim().length === 0) throw new ToolArgsError(['include must be a non-empty glob when given'])
  if (include.startsWith('!')) throw new ToolArgsError(['include must be a positive glob filter; negated patterns ("!…") are not supported'])
  let braceDepth = 0
  for (const char of include) {
    if (char === '{') braceDepth++
    else if (char === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (char === ',' && braceDepth === 0) {
      throw new ToolArgsError(['include must be one glob, not a comma-separated list (use {a,b} alternation instead)'])
    }
  }
}

/**
 * Validate value constraints the schema can't express: a non-EMPTY `pattern`
 * (whitespace is a legitimate regex), a non-blank `path` when given, and a
 * single positive `include` glob ({@link GrepInput}). An exactly empty
 * `include` counts as omitted — models echo optional fields they did not
 * mean — while a whitespace-only filter stays invalid. Throws a plain
 * `Error` (an ordinary tool argument error) otherwise.
 *
 * @param args - the schema-validated `grep` arguments.
 * @returns the accepted input; `respectIgnore` defaults to true.
 */
export function parseGrepArgs(args: { pattern: string; path?: string; include?: string; respectIgnore?: boolean }): GrepInput {
  if (args.pattern.length === 0) throw new ToolArgsError(['pattern must be a non-empty string'])
  if (args.path !== undefined && args.path.trim().length === 0) throw new ToolArgsError(['path must be a non-empty string when given'])
  const include = args.include === '' ? undefined : args.include
  if (include !== undefined) validateInclude(include)
  return {
    pattern: args.pattern,
    ...args.path !== undefined ? { path: args.path } : {},
    ...include !== undefined ? { include } : {},
    respectIgnore: args.respectIgnore ?? true,
  }
}

/** Append the search root behind `--`, so a leading-dash path can never be parsed as a flag. */
function withPath(argv: readonly string[], path: string | undefined): string[] {
  return path === undefined ? [...argv] : [...argv, '--', path]
}

/** Both VCS exclusion globs per name ({@link GLOB_VCS_EXCLUDES}), as ripgrep arguments. */
const VCS_EXCLUDE_ARGS: readonly string[] = GLOB_VCS_EXCLUDES.flatMap(name => [`--glob=!**/${name}`, `--glob=!**/${name}/**`])

/**
 * Build the fixed line-oriented bounded-output argv for one `grep` call.
 * `--max-columns-preview` makes ripgrep cap each matching line before stdout
 * capture; NUL field separators preserve paths containing colons or newlines.
 * ripgrep ignores `--max-columns` in JSON mode, so this transport deliberately
 * uses its standard match printer instead of `--json`. Hidden files are
 * searched; the project's ignore rules apply unless `respectIgnore` is false.
 * Every model-controlled value ({@link GrepInput.pattern}, {@link GrepInput.path},
 * {@link GrepInput.include}) is a plain argv element — no shell layer exists,
 * so no quoting applies; the pattern and include ride in `--flag=value` form.
 *
 * @param input - the validated arguments.
 * @param maxLineBytes - producer-side byte cap for one matching-line preview.
 * @returns the complete ripgrep argument vector (excluding the binary and `--no-config`).
 */
export function buildGrepCommand(input: GrepInput, maxLineBytes: number): string[] {
  const parts = [
    '--with-filename',
    '--line-number',
    '--no-heading',
    '--color=never',
    '--hidden',
    '--field-match-separator=\\x00',
    `--max-columns=${maxLineBytes}`,
    '--max-columns-preview',
    `--regexp=${input.pattern}`,
    input.respectIgnore ? '--no-require-git' : '--no-ignore',
  ]
  if (input.include !== undefined) parts.push(`--glob=${input.include}`)
  parts.push(...VCS_EXCLUDE_ARGS)
  return withPath(parts, input.path)
}

/**
 * Build the argv of the candidate pass that lists every file the project's
 * ignore rules let through. A positive `--glob` always overrides those rules,
 * so an `include` filter needs this second listing: a match is kept only when
 * its file is in it. `undefined` when no pass is needed — the search either
 * ignores the rules or has no filter that could override them.
 * @param input - the validated arguments.
 * @returns the candidate listing's ripgrep argument vector, or `undefined`.
 */
export function buildGrepCandidates(input: GrepInput): string[] | undefined {
  if (!input.respectIgnore || input.include === undefined) return undefined
  return withPath(['--files', '--hidden', '--no-require-git', ...VCS_EXCLUDE_ARGS], input.path)
}

/**
 * Parse complete bounded ripgrep stdout into matches, every path exactly as
 * printed. Each record is `<path> NUL <line-number> NUL <bounded-preview> LF`.
 *
 * @param stdout - complete output from the fixed grep command.
 * @returns matches in ripgrep output order.
 */
export function parseGrepMatches(stdout: string): GrepMatch[] {
  const parser = new GrepRecordParser(undefined)
  parser.push(stdout)
  return parser.complete()
}

/** `match` / `matches` for a count. */
function matchNoun(count: number): string {
  return count === 1 ? 'match' : 'matches'
}

/**
 * Group flat matches by file (first-seen order) into the model-facing body:
 * each file's display path, then one `Line N: <text>` row per match.
 *
 * @param matches - the flat matches to render.
 * @returns the grouped body text.
 */
export function formatGrepMatches(matches: readonly GrepMatch[]): string {
  const byFile = new Map<string, GrepMatch[]>()
  for (const match of matches) {
    const group = byFile.get(match.path)
    if (group !== undefined) group.push(match)
    else byFile.set(match.path, [match])
  }
  const sections: string[] = []
  for (const [path, group] of byFile) {
    sections.push(`${path}\n${group.map(m => `Line ${m.lineNumber}: ${m.line}`).join('\n')}`)
  }
  return sections.join('\n\n')
}

/** The recovery footer facts of one `grep` result. */
function grepRecovery(spillRef: SpillRef | undefined, value: Pick<GrepOutput, 'incomplete'>): SearchResultRecovery {
  return value.incomplete === undefined
    ? { spillRef, saved: 'Full grep result', unsaved: 'complete result', narrow: 'narrow pattern, path, or include to see more.' }
    : { spillRef, saved: 'Observed matches', unsaved: 'observed matches', narrow: 'narrow pattern, path, or include to retry.' }
}

/**
 * Format the model-facing `grep` result: a found-count header, the retained
 * matches grouped by file, then — when the result was capped — a footer
 * carrying either the formatted-spill recovery locator or the could-not-save
 * explanation. The omitted count is a budget fact: the search itself completed.
 * An incomplete run opens with a `Search incomplete` header that states the
 * lower bound instead, and ends with the narrowing advice.
 *
 * @param retained - the retention outcome over every parsed match.
 * @param recovery - the recovery footer facts.
 * @param incomplete - present when the time budget stopped the search.
 * @returns the model-facing text.
 */
export function formatGrepOutput(retained: RetainedItems<GrepMatch>, recovery: SearchResultRecovery, incomplete?: GrepOutput['incomplete']): string {
  if (incomplete === undefined && retained.seen === 0) return 'No matches found'
  const truncated = retained.truncated
  const parts: string[] = []
  if (incomplete === undefined) {
    parts.push(truncated ? `Found ${retained.kept} of ${retained.seen} matches` : `Found ${retained.seen} ${matchNoun(retained.seen)}`)
  } else {
    parts.push('Search incomplete: grep stopped at its time budget before finishing.')
    parts.push(retained.seen === 0
      ? 'No match had been found in the part that was searched; this is not proof that none exists.'
      : `At least ${retained.seen} ${matchNoun(retained.seen)} ${retained.seen === 1 ? 'was' : 'were'} found in the part that was searched; more may exist, so a file missing here is not proven free of them.`)
    if (truncated) parts.push(`Showing ${retained.kept} of them.`)
  }
  if (retained.seen > 0) parts.push('', formatGrepMatches(retained.items))
  if (truncated) parts.push('', `(${recoveryText(recovery)})`)
  if (incomplete !== undefined) parts.push('', 'Narrow pattern, path, or include and retry.')
  return parts.join('\n')
}

/** The complete formatted match list saved as the recovery artifact; an incomplete run says so in its header. */
function formatGrepArtifact(value: GrepOutput, maxLineBytes: number): string {
  const count = value.matches.length
  const header = value.incomplete === undefined
    ? `Found ${count} ${matchNoun(count)}`
    : `Search incomplete: grep stopped at its time budget before finishing; these are at least the ${count} ${matchNoun(count)} found.`
  return `${header}\n\n${formatGrepMatches(retainGrepMatches(value.matches, Number.MAX_SAFE_INTEGER, maxLineBytes).items)}`
}

/**
 * Pending-call presentation: a search card titled by the pattern (and target /
 * include filter).
 *
 * @param args - the raw tool arguments; `pattern`, `path`, and `include` feed the title.
 * @returns the generic card view (`kind: 'search'`) shown while the call runs.
 */
export function presentGrepCall(args: { pattern: string; path?: string; include?: string }): GenericCallView {
  const where = args.path !== undefined ? ` in ${args.path}` : ''
  const filter = args.include !== undefined ? ` (${args.include})` : ''
  return { card: 'generic', title: `Grep ${args.pattern}${where}${filter}`, kind: 'search', rawInput: args.pattern }
}

/**
 * Completed-call presentation: the search card projected from the result's
 * `presentationMeta` (matches grouped by file, with the truncation signal). A UI
 * without a search card falls back to the raw `tool/result` content, so the view
 * carries no result text of its own. Malformed or absent metadata (an obsolete or
 * hand-edited replayed log) and an incomplete search fall back to the generic card.
 *
 * @param _args - the raw tool arguments; unused, the view derives from the result.
 * @param result - the final model-facing tool result carrying the projected metadata.
 * @returns the search card view, or `undefined` for the generic fallback.
 */
export function presentGrepResult(
  _args: { pattern: string; include?: string },
  result: ToolResult,
): SearchResultView | undefined {
  if (result.isError) return undefined
  const view = searchViewFromMeta(result.meta)
  if (view === undefined || view.shape !== 'matches') return undefined
  return view
}

/**
 * Register the `grep` tool and its system-prompt guidance.
 *
 * @param ctx - the plugin context; registrations are effects scoped to it, and
 *   execution uses its `subprocess` service.
 * @param caps - the deployment's resolved grep caps (plugin config after defaulting).
 */
export function applyGrepTool(ctx: Context, caps: GrepToolCaps): void {
  ctx.systemPrompt.section({
    name: 'tool:grep',
    order: 104,
    tools: ['grep'],
    text: 'Use the grep tool — not shell grep or rg — to search file contents. Use read on a matched file when you need surrounding context. If a matching line is truncated, read that path with its line number as offset; continue the same line with line_byte_offset when needed. '
      + 'Hidden files are searched; files the project ignores (.gitignore, .ignore) are skipped unless respectIgnore is false. '
      + 'A result headed "Search incomplete" was cut by the time budget and lists only what it found: it never proves that a match is absent.',
  })

  const tool = defineTool({
    name: 'grep',
    sdk: {
      module: 'files',
      guide: 'Returns `{ matches: [{ path, lineNumber, line }], incomplete? }`. '
        + 'Use it for every content search, never shell `grep` or `rg`. '
        + `A matching line longer than ${GREP_MAX_LINE_BYTES} bytes is cut: read that path with \`offset: lineNumber\` and continue with \`line_byte_offset\`.`,
    },
    description: 'Search file contents with a ripgrep regular expression. Returns matching lines with line numbers, grouped by file. '
      + 'Includes hidden files and skips files the project ignores (.gitignore, .ignore) unless respectIgnore is false. '
      + `Returns the first ${caps.maxMatches} matches inline; a capped result reports where the complete match list was saved. `
      + 'A result headed "Search incomplete" was stopped by the time budget and holds only the matches found so far. '
      + 'Use read on a matched file for surrounding context. For a truncated matching line, use its line number as read offset and continue with line_byte_offset.',
    parameters: {
      pattern: { type: 'string', required: true, description: 'Regular expression to search for (ripgrep syntax).' },
      path: { type: 'string', description: 'File or directory to search. Defaults to the session workspace; a relative path resolves against it.' },
      include: { type: 'string', description: 'One glob filter for which files to search (e.g. "*.ts", "*.{js,jsx}"). Not a list; negation is not supported.' },
      respectIgnore: {
        type: 'boolean',
        description: 'Set false to also search files the project ignores (.gitignore, .ignore). Defaults to true. An explicit file path is searched either way.',
      },
    },
    timeoutMs: caps.timeoutMs,
    // Content search records no file observation; over-cap spilling runs in model-ordered post-execute.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          matches: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                lineNumber: { type: 'integer', required: true },
                line: { type: 'string', required: true },
              },
            },
          },
          incomplete: {
            type: 'object',
            additionalProperties: false,
            properties: { reason: { type: 'string', enum: ['timeout'], required: true } },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: formatGrepOutput(
          retainGrepMatches(value.matches, caps.maxMatches, caps.maxLineBytes),
          grepRecovery(undefined, value),
          value.incomplete,
        ),
      }],
      presentationMeta: (_args, value) => grepSearchMeta(
        retainGrepMatches(value.matches, caps.maxMatches, caps.maxLineBytes),
        caps.maxMetaBytes,
        value.incomplete,
      ),
    },
    async execute(args, exec) {
      const input = parseGrepArgs(args)
      const candidates = buildGrepCandidates(input)
      const trace: SearchTrace = startSearchTrace('grep', ctx, { respectIgnore: input.respectIgnore, candidates: candidates !== undefined })
      return runTracedSearch(ctx, exec, trace, caps.diagnostics, async () => {
        const workdir = searchWorkdir(exec)
        const run = await runSearch<GrepMatch[]>(ctx, exec, [
          { argv: buildGrepCommand(input, caps.maxLineBytes), records: new GrepRecordParser(workdir) },
          ...candidates !== undefined ? [{ argv: candidates, records: new PathLineParser(workdir) }] : [],
        ], searchBudgetMs(caps.timeoutMs, caps.graceMs), caps.rawOutputMaxBytes, caps.graceMs, caps.stderrMaxBytes, trace)
        let matches = run.records
        if (candidates !== undefined) {
          const listed = new Set(run.results[1] as string[])
          matches = matches.filter(match => listed.has(match.path))
        }
        trace.records = matches.length
        trace.shown = Math.min(matches.length, caps.maxMatches)
        if (!run.incomplete) return { matches }
        if (exec.parent !== undefined) {
          throw new SearchError(
            `grep stopped at its time budget before the search finished; the ${matches.length} ${matchNoun(matches.length)} it had found ${matches.length === 1 ? 'is' : 'are'} a lower bound, not the complete result. Narrow pattern, path, or include and retry.`,
            'SEARCH_INCOMPLETE',
          )
        }
        return { matches, incomplete: { reason: 'timeout' as const } }
      })
    },
    presentCall: presentGrepCall,
    presentResult: presentGrepResult,
  })
  ctx.tools.register(tool)

  registerSearchPostExecute<GrepOutput>(ctx, tool, caps.diagnostics, {
    suggestedName: 'grep-results.txt',
    isCapped: value => value.matches.length > caps.maxMatches,
    artifact: value => formatGrepArtifact(value, caps.maxLineBytes),
    recovery: grepRecovery,
    render: (_exec, value, recovery) => formatGrepOutput(
      retainGrepMatches(value.matches, caps.maxMatches, caps.maxLineBytes),
      recovery,
      value.incomplete,
    ),
  })
}
