import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { contractVersion, navigation, type ToolNavigation } from '@deepseek-ai/dsh-tools/src/navigation.ts'
import { restrictedSchema } from '../src/ptc.ts'

type Entry = Parameters<typeof navigation>[0][number]

function entry(module: string, name: string, sdk: ToolNavigation = {}, extra: Partial<ToolDefinition> = {}): Entry {
  return {
    module, resident: false, confined: false,
    definition: {
      name, sdk, description: `About ${name}`, parameters: { type: 'object', additionalProperties: false },
      output: { schema: { type: 'string' }, render: () => [] },
      execute: () => Promise.reject(new Error('Inspection must never execute a tool')),
      ...extra,
    },
  }
}

function sandbox(entries: Entry[], result: (name: string, args: unknown) => unknown = name => name) {
  const calls: unknown[] = []
  const output: unknown[] = []
  const tools = Object.fromEntries(entries.map(({ definition: { name } }) => [name, (args: unknown) => {
    calls.push([name, args])
    return Promise.resolve(result(name, args))
  }]))
  const descriptions = new WeakMap<object, () => string>()
  const records = new WeakMap<object, unknown>()
  const vm = createContext({ tools: Object.freeze(tools),
    register: (value: object, describe: () => string, _keys: string[], data: unknown) => {
      descriptions.set(value, describe)
      records.set(value, data)
    },
    record: (value: object) => records.get(value),
    inspect: (...values: object[]) => output.push(...values.map(value => descriptions.get(value)?.() ?? value)),
  })
  const projection = navigation(entries)
  runInContext(projection.setup, vm)
  return {
    ...projection, calls, output,
    run: (code: string): Promise<unknown> => runInContext(`(async () => { ${code} })()`, vm) as Promise<unknown>,
    inspect(code: string): string {
      output.length = 0
      runInContext(`inspect(${code})`, vm)
      return output.join('\n')
    },
  }
}

describe('authorized SDK projection', () => {
  it('projects only public names, schemas and direct members in structured inspections', async () => {
    const sdk = sandbox([entry('files', 'internal', { name: 'read-text', guide: 'Read', parameters: { id: 'Exact id' } }, {
      parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    }), entry('files.other.nested', 'hidden')])
    expect(await sdk.run('return record(tools).members.files')).toEqual({ kind: 'module', path: 'tools.files', description: '' })
    const fn = await sdk.run('return record(tools.files["read-text"])')
    expect(fn).toEqual({ kind: 'function', path: 'tools.files["read-text"]', description: 'Read', schema: {
      kind: 'json-schema', input: { type: 'object', properties: { id: { type: 'integer', description: 'Exact id' } }, required: ['id'] },
      output: { type: 'string' },
    } })
    expect(await sdk.run('return record(tools.files).members')).toEqual({ 'read-text': fn,
      other: { kind: 'module', path: 'tools.files.other', description: '' } })
    expect(sdk.inspect('tools.files')).toContain('tools.files.other')
    expect(sdk.calls).toEqual([])
  })
  it('keeps direct entry guidance independent from runtime-specific controls', () => {
    expect(navigation([], ['context_compact']).system).toContain('Inspect compactable history')
    expect(restrictedSchema(undefined).parameters.properties).not.toHaveProperty('timeoutMs')
  })
  it('declares the visible nested SDK, retaining aliases and quoted member keys', () => {
    const sdk = navigation([entry('files', 'read', { name: 'read-text' }), entry('files.local', 'details'), entry('', 'ping')])
    expect(sdk.declaration).toContain('declare const tools:')
    expect(sdk.declaration).toContain('"read-text"(args:')
    expect(sdk.declaration).toContain('"details"(args:')
    expect(sdk.declaration).toContain('"ping"(args:')
    expect(sdk.declaration).not.toContain('"read"(')
  })
  it('versions effective inputs and outputs independently of prose, ordering and registration lifetime', () => {
    const fields = { type: 'object', properties: { description: { type: 'string' }, b: { enum: ['a', 'b'] } }, required: ['description', 'b'] }
    const version = (extra: Partial<ToolDefinition> = {}) => contractVersion(entry('files', 'read', {}, { parameters: fields, ...extra }))
    expect(version()).toBe(version({ parameters: { ...fields, description: 'help', required: ['b', 'description'], properties: { b: { enum: ['b', 'a'] }, description: { type: 'string', description: 'new' } } } }))
    for (const change of [{ operationId: 'alt' }, { providerId: 'alt' }, { sdk: { name: 'get' } }, { sdk: { revision: 'new default' } },
      { parameters: { ...fields, properties: { ...fields.properties, optional: { type: 'boolean' } } } },
      { parameters: { ...fields, properties: { b: fields.properties.b } } }, { parameters: { ...fields, required: ['b'] } },
      { parameters: { allOf: [{ const: { description: 'data' } }] } },
      { output: { schema: { type: 'boolean' as const }, render: () => [] } }]) expect(version(change)).not.toBe(version())
  })
  it('binds aliases by registration across modules and resolves related tools to their SDK paths', async () => {
    const define = entry('subagents.profiles', 'subagent_profile_define', { name: 'define' })
    const launch = { ...entry('subagents', 'subagent', { name: 'launch', relations: [{ to: 'subagent_profile_define' }] }), resident: true }
    const sdk = sandbox([launch, define, entry('goals', 'create_goal', { name: 'create' }), entry('sessions', 'session_create', { name: 'create' })])
    expect(sdk.system).toContain('tools.subagents.launch(')
    expect(sdk.system).toContain('Related: tools.subagents.profiles.define.')
    expect(sdk.inspect('tools.subagents.profiles')).toContain('tools.subagents.profiles.define(')
    expect(await sdk.run('return [typeof tools.subagents.subagent, await tools.subagents.launch({}), await tools.subagents.profiles.define({}), await tools.goals.create({}), await tools.sessions.create({})]'))
      .toEqual(['undefined', 'subagent', 'subagent_profile_define', 'create_goal', 'session_create'])
    expect(() => navigation([launch, entry('subagents', 'launch')])).toThrow(/collision/)
    expect(() => navigation([define, entry('subagents', 'profiles')])).toThrow(/collision/)
  })

  it('keeps on-demand declarations out of the initial request and external residents out of system', async () => {
    const local = { ...entry('files', 'read', { overview: 'Workspace files', guide: 'READ GUIDE' }), resident: true }
    const remote = { ...entry('remote', 'wire', {}, { providerId: 'mcp:demo', operationId: 'get-card' }), resident: true }
    const entries = [local, remote, entry('files', 'lazy')]
    const sdk = sandbox(entries)
    expect(sdk.system).toContain('tools.files.read(')
    // A member a program reaches shows its guide beside the declaration, never the description.
    expect(sdk.system).toContain('` — READ GUIDE')
    expect(sdk.system).not.toContain('About read')
    expect(sdk.system).toContain('- tools.files — Workspace files\n  Index: lazy, read')
    expect(sdk.system.indexOf('## Tool directory')).toBeLessThan(sdk.system.indexOf('tools.files.read('))
    expect(sdk.system).not.toContain('tools.remote')
    expect(sdk.context).not.toContain('tools.files')
    expect(navigation([local]).context).toBe('')
    expect(navigation([{ ...remote, resident: false }]).context).not.toContain('About wire')
    const mixed = navigation([local, { ...remote, module: 'files' }])
    expect(mixed.system).not.toContain('About wire')
    expect(mixed.context).toContain('About wire')
    expect(sdk.context).toContain('mcp:demo')
    expect(sdk.context).toContain('About wire')
    expect(sdk.system + sdk.context).not.toContain('lazy(')
    expect(navigation(entries.toReversed())).toEqual(navigation(entries))
    expect(sdk.inspect('tools')).toContain('tools.files')
    expect(sdk.inspect('tools.files')).toContain('tools.files.lazy(')
    expect(sdk.inspect('tools.files.lazy')).toContain('Promise<string>')
    expect(sdk.calls).toEqual([])
    // The module tree replaces the flat name-keyed binding table the runtime installed.
    expect(await sdk.run('return [typeof tools.lazy, await tools.files.lazy({})]')).toEqual(['undefined', 'lazy'])
    expect(sdk.calls).toEqual([['lazy', {}]])
  })
})

describe('authorized SDK projection', () => {
  it('falls back to the description without a guide and exposes demand guides on inspection', () => {
    const plain = { ...entry('files', 'lazy'), definition: { ...entry('files', 'lazy').definition, sdk: { module: 'files', guide: 'LAZY GUIDE' } } }
    const direct = { ...entry('shell', 'bash'), resident: true }
    const sdk = sandbox([plain, direct])
    expect(sdk.system).toContain('tools.shell.bash(')
    expect(sdk.system).toContain('` — About bash')
    expect(sdk.system).not.toContain('BASH GUIDE')
    expect(sdk.system).not.toContain('LAZY GUIDE')
    expect(sdk.inspect('tools.files.lazy')).toContain('LAZY GUIDE')
    expect(sdk.inspect('tools.files.lazy')).not.toContain('About lazy')
    expect(sdk.calls).toEqual([])
  })
})

describe('authorized SDK projection edges', () => {
  it('combines distinct module guidance from enabled members in a stable order', () => {
    const read = entry('files', 'read', { overview: 'Read workspace files.' })
    const present = entry('files', 'present', { overview: 'Deliver results.' })
    const sdk = sandbox([read, present, entry('files', 'show', { overview: 'Deliver results.' })])
    expect(sdk.inspect('tools')).toBe('tools.files — Deliver results. Read workspace files.')
    expect(sdk.system).toContain(sdk.inspect('tools'))
    expect(navigation([read]).system).not.toContain('Deliver results.')
  })

  it('projects the confined call contract without changing the registered schema', () => {
    const fields = { type: 'object', required: ['description'], properties: {
      description: { type: 'string', description: 'Long UI label' },
      sandbox_permissions: { type: 'string', enum: ['workspace-write'] }, justification: { type: 'string' },
    } }
    const tool = entry('shell', 'bash', { parameters: { description: 'Short label', missing: 'Unused' } }, { parameters: fields })
    const sdk = sandbox([{ ...tool, resident: true, confined: true }])
    expect(sdk.system).toContain('Short label')
    expect(sdk.inspect('tools.shell.bash')).toContain('description: string')
    expect(sdk.system + sdk.setup).not.toMatch(/Long UI label|sandbox_permissions|justification|Unused/)
    expect(fields.properties.description.description).toBe('Long UI label')
    expect(sandbox([tool]).inspect('tools.shell.bash')).toContain('sandbox_permissions')
  })

  it('quotes exotic segments, keeps declared relations to reachable members, and drops the rest', () => {
    const shell = { ...entry('shell', 'bash-persistent', {
      relations: [{ to: 'job_output', when: 'background branches' }, { to: 'jobs.job_list' }, { to: 'nowhere' }],
    }), resident: true }
    shell.definition.description = ''
    const jobs = { ...entry('jobs', 'job_output', { overview: 'Background work' }), resident: true }
    const sdk = sandbox([shell, jobs, entry('jobs', 'job_list')])
    expect(sdk.system).toContain('`tools.shell["bash-persistent"](')
    expect(sdk.system).not.toContain('nowhere')
    expect(sdk.system).toContain('Related: tools.jobs.job_output (background branches); tools.jobs.job_list.')
    expect(sdk.inspect('tools.jobs')).toContain('tools.jobs.job_output(')
    expect(sdk.inspect('tools.shell["bash-persistent"]')).toContain('tools.jobs.job_output — background branches')
  })
})
