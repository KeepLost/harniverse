/** The home's P-256 identity key: the same `peers/identity.pem` instance pairing uses, read here only when a root must sign. */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Public material of the home's identity key. */
export interface IdentityKey {
  /** Base64url DER SubjectPublicKeyInfo. */
  readonly publicKey: string
  /** Sign one UTF-8 message as base64url IEEE-P1363 ECDSA/SHA-256. */
  sign(message: string): Promise<string>
}

/**
 * Load the home's identity key, minting it only when the file is absent.
 * A present but unreadable key fails instead of being replaced: paired peers and network nodes pin this key.
 * @param home - absolute Harness home directory.
 * @returns the key's public material and signing callback.
 * @throws the filesystem error of an unreadable present key.
 */
export async function ensureIdentityKey(home: string): Promise<IdentityKey> {
  const target = join(home, 'peers', 'identity.pem')
  const present = await readFile(target, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  const pem = present ?? (await mint(target))
  const privateKey = createPrivateKey(pem)
  if (privateKey.asymmetricKeyType !== 'ec') throw new Error('network-authority: the identity key is not an EC key')
  return {
    publicKey: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: message => Promise.resolve(sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')),
  }
}

/** Mint one P-256 key and persist it owner-only through a staged rename, so a crash never leaves a partial key. */
async function mint(target: string): Promise<string> {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const staging = `${target}.${process.pid.toString(36)}.tmp`
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await writeFile(staging, pem, { mode: 0o600 })
  await rename(staging, target)
  return pem
}
