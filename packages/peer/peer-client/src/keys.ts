/** Initiator signing identity: the home's P-256 identity key under `peers/identity.pem`, the one key every peer role shares. */

import { ensureIdentityKey, identityKeyPath } from '@deepseek-ai/dsh-peer-protocol'
import type { IdentityKey } from '@deepseek-ai/dsh-peer-protocol'

/** Public material exported for enrollment and bound into every proof, challenge, and link consent. */
export interface PeerKeyMaterial extends IdentityKey {
  /** Sign one UTF-8 challenge payload as base64url IEEE-P1363 ECDSA/SHA-256; the same operation as {@link IdentityKey.sign}.
   * @param payload - challenge payload to sign.
   * @returns the detached signature.
   */
  signChallenge(payload: string): Promise<string>
}

/**
 * Resolve the identity key path inside one home.
 * @param home - absolute Harness home directory.
 * @returns the `peers/identity.pem` path.
 */
export function peerIdentityKeyPath(home: string): string {
  return identityKeyPath(home)
}

/**
 * Load the home's identity key, minting it only when no key file exists.
 * A present key is never replaced: one that cannot be read is `STORE_FAILED`, and one that holds no EC key is
 * `CORRUPT_INSTANCE`; both stay as they are, because every counterpart pins the public half.
 * @param home - absolute Harness home directory.
 * @returns the key's public material and signing callbacks.
 * @throws a {@link PeerError} with `STORE_FAILED` when the key cannot be read or minted; with `CORRUPT_INSTANCE` for a
 *   present but unusable key.
 */
export async function ensurePeerIdentityKey(home: string): Promise<PeerKeyMaterial> {
  const key = await ensureIdentityKey(home)
  return { ...key, signChallenge: payload => key.sign(payload) }
}
