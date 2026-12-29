/**
 * Exhaustiveness guard for the closed unions the delegation admission switches over.
 * @module @deepseek-ai/dsh-subagent/never
 */

/**
 * Mark an unreachable closed-union branch.
 * @param value - the impossible value; typed `never` so a new variant fails compilation.
 * @returns never: it always throws, naming the offending value.
 */
/* v8 ignore next -- the closed-union guard is unreachable by construction; its call site is ignored at the switch. */
export function assertNever(value: never): never {
  throw new Error(`subagent: unreachable variant ${JSON.stringify(value)}`)
}
