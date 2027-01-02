import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { INSPECT_SIGNATURES, type PtcProject, type PtcRestrictedRun } from '@deepseek-ai/dsh-ptc-runtime'
import { mountRuntime } from './setup.ts'
import { compileProject as compile, diagnosticLocation } from '../src/project.ts'

const tools = { global: 'tools', declaration: 'declare const tools: { load(args: { name: string }): Promise<{ content: string }> }' }

it('displays only standalone inspect calls and chains, including aliases across files', async () => {
  const { runtime } = await mountRuntime(new Context())
  const body = `const show = inspect; const n = show(40); const obj = {n};
    const tuple = inspect(n, obj); const self = inspect(inspect);
    function local(inspect: (x: number) => number) { inspect(99) }
    local(x => x); for (const x of [1,2]) show(n+x);
    [9].forEach(x => inspect(x)); [3].forEach(x => {inspect(x)});
    inspect(inspect).to_json().schema.kind; inspect([4,5]);
    inspect('six', 7); inspect(inspect); inspect(self === inspect(self), tuple[1] === obj);`
  for (const project of [undefined, { format: 'function-body' } as const,
    { format: 'module', files: { 'inner.ts': body } } as const]) {
    const program = project?.format === 'module' ? 'import "./inner.js"' : body
    const result = await runtime.run(runtime.resolve({ program, bindings: [], restricted: project ? { project } : {} }))
    expect(result.error).toBeUndefined()
    expect(result.output).toHaveLength(1)
    const block = result.output[0]
    expect(block?.type === 'text' && block.text).toMatch(/^41\n42\n3\ntypescript\n\[4,5\]\nsix\n7\ninspect<T>[\s\S]+true\ntrue\n$/)
    expect(JSON.stringify(result.output)).not.toMatch(/lookup|__reference|=>/)
  }
}, 30_000)

it('resolves compiler imports and maps emitted positions without workspace or package fallback', () => {
  const compileProject = (source: string, project: PtcProject, declarations: string[]) =>
    compile(source, project, declarations, INSPECT_SIGNATURES)
  const module = { format: 'module' } as const
  const body = { format: 'function-body' } as const
  const source = 'import { f } from \'./lib/f.js\'; export default f(42)'
  const compiled = compileProject(source, { ...module, files: { 'lib/f.ts': 'export function f(n: number) {return n}' } }, [])
  expect(compiled.resolve('/src/main.js', './lib/f.js')).toBe('/src/lib/f.js')
  expect(compiled.resolve('/src/main.js', 'node:fs')).toBeUndefined()
  expect(compiled.resolve('/src/main.js', './absent.js')).toBeUndefined()
  expect(compiled.resolve('/src/main.js', '../runtime.d.js')).toBeUndefined()
  expect(diagnosticLocation({ file: undefined, start: undefined, length: undefined, category: 1, code: 2318, messageText: 'Missing global type' }, () => 'bad')).toBe('project')
  expect(compiled.location('at /src/main.js:1:1')).toBe('main.ts:1:1')
  expect(compiled.location('at /src/other.js:1')).toBe('')
  expect(compiled.location('at /src/main.js:0')).toBe('')
  expect(() => compileProject('return tools.load({name:1})', body, [tools.declaration])).toThrow(/main.ts:1:.*TS2322/)
  expect(() => compileProject('import \'unknown\'', module, [])).toThrow(/main.ts:1:.*unknown/)
  expect(() => compileProject('/// <reference path="./missing.ts" />\nexport {}', module, [])).toThrow(/missing/)
  expect(() => compileProject('', module, ['interface Array<X, Y> {}'])).toThrow(/TS2428/)
  expect(() => compileProject('', { ...module, files: { 'main.ts': '' } }, [])).toThrow(/Invalid project path/)
  expect(() => compileProject('', { ...module, files: { '../other.ts': '' } }, [])).toThrow(/Invalid project path/)
}, 30_000)

it('scopes navigation to each root even with identical binding names', async () => {
  const { runtime } = await mountRuntime(new Context())
  const refs: string[] = []
  const roots = ['tools', 'second', 'third'].map(global => ({
    global, declaration: `declare const ${global}: { load(): Promise<string> }`,
    setup: `register(${global}.load, () => '${global} description', ['load'])`,
    ...global === 'third' ? {} : { onReference: (key: string) => refs.push(`${global}:${key}`) },
  }))
  const bindings = roots.map(({ global }) => ({ global, functions: { load: async () => global } }))
  const request = { program: 'inspect(tools.load, second.load, tools.load, third.load, 42); return [await tools.load(), await second.load()]', bindings }
  const project = { format: 'function-body' } as const
  for (const global of ['__reference', 'ToolCallError', 'Promise', 'inspect']) {
    expect(() => runtime.resolve({ ...request, bindings: [{ global, functions: {} }], restricted: {} })).toThrow(/reserved/)
  }
  expect(await runtime.run(runtime.resolve({ ...request, restricted: { roots, project } }))).toEqual({
    output: [{ type: 'text', text: 'third description\n42\n' }], value: ['tools', 'second'],
  })
  expect(refs).toEqual(['tools:load', 'second:load'])
  const refused = (restricted: PtcRestrictedRun) => runtime.run(runtime.resolve({ ...request, restricted }))
  expect((await refused({ roots })).value).toEqual(['tools', 'second'])
  await expect(refused({ roots: [tools, tools] })).rejects.toThrow(/unique/)
  await expect(refused({ roots: [{ ...tools, global: 'absent' }] })).rejects.toThrow(/matching/)
  await expect(refused({ project: { ...project, files: { 'big.ts': '测'.repeat(360_000) } } })).rejects.toThrow(/1 MiB/)
  await expect(refused({ project: { ...project, files: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`${i}.ts`, ''])) } }))
    .rejects.toThrow(/128/)
  expect((await runtime.run(runtime.resolve({ ...request, program: 'return typeof second', bindings: [], restricted: {} }))).value).toBe('undefined')
}, 30_000)

it('allows a deployment to check restricted function bodies without changing run_code arguments', async () => {
  const { runtime } = await mountRuntime(new Context(), { checkRestrictedBodies: true })
  const spec = runtime.resolve({ program: 'const n: number = "oops"; inspect(n)', bindings: [], restricted: {} })
  expect((await runtime.run(spec)).error?.message).toMatch(/TS2322/)
}, 30_000)

it('checks async bodies at original coordinates without executing bindings or bootstrap', async () => {
  const { runtime } = await mountRuntime(new Context())
  const calls: unknown[] = []
  const check = (program: string) => runtime.run(runtime.resolve({ program, bindings: [{ global: 'tools', functions: {
    load: async (args) => { calls.push(args); return { content: 'ok' } },
  } }], restricted: { roots: [tools], project: { format: 'function-body', checkOnly: true }, bootstrap: 'inspect("started")' } }))
  expect((await check('await tools.load({ name: 1 })')).error?.message).toMatch(/main.ts:1:20.*TS2322/)
  expect((await check('const x = await tools.load({ name: "a" })\nreturn x.text')).error?.message).toMatch(/main.ts:2:10.*TS2339/)
  expect((await check('const x = ;')).error?.message).toMatch(/main.ts:1:11.*TS/)
  expect((await check('return process.env')).error?.message).toContain('process')
  expect(await check('return (await tools.load({ name: "a" })).content')).toEqual({ output: [] })
  expect(calls).toEqual([])
}, 30_000)

it('links only supplied modules and passes closures within one guest', async () => {
  const { runtime } = await mountRuntime(new Context())
  const calls: unknown[] = []
  const run = (program: string, project: PtcProject) => runtime.run(runtime.resolve({ program, bindings: [{ global: 'tools', functions: {
    load: async (args) => { calls.push(args); return { content: 'ok' } },
  } }], restricted: { roots: [tools], project } }))
  const project = { format: 'module', files: {
    'lib/format.ts': 'export enum Style { Plain, Upper }; export function apply<T>(x:T, f:(x:T)=>string){ return f(x) }',
    'report.ts': `import { apply } from './lib/format.js'; export { Style } from './lib/format.js'
      const item = await tools.load({name:'x'}); export const render = (f:(s:string)=>string) => apply(item.content, f)`,
  } } as const
  const main = `import { Style, render } from './report.js'; const same = await import('./report.js');
    export default [Style.Upper,render(x=>x.toUpperCase()),same.render===render]`
  expect(await run(main, project)).toEqual({ output: [], value: [1, 'OK', true] })
  expect(calls).toEqual([{ name: 'x' }])
  expect((await run('import \'node:fs\'', project)).error?.message).toContain('node:fs')
  expect((await run('const name:string=\'node:fs\'; export default await import(name)', project)).error).toBeDefined()
  expect((await run('import \'./missing.js\'', project)).error?.message).toContain('missing')
  expect(calls).toHaveLength(1)
  const circular = { format: 'module', files: {
    'a.ts': 'import {b} from "./b.js"; export function a(){ return b() }; export const count = 7',
    'b.ts': 'import {count} from "./a.js"; export function b(){ return count }',
  } } as const
  expect((await run('import {a} from "./a.js"; export default a()', circular)).value).toBe(7)
  const failed = await run('import "./boot.js"', { format: 'module', files: { 'boot.ts': 'enum K { A }\nthrow new Error("boom")' } })
  expect(failed.error?.message).toMatch(/boot.ts:2:.*boom/)
  expect((await runtime.run(runtime.resolve({ program: main, bindings: [], restricted: { project }, timeoutMs: 1 }))).error?.kind).toBe('timeout')
  expect((await runtime.run(runtime.resolve({ program: main, bindings: [], restricted: { project }, signal: AbortSignal.abort() }))).error?.kind).toBe('abort')
}, 30_000)
