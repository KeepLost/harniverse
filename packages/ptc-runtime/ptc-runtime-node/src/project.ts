/** TypeScript projects in the restricted worker. Only the compiler's ES library comes from disk. */
import { readFileSync } from 'node:fs'
import { createRequire, SourceMap, type SourceMapPayload } from 'node:module'
import { dirname, join, posix } from 'node:path'
import type { PtcProject } from '@deepseek-ai/dsh-ptc-runtime'
import type ts from 'typescript'

/** Emitted modules and their original locations, owned by one guest. */
export interface CompiledProject {
  readonly modules: ReadonlyMap<string, string>
  resolve(this: void, base: string, specifier: string): string | undefined
  location(stack: string): string
}

const main = '/src/main.ts'

const runtimeTypes = (signatures: readonly string[]): string => `
declare class ToolCallError extends Error { readonly toolName: string }
declare const inspectionType: unique symbol;
interface Inspectable<D> { readonly [inspectionType]: D }
type Inspected<T> = T extends Inspectable<infer D> ? D : T;
interface PublicMember { path: string; description: string }
interface SchemaNode { type?: string; required?: string[]; properties?: Record<string, SchemaNode>; items?: SchemaNode; [field: string]: unknown }
interface ToolInfo extends PublicMember {
  kind: 'function'; schema: {kind: 'json-schema'; input: SchemaNode; output: SchemaNode};
  relations?: {to: string; when?: string}[];
}
interface ModuleInfo extends PublicMember { kind: 'module'; members: Record<string, ToolInfo | (PublicMember & {kind:'module'})> }
interface Declaration<T extends PublicMember & {kind:string}> { readonly kind: T['kind']; readonly path: string; to_json(): T }
type ModuleDeclaration = Declaration<ModuleInfo>;
type FunctionDeclaration<T extends PublicMember & {kind:'function'} = ToolInfo> = Declaration<T>;
type SdkModule<T> = Inspectable<ModuleDeclaration> & {
  [K in keyof T]: T[K] extends (...args: never[]) => unknown ? T[K] & Inspectable<FunctionDeclaration> : T[K]
};
interface Inspector extends Inspectable<FunctionDeclaration<PublicMember & {kind:'function'; schema:{kind:'typescript'; signatures:string[]}}>> {
  ${signatures.map(signature => signature.slice('inspect'.length)).join(';\n')}
}
declare const inspect: Inspector;`

/**
 * Locate a compiler diagnostic without assigning global errors to user code.
 * @param diagnostic - The compiler's source span, if any.
 * @param position - Maps generated offsets to the submitted source.
 * @returns A source location or the project label for unlocated diagnostics.
 */
export function diagnosticLocation(diagnostic: ts.Diagnostic, position: (path: string, line: number, column: number) => string): string {
  if (!diagnostic.file || diagnostic.start === undefined) return 'project'
  const at = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
  return position(diagnostic.file.fileName, at.line, at.character)
}

/**
 * Compile a closed set of virtual sources. No tsconfig, package, type root or workspace lookup.
 * @param program - Source of main.ts.
 * @param project - Entry format and explicitly provided dependencies.
 * @param declarations - Trusted ambient types of this run's binding roots.
 * @param signatures - The built-in overloads advertised by the host.
 * @returns Only JavaScript and location lookups; diagnostics throw before evaluation.
 */
export function compileProject(
  program: string, project: PtcProject, declarations: readonly string[], signatures: readonly string[],
): CompiledProject {
  const compiler = createRequire(import.meta.url)('typescript') as typeof ts
  const body = project.format === 'function-body'
  const options: ts.CompilerOptions = {
    strict: true, types: [], lib: ['lib.es2022.d.ts'], target: compiler.ScriptTarget.ES2022,
    module: compiler.ModuleKind.ESNext, moduleResolution: compiler.ModuleResolutionKind.Bundler,
    moduleDetection: compiler.ModuleDetectionKind.Force, sourceMap: true, rootDir: '/src', noUncheckedSideEffectImports: true,
  }
  const library = dirname(compiler.getDefaultLibFilePath(options))
  const files = new Map<string, string>([
    [main, body ? `export default (async () => {\n${program}\n})()` : program],
    ['/runtime.d.ts', runtimeTypes(signatures)],
  ])
  declarations.forEach((text, i) => files.set(`/root${i}.d.ts`, text))
  for (const [name, source] of Object.entries(project.files ?? {})) {
    if (!/^(?:[\w-]+\/)*[\w-]+\.ts$/.test(name) || name === 'main.ts') throw new Error(`Invalid project path: ${name}`)
    files.set(`/src/${name}`, source)
  }
  const read = (path: string): string | undefined => /^\/lib\/lib\.(?:es|decorators)[\w.]*\.d\.ts$/.test(path)
    ? readFileSync(join(library, posix.basename(path)), 'utf8') : files.get(path)
  const resolve = (base: string, specifier: string): string | undefined => {
    if (!/^\.{1,2}\/[\w./-]+\.js$/.test(specifier)) return undefined
    const path = posix.join(posix.dirname(base), specifier)
    return path.startsWith('/src/') && files.has(path.slice(0, -3) + '.ts') ? path : undefined
  }
  const modules = new Map<string, string>()
  const maps = new Map<string, SourceMap>()
  const host: ts.CompilerHost = {
    getCurrentDirectory: () => '/', getDefaultLibFileName: () => '/lib/lib.es2022.d.ts',
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
    fileExists: files.has.bind(files), readFile: read,
    getSourceFile(name, target) {
      const source = read(name)
      return source === undefined ? undefined : compiler.createSourceFile(name, source, target)
    },
    resolveModuleNameLiterals(names, base) {
      return names.map(({ text }) => {
        const path = resolve(base, text)
        return { resolvedModule: path === undefined ? undefined : { resolvedFileName: path.slice(0, -3) + '.ts', extension: compiler.Extension.Ts } }
      })
    },
    writeFile(name, text) {
      if (name.endsWith('.map')) maps.set(name.slice(0, -4), new SourceMap(JSON.parse(text) as SourceMapPayload))
      else modules.set(name, text)
    },
  }
  const position = (path: string, line: number, column: number): string =>
    `${path.replace(/^\/src\//, '')}:${Math.max(1, line + (body && path === main ? 0 : 1))}:${column + 1}`
  const unit = compiler.createProgram({ options, host, rootNames: [...files.keys()] })
  const diagnostics = [...unit.getSyntacticDiagnostics(), ...unit.getGlobalDiagnostics(),
    ...[...files.keys()].flatMap(name => unit.getSemanticDiagnostics(unit.getSourceFile(name)))]
  if (diagnostics.length) {
    throw new Error(diagnostics.slice(0, 8).map((d) => {
      const prefix = diagnosticLocation(d, position)
      return `${prefix} TS${d.code}: ${compiler.flattenDiagnosticMessageText(d.messageText, host.getNewLine())}`
    }).join('\n').slice(0, 4096))
  }
  unit.emit()
  return {
    modules, resolve,
    location(stack) {
      for (const match of stack.matchAll(/(\/src\/[\w/-]+\.js):(\d+)(?::(\d+))?/g)) {
        const path = match[1] as string
        const entry = maps.get(path)?.findEntry(Number(match[2]) - 1, Number(match[3] ?? 1) - 1)
        if (entry && 'originalLine' in entry) return position(path.slice(0, -3) + '.ts', entry.originalLine, entry.originalColumn)
      }
      return ''
    },
  }
}
