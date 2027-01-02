/** Static Agent Profile recipe discovery and Loader patch compilation. */

import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { load } from 'js-yaml'
import { entryListSchema, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type {
  CapabilityCatalogEntry,
  CapabilityCustomizationDescriptor,
  CapabilityDescriptor,
  CapabilityKind,
  CapabilityMemberDescriptor,
} from '@deepseek-ai/dsh-capabilities'
import type { AgentPreset } from './preset.ts'

const RECIPE_PREFIX = 'plugin:'
const FIXED_ROWS = new Set(['agent-instructions'])

const TOOLS_BY_PACKAGE: Readonly<Record<string, readonly string[]>> = {
  '@deepseek-ai/dsh-compaction-tool-result-pruner': [],
  '@deepseek-ai/dsh-plan-mode': ['exit_plan_mode'],
  '@deepseek-ai/dsh-tool-ask-user': ['ask_user_question'],
  '@deepseek-ai/dsh-tool-bash': ['bash'],
  '@deepseek-ai/dsh-tool-bash-persistent': ['bash'],
  '@deepseek-ai/dsh-tool-compaction': ['context_compact'],
  '@deepseek-ai/dsh-tool-compaction-history': ['compaction_history_inspect'],
  '@deepseek-ai/dsh-tool-cordis': ['cordis_define', 'cordis_inspect_list', 'cordis_inspect_query', 'cordis_inspect_self', 'cordis_run', 'cordis_stop', 'cordis_undefine'],
  '@deepseek-ai/dsh-tool-fs': ['apply_patch', 'edit', 'read', 'read_image', 'write'],
  '@deepseek-ai/dsh-tool-fs-search': ['glob', 'grep'],
  '@deepseek-ai/dsh-tool-goal': ['create_goal', 'get_goal', 'update_goal'],
  '@deepseek-ai/dsh-tool-hooks': ['hook_add', 'hook_list', 'hook_remove'],
  '@deepseek-ai/dsh-tool-jobs': ['job_kill', 'job_list', 'job_output'],
  '@deepseek-ai/dsh-tool-network': ['network_relation', 'network_topology'],
  '@deepseek-ai/dsh-tool-network-queue': ['network_queue'],
  '@deepseek-ai/dsh-tool-network-transfer': ['network_transfer'],
  '@deepseek-ai/dsh-tool-peer': ['peer'],
  '@deepseek-ai/dsh-tool-pwsh': ['pwsh'],
  '@deepseek-ai/dsh-tool-pwsh-persistent': ['pwsh'],
  '@deepseek-ai/dsh-tool-present': ['present'],
  '@deepseek-ai/dsh-tool-ralph': ['ralph'],
  '@deepseek-ai/dsh-tool-result-artifacts': ['artifact_read'],
  '@deepseek-ai/dsh-tool-session-delivery': ['session_create', 'session_message', 'session_unload'],
  '@deepseek-ai/dsh-tool-session-query': ['session_inspect', 'session_search'],
  '@deepseek-ai/dsh-tool-skill': ['skill'],
  '@deepseek-ai/dsh-tool-str-replace-editor': ['str_replace_editor'],
  '@deepseek-ai/dsh-tool-subagent-control': ['subagent_interrupt', 'subagent_message'],
  '@deepseek-ai/dsh-tool-terminal': ['terminal_close', 'terminal_list', 'terminal_open', 'terminal_read', 'terminal_send', 'terminal_signal'],
  '@deepseek-ai/dsh-tool-todo': ['todo_write'],
  '@deepseek-ai/dsh-tool-web': ['web_fetch', 'web_search'],
  '@deepseek-ai/dsh-tool-workflow': ['workflow'],
  '@deepseek-ai/dsh-governor/tool': ['resource_quota'],
  '@deepseek-ai/dsh-queue/tool': ['queue_history', 'queue_publish', 'queue_subscription', 'queue_topic'],
}

/** Native Loader recipe retained only for Host-side generation compilation. */
export interface PresetCompositionRecipe {
  readonly rowId: string
  readonly canonical: EntryOptions
  readonly canonicalBaseUrl: string
  readonly source?: EntryOptions
  readonly sourceBaseUrl?: string
}

interface CompositionPatch {
  id?: string
  insert?: EntryOptions[]
  config?: unknown
  disabled?: boolean
}

/** Static recipes and target-native defaults without mounting a Profile. */
export interface PresetCompositionCatalog {
  readonly descriptors: readonly CapabilityDescriptor[]
  readonly recipes: ReadonlyMap<string, PresetCompositionRecipe>
}

/** Parse one already-discovered healthy composition file. */
async function ownRows(preset: AgentPreset): Promise<EntryOptions[]> {
  const parsed: unknown = load(await readFile(preset.path, 'utf8'), { schema: entryListSchema })
  if (!Array.isArray(parsed)) throw new TypeError(`agent-presets: preset "${preset.id}" composition is not a list`)
  return parsed as EntryOptions[]
}

/**
 * The composition files one preset mounts, outermost first; one file without `extends`.
 * @param preset - The preset whose files to list.
 * @param roster - The discovered roster, for resolving the `extends` chain.
 * @returns Absolute composition file paths, outermost first.
 */
export function compositionFiles(preset: AgentPreset, roster: readonly AgentPreset[]): string[] {
  const files: string[] = []
  for (let current = preset; ; current = baseOf(current, roster) as AgentPreset) {
    files.push(current.path)
    if (current.extends === undefined) break
  }
  return files.reverse()
}

/** Find a row by id at any group depth. */
function findRow(rows: readonly EntryOptions[], id: string): EntryOptions | undefined {
  for (const row of rows) {
    if (row.id === id) return row
    if (row.group && Array.isArray(row.config)) {
      const nested = findRow(row.config as EntryOptions[], id)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/** Replace a row by id at any group depth, in place. */
function replaceRow(rows: EntryOptions[], replacement: EntryOptions): boolean {
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    /* v8 ignore next -- the loop is bounded by rows.length */
    if (row === undefined) continue
    if (row.id === replacement.id) {
      rows[index] = { ...row, ...replacement }
      return true
    }
    if (row.group && Array.isArray(row.config) && replaceRow(row.config as EntryOptions[], replacement)) return true
  }
  return false
}

/** The preset `preset` names with `extends`, when the roster holds it. */
function baseOf(preset: AgentPreset, roster: readonly AgentPreset[]): AgentPreset | undefined {
  return roster.find(candidate => candidate.id === preset.extends)
}

/**
 * The rows one preset mounts: its own file, or its base's effective rows with
 * its own rows overriding by id and appending otherwise.
 */
async function rowsOf(preset: AgentPreset, roster: readonly AgentPreset[]): Promise<EntryOptions[]> {
  const own = await ownRows(preset)
  const base = preset.extends === undefined ? undefined : roster.find(candidate => candidate.id === preset.extends)
  if (base === undefined) return own
  const rows = await rowsOf(base, roster)
  for (const row of own) {
    if (!replaceRow(rows, row)) rows.push(row)
  }
  return rows
}

/** One mounted composition: the file the Loader reads and the patches applied over it. */
export interface CompositionSource {
  readonly files: readonly string[]
  readonly path: string
  readonly patches: readonly PatchOptions[]
}

/**
 * What one preset mounts. Without `extends` that is its own file; with it,
 * the base's file plus one patch per own row — an override of the base row of
 * that id, or an insert.
 * @param preset - The preset to mount.
 * @param roster - The discovered roster, for resolving the `extends` chain.
 * @returns The file the Loader reads, every file on the chain, and the patches to apply over it.
 */
export async function compositionSource(preset: AgentPreset, roster: readonly AgentPreset[]): Promise<CompositionSource> {
  const files = compositionFiles(preset, roster)
  if (preset.extends === undefined) return { files, path: preset.path, patches: [] }
  const base = roster.find(candidate => candidate.id === preset.extends)
  /* v8 ignore next -- discovery marks a preset whose base is absent as broken, which never mounts */
  if (base === undefined) throw new Error(`agent-presets: preset "${preset.id}" extends no preset "${preset.extends}"`)
  const baseRows = await rowsOf(base, roster)
  const patches: PatchOptions[] = []
  for (const row of await ownRows(preset)) {
    if (findRow(baseRows, row.id) !== undefined) {
      const { id, ...overrides } = row
      patches.push({ id, ...overrides })
    } else {
      patches.push({ insert: [row] })
    }
  }
  return { files, path: files[0] as string, patches }
}

function kindOf(row: EntryOptions): CapabilityKind {
  const { id } = row
  if (row.name === '@deepseek-ai/dsh-mcp-client') return 'mcp-server'
  if (id === 'skill-filesystem' || id === 'tool-skill') return 'skill'
  if (id === 'delegation' || id.startsWith('tool-subagent')) return 'subagent-provider'
  return 'tool'
}

function displayName(row: EntryOptions): string {
  const packageName = row.name.startsWith('@deepseek-ai/dsh-')
    ? row.name.slice('@deepseek-ai/dsh-'.length)
    : row.name
  if (row.group) return row.id
  return packageName.startsWith('tool-') ? packageName.slice('tool-'.length) : packageName
}

function provenanceOf(name: string): CapabilityDescriptor['provenance'] {
  if (!name.startsWith('@deepseek-ai/dsh-')) return name === 'cordis:group' ? 'upstream' : 'external'
  return 'upstream'
}

function defaultLoaded(row: EntryOptions | undefined): boolean {
  return row !== undefined && row.disabled !== true
}

function portable(row: EntryOptions): boolean {
  if (row.name.startsWith('.') || row.name.startsWith('/') || /^[A-Za-z]:[\\/]/.test(row.name)) return false
  if (!row.group || !Array.isArray(row.config)) return true
  return row.config.every(child => portable(child as EntryOptions))
}

function dependenciesOf(rowId: string): readonly string[] {
  return rowId === 'tool-skill' ? [`${RECIPE_PREFIX}skill-filesystem`] : []
}

function memberId(rowId: string, kind: CapabilityMemberDescriptor['kind'], name: string): string {
  return `${RECIPE_PREFIX}${rowId}/${kind}:${name}`
}

interface RecipeToolMember {
  readonly name: string
  readonly visible: boolean
}

/** Row config keys that switch one tool of the package on or off. */
interface ToolSwitches {
  search?: unknown
  fetch?: unknown
  applyPatch?: unknown
  readOnly?: unknown
}

/** The `tool-fs` tools that change the filesystem; `readOnly` registers none of them. */
const MUTATING_FILESYSTEM_TOOLS: ReadonlySet<string> = new Set(['apply_patch', 'edit', 'write'])

/**
 * Whether a row's config registers one tool of its package. `tool-web` registers `web_search` and `web_fetch`
 * only under their switches and `tool-fs` registers `apply_patch` only under `applyPatch` and none of its
 * mutating tools under `readOnly`; every other tool registers whenever its row loads.
 * @param row - the recipe's source or canonical row.
 * @param name - a tool the package registers.
 * @returns whether the tool is registered under this row.
 */
function registered(row: EntryOptions, name: string): boolean {
  const config = row.config as ToolSwitches | undefined
  if (row.name === '@deepseek-ai/dsh-tool-web') {
    return (name === 'web_search' ? config?.search : config?.fetch) === true
  }
  if (row.name === '@deepseek-ai/dsh-tool-fs') {
    if (config?.readOnly === true && MUTATING_FILESYSTEM_TOOLS.has(name)) return false
    return name !== 'apply_patch' || config?.applyPatch === true
  }
  return true
}

/**
 * Whether a tool is visible under a row: a disabled row hides every tool; otherwise the row's config decides.
 * @param row - the recipe's source or canonical row.
 * @param name - a tool the package registers.
 * @returns whether the tool is visible.
 */
function visibleTool(row: EntryOptions, name: string): boolean {
  if (row.disabled === true) return false
  return registered(row, name)
}

function toolsOf(row: EntryOptions): RecipeToolMember[] {
  if (row.group && Array.isArray(row.config)) return row.config.flatMap(child => toolsOf(child as EntryOptions))
  if (row.name === '@deepseek-ai/dsh-tool-subagent') {
    const config = row.config as {
      toolName?: unknown
      enableChildProfileDefine?: unknown
      enableChildProfileList?: unknown
    } | undefined
    const visible = row.disabled !== true
    return [
      { name: typeof config?.toolName === 'string' ? config.toolName : 'subagent', visible },
      ...config?.enableChildProfileDefine === true ? [{ name: 'subagent_profile_define', visible }] : [],
      ...config?.enableChildProfileList === true ? [{ name: 'subagent_profile_list', visible }] : [],
    ]
  }
  return [...TOOLS_BY_PACKAGE[row.name] ?? []].map(name => ({ name, visible: visibleTool(row, name) }))
}

function membersOf(rowId: string, row: EntryOptions): CapabilityMemberDescriptor[] | undefined {
  const byName = new Map<string, boolean>()
  for (const tool of toolsOf(row)) byName.set(tool.name, (byName.get(tool.name) ?? false) || tool.visible)
  const tools = [...byName]
  if (tools.length === 0) return undefined
  return tools.map(([name, visible]) => ({
    id: memberId(rowId, 'tool', name),
    kind: 'tool',
    name,
    description: `Built-in tool ${name}`,
    defaultVisible: visible,
    available: true,
    requires: [],
  }))
}

function customizationOf(rowId: string, row: EntryOptions): CapabilityCustomizationDescriptor | undefined {
  if (rowId !== 'persona') return undefined
  const config = row.config as { text?: unknown } | undefined
  return {
    fields: [{
      id: 'text',
      kind: 'text',
      name: 'Persona',
      description: 'Identity and behavioral context contributed to the system prompt.',
      required: true,
      multiline: true,
    }],
    defaultValues: {
      text: typeof config?.text === 'string' ? config.text : '',
    },
  }
}

function rowWithMemberSelection(
  row: EntryOptions,
  visible: ReadonlySet<string>,
): EntryOptions {
  const configured = structuredClone(row)
  if (configured.group && Array.isArray(configured.config)) {
    configured.config = configured.config.map(child => rowWithMemberSelection(child as EntryOptions, visible))
    return configured
  }
  const tools = toolsOf(configured).map(member => member.name)
  if (configured.name === '@deepseek-ai/dsh-tool-web') {
    configured.config = {
      ...(configured.config as Record<string, unknown> | undefined),
      search: visible.has('web_search'),
      fetch: visible.has('web_fetch'),
    }
  }
  if (configured.name === '@deepseek-ai/dsh-tool-subagent') {
    configured.config = {
      ...(configured.config as Record<string, unknown> | undefined),
      enableChildProfileDefine: visible.has('subagent_profile_define'),
      enableChildProfileList: visible.has('subagent_profile_list'),
    }
  }
  if (configured.name === '@deepseek-ai/dsh-tool-fs') {
    const source = configured.config as ToolSwitches | undefined
    configured.config = {
      ...source,
      applyPatch: visible.has('apply_patch'),
      // A selection that leaves every mutating tool hidden turns `readOnly` on,
      // and one that shows any of them lifts a `readOnly` the source row set.
      ...[...MUTATING_FILESYSTEM_TOOLS].every(name => !visible.has(name))
        ? { readOnly: true }
        : source?.readOnly === true ? { readOnly: false } : {},
    }
  }
  if (tools.length > 0) configured.disabled = !tools.some(name => visible.has(name))
  return configured
}

/**
 * Build one deployment-wide recipe universe with target-native defaults.
 * Reading these files starts no plugin and creates no standing Profile generation.
 * @param presets - discovered Profiles that contribute top-level recipes.
 * @param targetProfile - Profile whose source rows determine native defaults.
 * @returns static recipes and descriptors for the requested target.
 */
export async function compositionCatalog(
  presets: readonly AgentPreset[],
  targetProfile?: string,
): Promise<PresetCompositionCatalog> {
  const healthy = presets.filter(preset => preset.broken === undefined)
  const parsed = await Promise.all(healthy.map(async preset => ({ preset, rows: await rowsOf(preset, healthy) })))
  const canonical = new Map<string, { row: EntryOptions; baseUrl: string }>()
  for (const { preset, rows } of parsed) {
    for (const row of rows) {
      if (canonical.has(row.id)) continue
      canonical.set(row.id, { row, baseUrl: pathToFileURL(preset.path).href })
    }
  }
  const targetPreset = parsed.find(candidate => candidate.preset.id === targetProfile)
  const targetBaseUrl = targetPreset === undefined ? undefined : pathToFileURL(targetPreset.preset.path).href
  const targetRows = new Map(
    (targetPreset?.rows ?? [])
      .map(row => [row.id, row] as const),
  )
  const recipes = new Map<string, PresetCompositionRecipe>()
  const descriptors: CapabilityDescriptor[] = []
  for (const [rowId, canonicalRecipe] of canonical) {
    const { row } = canonicalRecipe
    const id = `${RECIPE_PREFIX}${rowId}`
    const source = targetRows.get(rowId)
    // A global target supplies overrides, not a union of Profile-native defaults.
    // Treating any Profile's row as globally loaded leaks code-only capabilities
    // such as `tool-presentation` into Profiles that never opted into them.
    const loadedByDefault = targetProfile === undefined ? false : defaultLoaded(source)
    const members = membersOf(rowId, source ?? row)
    const customization = customizationOf(rowId, source ?? row)
    recipes.set(id, {
      rowId,
      canonical: row,
      canonicalBaseUrl: canonicalRecipe.baseUrl,
      ...source === undefined || targetBaseUrl === undefined ? {} : {
        source,
        sourceBaseUrl: targetBaseUrl,
      },
    })
    descriptors.push({
      id,
      kind: kindOf(row),
      name: displayName(row),
      description: row.group
        ? `Profile plugin group ${rowId}`
        : `Profile plugin ${row.name}`,
      provenance: provenanceOf(row.name),
      assembleable: source !== undefined || portable(row),
      available: true,
      defaultLoaded: loadedByDefault,
      manageable: !FIXED_ROWS.has(rowId),
      ...rowId === 'persona' ? { selectionManageable: false } : {},
      owner: row.name,
      requires: dependenciesOf(rowId),
      ...members === undefined ? {} : { members },
      ...customization === undefined ? {} : { customization },
    })
  }
  descriptors.sort((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id))
  return { descriptors, recipes }
}

/**
 * Source rows that must stay disabled because another selected recipe claims a
 * tool name they register.
 *
 * A tool name has one owner per scope, so two selected recipes registering it
 * fail the whole generation at mount and leave the Session with no composition
 * at all. `capabilities` blocks a plan that would create such a pair, but a
 * Profile stored before that gate — or edited outside it — must still boot.
 *
 * The claimant this Profile does not load by default keeps the name: turning
 * that row on is the operator's explicit choice, while the row it collides with
 * is only this Profile's default. Disabling the default one is therefore what
 * the operator asked for, and it replaces a failed generation with a working
 * composition.
 * @param catalog - target Profile recipes and source rows.
 * @param entries - effective selections being compiled.
 * @returns row ids to force off, empty when no selection collides.
 */
function shadowedRowIds(
  catalog: PresetCompositionCatalog,
  entries: readonly CapabilityCatalogEntry[],
): ReadonlySet<string> {
  const claimants = new Map<string, { rowId: string; nativeDefault: boolean }[]>()
  for (const entry of entries) {
    if (!entry.selected) continue
    const recipe = catalog.recipes.get(entry.id)
    if (recipe === undefined) continue
    const row = recipe.source ?? recipe.canonical
    const visible = entry.memberEntries === undefined
      ? toolsOf(row).filter(tool => tool.visible).map(tool => tool.name)
      : entry.memberEntries.filter(member => member.visible && member.kind === 'tool').map(member => member.name)
    for (const name of visible) {
      const owners = claimants.get(name) ?? []
      claimants.set(name, owners)
      if (!owners.some(owner => owner.rowId === recipe.rowId)) {
        owners.push({ rowId: recipe.rowId, nativeDefault: defaultLoaded(recipe.source) })
      }
    }
  }
  const shadowed = new Set<string>()
  for (const owners of claimants.values()) {
    if (owners.length < 2) continue
    // An opted-in row wins over this Profile's own default; with no such
    // distinction the first claimant keeps the name so the choice is stable.
    const keeper = owners.find(owner => !owner.nativeDefault) ?? owners[0]
    for (const owner of owners) {
      if (owner.rowId !== keeper?.rowId) shadowed.add(owner.rowId)
    }
  }
  return shadowed
}

/**
 * Compile desired selections into native Include patches for one generation.
 * @param catalog - target Profile recipes and source rows.
 * @param entries - effective selections to compile.
 * @returns patches that disable source rows or insert portable recipes.
 */
export function compositionPatches(
  catalog: PresetCompositionCatalog,
  entries: readonly CapabilityCatalogEntry[],
): PatchOptions[] {
  const patches: CompositionPatch[] = []
  const shadowed = shadowedRowIds(catalog, entries)
  for (const entry of entries) {
    if (!entry.manageable || !entry.assembleable) continue
    const recipe = catalog.recipes.get(entry.id)
    if (recipe === undefined) continue
    if (shadowed.has(recipe.rowId)) {
      patches.push({ id: recipe.rowId, disabled: true })
      continue
    }
    const sourceLoaded = defaultLoaded(recipe.source)
    const visibleMembers = new Set(entry.memberEntries?.filter(member => member.visible).map(member => member.name) ?? [])
    const memberConfigured = entry.memberSelection === 'custom'
      ? rowWithMemberSelection(recipe.source ?? recipe.canonical, visibleMembers)
      : undefined
    const memberConfiguration = memberConfigured?.config as unknown
    const configuration = entry.effectiveConfig === undefined
      ? memberConfiguration
      : memberConfiguration !== null && typeof memberConfiguration === 'object' && !Array.isArray(memberConfiguration)
        ? { ...memberConfiguration, ...entry.effectiveConfig }
        : entry.effectiveConfig
    if (recipe.source !== undefined) {
      const patch: CompositionPatch = { id: recipe.rowId }
      if (entry.selected !== sourceLoaded) patch.disabled = entry.selected ? false : true
      if (configuration !== undefined) patch.config = structuredClone(configuration)
      if (Object.keys(patch).length > 1) patches.push(patch)
      continue
    }
    if (!entry.selected) continue
    const inserted = memberConfigured ?? structuredClone(recipe.canonical)
    if (memberConfigured === undefined) inserted.disabled = false
    if (configuration !== undefined) inserted.config = structuredClone(configuration)
    patches.push({ insert: [inserted] })
  }
  return patches
}
