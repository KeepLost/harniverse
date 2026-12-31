/**
 * PTC codegen: the pure projection from registered tool schemas to the TypeScript SDK
 * text the model programs against (the `tools:sdk` prompt section). Sibling of
 * `json-schema.ts` — `schemas()` (native function calling) and this module (the generated
 * `declare const tools` API) are two projections of the same store.
 * @module @deepseek-ai/dsh-tools/src/ts-types
 */

import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { PtcProgramFormat } from '@deepseek-ai/dsh-ptc-runtime'
import { ESCALATION_TARGETS } from '@deepseek-ai/dsh-sandbox'
import { isPlainJsonRecord } from './json-schema.ts'
import type { JsonSchemaNode, JsonSchemaScalar } from './json-schema.ts'
/** Internal PTC projection: the model-facing schema plus the canonical output schema. */
export interface ToolSdkSchema extends ToolSchema {
  /** Validated canonical value returned by the tool binding. */
  output: JsonSchemaNode
}

/** Property names that are valid bare TS identifiers; anything else is quoted. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** Render an object key: bare when it is a valid identifier, quoted otherwise (every name stays reachable, no aliasing). */
function renderKey(name: string): string {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name)
}

/** One `indent`-deep line prefix (two spaces per level). */
function pad(indent: number): string {
  return '  '.repeat(indent)
}

/** A one-line JSDoc block for a schema `description`, or no lines when there is none. */
function docLines(description: unknown, indent: number): string[] {
  if (typeof description !== 'string' || description.length === 0) return []
  // Collapse prose to stable one-line docs and escape comment closers so a
  // schema description cannot terminate generated JSDoc.
  const collapsed = description.replace(/\s+/g, ' ').trim()
  return [`${pad(indent)}/** ${collapsed.replaceAll('*/', String.raw`*\/`)} */`]
}

/** Render one scalar already validated by the unified schema boundary. */
function renderScalar(value: JsonSchemaScalar): string {
  return JSON.stringify(value)
}

/** Render a validated scalar `const`/`enum`, falling back to the broad type. */
function renderConstrainedScalar(node: Record<string, unknown>, type: string): string {
  const broad = type === 'integer' ? 'number' : type
  if (Object.hasOwn(node, 'const')) return renderScalar(node.const as JsonSchemaScalar)
  if (Object.hasOwn(node, 'enum')) {
    return (node.enum as JsonSchemaScalar[]).map(renderScalar).join(' | ')
  }
  return broad
}

/** A composable type document that can be flattened without recursive string concatenation. */
interface TypeDocument {
  readonly parts: readonly (string | TypeDocument)[]
  readonly containsUnionOrIntersection: boolean
}

/** Build one document from captured parts while retaining the legacy array-parenthesization test. */
function typeDocumentFrom(parts: readonly (string | TypeDocument)[]): TypeDocument {
  return {
    parts,
    containsUnionOrIntersection: parts.some(part => typeof part === 'string'
      ? part.includes('|') || part.includes('&')
      : part.containsUnionOrIntersection),
  }
}

/** Build a small document without an intermediate array at each call site. */
function typeDocument(...parts: (string | TypeDocument)[]): TypeDocument {
  return typeDocumentFrom(parts)
}

/** Flatten a nested document with an explicit work stack. */
function flattenTypeDocument(document: TypeDocument): string {
  const chunks: string[] = []
  const tasks: (string | TypeDocument)[] = [document]
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    if (typeof task === 'string') {
      chunks.push(task)
      continue
    }
    for (let index = task.parts.length - 1; index >= 0; index--) {
      const part = task.parts[index]
      /* v8 ignore next -- the loop is bounded by the captured part count. */
      if (part !== undefined) tasks.push(part)
    }
  }
  return chunks.join('')
}

/** A node the display cannot render safely; it degrades to a located `unknown` and leaves its siblings intact. */
interface UnknownNode {
  readonly unknownAt: string
}

/** A `oneOf`, `anyOf`, or type-array union as the display normalizer flattened it, with the node's own annotation. */
interface UnionNode {
  readonly union: readonly DisplayNode[]
  readonly description?: string
}

/** What the rendering engine walks: enforced-subset nodes plus the two display-only shapes. */
type DisplayNode = JsonSchemaNode | UnknownNode | UnionNode

/** One explicit call frame for stack-safe schema-to-TypeScript rendering. */
interface SchemaRenderFrame {
  readonly node: DisplayNode
  readonly indent: number
  phase: 'start' | 'children'
  kind?: 'union' | 'array' | 'object'
  children: { node: DisplayNode; indent: number }[]
  childIndex: number
  childDocuments: TypeDocument[]
  entries: [string, JsonSchemaNode][]
}

/** Initialize one schema-render frame with empty aggregation state. */
function schemaRenderFrame(node: DisplayNode, indent: number): SchemaRenderFrame {
  return { node, indent, phase: 'start', children: [], childIndex: 0, childDocuments: [], entries: [] }
}

const isUnknown = (node: DisplayNode): node is UnknownNode => Object.hasOwn(node, 'unknownAt')
const isUnion = (node: DisplayNode): node is UnionNode => 'union' in node

/** Render a normalized display schema to a composable document. */
function renderSupportedSchema(schema: DisplayNode, indent: number): TypeDocument {
  const frames: SchemaRenderFrame[] = [schemaRenderFrame(schema, indent)]
  let rootDocument: TypeDocument | undefined
  const finish = (document: TypeDocument): void => {
    frames.pop()
    const parent = frames.at(-1)
    if (parent === undefined) rootDocument = document
    else parent.childDocuments.push(document)
  }

  while (frames.length > 0) {
    const frame = frames.at(-1)
    /* v8 ignore next -- the loop condition guarantees a current frame. */
    if (frame === undefined) break
    if (frame.phase === 'children') {
      if (frame.childIndex < frame.children.length) {
        const child = frame.children[frame.childIndex]
        /* v8 ignore next -- childIndex is bounded by children.length. */
        if (child === undefined) throw new Error('missing schema render child')
        frame.childIndex++
        frames.push(schemaRenderFrame(child.node, child.indent))
        continue
      }
      if (frame.kind === 'union') {
        const parts: (string | TypeDocument)[] = []
        for (let index = 0; index < frame.childDocuments.length; index++) {
          if (index > 0) parts.push(' | ')
          const child = frame.childDocuments[index]
          /* v8 ignore next -- child documents correspond one-to-one with children. */
          if (child !== undefined) parts.push(child)
        }
        finish(typeDocumentFrom(parts))
        continue
      }
      if (frame.kind === 'array') {
        const child = frame.childDocuments[0]
        /* v8 ignore next -- array frames always schedule exactly one child. */
        if (child === undefined) throw new Error('missing array item type')
        finish(child.containsUnionOrIntersection
          ? typeDocument('(', child, ')[]')
          : typeDocument(child, '[]'))
        continue
      }

      const objectNode = frame.node as JsonSchemaNode
      const required = new Set(objectNode.required)
      const parts: (string | TypeDocument)[] = ['{']
      for (let index = 0; index < frame.entries.length; index++) {
        const entry = frame.entries[index]
        const child = frame.childDocuments[index]
        /* v8 ignore next -- object entries and child documents have the same length. */
        if (entry === undefined || child === undefined) throw new Error('missing object property type')
        const [name, prop] = entry
        for (const line of docLines(prop.description, frame.indent + 1)) parts.push('\n', line)
        parts.push('\n', `${pad(frame.indent + 1)}${renderKey(name)}${required.has(name) ? '' : '?'}: `, child, ';')
      }
      parts.push('\n', `${pad(frame.indent)}}`)
      const declared = typeDocumentFrom(parts)
      finish(objectNode.additionalProperties === false
        ? declared
        : typeDocument(declared, ' & Record<string, JsonValue>'))
      continue
    }

    const display = frame.node
    if (isUnknown(display)) {
      finish(typeDocument(`unknown /* see original schema ${display.unknownAt} */`))
      continue
    }
    if (isUnion(display) || display.oneOf !== undefined) {
      frame.kind = 'union'
      frame.children = Array.from(isUnion(display) ? display.union : display.oneOf as JsonSchemaNode[],
        child => ({ node: child, indent: frame.indent }))
      frame.childIndex = 0
      frame.childDocuments = []
      frame.phase = 'children'
      continue
    }
    const node: JsonSchemaNode = display
    if (node.type === undefined) {
      // A literal without a declared type is its own evident type.
      if (Object.hasOwn(node, 'const')) {
        const value = node.const
        finish(typeDocument(isScalar(value) ? JSON.stringify(value) : 'unknown'))
        continue
      }
      if (node.enum !== undefined) {
        const values = node.enum.filter(isScalar).map(value => JSON.stringify(value))
        finish(typeDocument(values.length > 0 ? values.join(' | ') : 'unknown'))
        continue
      }
      finish(typeDocument('JsonValue'))
      continue
    }
    switch (node.type) {
      case 'string':
      case 'number':
      case 'integer':
      case 'boolean':
      case 'null':
        finish(typeDocument(renderConstrainedScalar(node as Record<string, unknown>, node.type)))
        break
      case 'array':
        if (node.items === undefined) {
          finish(typeDocument('JsonValue[]'))
        } else {
          frame.kind = 'array'
          frame.children = [{ node: node.items, indent: frame.indent }]
          frame.childIndex = 0
          frame.childDocuments = []
          frame.phase = 'children'
        }
        break
      case 'object': {
        const open = node.additionalProperties !== false
        const entries = Object.entries(node.properties ?? {})
        if (entries.length === 0) {
          finish(typeDocument(open ? 'Record<string, JsonValue>' : 'Record<string, never>'))
        } else {
          frame.kind = 'object'
          frame.entries = entries
          frame.children = entries.map(([, child]) => ({ node: child, indent: frame.indent + 1 }))
          frame.childIndex = 0
          frame.childDocuments = []
          frame.phase = 'children'
        }
        break
      }
      /* v8 ignore next -- assertSupportedJsonSchema narrowed this closed type union. */
      default:
        finish(typeDocument('unknown'))
    }
  }

  /* v8 ignore next -- every root frame produces one document. */
  return rootDocument ?? typeDocument('unknown')
}

/** Dialects whose object, array, scalar, enum/const, and union keywords read the same way as the enforced subset. */
const KNOWN_DIALECTS: ReadonlySet<string> = new Set([
  'http://json-schema.org/draft-07/schema#',
  'http://json-schema.org/schema#',
  'https://json-schema.org/draft/2019-09/schema',
  'https://json-schema.org/draft/2020-12/schema',
])

/** Keywords the display reads; a node carrying any other keyword is shown as a located unknown rather than guessed. */
const DISPLAY_KEYWORDS: ReadonlySet<string> = new Set([
  'type', 'oneOf', 'anyOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
  '$schema', '$id', '$comment', '$defs', '$anchor', '$vocabulary', 'readOnly', 'writeOnly', 'deprecated',
])

const SCALAR_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean', 'null'])

const record = (value: unknown): value is Record<string, unknown> => isPlainJsonRecord(value)
const isScalar = (value: unknown): value is JsonSchemaScalar => value === null || ['string', 'number', 'boolean'].includes(typeof value)
const unknown = (at: string): UnknownNode => ({ unknownAt: at })

/** Escape one JSON Pointer segment (`~` then `/`). */
function pointerSegment(key: string): string {
  return key.replaceAll('~', '~0').replaceAll('/', '~1')
}

/** Whether a scalar fits a declared scalar type. */
function scalarFits(type: string, value: JsonSchemaScalar): boolean {
  if (value === null) return type === 'null'
  if (typeof value === 'string') return type === 'string'
  if (typeof value === 'boolean') return type === 'boolean'
  return type === 'number' || (type === 'integer' && Number.isInteger(value))
}

function description(node: Record<string, unknown>): { description?: string } {
  return typeof node.description === 'string' ? { description: node.description } : {}
}

/** One explicit frame for stack-free schema normalization. */
interface NormalizeFrame {
  readonly node: Record<string, unknown>
  readonly at: string
  /** Set once the frame's child slots are known, including when there are none. */
  expanded: boolean
  shape: 'union' | 'array' | 'object'
  slots: { node: unknown; at: string; name?: string }[]
  index: number
  parts: DisplayNode[]
}

const has = (node: Record<string, unknown>, key: string): boolean => Object.hasOwn(node, key)

/** Assemble a frame's display from its normalized children. */
function assemble(frame: NormalizeFrame): DisplayNode {
  const { node, parts, slots } = frame
  /* v8 ignore next -- children are pushed one per consumed slot before a frame assembles */
  if (parts.length !== slots.length) throw new Error(`${frame.at} has an unfinished child`)
  if (frame.shape === 'union') return { union: parts, ...description(node) }
  if (frame.shape === 'array') {
    return { type: 'array', items: parts[0] as JsonSchemaNode, ...description(node) }
  }
  const properties: Record<string, DisplayNode> = {}
  slots.forEach((slot, index) => { properties[slot.name ?? ''] = parts[index] as DisplayNode })
  return {
    type: 'object',
    properties: properties as Record<string, JsonSchemaNode>,
    ...(Array.isArray(node.required) ? { required: node.required as string[] } : {}),
    ...(node.additionalProperties === true || node.additionalProperties === false
      ? { additionalProperties: node.additionalProperties }
      : {}),
    ...description(node),
  }
}

/** A node without `type` or a union: any JSON value, or scalar literals; a non-scalar literal is a located unknown. */
function literalNode(node: Record<string, unknown>, at: string): DisplayNode {
  if (!has(node, 'enum') && !has(node, 'const')) return description(node)
  const values = has(node, 'const') ? [node.const] : node.enum
  if (!Array.isArray(values) || values.length === 0 || !values.every(isScalar)) throw new Error(`${at} declares a non-scalar literal without a type`)
  return { ...(has(node, 'const') ? { const: node.const as JsonSchemaScalar } : { enum: values as JsonSchemaScalar[] }), ...description(node) } as JsonSchemaNode
}

/** A scalar node: its type with type-correct `enum`/`const`; a literal that contradicts the type is malformed. */
function scalarNode(node: Record<string, unknown>, type: string, at: string): DisplayNode {
  const enumValues = node.enum
  const malformed = (values: unknown): boolean => !Array.isArray(values) || values.length === 0
    || !values.every(value => isScalar(value) && scalarFits(type, value))
  if (enumValues !== undefined && malformed(enumValues)
    || (node.const !== undefined && (!(isScalar(node.const) && scalarFits(type, node.const))
      || (Array.isArray(enumValues) && !enumValues.includes(node.const))))) {
    throw new Error(`${at} declares a literal that does not fit type ${type}`)
  }
  return {
    type,
    ...(enumValues !== undefined ? { enum: enumValues as JsonSchemaScalar[] } : {}),
    ...(node.const !== undefined ? { const: node.const } : {}),
    ...description(node),
  } as JsonSchemaNode
}

/**
 * Normalize a raw schema for display without using the JavaScript call
 * stack. Well-formed constructs outside the enforced subset — references,
 * `allOf`, foreign keywords, type arrays with literals, unions beside
 * `type` — become located unknowns that leave their siblings intact;
 * malformed structure (non-objects, misplaced containers, cycles) throws so
 * the whole schema degrades to `unknown`.
 */
function displayNormalize(root: unknown): DisplayNode {
  if (!record(root)) throw new Error('schema must be an object')
  if (root.$schema !== undefined && typeof root.$schema !== 'string') throw new Error('$schema must be a string')
  const path = new Set<object>()
  let rootDisplay: DisplayNode | undefined
  const frames: NormalizeFrame[] = [{ node: root, at: '#', expanded: false, shape: 'union', slots: [], index: 0, parts: [] }]
  const deliver = (frame: NormalizeFrame, display: DisplayNode): void => {
    frames.pop()
    path.delete(frame.node)
    const parent = frames.at(-1)
    if (parent === undefined) rootDisplay = display
    else parent.parts.push(display)
  }
  const expand = (frame: NormalizeFrame, shape: NormalizeFrame['shape'], slots: NormalizeFrame['slots']): void => {
    frame.expanded = true
    frame.shape = shape
    frame.slots = slots
  }
  for (;;) {
    const frame = frames.at(-1)
    /* v8 ignore next -- the loop ends when the root frame is delivered */
    if (frame === undefined) break
    const { node, at } = frame
    if (frame.expanded) {
      const slot = frame.slots[frame.index]
      if (slot !== undefined) {
        frame.index++
        if (!record(slot.node)) throw new Error(`${slot.at} must be a schema object`)
        frames.push({ node: slot.node, at: slot.at, expanded: false, shape: 'union', slots: [], index: 0, parts: [] })
        continue
      }
      deliver(frame, assemble(frame))
      continue
    }
    if (path.has(node)) throw new Error(`${at} is circular`)
    path.add(node)
    const type = node.type
    const literal = has(node, 'enum') || has(node, 'const')
    const unionKey = has(node, 'oneOf') ? 'oneOf' : has(node, 'anyOf') ? 'anyOf' : undefined
    if (Object.keys(node).some(key => !DISPLAY_KEYWORDS.has(key)) || has(node, '$ref') || has(node, 'allOf')
      || (has(node, 'oneOf') && has(node, 'anyOf'))) {
      deliver(frame, unknown(at))
      continue
    }
    if (unionKey !== undefined) {
      const branches = node[unionKey]
      if (!Array.isArray(branches) || branches.length < 2) throw new Error(`${at}.${unionKey} must be an array of at least two schemas`)
      if (type !== undefined || literal) {
        deliver(frame, unknown(at))
        continue
      }
      expand(frame, 'union', (branches as unknown[]).map((branch, index) => ({ node: branch, at: `${at}/${unionKey}/${index}` })))
      continue
    }
    if (Array.isArray(type)) {
      deliver(frame, literal || type.length === 0 || !type.every(entry => typeof entry === 'string' && SCALAR_TYPES.has(entry))
        ? unknown(at)
        : {
          union: (type as unknown[]).map(entry => ({ type: entry as NonNullable<JsonSchemaNode['type']> })),
          ...description(node),
        })
      continue
    }
    if (type === undefined) {
      deliver(frame, literalNode(node, at))
      continue
    }
    if (typeof type !== 'string') throw new Error(`${at}.type must be a string`)
    if (SCALAR_TYPES.has(type)) {
      deliver(frame, scalarNode(node, type, at))
      continue
    }
    if (literal) {
      deliver(frame, unknown(at))
      continue
    }
    if (type === 'array') {
      if (node.items === undefined) {
        deliver(frame, { type, ...description(node) })
        continue
      }
      if (!record(node.items)) throw new Error(`${at}.items must be a schema object`)
      expand(frame, 'array', [{ node: node.items, at: `${at}/items` }])
      continue
    }
    if (type !== 'object') throw new Error(`${at}.type is not a known type`)
    if (node.properties !== undefined && !record(node.properties)) throw new Error(`${at}.properties must be an object of schemas`)
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') throw new Error(`${at}.additionalProperties must be a boolean`)
    const properties = node.properties ?? {}
    const required = node.required
    if (required !== undefined && (!Array.isArray(required)
      || !required.every(name => typeof name === 'string' && Object.hasOwn(properties, name)))) {
      throw new Error(`${at}.required must name declared properties`)
    }
    expand(frame, 'object', Object.entries(properties).map(([name, child]) => ({ node: child, at: `${at}/properties/${pointerSegment(name)}`, name })))
  }
  /* v8 ignore next -- the root frame always delivers before the loop ends */
  return rootDisplay ?? {}
}

/**
 * Map one JSON-Schema node to a TypeScript type literal. Enforced-subset
 * constructs render exactly; constructs outside it that still read
 * unambiguously (type arrays, `anyOf`, the standard annotations, and the
 * `$schema`/`$id`/`$comment`/`$defs` declarations) render as their evident
 * meaning; anything else degrades to a located `unknown` naming the original
 * schema position and leaving sibling properties intact. Malformed structure
 * and a root in an unknown dialect return `unknown` without throwing.
 * @param schema - the JSON-Schema node (any shape; hostile inputs degrade).
 * @param indent - the indentation level for nested object members.
 * @returns the TS type text (multi-line for objects with properties).
 */
export function jsonSchemaToTs(schema: unknown, indent = 0): string {
  try {
    if (!record(schema)) return 'unknown'
    const dialect = schema.$schema
    if (typeof dialect === 'string' && !KNOWN_DIALECTS.has(dialect)) return 'unknown /* see original schema # */'
    return flattenTypeDocument(renderSupportedSchema(displayNormalize(schema), indent))
  } catch {
    return 'unknown'
  }
}

function renderSdkInstructions(programFormat: PtcProgramFormat): string {
  if (programFormat === 'function-body') return `## Writing code for run_code

\`run_code\` takes two required arguments: \`code\` — the body of an async TypeScript function (erasable syntax only — no \`enum\` or namespaces; type annotations are advisory, the code runs type-stripped) — and \`description\`, a short summary of what the program does. Inside the program:

- Call tools as \`await tools.name(args)\` — quoted access for exotic names: \`tools["my-tool"](args)\`. Every call resolves to its declared value, which may be an Image. Tool arguments must be lossless JSON.
- A FAILED tool call rejects with \`ToolCallError\`, whose \`toolName\` identifies the failed tool and whose \`message\` is human-readable — \`try/catch\` it to handle and continue.
- Independent read-only calls MAY overlap under \`Promise.all\` (safe calls run concurrently; mutating calls run alone, in submission order). Sequence dependent work with \`await\`.
- Show selected values and images with \`inspect(...values)\`; every other intermediate result stays out of the conversation, so extract just what you need.

The available tools:`
  return `## Writing code for run_code

\`run_code\` takes two required arguments: \`code\`, the program to execute, and \`description\`, a short summary of what the program does.

Inside the program:

- Call tools as \`await tools.name(args)\` — quoted access for exotic names: \`tools["my-tool"](args)\`. Every call resolves to its declared value, which may be an Image. Tool arguments must be lossless JSON.
- A FAILED tool call rejects with \`ToolCallError\`, whose \`toolName\` identifies the failed tool and whose \`message\` is human-readable — \`try/catch\` it to handle and continue.
- Independent read-only calls MAY overlap under \`Promise.all\` (safe calls run concurrently; mutating calls run alone, in submission order). Sequence dependent work with \`await\`.
- Show selected values and images with \`inspect(...values)\`; every other intermediate result stays out of the conversation, so extract just what you need.

The available tools:`
}

/**
 * Render the full `tools:sdk` prompt section: the fixed usage instructions
 * plus one `declare const tools` interface covering every given tool.
 * Deterministic — tools are emitted in lexicographic name order, so an
 * unchanged tool set produces byte-identical text across assemblies. The sort
 * is not a total order on byte-equal names, so two schemas sharing a name
 * would render in argument order; the caller's visible-capability map is keyed
 * by name, so the input never carries a duplicate.
 * @param schemas - the tool schemas to declare (the caller excludes
 *   `run_code` itself).
 * @param programFormat - the evaluation syntax the instructions describe.
 * @returns the complete section text.
 */
export function renderToolsSdk(schemas: ToolSdkSchema[], programFormat: PtcProgramFormat = 'function-body'): string {
  const sorted = [...schemas].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const argsMembers: string[] = []
  const outputMembers: string[] = []
  for (const schema of sorted) {
    argsMembers.push(...docLines(schema.description, 1))
    argsMembers.push(`${pad(1)}${renderKey(schema.name)}: ${jsonSchemaToTs(schema.parameters, 1)};`)
    // FIXME: Derive program return types from tool-declared adaptations, together with the binding adapter.
    const output = schema.name === 'read_image' ? 'Image' : jsonSchemaToTs(schema.output, 1)
    outputMembers.push(`${pad(1)}${renderKey(schema.name)}: ${output};`)
  }
  const argsMap = `interface ToolArgsMap {${argsMembers.length > 0 ? `\n${argsMembers.join('\n')}\n` : ''}}`
  const outputMap = `interface ToolOutputMap {${outputMembers.length > 0 ? `\n${outputMembers.join('\n')}\n` : ''}}`
  const declaration = [
    'declare class Image { private constructor(); readonly attachmentId: string; readonly path: string; readonly width: number; readonly height: number; }',
    'declare function inspect(...values: unknown[]): void;',
    argsMap,
    outputMap,
    'type ToolName = keyof ToolOutputMap',
    ['declare class ToolCallError extends Error {', '  readonly name: "ToolCallError";', '  readonly toolName: ToolName;', '}'].join('\n'),
    ['declare const tools: {', '  [K in ToolName]: (args: ToolArgsMap[K]) => Promise<ToolOutputMap[K]>;', '}'].join('\n'),
  ].join('\n\n')
  const jsonValue = 'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }'
  return `${renderSdkInstructions(programFormat)}\n\n\`\`\`ts\n${jsonValue}\n\n${declaration}\n\`\`\``
}

/**
 * Whether one property is the per-call escalation `sandbox_permissions`: a
 * string whose enum is a non-empty subset of the closed escalation-target
 * vocabulary. Each confining tool family writes its own field texts, so the
 * pair is recognized by this constraint rather than by its descriptions.
 * @param field - a projected parameter property.
 * @returns whether the property is an escalation request.
 */
function isEscalationPermissions(field: unknown): boolean {
  if (!isPlainJsonRecord(field) || field.type !== 'string' || !Array.isArray(field.enum)) return false
  return field.enum.length > 0 && field.enum.every(target => (ESCALATION_TARGETS as readonly unknown[]).includes(target))
}

/**
 * Strip the per-call sandbox escalation pair (`sandbox_permissions` plus its
 * `justification`) from an inner tool's object parameter schema, leaving every
 * other property untouched. Under a confining `run_code` runtime a nested
 * call inherits the program's approved mode instead of asking again, so the
 * SDK does not offer the pair. A schema without both fields — a lone reason,
 * a permissions field outside the target vocabulary, or a non-object root —
 * is returned as it is.
 * @param parameters - Projected tool parameter schema.
 * @returns The schema without the pair, or the input when nothing matches.
 */
export function omitSandboxParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const { type, properties } = parameters
  if (type !== 'object' || !isPlainJsonRecord(properties)) return parameters
  if (!isEscalationPermissions(properties.sandbox_permissions)) return parameters
  if (!isPlainJsonRecord(properties.justification) || properties.justification.type !== 'string') return parameters
  const rest = Object.fromEntries(Object.entries(properties).filter(([name]) => name !== 'sandbox_permissions' && name !== 'justification'))
  const next: Record<string, unknown> = { ...parameters, properties: rest }
  if (Array.isArray(parameters.required)) {
    const required = (parameters.required as unknown[]).filter(name => name !== 'sandbox_permissions' && name !== 'justification')
    if (required.length > 0) next.required = required
    else delete next.required
  }
  return next
}

/**
 * Project one already-projected tool schema for the PTC SDK and bindings,
 * omitting the per-call escalation pair when the runtime confines.
 * @param schema - The tool's model-facing projection.
 * @param confine - Whether the active PTC runtime confines execution.
 * @returns The schema without the pair when confined, else the input.
 */
export function projectBindingSchema(schema: ToolSchema, confine: boolean): ToolSchema {
  return confine ? { ...schema, parameters: omitSandboxParameters(schema.parameters) } : schema
}
