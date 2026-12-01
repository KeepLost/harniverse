/** Injectable transport of the recognizer; suites replace it, production uses the global fetch. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>
