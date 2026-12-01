/** Production transport of the synthesizer; suites replace `fetch` to script the service. */
import type { FetchLike } from './types.ts'

/** The transport the registered provider uses. */
export const internals: { fetch: FetchLike } = { fetch: (url, init) => fetch(url, init) }
