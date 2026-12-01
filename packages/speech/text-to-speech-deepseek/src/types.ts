/** Injectable transport of the synthesizer; suites replace it, production uses the global fetch. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>
