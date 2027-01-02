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
import { getQuickJS } from 'quickjs-emscripten'
import type { QuickJSHandle, QuickJSWASMModule } from 'quickjs-emscripten'
import type { PtcProject } from '@deepseek-ai/dsh-ptc-runtime'
import { compileProject, type CompiledProject } from './project.ts'

/** What the host thread asks one run to evaluate. */
export interface RestrictedRunMessage {
  readonly type: 'run'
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

/** Capture a single private inspection table before executing any project source. */
const environment = (roots: RestrictedRunMessage['roots']): string => `(() => {
  const print = inspect, reference = __reference;
  const descriptions = new WeakMap();
  const lookup = descriptions.get.bind(descriptions);
  const register = (root, report) => (value, describe, keys) => {
    descriptions.set(value, report && keys
      ? () => { for (let i=0; i<keys.length; i++) reference(keys[i], root); }
      : () => print(describe()));
  };
  ${roots.map(root => `((register) => { ${root.setup ?? ''}\n})(register(${JSON.stringify(root.global)}, ${String(root.report)}));`).join('\n')}
  globalThis.inspect = (...values) => {
    for (const value of values) {
      const show = lookup(value);
      if (show) show(); else print(value);
    }
  };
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
  if (message.project) {
    try {
      project = compileProject(message.program, message.project, message.roots.map(root => root.declaration))
    } catch (error) {
      post({ type: 'done', ok: false, error: { message: messageOf(error) } })
      return
    }
    if (message.project.checkOnly) {
      post({ type: 'done', ok: true })
      return
    }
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
    && (message.roots.length === 0 || evaluate(environment(message.roots)))
    && (message.bootstrap === undefined || evaluate(message.bootstrap))
    && evaluate('delete globalThis.__reference')
  if (prepared) {
    try {
      const program = vm.unwrapResult(project
        ? vm.evalCode('import("./main.js").then(entry => entry.default)', '/src/entry.js', { type: 'global' })
        : vm.evalCode(message.program))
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
