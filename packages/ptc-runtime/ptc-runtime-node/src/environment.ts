/** Startup variables required by native executables before model evaluation. */

/** Selector that makes the Desktop executable run as Node; the host keeps it to start the bootstrap. */
const ELECTRON_NODE_SELECTOR = 'ELECTRON_RUN_AS_NODE'

/** Warnings that the runtime itself triggers in the child, which would otherwise appear in program output. */
const RUNTIME_WARNINGS = new Set([
  'vm.USE_MAIN_CONTEXT_DEFAULT_LOADER is an experimental feature and might change at any time',
  'stripTypeScriptTypes is an experimental feature and might change at any time',
])

function withoutRuntimeWarning(emitWarning: typeof process.emitWarning): typeof process.emitWarning {
  return function (this: unknown, warning: string | Error, ...rest: unknown[]): void {
    const message = typeof warning === 'string' ? warning : warning instanceof Error ? warning.message : undefined
    if (message !== undefined && RUNTIME_WARNINGS.has(message)) return
    Reflect.apply(emitWarning, this, [warning, ...rest])
  }
}

/**
 * Drop warnings that the runtime itself triggers in the child, which would otherwise appear in program output; other warnings still print.
 * @param state - Child process whose `emitWarning` is wrapped; structural test doubles without it stay unchanged.
 */
export function filterRuntimeWarnings(state: { emitWarning?: typeof process.emitWarning }): void {
  if (state.emitWarning !== undefined) state.emitWarning = withoutRuntimeWarning(state.emitWarning)
}

/**
 * Run a synchronous host call without printing the runtime's own experimental-feature warnings.
 * @param call - Synchronous work, such as type stripping, that may emit such a warning on first use.
 * @returns The call's result; `process.emitWarning` is restored before returning or rethrowing.
 */
export function quietRuntimeCall<T>(call: () => T): T {
  // oxlint-disable-next-line typescript/unbound-method -- The original method is restored unchanged after the call.
  const emitWarning = process.emitWarning
  // The replacement exists only during this synchronous call, so no other code observes it.
  process.emitWarning = withoutRuntimeWarning(emitWarning)
  try {
    return call()
  } finally {
    process.emitWarning = emitWarning
  }
}

/**
 * Remove the Electron node selector from the program's environment before model code runs: it
 * describes how the harness started this process, not a fact of the user's environment. Every
 * other variable stays exactly as inherited, credentials included.
 * @param state - Native child process in production, or isolated state in in-process tests.
 */
export function dropElectronSelector(state: { env: NodeJS.ProcessEnv }): void {
  Reflect.deleteProperty(state.env, ELECTRON_NODE_SELECTOR)
}
