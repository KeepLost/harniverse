/**
 * Guest thread of the restricted evaluation unit. One QuickJS context per
 * run, created for the program and disposed with it: nothing a program
 * created survives to the next run. The guest exposes exactly the declared
 * binding namespaces, `inspect`, and the binding error class; no host
 * global, host modules, timer, or I/O reaches it. The host thread owns the
 * deadline and the bindings and terminates this thread to stop a run.
 *
 * This file runs untransformed under Node's type stripping in source trees,
 * so its local dependencies also use erasable TypeScript syntax.
 * @module @deepseek-ai/dsh-ptc-runtime-node/src/restricted-worker
 */

import { parentPort } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import { parse, type AnyNode } from 'acorn'
import { simple } from 'acorn-walk'
import { getQuickJS } from 'quickjs-emscripten'
import type { QuickJSHandle, QuickJSWASMModule } from 'quickjs-emscripten'
import type { PtcProject } from '@deepseek-ai/dsh-ptc-runtime'
import { compileProject, type CompiledProject } from './project.ts'

/** What the host thread asks one run to evaluate. */
export interface RestrictedRunMessage {
  readonly type: 'run'
  /** Source workers run before sibling packages have built exports. */
  readonly inspector: { readonly description: string; readonly signatures: readonly string[] }
  /** Raw TypeScript for projects, wrapped stripped JavaScript for fast bodies. */
  readonly program: string
  readonly project: PtcProject | undefined
  readonly roots: readonly { global: string; declaration: string; setup: string | undefined; report: boolean }[]
  /** Trusted JavaScript run once before the program; it may rebind what the guest exposes. */
  readonly bootstrap?: string
  /** Binding namespaces: the global each one installs and the member names it carries. */
  readonly namespaces: readonly { readonly global: string; readonly members: readonly string[] }[]
  /** Rejection class the bindings throw as, when the request declares one. */
  readonly errorClass?: { readonly name: string; readonly memberNameProperty: string }
  readonly memoryBytes: number
  readonly stackBytes: number
  readonly maxOutputBytes: number
}

/** One binding call the guest made; `args` is lossless JSON. */
export interface RestrictedCallMessage {
  readonly type: 'call'
  readonly id: number
  /** The namespace global and the member the guest called. */
  readonly space: string
  readonly name: string
  readonly args: unknown
}

/** One `inspect` line the program printed. */
export interface RestrictedInspectMessage {
  readonly type: 'inspect'
  readonly text: string
}

/** The program settled: a JSON completion, the undefined marker, or an error. */
export interface RestrictedDoneMessage {
  readonly type: 'done'
  readonly ok: boolean
  readonly value?: string
  readonly error?: { readonly message: string; readonly name?: string }
}

/** What the host thread sends: one run to evaluate, or the settlement of a binding call. */
export type RestrictedHostMessage =
  | RestrictedRunMessage
  | { readonly type: 'settle'; readonly id: number; readonly ok: boolean; readonly value?: unknown; readonly error?: { readonly message: string } }

/** What the guest thread reports: binding calls, inspect output, and the completion. */
export type RestrictedWorkerMessage = RestrictedCallMessage | RestrictedInspectMessage | RestrictedDoneMessage | { type: 'reference'; root: string; key: string }

type SettleMessage = Extract<RestrictedHostMessage, { type: 'settle' }>

/**
 * The text that carries `undefined` across the thread boundary in both
 * directions: a JSON text can never equal it. Not NUL, which ends a C string.
 */
export const UNDEFINED_COMPLETION = '\u0001'

/** The guest prelude: the call ledger, the settle hook, the completion hooks, and `inspect`. */
const PRELUDE = `(() => {
  const calls = Object.create(null);
  let next = 1;
  globalThis.__call = (space, name, args) => new Promise((resolve, reject) => {
    const id = next++;
    calls[id] = { resolve, reject };
    __invoke(id, space, name, JSON.stringify(args === undefined ? {} : args));
  });
  globalThis.__settle = (id, ok, json, message, toolName) => {
    const pending = calls[id];
    if (pending === undefined) return;
    delete calls[id];
    if (ok) pending.resolve(json === ${JSON.stringify(UNDEFINED_COMPLETION)} ? undefined : JSON.parse(json));
    else pending.reject(new ToolCallError(message, toolName));
  };
  globalThis.__ok = (value) => __report(1, value === undefined ? ${JSON.stringify(UNDEFINED_COMPLETION)} : JSON.stringify(value), '');
  globalThis.__err = (error) => __report(0, String(error && error.message !== undefined ? error.message : error), String(error?.stack ?? ''));
  globalThis.inspect = (...values) => __emit(values.map((value) => typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)).join('\\n') + '\\n');
})();`

/** Only a discarded expression can display. Keep argument evaluation, receivers and nested statements intact. */
function displayStatements(source: string, helper: string, module: boolean): string {
  const edits: [number, string, number?][] = []
  simple(parse(source, { ecmaVersion: 'latest', sourceType: module ? 'module' : 'script', preserveParens: true }), {
    ExpressionStatement(statement) {
      const { expression } = statement
      let node: AnyNode = expression
      let callee: string | undefined
      let end = 0
      while (true) {
        if (node.type === 'CallExpression') {
          if (node.callee.type === 'Identifier' && node.callee.name !== 'eval') {
            callee = source.slice(node.callee.start, node.callee.end)
            end = node.callee.end
            break
          }
          node = node.callee
        } else if (node.type === 'MemberExpression') node = node.object
        else if (node.type === 'ChainExpression' || node.type === 'ParenthesizedExpression' || node.type === 'AwaitExpression') {
          node = node.type === 'AwaitExpression' ? node.argument : node.expression
        } else return
      }
      if (node === expression) edits.push([node.start, `${helper}(`], [end, ')'])
      else {
        // Bind once, even for a global getter. Keep awaits and yields in their original function.
        const local = `${helper}_fn`
        edits.push([statement.start, `{const ${local}=${callee};${helper}(${local},true)(`],
          [node.start, local, end], [expression.end, ')'], [statement.end, '}'])
      }
    },
  })
  let offset = 0
  const parts: string[] = []
  for (const [at, insertion, resume = at] of edits.sort(([a], [b]) => a - b)) {
    parts.push(source.slice(offset, at), insertion)
    offset = resume
  }
  return parts.join('') + source.slice(offset)
}

/** Capture identities and the presentation hook before executing any project source. */
const environment = ({ roots, inspector }: RestrictedRunMessage, helper: string): string => `const ${helper} = (() => {
  const print = inspect, reference = __reference;
  const declarations = new WeakMap(), descriptions = new WeakMap();
  const lookup = declarations.get.bind(declarations), describe = descriptions.get.bind(descriptions);
  const parse = JSON.parse, stringify = JSON.stringify;
  const proto = Object.freeze(Object.defineProperty(Object.create(null), 'to_json', {
    value() { return parse(describe(this).json); }
  }));
  const register = (root, report) => (value, render, keys, data, heading) => {
    const d = Object.freeze(Object.create(proto, { kind: { value: data?.kind }, path: { value: data?.path } }));
    declarations.set(value, d);
    descriptions.set(d, { json: stringify(data), show: report && keys
      ? () => { if (heading) print(heading); for (let i=0; i<keys.length; i++) reference(keys[i], root); }
      : () => print(render()) });
  };
  ${roots.map(root => `((register) => { ${root.setup ?? ''}\n})(register(${JSON.stringify(root.global)}, ${String(root.report)}));`).join('\n')}
  const view = (...values) => {
    for (let i=0; i<values.length; i++) values[i] = lookup(values[i]) ?? values[i];
    return values.length === 1 ? values[0] : values;
  };
  const show = (...values) => {
    for (let i=0; i<values.length; i++) {
      const value = values[i], info = describe(lookup(value) ?? value);
      if (info) info.show(); else print(typeof value === 'function' ? '[Function]' : value);
    }
  };
  const builtin = ${JSON.stringify({ kind: 'function', path: 'inspect', description: inspector.description, schema: { kind: 'typescript', signatures: inspector.signatures } })};
  register('', false)(view, () => builtin.schema.signatures.join('\\n') + '\\n' + builtin.description, undefined, builtin);
  globalThis.inspect = view;
  return (fn, chain) => fn === view ? show : chain ? () => {} : fn;
})()`

/** One null-prototype object per namespace, with one function per binding member. */
const NAMESPACES = (namespaces: RestrictedRunMessage['namespaces']): string => namespaces.map(({ global, members }) => `globalThis[${JSON.stringify(global)}] = Object.create(null);
for (const name of ${JSON.stringify(members)}) globalThis[${JSON.stringify(global)}][name] = (args) => __call(${JSON.stringify(global)}, name, args);`).join('\n')

/** The error class as the request declares it; every binding rejection is an instance of it. */
const ERROR_CLASS = (errorClass: RestrictedRunMessage['errorClass']): string => `globalThis.ToolCallError = class extends Error {
  constructor(message, toolName) { super(message); this.name = ${JSON.stringify(errorClass?.name ?? 'ToolCallError')}; this[${JSON.stringify(errorClass?.memberNameProperty ?? 'toolName')}] = toolName; }
};`

const post = (message: RestrictedWorkerMessage): void => { parentPort?.postMessage(message) }

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/**
 * Run one program in a fresh QuickJS context and report its completion to the host thread.
 * @param message - The program, bootstrap, bindings, limits, and error class to install.
 * @param QuickJS - The loaded engine module shared by this thread.
 * @returns A promise that settles once the context is disposed; the completion itself is posted, not returned.
 */
export async function run(message: RestrictedRunMessage, QuickJS: QuickJSWASMModule): Promise<void> {
  let project: CompiledProject | undefined
  const helper = `__display_${randomUUID().replaceAll('-', '')}`
  let body = message.program
  if (message.project) {
    try {
      project = compileProject(message.program, message.project, message.roots.map(root => root.declaration), message.inspector.signatures)
    } catch (error) {
      post({ type: 'done', ok: false, error: { message: messageOf(error) } })
      return
    }
    if (message.project.checkOnly) {
      post({ type: 'done', ok: true })
      return
    }
  }
  try {
    if (project) {
      const modules = new Map(Array.from(project.modules, ([name, code]) => [name, displayStatements(code, helper, true)]))
      project = { ...project, modules }
    } else body = displayStatements(body, helper, false)
  } catch (error) {
    post({ type: 'done', ok: false, error: { message: messageOf(error) } })
    return
  }
  const runtime = QuickJS.newRuntime()
  if (project) {
    const { modules, resolve } = project
    runtime.setModuleLoader(name => modules.get(name) ?? { error: new Error('Unavailable virtual module') },
      (base, name) => resolve(base, name) ?? { error: new Error(`Unavailable virtual module: ${name}`) })
  }
  runtime.setMemoryLimit(message.memoryBytes)
  runtime.setMaxStackSize(message.stackBytes)
  const vm = runtime.newContext()
  const globals = vm.global
  const handles: QuickJSHandle[] = []
  const settlements: SettleMessage[] = []
  const members = new Map<number, string>()
  let wake: (() => void) | undefined
  // Functions keep the flag from being narrowed to its initial value: it is set from callbacks.
  let finished = false
  const isDone = (): boolean => finished
  const markDone = (): void => { finished = true }
  let emitted = 0
  const finish = (outcome: RestrictedDoneMessage): void => {
    if (isDone()) return
    markDone()
    post(outcome)
  }
  // Once the program has settled, the interrupt handler stops whatever the
  // guest still runs so the context is disposed from a quiet stack.
  runtime.setInterruptHandler(isDone)
  const onMessage = (incoming: RestrictedHostMessage): void => {
    if (incoming.type !== 'settle') return
    settlements.push(incoming)
    wake?.()
  }
  parentPort?.on('message', onMessage)
  const define = (name: string, fn: (...args: QuickJSHandle[]) => QuickJSHandle | undefined): void => {
    const handle = vm.newFunction(name, fn)
    vm.setProp(globals, name, handle)
    handles.push(handle)
  }
  define('__invoke', (id, space, name, args) => {
    if (isDone()) return undefined
    const callId = vm.getNumber(id)
    const member = vm.getString(name)
    members.set(callId, member)
    post({ type: 'call', id: callId, space: vm.getString(space), name: member, args: JSON.parse(vm.getString(args)) })
    return undefined
  })
  define('__emit', (text) => {
    if (isDone()) return undefined
    const chunk = vm.getString(text)
    emitted += Buffer.byteLength(chunk)
    if (emitted > message.maxOutputBytes) {
      finish({ type: 'done', ok: false, error: { message: `inspect output exceeded ${message.maxOutputBytes} bytes`, name: 'OutputLimitError' } })
      return undefined
    }
    post({ type: 'inspect', text: chunk })
    return undefined
  })
  const references = new Set<string>()
  define('__reference', (handle, space?: QuickJSHandle) => {
    const key = vm.getString(handle)
    const root = space ? vm.getString(space) : ''
    const id = `${root}:${key}`
    if (!references.has(id)) {
      references.add(id)
      post({ type: 'reference', root, key })
    }
    return undefined
  })
  define('__report', (ok, payload, kind) => {
    if (isDone()) return undefined
    if (vm.getNumber(ok) === 1) {
      const value = vm.getString(payload)
      finish({ type: 'done', ok: true, ...value === UNDEFINED_COMPLETION ? {} : { value } })
    }
    else {
      const at = project?.location(vm.getString(kind))
      finish({ type: 'done', ok: false, error: { message: (at ? `${at}: ` : '') + vm.getString(payload) } })
    }
    return undefined
  })
  /** Evaluate guest code; a throw becomes the run's outcome. */
  const evaluate = (source: string): boolean => {
    if (isDone()) return false
    try {
      vm.unwrapResult(vm.evalCode(source)).dispose()
      return true
    } catch (error: unknown) {
      finish({ type: 'done', ok: false, error: { message: messageOf(error) } })
      return false
    }
  }
  const settle = (incoming: SettleMessage): void => {
    const hook = vm.getProp(globals, '__settle')
    const args = [
      vm.newNumber(incoming.id),
      incoming.ok ? vm.true : vm.false,
      vm.newString(incoming.ok ? incoming.value === undefined ? UNDEFINED_COMPLETION : JSON.stringify(incoming.value) : ''),
      vm.newString(incoming.error?.message ?? ''),
      vm.newString(incoming.error === undefined ? '' : members.get(incoming.id) ?? ''),
    ]
    try {
      vm.unwrapResult(vm.callFunction(hook, vm.undefined, args)).dispose()
    } catch (error: unknown) {
      finish({ type: 'done', ok: false, error: { message: messageOf(error) } })
    } finally {
      for (const arg of args) arg.dispose()
      hook.dispose()
    }
  }
  const prepared = evaluate(ERROR_CLASS(message.errorClass))
    && evaluate(PRELUDE)
    && (message.namespaces.length === 0 || evaluate(NAMESPACES(message.namespaces)))
    && (message.roots.length === 0 || evaluate(environment(message, helper)))
    && (message.bootstrap === undefined || evaluate(message.bootstrap))
    && (message.roots.length > 0 || evaluate(environment(message, helper)))
    && evaluate('delete globalThis.__reference')
  if (prepared) {
    try {
      const program = vm.unwrapResult(project
        ? vm.evalCode('import("./main.js").then(entry => entry.default)', '/src/entry.js', { type: 'global' })
        : vm.evalCode(body))
      const then = vm.getProp(program, 'then')
      const ok = vm.getProp(globals, '__ok')
      const failed = vm.getProp(globals, '__err')
      vm.unwrapResult(vm.callFunction(then, program, [ok, failed])).dispose()
      handles.push(then, ok, failed, program)
      while (!isDone()) {
        try {
          if (vm.unwrapResult(runtime.executePendingJobs()) === 0 && settlements.length === 0) {
            await new Promise<void>((resolve) => { wake = resolve })
            wake = undefined
          }
        } catch (error: unknown) {
          finish({ type: 'done', ok: false, error: { message: messageOf(error) } })
          break
        }
        if (isDone()) break
        while (settlements.length > 0 && !isDone()) settle(settlements.shift() as SettleMessage)
      }
    } catch (error: unknown) {
      finish({ type: 'done', ok: false, error: { message: messageOf(error) } })
    }
  }
  parentPort?.off('message', onMessage)
  for (const handle of handles) handle.dispose()
  vm.dispose()
  runtime.dispose()
}

/** The shared QuickJS module, loaded once per thread. */
let QuickJS: Promise<QuickJSWASMModule> | undefined

parentPort?.on('message', (message: RestrictedHostMessage) => {
  if (message.type !== 'run') return
  QuickJS ??= getQuickJS()
  void QuickJS.then(module => run(message, module), (error: unknown) => {
    post({ type: 'done', ok: false, error: { message: error instanceof Error ? error.message : String(error) } })
  })
})
