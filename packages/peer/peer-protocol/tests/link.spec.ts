/** Bilateral peer links: the consent each endpoint signs, the stored record, and its final closure. */

import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  PEER_LINK_CONSENT_TTL_MS,
  type IdentityKey,
  type PeerInstanceId,
  type PeerLink,
  type PeerLinkConsent,
  PeerError,
  acceptPeerLink,
  closePeerLink,
  consentToPeerLink,
  newPeerLinkId,
  parsePeerLink,
  peerLinkMessage,
  peerLinkOpen,
  verifyPeerLinkConsent,
  verifyPeerSignature,
} from '../src/index.ts'

const NOW = 1_800_000_000_000
const DEADLINE = NOW + PEER_LINK_CONSENT_TTL_MS
const ACCEPTED = new Date(NOW + 1_000)
const LINK = '01234567-89ab-cdef-0123-456789abcdef'
const LEFT = '11111111-89ab-cdef-0123-456789abcdef'
const RIGHT = '22222222-89ab-cdef-0123-456789abcdef'
const STRANGER = 'fedcba98-7654-3210-fedc-ba9876543210'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

interface Instance {
  /** The instance's identity key, as the home loads it. */
  readonly key: IdentityKey
  /** Sign one message synchronously with the same private key, for a consent built by hand. */
  readonly signNow: (message: string) => string
}

/** One instance's P-256 identity key. */
function instance(): Instance {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const signNow = (message: string): string =>
    sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  return {
    key: { publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'), sign: async message => signNow(message) },
    signNow,
  }
}

const left = instance()
const right = instance()
const stranger = instance()
const ED25519 = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')

/** One consent shaped as `consentToPeerLink` builds it: `who` signs the link message ending in `expiresAt`. */
function handConsent(instanceId: PeerInstanceId, who: Instance, expiresAt = DEADLINE): PeerLinkConsent {
  return { instanceId, publicKey: who.key.publicKey, expiresAt, signature: who.signNow(peerLinkMessage(LINK, LEFT, RIGHT, expiresAt)) }
}

const EXPECTED = { linkId: LINK, left: LEFT, right: RIGHT, instanceId: RIGHT }

/** One stored link both endpoints consented to; closed by `RIGHT` when `state` says so. */
function storedLink(state: 'open' | 'closed' = 'open'): PeerLink {
  const link = acceptPeerLink(
    LINK,
    { instanceId: LEFT, consent: handConsent(LEFT, left) },
    { instanceId: RIGHT, consent: handConsent(RIGHT, right) },
    ACCEPTED,
  )
  return state === 'open' ? link : closePeerLink(link, RIGHT, new Date(NOW + 2_000))
}

/** One link record without one of its fields. */
function without(link: PeerLink, field: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(link).filter(([key]) => key !== field))
}

/** The PeerError one call raised; throws naming anything else. */
function failure(body: () => unknown): PeerError {
  try {
    body()
  } catch (error) {
    if (error instanceof PeerError) return error
    throw error
  }
  throw new Error('expected a PeerError')
}

/** The PeerError one stored link is refused with; throws when it parses. */
function refusal(value: unknown): PeerError {
  try {
    parsePeerLink(value)
  } catch (error) {
    if (error instanceof PeerError) return error
    throw error
  }
  throw new Error('expected parsePeerLink to refuse the link')
}

const MALFORMED: readonly (readonly [string, unknown])[] = [
  ['null', null],
  ['a string', 'consent'],
  ['an array', []],
  ['an empty object', {}],
  ['no signature', { instanceId: RIGHT, publicKey: right.key.publicKey, expiresAt: DEADLINE }],
  ['a foreign field', { ...handConsent(RIGHT, right), extra: 1 }],
  ['a numeric endpoint', { ...handConsent(RIGHT, right), instanceId: 7 }],
  ['a public key that is not text', { ...handConsent(RIGHT, right), publicKey: 7 }],
  ['an empty public key', { ...handConsent(RIGHT, right), publicKey: '' }],
  ['an oversized public key', { ...handConsent(RIGHT, right), publicKey: 'A'.repeat(513) }],
  ['a fractional deadline', { ...handConsent(RIGHT, right), expiresAt: 1.5 }],
  ['a negative deadline', { ...handConsent(RIGHT, right), expiresAt: -1 }],
  ['a signature that is not text', { ...handConsent(RIGHT, right), signature: 7 }],
  ['an empty signature', { ...handConsent(RIGHT, right), signature: '' }],
]

describe('peerLinkMessage', () => {
  it('is the exact string both endpoints sign', () => {
    expect(peerLinkMessage(LINK, LEFT, RIGHT, DEADLINE)).toBe(`dsh-peer-link/1:${LINK}:${LEFT}:${RIGHT}:${String(DEADLINE)}`)
    expect(peerLinkMessage(LINK, LEFT, RIGHT, DEADLINE + 1)).not.toBe(peerLinkMessage(LINK, LEFT, RIGHT, DEADLINE))
  })

  it('gives every new link an id of its own', () => {
    const minted = newPeerLinkId()
    expect(minted).toMatch(UUID)
    expect(newPeerLinkId()).not.toBe(minted)
  })
})

describe('consentToPeerLink', () => {
  it('signs the link message for either named endpoint, valid for the consent TTL', async () => {
    expect(PEER_LINK_CONSENT_TTL_MS).toBe(5 * 60_000)
    const fields = ['instanceId', 'publicKey', 'expiresAt', 'signature']
    for (const signer of [LEFT, RIGHT]) {
      const consent = await consentToPeerLink(left.key, LINK, LEFT, RIGHT, signer, NOW)
      expect(consent).toMatchObject({ instanceId: signer, publicKey: left.key.publicKey, expiresAt: DEADLINE })
      expect(Object.keys(consent)).toStrictEqual(fields)
      expect(verifyPeerSignature(left.key.publicKey, peerLinkMessage(LINK, LEFT, RIGHT, DEADLINE), consent.signature)).toBe(true)
    }
    const accepting = await consentToPeerLink(right.key, LINK, LEFT, RIGHT, RIGHT, NOW)
    expect(accepting).toMatchObject({ instanceId: RIGHT, publicKey: right.key.publicKey, expiresAt: DEADLINE })
    expect(Object.keys(accepting)).toStrictEqual(fields)
    expect(verifyPeerSignature(right.key.publicKey, peerLinkMessage(LINK, LEFT, RIGHT, DEADLINE), accepting.signature)).toBe(true)
  })

  it('refuses a signer that is neither endpoint', async () => {
    await expect(consentToPeerLink(stranger.key, LINK, LEFT, RIGHT, STRANGER, NOW)).rejects.toMatchObject({
      reason: 'INVALID_PAYLOAD',
      message: 'peer: INVALID_PAYLOAD (the signer is not an endpoint of the link)',
    })
  })
})

describe('verifyPeerLinkConsent', () => {
  it('accepts the genuine consent of the expected endpoint until its deadline', () => {
    const consent = handConsent(RIGHT, right)
    expect(verifyPeerLinkConsent(consent, EXPECTED, NOW)).toBe(consent)
    expect(verifyPeerLinkConsent(consent, EXPECTED, consent.expiresAt - 1)).toBe(consent)
  })

  it.each(MALFORMED)('refuses a malformed consent: %s', (_shape, consent) => {
    expect(failure(() => verifyPeerLinkConsent(consent, EXPECTED, NOW))).toMatchObject({
      reason: 'INVALID_PROOF',
      message: 'peer: INVALID_PROOF (link consent)',
    })
  })

  it('refuses the genuine consent of another endpoint', () => {
    expect(failure(() => verifyPeerLinkConsent(handConsent(RIGHT, right), { ...EXPECTED, instanceId: LEFT }, NOW))).toMatchObject({
      reason: 'INVALID_PROOF',
      message: 'peer: INVALID_PROOF (the consent names another endpoint)',
    })
  })

  it('refuses a consent over another link: another id, either endpoint swapped or replaced, or another deadline', () => {
    const consent = handConsent(RIGHT, right)
    const others = [
      { ...EXPECTED, linkId: newPeerLinkId() },
      { ...EXPECTED, left: STRANGER },
      { ...EXPECTED, right: STRANGER },
      { ...EXPECTED, left: RIGHT, right: LEFT },
    ]
    for (const other of others) {
      expect(failure(() => verifyPeerLinkConsent(consent, other, NOW)).message).toBe('peer: INVALID_PROOF (link consent)')
    }
    const tampered = { ...consent, expiresAt: consent.expiresAt + 1 }
    expect(failure(() => verifyPeerLinkConsent(tampered, EXPECTED, NOW)).reason).toBe('INVALID_PROOF')
  })

  it('refuses an expired consent', () => {
    const consent = handConsent(RIGHT, right)
    expect(failure(() => verifyPeerLinkConsent(consent, EXPECTED, consent.expiresAt))).toMatchObject({
      reason: 'INVALID_PROOF',
      message: 'peer: INVALID_PROOF (the link consent expired)',
    })
    expect(failure(() => verifyPeerLinkConsent(consent, EXPECTED, consent.expiresAt + 1)).reason).toBe('INVALID_PROOF')
  })

  it('refuses a consent under a garbage key, a key of another kind, or a signature made with another key', () => {
    for (const publicKey of ['AAAA', 'A'.repeat(512), ED25519, left.key.publicKey]) {
      expect(failure(() => verifyPeerLinkConsent({ ...handConsent(RIGHT, right), publicKey }, EXPECTED, NOW))).toMatchObject({
        reason: 'INVALID_PROOF',
        message: 'peer: INVALID_PROOF (link consent)',
      })
    }
    const foreign = stranger.signNow(peerLinkMessage(LINK, LEFT, RIGHT, DEADLINE))
    const foreignSigned = { ...handConsent(RIGHT, right), signature: foreign }
    expect(failure(() => verifyPeerLinkConsent(foreignSigned, EXPECTED, NOW)).reason).toBe('INVALID_PROOF')
  })
})

describe('acceptPeerLink', () => {
  it('keeps both consents in endpoint order on one open link stamped with the accepting time', () => {
    const proposing = handConsent(LEFT, left)
    const accepting = handConsent(RIGHT, right)
    const link = acceptPeerLink(
      LINK,
      { instanceId: LEFT, consent: proposing },
      { instanceId: RIGHT, consent: accepting },
      ACCEPTED,
    )
    expect(link).toStrictEqual({
      linkId: LINK,
      left: LEFT,
      right: RIGHT,
      consents: [proposing, accepting],
      openedAt: ACCEPTED.toISOString(),
      state: 'open',
    })
  })
})

describe('closePeerLink', () => {
  it('closes an open link once, from either endpoint, without touching the open record', () => {
    for (const by of [LEFT, RIGHT]) {
      const link = storedLink()
      const closedAt = new Date(NOW + 5_000)
      expect(closePeerLink(link, by, closedAt)).toStrictEqual({ ...link, state: 'closed', closedAt: closedAt.toISOString(), closedBy: by })
      expect(link.state).toBe('open')
      expect('closedAt' in link).toBe(false)
    }
  })

  it('refuses to close a link a second time', () => {
    const closed = closePeerLink(storedLink(), LEFT, ACCEPTED)
    expect(failure(() => closePeerLink(closed, RIGHT, ACCEPTED))).toMatchObject({
      reason: 'PEER_LINK_CLOSED',
      message: 'peer: PEER_LINK_CLOSED',
    })
  })
})

describe('peerLinkOpen', () => {
  it('is true only for a stored open link', () => {
    expect(peerLinkOpen(storedLink('open'))).toBe(true)
    expect(peerLinkOpen(storedLink('closed'))).toBe(false)
    expect(peerLinkOpen(undefined)).toBe(false)
  })
})

describe('parsePeerLink', () => {
  it('round-trips an open and a closed link through JSON', () => {
    for (const state of ['open', 'closed'] as const) {
      const link = storedLink(state)
      expect(parsePeerLink(JSON.parse(JSON.stringify(link)))).toStrictEqual(link)
    }
  })

  it('accepts a closure by either endpoint, with or without the closing endpoint', () => {
    const closed = without(storedLink('closed'), 'closedBy')
    for (const closedBy of [undefined, LEFT, RIGHT]) {
      const link = closedBy === undefined ? closed : { ...closed, closedBy }
      expect(parsePeerLink(link)).toStrictEqual(link)
    }
  })

  it('refuses a value that is not a link object', () => {
    for (const value of ['link', 7, null, undefined, [], [storedLink()]]) {
      expect(refusal(value)).toMatchObject({ reason: 'CORRUPT_INSTANCE', message: 'peer: CORRUPT_INSTANCE (peer link)' })
    }
  })

  it.each(['linkId', 'left', 'right', 'consents', 'openedAt', 'state'])('refuses a link without %s', (field) => {
    expect(refusal(without(storedLink(), field)).message).toBe('peer: CORRUPT_INSTANCE (peer link fields)')
  })

  it('refuses an unknown field', () => {
    expect(refusal({ ...storedLink(), extra: 1 }).message).toBe('peer: CORRUPT_INSTANCE (peer link fields)')
    expect(refusal({ ...storedLink('closed'), reopenedAt: ACCEPTED.toISOString() }).reason).toBe('CORRUPT_INSTANCE')
  })

  it('refuses a link id that is not a lowercase UUID', () => {
    for (const linkId of ['', 'link-1', LINK.toUpperCase(), 7, null]) {
      expect(refusal({ ...storedLink(), linkId }).message).toBe('peer: CORRUPT_INSTANCE (peer link id)')
    }
  })

  it('refuses an endpoint that is not a lowercase UUID', () => {
    const detail = 'peer: CORRUPT_INSTANCE (peer link endpoint)'
    expect(refusal({ ...storedLink(), left: 'nope' }).message).toBe(detail)
    expect(refusal({ ...storedLink(), left: null }).message).toBe(detail)
    expect(refusal({ ...storedLink(), right: RIGHT.toUpperCase() }).message).toBe(detail)
    expect(refusal({ ...storedLink(), right: STRANGER.slice(0, 35) }).message).toBe(detail)
  })

  it('refuses consents that are not exactly two', () => {
    const proposing = handConsent(LEFT, left)
    const accepting = handConsent(RIGHT, right)
    for (const consents of ['consents', undefined, [], [proposing], [proposing, accepting, proposing]]) {
      expect(refusal({ ...storedLink(), consents }).message).toBe('peer: CORRUPT_INSTANCE (peer link consents)')
    }
  })

  it('refuses a consent the wrong endpoint signed, a malformed consent, or a signature over another message', () => {
    const [proposing, accepting] = storedLink().consents
    const damage = 'peer: CORRUPT_INSTANCE (peer link consents)'
    expect(refusal({ ...storedLink(), consents: [accepting, proposing] }).message).toBe(damage)
    expect(refusal({ ...storedLink(), consents: [proposing, proposing] }).message).toBe(damage)
    expect(refusal({ ...storedLink(), consents: [{ ...proposing, extra: 1 }, accepting] }).message).toBe(damage)
    const otherMessage = left.signNow(peerLinkMessage(newPeerLinkId(), LEFT, RIGHT, proposing.expiresAt))
    expect(refusal({ ...storedLink(), consents: [{ ...proposing, signature: otherMessage }, accepting] }).message).toBe(damage)
  })

  it('refuses an opened time or a state that is not well-formed', () => {
    const detail = 'peer: CORRUPT_INSTANCE (peer link state)'
    for (const openedAt of [7, '', 'yesterday', null]) {
      expect(refusal({ ...storedLink(), openedAt }).message).toBe(detail)
    }
    for (const state of ['half', 7, null]) {
      expect(refusal({ ...storedLink(), state }).message).toBe(detail)
    }
  })

  it('refuses an open link that carries a closure', () => {
    const detail = 'peer: CORRUPT_INSTANCE (an open link carries no closure)'
    expect(refusal({ ...storedLink(), closedAt: ACCEPTED.toISOString() }).message).toBe(detail)
    expect(refusal({ ...storedLink(), closedBy: LEFT }).message).toBe(detail)
    expect(refusal({ ...storedLink('closed'), state: 'open' }).message).toBe(detail)
  })

  it('refuses a closed link without a well-formed closure', () => {
    const detail = 'peer: CORRUPT_INSTANCE (peer link closure)'
    expect(refusal(without(storedLink('closed'), 'closedAt')).message).toBe(detail)
    expect(refusal({ ...storedLink('closed'), closedAt: 7 }).message).toBe(detail)
    expect(refusal({ ...storedLink('closed'), closedAt: 'yesterday' }).message).toBe(detail)
    expect(refusal({ ...storedLink('closed'), closedBy: 'nope' }).message).toBe(detail)
    expect(refusal({ ...storedLink('closed'), closedBy: STRANGER }).message).toBe(detail)
  })
})
