/**
 * Host-side owner identity (storage domain `chat_owner_identity`): the
 * bindings that say which platform user is the owner, one per
 * `platform:userId`, and the one-time pairing codes that create them. The
 * embedded bridge and the standalone `dsh chat` share this one record through
 * the `chatBots` Remote. A code is ten Crockford base32 characters (50 bits)
 * drawn from the system CSPRNG, only its SHA-256 is stored, and it lives for
 * fifteen minutes.
 * @module @deepseek-ai/dsh-chat-manager/identity
 */

import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { ChatBotError, OwnerCodeError } from './errors.ts'

/** Lifetime of an owner pairing code, in ms. */
const OWNER_CODE_TTL_MS = 15 * 60_000

/** Longest platform id a binding records. */
const MAX_PLATFORM_LENGTH = 64
/** Longest platform user id a binding records. */
const MAX_USER_ID_LENGTH = 256
/** Longest display name a binding records. */
const MAX_DISPLAY_NAME_LENGTH = 256
/** Longest accepted spelling of a pairing code; the canonical form has ten characters. */
const MAX_CODE_LENGTH = 64

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
/** The canonical form of a pairing code: ten characters of {@link CODE_ALPHABET}. */
const CANONICAL_CODE = /^[0-9A-HJKMNP-TV-Z]{10}$/u

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u

const bindingSchema = z.object({
  platform: z.string().min(1).max(MAX_PLATFORM_LENGTH),
  userId: z.string().min(1).max(MAX_USER_ID_LENGTH),
  displayName: z.string().min(1).max(MAX_DISPLAY_NAME_LENGTH).optional(),
  boundAt: z.number().int().nonnegative(),
})

/** One owner binding: a platform user that is the owner, and when the binding was made. */
export type OwnerBinding = z.infer<typeof bindingSchema>

/** What one outstanding pairing code stores: its absolute expiry. */
const codeRecordSchema = z.object({ expiresAt: z.number().int().nonnegative() })

/** Durable owner identity: the bindings and the outstanding pairing codes. */
const ownerIdentityDomainSpec = defineDomain({
  name: 'chat_owner_identity',
  version: 1,
  tables: {
    bindings: domainTable<string, OwnerBinding>(bindingSchema),
    codes: domainTable<string, z.infer<typeof codeRecordSchema>>(codeRecordSchema),
  },
})

type OwnerIdentityDomain = Domain<typeof ownerIdentityDomainSpec>

/** The platform user a redeemed pairing code binds. */
interface OwnerIdentity {
  platform: string
  userId: string
  displayName?: string
}

/**
 * The key of one platform identity.
 * @param platform - adapter platform id.
 * @param userId - platform user id.
 * @returns the `platform:userId` key.
 */
export function bindingKey(platform: string, userId: string): string {
  return `${platform}:${userId}`
}

/**
 * Reduce a typed code to its canonical form: case-insensitive, `I` and `L`
 * read as 1, `O` as 0, whitespace and dashes ignored.
 */
function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/gu, '').replace(/[IL]/gu, '1').replace(/O/gu, '0')
}

/**
 * Hash a code for storage and lookup.
 * @param input - a code in any accepted spelling.
 * @returns lowercase hex SHA-256 of the canonical form.
 */
function hashCode(input: string): string {
  return createHash('sha256').update(normalizeCode(input)).digest('hex')
}

/** Draw a one-time code from 50 random bits, formatted `XXXXX-XXXXX`. */
function generateCode(): string {
  const characters = Array.from(randomBytes(10), byte => CODE_ALPHABET.charAt(byte & 31))
  return `${characters.slice(0, 5).join('')}-${characters.slice(5).join('')}`
}

function identityText(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || value.trim().length < 1 || value.length > max || CONTROL_CHARACTERS.test(value)) {
    throw new ChatBotError('invalid-input', `${label}需为 1 到 ${String(max)} 个字符，且不含控制字符`)
  }
  return value
}

/**
 * Owner bindings and pairing codes over one storage domain. The domain's
 * write chain makes a code single-use; callers serialize everything else.
 */
export class OwnerIdentityStore {
  private domain: OwnerIdentityDomain | undefined

  /**
   * Open the durable identity domain.
   * @param storage - the Host storage facility.
   */
  async open(storage: DomainFacility): Promise<void> {
    this.domain = await storage.open(ownerIdentityDomainSpec)
  }

  /** Close the identity domain and release its backend unit; an unopened store closes to nothing. */
  async close(): Promise<void> {
    await this.domain?.close()
  }

  /**
   * Issue a one-time owner pairing code.
   * @returns the plaintext code, shown exactly once, and its absolute expiry in ms since the epoch.
   */
  async issueCode(): Promise<{ code: string; expiresAt: number }> {
    const code = generateCode()
    const expiresAt = Date.now() + OWNER_CODE_TTL_MS
    await this.requireDomain().table('codes').put(hashCode(code), { expiresAt })
    return { code, expiresAt }
  }

  /**
   * List the owner bindings, oldest first.
   * @returns every binding, detached from the domain's records.
   */
  list(): OwnerBinding[] {
    return [...this.requireDomain().table('bindings').entries()]
      .map(([, binding]) => ({ ...binding }))
      .sort((left, right) => left.boundAt - right.boundAt
        || bindingKey(left.platform, left.userId).localeCompare(bindingKey(right.platform, right.userId)))
  }

  /**
   * Revoke one owner binding.
   * @param key - the {@link bindingKey} of the binding.
   * @returns false when no binding has that key.
   */
  revoke(key: string): Promise<boolean> {
    return this.requireDomain().table('bindings').delete(key)
  }

  /**
   * Redeem a pairing code for one platform user. The identity is validated
   * before the code is touched; the code is then consumed whatever its
   * expiry, and the binding replaces an earlier one for the same identity.
   * @param code - the code as typed.
   * @param identity - the platform user the code binds.
   * @returns the stored binding.
   * @throws {ChatBotError} `invalid-input` for a malformed platform, user id, or display name.
   * @throws {OwnerCodeError} `invalid-code` for a malformed, unknown, or used code; `expired-code` for one past its expiry.
   */
  async redeem(code: string, identity: OwnerIdentity): Promise<OwnerBinding> {
    const canonical = typeof code === 'string' && code.length <= MAX_CODE_LENGTH ? normalizeCode(code) : ''
    if (!CANONICAL_CODE.test(canonical)) throw new OwnerCodeError('invalid-code')
    const platform = identityText(identity.platform, MAX_PLATFORM_LENGTH, '平台 ID')
    const userId = identityText(identity.userId, MAX_USER_ID_LENGTH, '平台用户 ID')
    const displayName = identity.displayName === undefined
      ? undefined
      : identityText(identity.displayName, MAX_DISPLAY_NAME_LENGTH, '显示名')
    const domain = this.requireDomain()
    const hash = hashCode(code)
    const issued = domain.table('codes').get(hash)
    if (issued === undefined || !(await domain.table('codes').delete(hash))) throw new OwnerCodeError('invalid-code')
    if (issued.expiresAt <= Date.now()) throw new OwnerCodeError('expired-code')
    const binding: OwnerBinding = {
      platform,
      userId,
      boundAt: Date.now(),
      ...displayName === undefined ? {} : { displayName },
    }
    await domain.table('bindings').put(bindingKey(platform, userId), binding)
    return { ...binding }
  }

  private requireDomain(): OwnerIdentityDomain {
    if (this.domain === undefined) throw new Error('chat-manager: the owner identity domain is not open')
    return this.domain
  }
}
