/**
 * Decode slice contract shared by the Zstandard decoders and the readers that
 * consume their plaintext.
 * @module dsh-session-persistence-jsonl/zstd-slice
 */

/** Upper bound of one decode slice's plaintext, in bytes: one turn of decoding plus JSONL parsing stays short. */
export const ZSTD_DECODE_SLICE_BYTES = 1024 * 1024

/** One decode slice of a frame's plaintext. */
export interface ZstdDecodeSlice {
  /** Plaintext bytes, valid only until the iterator advances. */
  readonly plaintext: Buffer
  /** Whether this slice ends its frame. */
  readonly endOfFrame: boolean
}
