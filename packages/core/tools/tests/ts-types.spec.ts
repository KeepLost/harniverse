import { describe, expect, it } from 'vitest'
import { jsonSchemaToTs, omitSandboxParameters, projectBindingSchema, renderToolsSdk } from '@deepseek-ai/dsh-tools/src/ts-types.ts'
import type { ToolSdkSchema } from '@deepseek-ai/dsh-tools/src/ts-types.ts'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { parameterSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'

describe('jsonSchemaToTs', () => {
  it('maps every unified schema construct', () => {
    const cases: [unknown, string][] = [
      [{ type: 'string' }, 'string'],
      [{ type: 'number' }, 'number'],
      [{ type: 'integer' }, 'number'],
      [{ type: 'boolean' }, 'boolean'],
      [{ type: 'null' }, 'null'],
      [{ type: 'string', enum: ['a', 'b'] }, '"a" | "b"'],
      [{ type: 'number', enum: [1, 2] }, '1 | 2'],
      [{ type: 'integer', const: 2 }, '2'],
      [{ type: 'boolean', const: true }, 'true'],
      [{ type: 'null', const: null }, 'null'],
      [{ type: 'string', enum: ['a', 'b'], const: 'a' }, '"a"'],
      [{ oneOf: [{ type: 'string' }, { type: 'null' }] }, 'string | null'],
      [{ type: 'array', items: { type: 'number' } }, 'number[]'],
      [{ type: 'array', items: { type: 'string', enum: ['x', 'y'] } }, '("x" | "y")[]'],
      [{ type: 'array' }, 'JsonValue[]'],
      [{ type: 'object' }, 'Record<string, JsonValue>'],
      [{ type: 'object', additionalProperties: false }, 'Record<string, never>'],
      [{ type: 'object', properties: {} }, 'Record<string, JsonValue>'],
      [{ type: 'object', properties: {}, additionalProperties: false }, 'Record<string, never>'],
      [{
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'integer' }, label: { type: 'string' } },
        required: ['id'],
      }, ['{', '  id: number;', '  label?: string;', '}'].join('\n')],
      [{}, 'JsonValue'],
    ]
    for (const [schema, expected] of cases) {
      expect(jsonSchemaToTs(schema), JSON.stringify(schema)).toBe(expected)
    }
  })

  it('renders objects with required/optional keys, nested shapes, and per-property docs', () => {
    const schema = parameterSchemaSpecToJsonSchema({
      path: { type: 'string', required: true, description: 'Absolute file path' },
      limit: { type: 'number' },
      opts: {
        type: 'object',
        additionalProperties: true,
        properties: { deep: { type: 'boolean', required: true } },
      },
    })
    expect(jsonSchemaToTs(schema)).toBe([
      '{',
      '  /** Absolute file path */',
      '  path: string;',
      '  limit?: number;',
      '  opts?: {',
      '    deep: boolean;',
      '  } & Record<string, JsonValue>;',
      '} & Record<string, JsonValue>',
    ].join('\n'))
  })

  it('is total: unsupported or hostile constructs degrade to unknown, never throw', () => {
    const cases: unknown[] = [
      undefined,
      null,
      42,
      'string-schema',
      { oneOf: [{ type: 'string' }] },
      { $ref: '#/defs/x' },
      { type: 'object', properties: 7 },
      { type: 'object', properties: { bad: { $ref: 'x' } } },
      { type: 'string', enum: [1, 2] },
      { type: 'string', enum: [] },
    ]
    for (const schema of cases) {
      expect(() => jsonSchemaToTs(schema), JSON.stringify(schema)).not.toThrow()
    }
    expect(jsonSchemaToTs({ oneOf: [] })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'object', properties: 7 })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'object', properties: { bad: { $ref: 'x' } }, required: ['bad'] }))
      .toContain('bad: unknown /* see original schema #/properties/bad */;')
    expect(jsonSchemaToTs({ type: 'string', enum: [1, 2] })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'string', enum: [] })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'object', properties: { a: { type: 'string' } }, required: [7] })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'object', properties: { weird: 42 } })).toBe('unknown')
  })

  it.each(['http://json-schema.org/draft-07/schema#', 'https://json-schema.org/draft/2019-09/schema', 'https://json-schema.org/draft/2020-12/schema'])('preserves branches and field names under %s', ($schema) => {
    const schema = {
      $schema, $id: 'urn:tool', $comment: 'example', $defs: { opaque: {} }, type: 'object',
      required: ['kind', '$schema', 'items'], additionalProperties: false,
      properties: {
        kind: { enum: ['receipt', 'dispatch'] },
        $schema: { type: 'string', readOnly: true },
        items: { type: 'array', items: { anyOf: [
          { type: 'object', properties: { tag: { const: 'a' } }, required: ['tag'], additionalProperties: false },
          { type: ['number', 'null'] },
        ] } },
        'a*/b': { $ref: 'https://invalid.example/schema' },
        extra: { oneOf: [{ type: 'string' }, { allOf: [{}] }] },
      },
    }
    const original = structuredClone(schema)
    expect(jsonSchemaToTs(schema)).toEqual([
      '{', '  kind: "receipt" | "dispatch";', '  $schema: string;',
      '  items: ({', '    tag: "a";', '  } | number | null)[];',
      '  "a*/b"?: unknown /* see original schema #/properties/a*~1b */;',
      '  extra?: string | unknown /* see original schema #/properties/extra/oneOf/1 */;', '}',
    ].join('\n'))
    expect(schema).toEqual(original)
  })

  it('marks unknown dialects and unsafe combinations locally without guessing types', () => {
    expect(jsonSchemaToTs({ $schema: 'https://example.org/custom', type: 'object' })).toBe('unknown /* see original schema # */')
    expect(jsonSchemaToTs({ type: 'array', items: { $ref: '#/$defs/opaque' } })).toBe('unknown /* see original schema #/items */[]')
    expect(jsonSchemaToTs({ type: 'string', anyOf: [{ type: 'number' }, { type: 'string' }] })).toBe('unknown /* see original schema # */')
    expect(jsonSchemaToTs({ type: 'object', properties: { x: { type: 'number', minimum: 0 } } })).toContain('x?: unknown /* see original schema #/properties/x */;')
    expect(jsonSchemaToTs({ enum: [true, 5, null] })).toBe('true | 5 | null')
    expect(jsonSchemaToTs({ const: {} })).toBe('unknown')
    const cycle: Record<string, unknown> = { type: 'array' }
    cycle.items = cycle
    expect(jsonSchemaToTs(cycle)).toBe('unknown')
  })

  it('escapes a comment-closer inside a description so the generated JSDoc cannot end early', () => {
    const rendered = jsonSchemaToTs({
      type: 'object',
      properties: { glob: { type: 'string', description: 'a pattern like packages/*/tool-*/ over here' } },
    })
    expect(rendered).not.toContain('tool-*/ over')
    expect(rendered).toContain(String.raw`tool-*\/ over`)
  })

  it('renders deeply nested unions without using the JavaScript call stack', () => {
    const depth = 5_000
    let schema: unknown = { type: 'string' }
    for (let index = 0; index < depth; index++) schema = { oneOf: [schema, { type: 'null' }] }

    const rendered = jsonSchemaToTs(schema)

    expect(rendered.startsWith('string | null')).toBe(true)
    expect(rendered.length).toBe('string'.length + depth * ' | null'.length)
  })
})

describe('renderToolsSdk', () => {
  const bash: ToolSdkSchema = {
    name: 'bash',
    description: 'Run a shell command.',
    parameters: parameterSchemaSpecToJsonSchema({ command: { type: 'string', required: true } }) as unknown as Record<string, unknown>,
    output: {
      type: 'object',
      additionalProperties: false,
      properties: { exitCode: { type: 'integer' } },
      required: ['exitCode'],
    },
  }
  const exotic: ToolSdkSchema = {
    name: 'my-mcp.tool',
    description: 'Exotic name.',
    parameters: parameterSchemaSpecToJsonSchema({}) as unknown as Record<string, unknown>,
    output: { type: 'array', items: { type: 'string' } },
  }

  it('declares read_image output as the runtime Image type', () => {
    const readImage: ToolSdkSchema = {
      name: 'read_image',
      description: 'Read an image.',
      parameters: parameterSchemaSpecToJsonSchema({ file_path: { type: 'string', required: true } }) as unknown as Record<string, unknown>,
      output: { type: 'object', additionalProperties: true },
    }
    const text = renderToolsSdk([readImage])
    expect(text).toContain('read_image: Image;')
    expect(text).toContain('declare class Image { private constructor(); readonly attachmentId: string; readonly path: string; readonly width: number; readonly height: number; }')
    expect(text).toContain('declare function inspect(...values: unknown[]): void;')
  })

  it('declares every tool in lexicographic order with quoted keys for exotic names', () => {
    const text = renderToolsSdk([exotic, bash])
    expect(text).toContain('interface ToolArgsMap {')
    expect(text).toContain('interface ToolOutputMap {')
    expect(text).toContain('type ToolName = keyof ToolOutputMap')
    expect(text).toContain('declare class ToolCallError extends Error')
    expect(text).toContain('readonly toolName: ToolName;')
    expect(text).toContain('declare const tools: {')
    expect(text).toContain('type JsonValue = null | boolean | number | string')
    expect(text.indexOf('bash: {')).toBeGreaterThan(0)
    expect(text).toContain('"my-mcp.tool":')
    expect(text.indexOf('bash:')).toBeLessThan(text.indexOf('"my-mcp.tool":'))
    expect(text).toContain('exitCode: number;')
    expect(text).toContain('"my-mcp.tool": string[];')
    expect(text).toContain('[K in ToolName]: (args: ToolArgsMap[K]) => Promise<ToolOutputMap[K]>;')
    expect(text).toContain('/** Run a shell command. */')
    // The fixed instruction lines the model relies on.
    expect(text).toContain('erasable syntax only')
    expect(text).toContain('rejects with `ToolCallError`')
    expect(text).toContain('MAY overlap under `Promise.all`')
    expect(text).toContain('lossless JSON')
  })

  it('names both required call arguments, not just the program', () => {
    // The schema requires `code` AND `description`; instructions that mention
    // only the program let a model emit `{code}` alone and fail INVALID_ARGS.
    const text = renderToolsSdk([bash])
    expect(text).toContain('`code`')
    expect(text).toContain('`description`')
    expect(text).toContain('two required arguments')
  })

  it('is deterministic: same tool set, byte-identical text regardless of input order', () => {
    expect(renderToolsSdk([bash, exotic])).toBe(renderToolsSdk([exotic, bash]))
    // Equal names sort stably (the comparator's equal arm).
    expect(renderToolsSdk([bash, bash])).toBe(renderToolsSdk([bash, bash]))
  })

  it('renders an empty declaration for an empty tool set', () => {
    const text = renderToolsSdk([])
    expect(text).toContain('interface ToolArgsMap {}')
    expect(text).toContain('interface ToolOutputMap {}')
  })
})

describe('omitSandboxParameters', () => {
  const permissions = { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'Omit for ordinary calls.' }
  const justification = { type: 'string', description: 'Omit unless sandbox_permissions is present.' }
  const pair = {
    type: 'object',
    properties: { command: { type: 'string' }, sandbox_permissions: permissions, justification },
    required: ['command'],
  }
  const stripped = { type: 'object', properties: { command: { type: 'string' } } }

  it('strips the escalation pair from an object schema, keeping every other property and the remaining required list', () => {
    expect(omitSandboxParameters(pair)).toEqual({ ...stripped, required: ['command'] })
    expect(omitSandboxParameters({ ...pair, required: ['command', 'sandbox_permissions', 'justification'] })).toEqual({ ...stripped, required: ['command'] })
    // Nothing stays required once the pair carried the whole list, and a schema without a required list gains none.
    expect(omitSandboxParameters({ ...pair, required: ['justification'] })).toEqual(stripped)
    expect(omitSandboxParameters({ type: 'object', properties: pair.properties })).toEqual(stripped)
    // An unrelated field survives beside the pair, and the input is not mutated.
    const withExtra = { ...pair, properties: { ...pair.properties, workdir: { type: 'string' } } }
    expect(omitSandboxParameters(withExtra)).toEqual({ ...stripped, properties: { ...stripped.properties, workdir: { type: 'string' } }, required: ['command'] })
    expect(withExtra.properties).toHaveProperty('sandbox_permissions')
  })

  it('returns the input untouched without the pair, or for a schema that is not an object with properties', () => {
    const untouched: Record<string, unknown>[] = [
      // A reason alone, a permissions field without the closed target enum, or an enum outside the vocabulary.
      { type: 'object', properties: { justification } },
      { type: 'object', properties: { sandbox_permissions: { type: 'string' }, justification } },
      { type: 'object', properties: { sandbox_permissions: { type: 'string', enum: [] }, justification } },
      { type: 'object', properties: { sandbox_permissions: { type: 'string', enum: ['read-only'] }, justification } },
      { type: 'object', properties: { sandbox_permissions: permissions, justification: { type: 'number' } } },
      {},
      { type: 'string' },
      { type: 'object' },
      { type: 'object', properties: null },
      { type: 'object', properties: [['command']] },
    ]
    for (const parameters of untouched) {
      expect(omitSandboxParameters(parameters)).toBe(parameters)
    }
  })
})

describe('projectBindingSchema', () => {
  it('omits the escalation pair from the projected schema only when the runtime confines', () => {
    const parameters = parameterSchemaSpecToJsonSchema({
      command: { type: 'string', required: true },
      sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'Omit for ordinary calls.' },
      justification: { type: 'string', description: 'Omit unless sandbox_permissions is present.' },
    }) as unknown as Record<string, unknown>
    const schema: ToolSchema = { name: 'bash', description: 'Run a shell command.', parameters }
    expect(projectBindingSchema(schema, false)).toBe(schema)
    expect(projectBindingSchema(schema, true)).toEqual({
      name: 'bash',
      description: 'Run a shell command.',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    })
  })
})

describe('jsonSchemaToTs display edges', () => {
  it('renders literals without a type and rejects what does not read back', () => {
    expect(jsonSchemaToTs({ type: 'object', properties: { a: { const: 5 }, b: { enum: ['x', 'y'] }, c: {} } }))
      .toBe('{\n  a?: 5;\n  b?: "x" | "y";\n  c?: JsonValue;\n} & Record<string, JsonValue>')
    expect(jsonSchemaToTs({ type: 'object' })).toBe('Record<string, JsonValue>')
    expect(jsonSchemaToTs({ type: 5 })).toBe('unknown')
    expect(jsonSchemaToTs({ type: ['string', 'string'], enum: ['a'] })).toBe('unknown /* see original schema # */')
    expect(jsonSchemaToTs({ type: 'object', properties: { a: { type: 'object', const: 1 } } }))
      .toContain('a?: unknown /* see original schema #/properties/a */;')
    expect(jsonSchemaToTs({ type: 'array', items: 7 })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'integerx' })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'object', properties: { a: { type: 'string' } }, additionalProperties: 'yes' })).toBe('unknown')
    expect(jsonSchemaToTs({ $schema: 7 })).toBe('unknown')
  })
})
