/** First-party Host inspect providers registered by the Cordis tool package. */

import type { Context } from '@deepseek-ai/cordis'
import { HOST_BUILTIN_INSPECTION } from '@deepseek-ai/dsh-cordis-host-runner'
import type { HostCordisInspectProviderRegistration } from '@deepseek-ai/dsh-cordis-host-runner'
import type { JsonValue } from '@deepseek-ai/dsh-session'
import { EVENT_API, queryEventApi, queryServiceApi, queryTypeApi } from './api-catalog.ts'

const EMPTY_INPUT = { type: 'object', properties: {}, additionalProperties: false } as const
const ANY_OUTPUT = { description: 'JSON data owned by this inspect provider.' } as const
const SERVICE_INPUT = exactInput('service', 'Exact Service key. Omit it for the compact Service and method-signature directory.')
const EVENT_INPUT = exactInput('event', 'Exact Event name. Omit it for the compact Event and listener-signature directory.')
const TYPE_INPUT = exactInput('type', 'Exact type name, as an exact Service or Event contract lists in omittedTypes.')
const SERVICE_OUTPUT = {
  description: 'Compact Service directory, or one exact Service contract whose referenced types are bounded; omittedTypes names what was left out.',
} as const
const EVENT_OUTPUT = {
  description: 'Compact Event directory, or one exact Event contract whose referenced types are bounded; omittedTypes names what was left out.',
} as const
const TYPE_OUTPUT = { description: 'One exact type declaration.' } as const
const HOST_EVENTS = EVENT_API.filter(event => !event.name.startsWith('@deepseek-ai/cordis/'))

/**
 * Construct Host providers over generated Catalogs, evaluator declarations, and live Tool scope.
 * @param ctx - Host context used for Agent-scoped live Tool queries.
 * @returns registrations for static catalogs and live Host capabilities.
 */
export function hostInspectProviders(ctx: Context): HostCordisInspectProviderRegistration[] {
  return [
    registration(
      'Service',
      'Progressive Host Service discovery: compact capability/signature directory, then one exact coding contract.',
      'listService',
      input => queryServiceApi(readExact(input, 'service')) as unknown as JsonValue,
      SERVICE_INPUT,
      SERVICE_OUTPUT,
      {
        name: 'getType',
        description: 'One exact type declaration by name, for a reference an exact contract left in omittedTypes.',
        query: input => queryTypeApi(requireName(input)) as unknown as JsonValue,
        inputSchema: TYPE_INPUT,
        outputSchema: TYPE_OUTPUT,
      },
    ),
    registration(
      'Event',
      'Progressive Host Event discovery: compact listener directory, then one exact event contract.',
      'listEvents',
      input => queryEventApi(readExact(input, 'event'), HOST_EVENTS) as unknown as JsonValue,
      EVENT_INPUT,
      EVENT_OUTPUT,
    ),
    registration('Builtin', 'Plain-JavaScript symbols available to a dynamic Host half.', 'listBuiltins', () => ({
      builtins: HOST_BUILTIN_INSPECTION,
      referencedTypes: [],
    } as unknown as JsonValue)),
    {
      manifest: {
        id: 'Tool',
        description: 'Tools visible to the requesting Agent, including scoped and dynamic registrations.',
        methods: [{
          name: 'listTools',
          description: 'Return every Tool schema currently callable by this Agent.',
          inputSchema: EMPTY_INPUT,
          outputSchema: ANY_OUTPUT,
        }],
      },
      query(method, _input, context) {
        if (method !== 'listTools') throw new Error(`unknown Tool inspect method "${method}"`)
        return Promise.resolve({ tools: ctx.tools.schemas(context.agent) } as unknown as JsonValue)
      },
    },
  ]
}

function registration(
  id: string,
  description: string,
  method: string,
  query: (input: JsonValue | undefined) => JsonValue | Promise<JsonValue>,
  inputSchema: JsonValue = EMPTY_INPUT,
  outputSchema: JsonValue = ANY_OUTPUT,
  extra?: {
    readonly name: string
    readonly description: string
    readonly query: (input: JsonValue | undefined) => JsonValue | Promise<JsonValue>
    readonly inputSchema: JsonValue
    readonly outputSchema: JsonValue
  },
): HostCordisInspectProviderRegistration {
  const methods = [{ name: method, description, inputSchema, outputSchema }]
  if (extra !== undefined) {
    methods.push({ name: extra.name, description: extra.description, inputSchema: extra.inputSchema, outputSchema: extra.outputSchema })
  }
  return {
    manifest: { id, description, methods },
    async query(requested, input) {
      if (extra === undefined || requested !== extra.name) {
        if (requested !== method) throw new Error(`unknown ${id} inspect method "${requested}"`)
        return await query(input)
      }
      return await extra.query(input)
    },
  }
}

function exactInput(field: string, description: string): JsonValue {
  return { type: 'object', properties: { [field]: { type: 'string', description } }, additionalProperties: false }
}

function requireName(input: JsonValue | undefined): string {
  const name = readExact(input, 'type')
  if (name === undefined) throw new Error('getType requires input { type: "<type name>" }')
  return name
}

function readExact(input: JsonValue | undefined, field: string): string | undefined {
  if (input === undefined || input === null || Array.isArray(input) || typeof input !== 'object') return undefined
  const value = input[field]
  return typeof value === 'string' ? value : undefined
}
