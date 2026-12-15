/** Shared agent-loop scheduler defaults.
 * @module dsh-agent-loop/constants
 */

/** Default maximum in-flight parallel-safe calls per agent step. */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10

/** Default number of consecutive replies the loop continues after the output cap cuts them off. */
export const DEFAULT_MAX_TOKEN_CONTINUATIONS = 4
