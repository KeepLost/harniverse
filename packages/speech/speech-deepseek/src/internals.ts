/** Production transport of the recognizer; suites replace `fetch` to script the service. */
import type { FetchLike } from './types.ts'

/** The transport the registered recognizer uses. */
export const internals: { fetch: FetchLike } = { fetch: (url, init) => fetch(url, init) }
