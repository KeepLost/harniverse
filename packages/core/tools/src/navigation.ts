/**
 * SDK navigation: the projection of a session's enabled tools into the `tools`
 * module tree a program inspects and calls. One pure function feeds the guest
 * bootstrap that installs `tools` and widens `inspect`, the stable resident
 * declarations, and the runtime-context module listing from one sorted
 * catalog, so what the model reads and what it may call cannot diverge.
 * @module @deepseek-ai/dsh-tools/src/navigation
 */

import type { ToolDefinition } from './index.ts'
import { isPlainJsonRecord } from './json-schema.ts'
import { jsonSchemaToTs, projectBindingSchema } from './ts-types.ts'

/** A relation the provider declares from one member to another reachable member. */
export interface ToolNavigationRelation {
  /** Target as `module.member`, or a bare tool name. */
  readonly to: string
  /** When the relation holds; omitted when it always does. */
  readonly when?: string
}

/** Provider-declared SDK metadata: where a tool lives, what it is for, and what it leads to. */
export interface ToolNavigation {
  /** Member key within the module. Defaults to the registered tool name. */
  readonly name?: string
  /** Short SDK-specific descriptions for existing input fields; types and requiredness stay canonical. */
  readonly parameters?: Readonly<Record<string, string>>
  /** Dotted module path under `tools`; omitted uses the session's default for the tool, empty places the member at the root. */
  readonly module?: string
  /** When to use this capability. Distinct contributions from enabled members form the module description. */
  readonly overview?: string
  /**
   * How a program uses the tool: what it returns and the mistakes to avoid, a
   * few sentences written for a caller that has the declaration beside it.
   * Shown instead of the description wherever the model reaches the tool
   * through the SDK only; omitted keeps the description.
   */
  readonly guide?: string
  readonly relations?: readonly ToolNavigationRelation[]
}

/** One enabled tool as the caller has already decided to present it. */
export interface NavigationEntry {
  readonly definition: ToolDefinition
  /** The SDK module path the session presents this tool under. */
  readonly module: string
  /** Whether the full declaration is provided up front. */
  readonly resident: boolean
  /** A confined program owns escalation for all its nested calls. */
  readonly confined: boolean
}

/** The three projections of one catalog. */
export interface NavigationProjection {
  /** Trusted JavaScript run once in the guest before the program: installs `tools` and widens `inspect`. */
  readonly setup: string
  /** Usage, resident declarations and a directory of in-process modules. */
  readonly system: string
  /** External modules and their resident declarations remain runtime data. */
  readonly context: string
}

interface CatalogMember {
  readonly binding: string
  readonly name: string
  readonly path: string
  readonly description: string
  readonly signature: string
  readonly relations: readonly { to: string; when: string }[]
}

interface CatalogModule {
  readonly segments: readonly string[]
  readonly path: string
  readonly overview: string
  readonly origin: string
  readonly external: boolean
  readonly members: readonly CatalogMember[]
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/**
 * Format the SDK path used in declarations and call diagnostics.
 * @param module - Dotted module name under `tools`.
 * @param name - Optional member key.
 * @returns A JavaScript access path with non-identifier keys quoted.
 */
export function accessPath(module: string, name = ''): string {
  return ['tools', ...module.split('.').filter(Boolean), ...name.length > 0 ? [name] : []]
    .map((part, index) => index === 0 || IDENTIFIER.test(part) ? `.${part}` : `[${JSON.stringify(part)}]`)
    .join('')
    .slice(1)
}

/** Collapse prose to one line; descriptions never break the line that carries them. */
function line(text: string | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

/** Indent a multi-line type so it sits under the signature that opens it. */
function typeText(schema: unknown): string {
  return jsonSchemaToTs(schema, 1).replaceAll('\n', '\n    ')
}

/** `tools.files.read(args: {…}): Promise<string>` — the declaration a member is known by. */
function signature(path: string, { definition, confined }: NavigationEntry): string {
  const { parameters } = projectBindingSchema(definition, confined)
  const descriptions = definition.sdk?.parameters
  let input = parameters
  if (descriptions && isPlainJsonRecord(parameters.properties)) {
    const properties = { ...parameters.properties }
    for (const [key, description] of Object.entries(descriptions)) {
      const field = properties[key]
      if (isPlainJsonRecord(field)) properties[key] = { ...field, description }
    }
    input = { ...parameters, properties }
  }
  return `${path}(args: ${typeText(input)}): Promise<${typeText(definition.output.schema)}>`
}

/** Sort and deduplicate entries so the projection is independent of registration order. */
function catalog(entries: readonly NavigationEntry[]): CatalogModule[] {
  const paths = new Map(entries.map(({ module, definition }) =>
    [definition.name, accessPath(module, definition.sdk?.name ?? definition.name)] as const))
  const reachable = new Set(paths.values())
  if (reachable.size !== entries.length) throw new Error('SDK member name collision')
  // A relation names its target by tool name or by `module.member` access path.
  const byPath = new Map([...paths.values()].map(path => [path.replace(/^tools\./, ''), path] as const))
  const modules = new Map<string, { overviews: string[]; origin: string; external: boolean; members: CatalogMember[] }>()
  const sorted = [...entries].sort((a, b) => a.module.localeCompare(b.module) || a.definition.name.localeCompare(b.definition.name))
  for (const entry of sorted) {
    const { definition, module } = entry
    const provider = definition.providerId ?? 'builtin'
    let group = modules.get(module)
    if (group === undefined) {
      const parts = module.split('.')
      for (let depth = 1; depth <= parts.length; depth++) {
        const prefix = accessPath(parts.slice(0, depth).join('.'))
        if (reachable.has(prefix)) throw new Error(`SDK module collision at ${prefix}`)
      }
      group = { overviews: [], origin: provider, external: provider.startsWith('mcp:'), members: [] }
      modules.set(module, group)
    }
    group.overviews.push(line(definition.sdk?.overview))
    if (provider.startsWith('mcp:')) {
      group.external = true
      group.origin = provider
    }
    const path = paths.get(definition.name) as string
    group.members.push({
      binding: definition.name,
      name: definition.sdk?.name ?? definition.name,
      path,
      description: line(definition.sdk?.guide ?? definition.description),
      signature: signature(path, entry),
      // A relation the session cannot reach — unregistered, disabled, or
      // misspelled — is dropped; the member stays usable on its own.
      relations: (definition.sdk?.relations ?? [])
        .map(relation => ({ to: paths.get(relation.to) ?? byPath.get(relation.to) ?? '', when: line(relation.when) }))
        .filter(relation => reachable.has(relation.to)),
    })
  }
  return [...modules].sort(([a], [b]) => a.localeCompare(b)).map(([module, group]) => ({
    segments: module.split('.').filter(Boolean),
    path: accessPath(module),
    overview: [...new Set(group.overviews.filter(Boolean))].join(' '),
    origin: group.origin,
    external: group.external,
    members: group.members,
  }))
}

const USAGE = `## Tools through \`tools\`

Call a tool as \`await tools.<module>.<member>(args)\` (quoted access for exotic names). Knowing the path is enough to call. \`inspect(tools)\` lists the modules this session may use; \`inspect(tools.<module>)\` lists one module's members; \`inspect(tools.<module>.<member>)\` shows one declaration and what it relates to. \`inspect\` reads descriptions only — it never runs a tool. Every call resolves to its declared value and rejects with \`ToolCallError\` on failure. Show selected values and images with \`inspect(...values)\`; other intermediate results stay out of the conversation.`

/** One resident declaration line, shared by the prompt and the context listing. */
function declaration(member: CatalogMember): string {
  const related = member.relations.length === 0
    ? ''
    : ` Related: ${member.relations.map(relation => `${relation.to}${relation.when.length > 0 ? ` (${relation.when})` : ''}`).join('; ')}.`
  return `- \`${member.signature}\`${member.description.length > 0 ? ` — ${member.description}` : ''}${related}`
}

/** Whether a member is declared up front in this projection. */
const residentNames = (entries: readonly NavigationEntry[]): Set<string> => new Set(
  entries.filter(entry => entry.resident).map(entry => entry.definition.name),
)

/** The guest-side `describe`, as source: the host never interprets tool descriptions, only the guest prints them. */
const DESCRIBE = `function describe(node) {
  if (node.kind === 'value') return node.value;
  if (node.kind === 'root') return node.catalog.map(module => module.path + (module.overview ? ' — ' + module.overview : '')).join('\\n');
  const module = node.module;
  if (node.kind === 'module') return module.path + (module.overview ? ' — ' + module.overview : '') + '\\n' + module.members.map(member => '  ' + member.signature + (member.description ? ' — ' + member.description : '')).join('\\n');
  const member = node.member;
  return member.signature + '\\n' + member.description + (member.relations.length ? '\\nRelated: ' + member.relations.map(relation => relation.to + (relation.when ? ' — ' + relation.when : '')).join('; ') : '');
}`

/**
 * Project enabled tools into the `tools` SDK. On-demand members appear only in
 * the guest catalog; resident ones are also declared — in-process tools in
 * {@link NavigationProjection.system}, external ones in
 * {@link NavigationProjection.context}.
 * @param entries - the enabled tools with their module and residency.
 * @returns the bootstrap, the system text, and the context text.
 */
export function navigation(entries: readonly NavigationEntry[]): NavigationProjection {
  const modules = catalog(entries)
  const resident = residentNames(entries)
  const declared = (module: CatalogModule): string[] => module.members.filter(member => resident.has(member.binding)).map(declaration)
  const local = modules.filter(module => !module.external)
  const listing = (module: CatalogModule): string => `- ${module.path}${module.overview.length > 0 ? ` — ${module.overview}` : ''}`
  const directory = [
    '## Tool directory',
    'When a module matches the task, inspect it for available functions and their input and output types.',
    ...local.map(listing),
  ].join('\n')
  const system = [USAGE, ...local.flatMap(declared), ...local.length > 0 ? [directory] : []].join('\n\n')
  const providers = modules.filter(module => module.external)
  const external = providers.flatMap(declared)
  const context = providers.length === 0 ? '' : [
    '### Tool modules available through `tools`',
    ...providers.map(module => `${listing(module)} (${module.origin})`),
    ...external.length > 0 ? ['External tools declared up front:', ...external] : [],
  ].join('\n')
  const setup = `(() => {
  const catalog = ${JSON.stringify(modules)};
  const print = globalThis.inspect;
  const set = (object, key, value) => Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
  // The runtime installs the bindings as a flat name-keyed \`tools\`; the module tree replaces it.
  const bindings = globalThis.tools;
  const tools = {};
  set(tools, '__sdk', { kind: 'root', catalog });
  for (const module of catalog) {
    let node = tools;
    for (const part of module.segments) { if (!Object.hasOwn(node, part)) set(node, part, {}); node = node[part]; }
    set(node, '__sdk', { kind: 'module', module });
    for (const member of module.members) {
      const fn = bindings?.[member.binding];
      if (typeof fn !== 'function') continue;
      Object.defineProperty(fn, '__sdk', { value: { kind: 'member', module, member }, configurable: true });
      set(node, member.name, fn);
    }
  }
  globalThis.tools = tools;
  ${DESCRIBE}
  globalThis.inspect = (...values) => { for (const value of values) print(describe(value?.__sdk ?? { kind: 'value', value })); };
})();`
  return { setup, system, context }
}
