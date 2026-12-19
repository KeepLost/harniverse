/** The home's P-256 identity key: minted once, owner-only, loaded unchanged, and never replaced by an unusable file. */

import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ensureIdentityKey,
  identityKeyPath,
  mintIdentityKey,
  readIdentityKey,
  verifyPeerSignature,
} from '../src/index.ts'

/** What every key read raises while it is set, in place of the file system's own error; `undefined` reads the real file. */
const control = vi.hoisted(() => ({ thrown: undefined as unknown }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (control.thrown !== undefined) throw control.thrown
      return actual.readFile(...args)
    },
  }
})

const directories: string[] = []
afterEach(async () => {
  control.thrown = undefined
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function home(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'peer-identity-key-'))
  directories.push(path)
  return path
}

/** The permission bits one path carries. */
const modeOf = async (path: string): Promise<number> => (await stat(path)).mode & 0o777

/** The public half of one persisted private key, in the form counterparts pin. */
function publicHalf(pem: string): string {
  return createPublicKey(createPrivateKey(pem)).export({ type: 'spki', format: 'der' }).toString('base64url')
}

describe('identityKeyPath', () => {
  it('names `peers/identity.pem` inside the home, which is where the minted key lands', async () => {
    const root = await home()
    expect(identityKeyPath(root)).toBe(join(root, 'peers', 'identity.pem'))
    const minted = await ensureIdentityKey(root)
    expect(await readFile(identityKeyPath(root), 'utf8')).toMatch(/^-----BEGIN PRIVATE KEY-----/)
    const loaded = await readIdentityKey(root)
    if (loaded === undefined) throw new Error('the key was not read back from its path')
    expect(loaded.publicKey).toBe(minted.publicKey)
    const message = 'dsh-peer-link/1:01234567-89ab-cdef-0123-456789abcdef'
    expect(verifyPeerSignature(loaded.publicKey, message, await loaded.sign(message))).toBe(true)
  })
})

describe('readIdentityKey', () => {
  it('returns undefined only while the key file is absent', async () => {
    const root = await home()
    expect(await readIdentityKey(root)).toBeUndefined()
    await mkdir(join(root, 'peers'), { recursive: true })
    expect(await readIdentityKey(root)).toBeUndefined()
    const pem = await mintIdentityKey(root)
    expect(await readFile(identityKeyPath(root), 'utf8')).toBe(pem)
    const loaded = await readIdentityKey(root)
    if (loaded === undefined) throw new Error('the minted key was not read back')
    expect(loaded.publicKey).toBe(publicHalf(pem))
  })

  it('reports STORE_FAILED for a present key it cannot read, such as a directory in the key\'s place', async () => {
    const root = await home()
    await mkdir(identityKeyPath(root), { recursive: true })
    await expect(readIdentityKey(root)).rejects.toMatchObject({ reason: 'STORE_FAILED' })
    await expect(readIdentityKey(root)).rejects.toThrowError(/^peer: STORE_FAILED \(\w+\)$/)
  })

  it('reports STORE_FAILED with a fixed detail when the read fails without an Error object', async () => {
    control.thrown = 'the disk went away'
    await expect(readIdentityKey(await home())).rejects.toMatchObject({
      reason: 'STORE_FAILED',
      message: 'peer: STORE_FAILED (identity key I/O failed)',
    })
  })
})

describe('mintIdentityKey', () => {
  it('persists one fresh P-256 key at every call and returns the persisted PEM', async () => {
    const root = await home()
    const first = await mintIdentityKey(root)
    const second = await mintIdentityKey(root)
    expect(second).not.toBe(first)
    expect(await readFile(identityKeyPath(root), 'utf8')).toBe(second)
    expect(await readIdentityKey(root)).toMatchObject({ publicKey: publicHalf(second) })
  })

  it('fails with STORE_FAILED and writes nothing when the key directory cannot be created', async () => {
    const root = await home()
    const blocker = join(root, 'peers')
    await writeFile(blocker, 'a plain file in the key directory\'s place')
    await expect(mintIdentityKey(root)).rejects.toMatchObject({ reason: 'STORE_FAILED' })
    await expect(mintIdentityKey(root)).rejects.toThrowError(/^peer: STORE_FAILED \(\w+\)$/)
    expect(await readFile(blocker, 'utf8')).toBe('a plain file in the key directory\'s place')
    expect(await readdir(root)).toEqual(['peers'])
  })
})

describe('ensureIdentityKey', () => {
  it('mints one owner-only P-256 key on first use and loads the same key unchanged afterwards', async () => {
    const root = await home()
    const first = await ensureIdentityKey(root)
    const pem = await readFile(identityKeyPath(root), 'utf8')
    expect(pem).toMatch(/^-----BEGIN PRIVATE KEY-----/)
    expect(await readdir(join(root, 'peers'))).toEqual(['identity.pem'])
    if (process.platform !== 'win32') {
      expect(await modeOf(identityKeyPath(root))).toBe(0o600)
      expect(await modeOf(join(root, 'peers'))).toBe(0o700)
    }
    const pinned = createPublicKey({ key: Buffer.from(first.publicKey, 'base64url'), format: 'der', type: 'spki' })
    expect(pinned.asymmetricKeyType).toBe('ec')
    expect(pinned.asymmetricKeyDetails?.namedCurve).toBe('prime256v1')
    expect(first.publicKey).toBe(publicHalf(pem))
    const message = 'dsh-peer-link/1:01234567-89ab-cdef-0123-456789abcdef'
    expect(verifyPeerSignature(first.publicKey, message, await first.sign(message))).toBe(true)
    const second = await ensureIdentityKey(root)
    expect(second.publicKey).toBe(first.publicKey)
    expect(await readFile(identityKeyPath(root), 'utf8')).toBe(pem)
  })

  it('fails with STORE_FAILED, writing nothing, when a present key cannot be read', async () => {
    const root = await home()
    await mkdir(identityKeyPath(root), { recursive: true })
    await expect(ensureIdentityKey(root)).rejects.toMatchObject({ reason: 'STORE_FAILED' })
    expect(await readdir(join(root, 'peers'))).toEqual(['identity.pem'])
    expect((await stat(identityKeyPath(root))).isDirectory()).toBe(true)
  })

  it('leaves an RSA key, a key of another kind, a public key, and garbage in place, refusing each as CORRUPT_INSTANCE', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
    const ed25519 = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })
    const publicOnly = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' })
    const root = await home()
    await mkdir(join(root, 'peers'), { recursive: true })
    for (const pem of [rsa, ed25519, publicOnly, 'not a pem at all', '']) {
      await writeFile(identityKeyPath(root), pem)
      await expect(readIdentityKey(root)).rejects.toMatchObject({
        reason: 'CORRUPT_INSTANCE',
        message: 'peer: CORRUPT_INSTANCE (identity key is not an EC key)',
      })
      await expect(ensureIdentityKey(root)).rejects.toThrowError(/not an EC key/)
      expect(await readFile(identityKeyPath(root), 'utf8')).toBe(pem)
    }
  })
})
