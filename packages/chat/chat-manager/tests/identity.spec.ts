/** Owner identity over the real storage stack: pairing codes, bindings, single-use, expiry, and validation at the store boundary. */

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatBotError, OwnerCodeError } from '../src/errors.ts'
import { bindingKey, OwnerIdentityStore } from '../src/identity.ts'

const T0 = 1_800_000_000_000
const TTL = 15 * 60_000
const DANA = { platform: 'telegram', userId: '1001', displayName: 'Dana' }
const MALCOLM = { platform: 'feishu', userId: 'ou_abc' }

/** SHA-256 of a code's canonical form, the only thing the medium may hold. */
const sha256 = (code: string): string => createHash('sha256').update(code).digest('hex')

let root: string | undefined
let ctx: Context | undefined

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  root = await mkdtemp(join(tmpdir(), 'dsh-chat-identity-'))
  ctx = await boot(root)
})

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  vi.useRealTimers()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Mount the storage stack of the web composition over one root. */
async function boot(home: string): Promise<Context> {
  const context = new Context()
  await context.plugin(Storage)
  await context.plugin(StorageJson, { root: join(home, 'storages') })
  await context.plugin(StorageDomain, { backend: 'json' })
  return context
}

async function open(context: Context = ctx!): Promise<OwnerIdentityStore> {
  const store = new OwnerIdentityStore()
  await store.open(context.storageDomain)
  return store
}

/** Await a rejection and return its `code` or `reason`, asserting it is one of the typed failures. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  if (error instanceof OwnerCodeError) return error.code
  if (error instanceof ChatBotError) return error.reason
  throw new Error(`expected a typed failure, got ${String(error)}`)
}

describe('pairing codes', () => {
  it('issues a bridge-format code for fifteen minutes and stores only its hash', async () => {
    const store = await open()
    const { code, expiresAt } = await store.issueCode()
    expect(code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/u)
    expect(expiresAt).toBe(T0 + TTL)
    const medium = await readFile(join(root!, 'storages', 'chat_owner_identity.json'), 'utf8')
    expect(medium).not.toContain(code)
    expect(medium).toContain(sha256(code.replace('-', '')))
  })

  it('redeems a code once, in any spelling the hash normalizes, and lists the binding oldest first', async () => {
    const store = await open()
    const later = await store.issueCode()
    const first = await store.issueCode()
    vi.setSystemTime(T0 + 1)
    expect(await store.redeem(first.code, DANA)).toEqual({ ...DANA, boundAt: T0 + 1 })
    vi.setSystemTime(T0 + 2)
    expect(await store.redeem(later.code.toLowerCase().replace('-', ''), MALCOLM)).toEqual({ ...MALCOLM, boundAt: T0 + 2 })
    expect(store.list()).toEqual([{ ...DANA, boundAt: T0 + 1 }, { ...MALCOLM, boundAt: T0 + 2 }])
  })

  it('is single-use: a second redemption of the same code is an invalid code', async () => {
    const store = await open()
    const { code } = await store.issueCode()
    await store.redeem(code, DANA)
    expect(await refusal(store.redeem(code, MALCOLM))).toBe('invalid-code')
    expect(store.list()).toEqual([{ ...DANA, boundAt: T0 }])
  })

  it('lets exactly one of two racing redemptions bind', async () => {
    const store = await open()
    const { code } = await store.issueCode()
    const outcome = await Promise.allSettled([store.redeem(code, DANA), store.redeem(code, MALCOLM)])
    expect(outcome.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    const loser = outcome.find(result => result.status === 'rejected')
    expect(loser).toMatchObject({ reason: { code: 'invalid-code' } })
    expect(store.list()).toHaveLength(1)
  })

  it('reports an expired code once and then treats it as used', async () => {
    const store = await open()
    const { code, expiresAt } = await store.issueCode()
    vi.setSystemTime(expiresAt)
    expect(await refusal(store.redeem(code, DANA))).toBe('expired-code')
    vi.setSystemTime(T0)
    expect(await refusal(store.redeem(code, DANA))).toBe('invalid-code')
    expect(store.list()).toEqual([])
  })

  it('refuses a malformed or unknown code without binding anything', async () => {
    const store = await open()
    const { code } = await store.issueCode()
    for (const typed of ['', 'ABCDE', 'ABCDE-FGHJKM', 'ABCDE_FGHJK', 'ABCDEFGHJK-', 'ABCDE-FGHUJ', 'x'.repeat(5000), 'ABCDE-FGHJI', 'AAAAA-AAAAA']) {
      expect(await refusal(store.redeem(typed, DANA)), typed).toBe('invalid-code')
    }
    // A confusable spelling of the issued code is the same code.
    vi.setSystemTime(T0 + 1)
    await store.redeem(code.toLowerCase(), DANA)
    expect(store.list()).toEqual([{ ...DANA, boundAt: T0 + 1 }])
  })
})

describe('bindings', () => {
  it('replaces the binding of the same platform identity and refreshes its time and display name', async () => {
    const store = await open()
    await store.redeem((await store.issueCode()).code, DANA)
    vi.setSystemTime(T0 + 5)
    expect(await store.redeem((await store.issueCode()).code, { platform: 'telegram', userId: '1001' })).toEqual({
      platform: 'telegram', userId: '1001', boundAt: T0 + 5,
    })
    expect(store.list()).toEqual([{ platform: 'telegram', userId: '1001', boundAt: T0 + 5 }])
  })

  it('revokes one binding by key and reports an absent key', async () => {
    const store = await open()
    await store.redeem((await store.issueCode()).code, DANA)
    expect(await store.revoke(bindingKey('telegram', '1001'))).toBe(true)
    expect(await store.revoke(bindingKey('telegram', '1001'))).toBe(false)
    expect(await store.revoke('telegram:1002')).toBe(false)
    expect(store.list()).toEqual([])
  })

  it('survive the Host closing, with the codes that were still outstanding', async () => {
    const store = await open()
    await store.redeem((await store.issueCode()).code, DANA)
    const outstanding = await store.issueCode()
    await ctx!.fiber.dispose()
    ctx = await boot(root!)
    const again = await open()
    expect(again.list()).toEqual([{ ...DANA, boundAt: T0 }])
    await again.redeem(outstanding.code, MALCOLM)
    expect(again.list()).toHaveLength(2)
  })

  it('refuse an operation before the store is open', async () => {
    const store = new OwnerIdentityStore()
    expect(() => { store.list() }).toThrow('not open')
    await expect(store.issueCode()).rejects.toThrow('not open')
    await store.close()
  })
})

describe('validation', () => {
  it('rejects a malformed identity before the code is touched, and leaves the code redeemable', async () => {
    const store = await open()
    const { code } = await store.issueCode()
    const malformed = [
      { ...DANA, platform: '' }, { ...DANA, platform: '   ' }, { ...DANA, platform: 'x'.repeat(65) },
      { ...DANA, platform: 'tele\u0000gram' },
      { ...DANA, userId: '' }, { ...DANA, userId: 'y'.repeat(257) }, { ...DANA, userId: '1001\n' },
      { ...DANA, displayName: '' }, { ...DANA, displayName: 'z'.repeat(257) }, { ...DANA, displayName: 'Da\tna' },
    ]
    for (const identity of malformed) {
      const error = await store.redeem(code, identity).then(() => undefined, (caught: unknown) => caught)
      expect(error, JSON.stringify(identity)).toBeInstanceOf(ChatBotError)
      expect((error as ChatBotError).reason).toBe('invalid-input')
    }
    expect(await store.redeem(code, DANA)).toEqual({ ...DANA, boundAt: T0 })
  })

  it('accepts a platform user id of the full length without a display name', async () => {
    const store = await open()
    const userId = 'u'.repeat(256)
    expect(await store.redeem((await store.issueCode()).code, { platform: 'telegram', userId })).toEqual({
      platform: 'telegram', userId, boundAt: T0,
    })
  })
})
