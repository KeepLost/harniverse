/** Deployment configuration of the plugin-reference resolver. */

/** Most plugins one message may cite; the rest are counted in the context. */
export const MAX_REFERENCES = 8
/** Most rows of one cited package the context lists. */
export const MAX_ROWS = 12
/** Most candidates one `@` menu query returns. */
export const DEFAULT_CANDIDATE_LIMIT = 20

/** Plugin-reference deployment configuration. */
export interface Config {
  /** Most plugins one message cites before the context counts the rest as omitted. */
  readonly maxReferences: number
  /** Most candidates one `@` menu query returns. */
  readonly candidateLimit: number
}
