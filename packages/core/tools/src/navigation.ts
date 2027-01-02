/**
 * SDK navigation: the projection of a session's enabled tools into the `tools`
 * module tree a program inspects and calls. One pure function feeds the guest
 * bootstrap that installs `tools` and widens `inspect`, the stable resident
 * declarations, and the runtime-context module listing from one sorted
 * catalog, so what the model reads and what it may call cannot diverge.
 * @module @deepseek-ai/dsh-tools/src/navigation
 */

import { createHash } from 'node:crypto'
import { INSPECT_DESCRIPTION, INSPECT_SIGNATURES } from '@deepseek-ai/dsh-ptc-runtime'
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
  /** Change this for behavioral changes such as defaults absent from the schema. */
  readonly revision?: string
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
  readonly documents: ReadonlyMap<string, string>
  readonly external: ReadonlySet<string>
  /** Ambient types for the enabled SDK including demand members. Never a disclosure. */
  readonly declaration: string
  /** Trusted root initializer: installs `tools` and registers inspected identities. */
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
  readonly schema: { kind: 'json-schema'; input: Record<string, unknown>; output: unknown }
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

/** Preserve property names (including `description`) and literal data while omitting schema annotations. */
function canonical(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) {
    const items = value.map(item => canonical(item, key === 'enum' ? 'literal' : ''))
    return ['required', 'enum', 'type'].includes(key) ? items.map(item => JSON.stringify(item)).sort() : items
  }
  if (!isPlainJsonRecord(value)) return value
  const properties = key === 'properties' || key === '$defs'
  const literal = ['const', 'default', 'literal'].includes(key)
  return Object.keys(value).sort().filter(k => properties || literal || !['description', 'title', 'examples', '$comment'].includes(k))
    .map(k => [k, canonical(value[k], literal ? 'literal' : properties ? '' : k)])
}

/**
 * Identify a callable contract independently of registration generation and prose.
 * @param entry - Effective SDK binding, including any confinement projection.
 * @returns A stable identity for the operation and its callable contract across registrations.
 */
export function contractVersion(entry: NavigationEntry): string {
  const { definition: d, module, confined } = entry
  const contract = [d.providerId ?? 'builtin', d.operationId ?? d.name, d.name, module, d.sdk?.name ?? d.name,
    d.sdk?.revision, canonical(projectBindingSchema(d, confined).parameters), canonical(d.output.schema)]
  return createHash('sha256').update(JSON.stringify(contract)).digest('hex')
}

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

/** The caller's effective schema, with SDK field help applied to the same input the executor validates. */
function publicSchema({ definition, confined }: NavigationEntry): CatalogMember['schema'] {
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
  return { kind: 'json-schema', input, output: definition.output.schema }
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
    const schema = publicSchema(entry)
    group.members.push({
      binding: definition.name,
      name: definition.sdk?.name ?? definition.name,
      path,
      description: line(definition.sdk?.guide ?? definition.description),
      schema,
      signature: `${path}(args: ${typeText(schema.input)}): Promise<${typeText(schema.output)}>`,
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

const USAGE = `## Built-in function: inspect

${INSPECT_SIGNATURES.map(signature => `\`${signature}\``).join('\n')}

${INSPECT_DESCRIPTION}

Declarations show public interfaces. \`declaration.to_json()\` returns a fresh object with kind, path and description. Functions include schema (input and output JSON Schemas for tools, TypeScript signatures for inspect) and optional relations. Modules include members keyed by name, with direct function descriptions and child module summaries.

## Using the tools SDK

\`inspect(tools)\` lists modules. \`inspect(tools.<module>)\` displays its direct functions. \`inspect(tools.<module>.<member>)\` displays one complete declaration. Call a tool as \`await tools.<module>.<member>(args)\` (quoted access for exotic names).

Before the first call in this session, you must use \`inspect\` to display the function's complete signature unless already provided in full. Module names, descriptions and function names alone do not count. Storing a declaration or extracting fields does not count. Inspect one or more functions or their module, end the program and read the signatures in the next step before writing calls. Reuse previously read declarations even after compaction. Inspect again if unsure. If a declaration changes, read the updated declaration before retrying that call.

Show selected values and images with \`inspect(...values)\`. Other intermediate results stay inside the program. Each program starts fresh. Failed calls throw \`ToolCallError\`; completed operations are retained.`

const groups = [
  ['Development', 'files code shell terminal jobs artifacts'],
  ['Information and interaction', 'web skills plan compaction'],
  ['Task management', 'todo goals schedule hooks resources'],
  ['Sessions and delegation', 'sessions subagents subagents.profiles workflow'],
  ['Communication', 'network pubsub'],
  ['Runtime extensions', 'cordis cordis.inspect'],
] as const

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

/** Render the very same signatures as type members, including intermediate modules. */
function ambient(modules: CatalogModule[]): string {
  interface Node { children: Map<string, Node>; methods: string[] }
  const node = (): Node => ({ children: new Map(), methods: [] })
  const root = node()
  for (const module of modules) {
    let current = root
    for (const segment of module.segments) {
      const child = current.children.get(segment) ?? node()
      current.children.set(segment, child)
      current = child
    }
    for (const member of module.members) current.methods.push(`${JSON.stringify(member.name)}${member.signature.slice(member.path.length)};`)
  }
  const render = (part: Node): string => `SdkModule<{${part.methods.join('\n')}${[...part.children].map(([key, child]) => `readonly ${JSON.stringify(key)}: ${render(child)};`).join('\n')}}>`
  return `type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };\ndeclare const tools: ${render(root)};`
}

/** The guest-side `describe`, as source: the host never interprets tool descriptions, only the guest prints them. */
const DESCRIBE = `function describe(node) {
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
 * @param direct - Direct entry points in addition to run_code.
 * @returns the bootstrap, the system text, and the context text.
 */
export function navigation(entries: readonly NavigationEntry[], direct: readonly string[] = []): NavigationProjection {
  const modules = catalog(entries)
  const resident = residentNames(entries)
  const declared = (module: CatalogModule): string[] => module.members.filter(member => resident.has(member.binding)).map(declaration)
  const local = modules.filter(module => !module.external)
  const listing = (module: CatalogModule): string => `- ${module.path}${module.overview.length > 0 ? ` — ${module.overview}` : ''}`
  const index = (m: CatalogModule): string => `  Index: ${m.members.map(member => member.name).join(', ')}`
  const grouped = new Map<string, string[]>()
  for (const m of local) {
    const title = groups.find(([, names]) => names.split(' ').includes(m.segments.join('.')))?.[0] ?? 'Other tools'
    if (!grouped.has(title)) grouped.set(title, [])
    grouped.get(title)?.push(listing(m), index(m))
  }
  const directory = [
    '## Tool directory',
    'This index lists names for discovery only. Inspect functions for complete declarations.',
    ...[...groups.map(([title]) => title), 'Other tools'].flatMap((title) => {
      const rows = grouped.get(title)
      return rows === undefined ? [] : [`### ${title}`, ...rows]
    }),
  ].join('\n')
  const intro = ['# Tools', 'Call these top-level tools directly:',
    '- `run_code` — Run TypeScript to use the tools SDK, combine operations and process their results.',
    ...direct.map(name => name === 'context_compact'
      ? '- `context_compact` — Inspect compactable history or summarize older details to free context. Call it outside the program.'
      : `- \`${name}\` — See its top-level tool declaration.`)].join('\n')
  const upfront = local.flatMap(declared)
  const system = [intro, USAGE, ...local.length > 0 ? [directory] : [],
    ...upfront.length > 0 ? ['## Frequently used functions', ...upfront] : []].join('\n\n')
  const providers = modules.filter(module => module.external)
  const external = providers.flatMap(declared)
  const context = providers.length === 0 ? '' : [
    '### Tool modules available through `tools`',
    ...providers.flatMap(module => [`${listing(module)} (${module.origin})`, index(module)]),
    ...external.length > 0 ? ['External tools declared up front:', ...external] : [],
  ].join('\n')
  const setup = `(() => {
  const catalog = JSON.parse(${JSON.stringify(JSON.stringify(modules))});
  const set = (object, key, value) => Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
  // The runtime installs the bindings as a flat name-keyed \`tools\`; the module tree replaces it.
  const bindings = globalThis.tools;
  const tools = {};
  const tree = new Map([[tools, { path: 'tools', members: Object.create(null), keys: [] }]]);
  for (const module of catalog) {
    let node = tools;
    for (const part of module.segments) {
      if (!Object.hasOwn(node, part)) {
        const parent = tree.get(node);
        const path = parent.path + (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(part) ? '.' + part : '[' + JSON.stringify(part) + ']');
        const child = {};
        set(node, part, child);
        const summary = { kind: 'module', path, description: '' };
        parent.members[part] = summary;
        tree.set(child, { path, summary, members: Object.create(null), keys: [] });
      }
      node = node[part];
    }
    const group = tree.get(node);
    group.module = module;
    if (group.summary) group.summary.description = module.overview;
    for (const member of module.members) {
      const fn = bindings?.[member.binding];
      if (typeof fn !== 'function') continue;
      set(node, member.name, fn);
      const { path, description, schema, relations } = member;
      const data = { kind: 'function', path, description, schema, ...(relations.length ? { relations } : {}) };
      group.members[member.name] = data;
      group.keys.push(member.binding);
      register(fn, () => describe({ kind: 'member', member }), [member.binding], data);
    }
  }
  for (const [node, { path, module, members, keys }] of tree) {
    const description = module?.overview ?? '';
    const children = Object.values(members).filter(m => m.kind === 'module').map(m => m.path + (m.description ? ' — ' + m.description : '')).join('\\n');
    const render = () => [module && describe({ kind: 'module', module }), children].filter(Boolean).join('\\n');
    register(node, render, keys.length ? keys : undefined, { kind: 'module', path, description, members }, children);
  }
  globalThis.tools = tools;
  ${DESCRIBE}
})();`
  const documents = new Map(modules.flatMap(m => m.members.map(member => [member.binding, declaration(member)] as const)))
  return {
    setup, get declaration() { return ambient(modules) }, system, context, documents,
    external: new Set(providers.flatMap(m => m.members.map(member => member.binding))),
  }
}
