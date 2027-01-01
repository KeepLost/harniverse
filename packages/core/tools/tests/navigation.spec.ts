import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { navigation, type ToolNavigation } from '@deepseek-ai/dsh-tools/src/navigation.ts'

type Entry = Parameters<typeof navigation>[0][number]

function entry(module: string, name: string, sdk: ToolNavigation = {}, extra: Partial<ToolDefinition> = {}): Entry {
  return {
    module, resident: false,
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
  const vm = createContext({ tools: Object.freeze(tools), inspect: (...values: unknown[]) => output.push(...values) })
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
  it('keeps on-demand declarations out of the initial request and external residents out of system', async () => {
    const local = { ...entry('files', 'read', { overview: 'Workspace files' }), resident: true }
    const remote = { ...entry('remote', 'wire', {}, { providerId: 'mcp:demo', operationId: 'get-card' }), resident: true }
    const entries = [local, remote, entry('files', 'lazy')]
    const sdk = sandbox(entries)
    expect(sdk.system).toContain('hv.files.read(')
    expect(sdk.system).toBe(navigation([local]).system)
    expect(sdk.context).toContain('hv.files — Workspace files')
    expect(sdk.context).toContain('mcp:demo')
    expect(sdk.context).toContain('About wire')
    expect(sdk.system + sdk.context).not.toContain('lazy')
    expect(navigation(entries.toReversed())).toEqual(navigation(entries))
    expect(sdk.inspect('hv')).toContain('hv.files')
    expect(sdk.inspect('hv.files')).toContain('hv.files.lazy(')
    expect(sdk.inspect('hv.files.lazy')).toContain('Promise<string>')
    expect(sdk.inspect('tools.lazy')).toBe(sdk.inspect('hv.files.lazy'))
    expect(sdk.calls).toEqual([])
    expect(await sdk.run('return await hv.files.lazy({})')).toBe('lazy')
    expect(sdk.calls).toEqual([['lazy', {}]])
  })
})

describe('authorized SDK projection', () => {
  it('shows an on-demand member\u2019s guidance only when that member is inspected', () => {
    const lazy = { ...entry('files', 'lazy'), guidance: 'Use lazy only when the user asks.' }
    const sdk = sandbox([lazy])
    expect(sdk.system).not.toContain('Use lazy')
    expect(sdk.context).not.toContain('Use lazy')
    expect(sdk.inspect('hv.files')).not.toContain('Use lazy')
    expect(sdk.inspect('hv.files.lazy')).toContain('Use lazy only when the user asks.')
    expect(sdk.inspect('hv.files.lazy').endsWith('Use lazy only when the user asks.')).toBe(true)
    expect(sdk.calls).toEqual([])
  })
})

describe('authorized SDK projection edges', () => {
  it('quotes exotic segments, keeps declared relations to reachable members, and drops the rest', () => {
    const shell = { ...entry('shell', 'bash-persistent', {
      relations: [{ to: 'job_output', when: 'background branches' }, { to: 'jobs.job_list' }, { to: 'nowhere' }],
    }), resident: true }
    shell.definition.description = ''
    const jobs = { ...entry('jobs', 'job_output', { overview: 'Background work' }), resident: true }
    const sdk = sandbox([shell, jobs, entry('jobs', 'job_list')])
    expect(sdk.system).toContain('`hv.shell["bash-persistent"](')
    expect(sdk.system).not.toContain('nowhere')
    expect(sdk.system).toContain('Related: hv.jobs.job_output (background branches); hv.jobs.job_list.')
    expect(sdk.inspect('hv.jobs')).toContain('hv.jobs.job_output(')
    expect(sdk.inspect('hv.shell["bash-persistent"]')).toContain('hv.jobs.job_output — background branches')
  })
})
