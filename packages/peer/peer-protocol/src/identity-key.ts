/**
 * The home's P-256 identity key under `peers/identity.pem`: the one key paired peers and network nodes pin.
 * A present key is never replaced, because every counterpart holds its public half.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { PeerError } from './errors.ts'

/** Public material of one home's identity key. */
export interface IdentityKey {
  /** Base64url DER SubjectPublicKeyInfo. */
  readonly publicKey: string
  /**
   * Sign one UTF-8 message as base64url IEEE-P1363 ECDSA/SHA-256.
   * @param message - the exact text to sign.
   * @returns the detached signature.
   */
  sign(message: string): Promise<string>
}

/**
 * Resolve the identity key path inside one home.
 * @param home - absolute Harness home directory.
 * @returns the `peers/identity.pem` path.
 */
export function identityKeyPath(home: string): string {
  return join(home, 'peers', 'identity.pem')
}

/**
 * Read the home's identity key.
 * @param home - absolute Harness home directory.
 * @returns the key, or `undefined` when no key file exists yet.
 * @throws a {@link PeerError} with `STORE_FAILED` for a present key that cannot be read, or with
 *   `CORRUPT_INSTANCE` for one that holds no EC key.
 */
export async function readIdentityKey(home: string): Promise<IdentityKey | undefined> {
  let pem: string | undefined
  try {
    pem = await readFile(identityKeyPath(home), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw storeFailure(error)
  }
  return pem === undefined ? undefined : keyOf(pem)
}

/**
 * Load the home's identity key, minting it only when the file is absent.
 * @param home - absolute Harness home directory.
 * @returns the key's public material and signing callback.
 * @throws a {@link PeerError} with `STORE_FAILED` when a missing key cannot be minted or a present one cannot be
 *   read; a present but unusable key is reported as `CORRUPT_INSTANCE` and left in place.
 */
export async function ensureIdentityKey(home: string): Promise<IdentityKey> {
  const present = await readIdentityKey(home)
  return present ?? keyOf(await mintIdentityKey(home))
}

/**
 * Mint one P-256 key and persist it owner-only through a staged rename, so a crash never leaves a partial key.
 * @param home - absolute Harness home directory.
 * @returns the persisted PKCS#8 PEM body.
 * @throws a {@link PeerError} with `STORE_FAILED` when the key cannot be written.
 */
export async function mintIdentityKey(home: string): Promise<string> {
  const target = identityKeyPath(home)
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const staging = `${target}.${process.pid.toString(36)}.tmp`
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(staging, pem, { mode: 0o600 })
    await rename(staging, target)
  } catch (error) {
    // The staged key never becomes the identity: leaving a complete private key beside a failed rename would mint nothing.
    await unlink(staging).catch(() => undefined)
    throw storeFailure(error)
  }
  return pem
}

function keyOf(pem: string): IdentityKey {
  let privateKey: ReturnType<typeof createPrivateKey>
  try {
    privateKey = createPrivateKey(pem)
  } catch {
    // createPrivateKey throws on malformed PEM; the key is as unusable as one of the wrong kind.
    throw new PeerError('CORRUPT_INSTANCE', 'identity key is not an EC key')
  }
  if (privateKey.asymmetricKeyType !== 'ec') throw new PeerError('CORRUPT_INSTANCE', 'identity key is not an EC key')
  return {
    publicKey: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: message => Promise.resolve(
      sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')),
  }
}

function storeFailure(error: unknown): PeerError {
  return new PeerError('STORE_FAILED', error instanceof Error ? error.name : 'identity key I/O failed')
}
