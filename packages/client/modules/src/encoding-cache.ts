/**
 * Content-addressed store of compressed wire encodings. One file per encoding
 * is named by the SHA-1 of the plain bytes it encodes, under the system
 * temporary directory, so a Host that restarts over unchanged client bundles
 * reads the encodings of its previous run instead of compressing them again.
 * @module
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { brotliCompress, gzip } from 'node:zlib'

/** The two transport encodings a wire artifact carries. */
export type Encoding = 'br' | 'gzip'

/**
 * Where the encoding store lives: the system temporary directory, so another
 * user's entry is read when it is readable and a store this process cannot
 * write is skipped. `directory` is replaced only by same-package tests.
 */
export const encodingStore: { directory: () => string } = {
  directory: () => join(tmpdir(), 'dsh-client-encodings'),
}

/** The store file of one encoding of exactly these plain bytes. */
function cachePath(plain: Buffer, encoding: Encoding): string {
  const digest = createHash('sha1').update(plain).digest('hex')
  return join(encodingStore.directory(), `${digest}.${encoding === 'br' ? 'br' : 'gz'}`)
}

/** Read one stored encoding; a missing or unreadable entry is no entry. */
async function readStored(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch {
    return undefined
  }
}

/** Compress `plain` off the main thread. */
function compress(encoding: Encoding, plain: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, body?: Buffer): void => {
      if (error !== null || body === undefined) {
        reject(error ?? new Error('the compression returned no body'))
        return
      }
      resolve(body)
    }
    if (encoding === 'br') brotliCompress(plain, done)
    else gzip(plain, done)
  })
}

/** Store one encoding under its final name only once its bytes are complete. */
async function store(path: string, body: Buffer): Promise<void> {
  const partial = `${path}.${process.pid}.partial`
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(partial, body, { mode: 0o600 })
  await rename(partial, path)
}

/**
 * Resolve one wire encoding of `plain`: the stored encoding of exactly these
 * bytes when the store holds one, else a fresh compression that is stored for
 * the next run.
 * @param plain - the bytes the encoding must decode to.
 * @param encoding - the transport encoding to resolve.
 * @param onStoreFailure - reports a store that could not be written; the encoding is served regardless.
 * @returns the encoded bytes.
 * @throws the compression error when compressing fails.
 */
export async function encoded(
  plain: Buffer,
  encoding: Encoding,
  onStoreFailure: (error: unknown) => void,
): Promise<Buffer> {
  const path = cachePath(plain, encoding)
  const stored = await readStored(path)
  if (stored !== undefined) return stored
  const body = await compress(encoding, plain)
  try {
    await store(path, body)
  } catch (error) {
    onStoreFailure(error)
  }
  return body
}
