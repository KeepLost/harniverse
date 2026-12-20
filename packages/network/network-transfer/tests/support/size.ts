/** The size seam of the stream test: three small chunks by default, the bytes a CI lane names for a large stream. */

/** Whether a CI lane named a large stream with `DSH_TRANSFER_LARGE_BYTES`. */
export const LARGE = process.env.DSH_TRANSFER_LARGE_BYTES !== undefined && process.env.DSH_TRANSFER_LARGE_BYTES !== ''

/** The chunk grid the stream test runs with: the shipped default for a large stream, a small one otherwise. */
export const STREAM_CHUNK_BYTES = LARGE ? 4_194_304 : 4096

/** How long the stream test may take: an hour for a multi-gigabyte stream, the suite default otherwise. */
export const STREAM_TIMEOUT_MS = LARGE ? 3_600_000 : undefined

/**
 * The bytes of the stream test's object.
 * @param chunkBytes - the chunk grid the test runs with.
 * @returns three chunks by default, or exactly `DSH_TRANSFER_LARGE_BYTES`.
 */
export function streamBytes(chunkBytes: number): number {
  if (!LARGE) return 3 * chunkBytes
  const bytes = Number(process.env.DSH_TRANSFER_LARGE_BYTES)
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('DSH_TRANSFER_LARGE_BYTES must be a non-negative safe integer')
  return bytes
}
