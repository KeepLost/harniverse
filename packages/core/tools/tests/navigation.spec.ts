import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { navigation, type ToolNavigation } from '@deepseek-ai/dsh-tools/src/navigation.ts'

type Entry = Parameters<typeof navigation>[0][number]

function entry(module: string, name: string, sdk: ToolNavigation = {}, extra: Partial<ToolDefinition> = {}): Entry {
  return {
    module, resident: false, native: false,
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
    const local = { ...entry('files', 'read', { overview: 'Workspace files', guide: 'READ GUIDE' }), resident: true }
    const remote = { ...entry('remote', 'wire', {}, { providerId: 'mcp:demo', operationId: 'get-card' }), resident: true }
    const entries = [local, remote, entry('files', 'lazy')]
    const sdk = sandbox(entries)
    expect(sdk.system).toContain('tools.files.read(')
    // A member a program reaches shows its guide beside the declaration, never the description.
    expect(sdk.system).toContain('` — READ GUIDE')
    expect(sdk.system).not.toContain('About read')
    expect(sdk.system).toBe(navigation([local]).system)
    expect(sdk.context).toContain('tools.files — Workspace files')
    expect(sdk.context).toContain('mcp:demo')
    expect(sdk.context).toContain('About wire')
    expect(sdk.system + sdk.context).not.toContain('lazy')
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
  it('falls back to the description without a guide, and keeps the description for a member that takes direct calls', () => {
    const plain = { ...entry('files', 'lazy'), definition: { ...entry('files', 'lazy').definition, sdk: { module: 'files', guide: 'LAZY GUIDE' } } }
    const direct = { ...entry('shell', 'bash', { guide: 'BASH GUIDE' }), native: true, resident: true }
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
