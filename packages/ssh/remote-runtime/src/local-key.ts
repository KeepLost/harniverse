/** The local session key a managed service boots from, so it never depends on an owner being connected. */
import { open } from 'node:fs/promises'
import type { EncryptedCredentialProvider } from '@deepseek-ai/dsh-credentials-encrypted'

/** Environment variable naming the file that holds a managed service's local session key. */
export const LOCAL_KEY_FILE_ENV = 'DSH_REMOTE_LOCAL_KEY_FILE'

/** Longest key file read: the key is 43 characters, so anything past this prefix is not one. */
const MAX_KEY_FILE_BYTES = 4096

/**
 * Read the first bytes of the key file and trim the whitespace around the key.
 * @param file - the file the environment named.
 * @returns the trimmed text.
 * @throws the filesystem error of a file that cannot be opened or read.
 */
async function readKeyFile(file: string): Promise<string> {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(MAX_KEY_FILE_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, MAX_KEY_FILE_BYTES, 0)
    return buffer.toString('utf8', 0, bytesRead).trim()
  } finally {
    await handle.close()
  }
}

/**
 * Open the credential store with the local key file of a managed service.
 * The file holds the encrypted provider's canonical unpadded base64url of 32 random bytes; a store that does not
 * exist yet opens empty for any well-formed key, and a present one opens only for the key that encrypted it.
 * @param provider - the encrypted provider of this boot.
 * @param env - the environment holding {@link LOCAL_KEY_FILE_ENV}.
 * @returns the reason the store stayed locked, or `undefined` once it is open.
 */
export async function unlockLocally(
  provider: EncryptedCredentialProvider, env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const file = env[LOCAL_KEY_FILE_ENV]
  if (file === undefined) return `${LOCAL_KEY_FILE_ENV} is not set`
  let key: string
  try {
    key = await readKeyFile(file)
  } catch (error) {
    // Swallows the unreadable file only: the provider stays locked and the read failure is the reason.
    return `${file} cannot be read: ${String(error)}`
  }
  try {
    await provider.unlock(key)
  } catch (error) {
    // Swallows the refused key only: the provider stays locked and its refusal is the reason.
    return `${file} does not open the credential store: ${String(error)}`
  }
  return undefined
}
