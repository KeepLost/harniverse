/** The home's identity key: minted once, loaded thereafter, and never replaced when it cannot be read. */
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureIdentityKey } from '../src/keys.ts'
import { cleanup, temporary } from './harness.ts'

afterEach(cleanup)

describe('the identity key', () => {
  it('is minted once, owner-only, and loaded unchanged afterwards', async () => {
    const home = await temporary()
    const first = await ensureIdentityKey(home)
    const mode = (await stat(join(home, 'peers', 'identity.pem'))).mode & 0o777
    // Windows reports the umask-derived mode for every file; owner-only bits are a POSIX fact.
    if (process.platform !== 'win32') expect(mode).toBe(0o600)
    expect((await ensureIdentityKey(home)).publicKey).toBe(first.publicKey)
    expect(verifyPeerSignature(first.publicKey, 'a message', await first.sign('a message'))).toBe(true)
  })

  it('is never replaced when the file cannot be read or does not hold an EC key', async () => {
    const blocked = await temporary()
    await mkdir(join(blocked, 'peers', 'identity.pem'), { recursive: true })
    await expect(ensureIdentityKey(blocked)).rejects.toThrow()
    const rsa = await temporary()
    await mkdir(join(rsa, 'peers'), { recursive: true })
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    await writeFile(join(rsa, 'peers', 'identity.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }))
    await expect(ensureIdentityKey(rsa)).rejects.toThrow(/not an EC key/)
  })
})
