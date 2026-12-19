/** Peer links at the root: `peer.open` with the other endpoint's consent, `peer.close` by either end, and what each node then sees. */

import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { peerLinkMessage, peerUseResource } from '@deepseek-ai/dsh-peer-protocol'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  applyNetworkCommand,
  type ApprovalProof,
  type AuthorizationInput,
  CHANGE_PAGE_MAX,
  decisionVisibleTo,
  foldDecisions,
  issuePermit,
  type LinkConsent,
  type NetworkAdmissionId,
  type NetworkNodeId,
  type NetworkOutcome,
  type NetworkPeerLink,
  type NetworkPeerLinkId,
  type NetworkRuleId,
  type NetworkSigner,
  type NetworkState,
  openPeerLinkBetween,
  parseDecision,
  parseEnvelope,
  type PeerCloseOperation,
  peerLinkOf,
  type PeerOpenOperation,
  readDomainOf,
  refuseData,
  resourceDigestOf,
  revisionOf,
  type RuleBasis,
  seedOf,
  signMessage,
  topologyView,
  visibleChanges,
} from '../src/index.ts'
import {
  approve,
  command,
  create,
  delegated,
  failure,
  identity,
  issue,
  joined,
  type Identity,
  LATER,
  no,
  NOW,
  ok,
  perform,
  send,
  signed,
  sole,
  withdraw,
} from './harness.ts'

interface Tree {
  readonly state: NetworkState
  readonly r: Identity
  /** B's parent: it reads B and the root, and no other node. */
  readonly a: Identity
  /** The endpoint that consents to the link under test. */
  readonly b: Identity
  /** The endpoint that opens the link under test. */
  readonly c: Identity
  /** A node that reads neither B nor C. */
  readonly d: Identity
  /** B's open admission, which A may withdraw. */
  readonly admissionOfB: NetworkAdmissionId
}

/**
 * R → A → B beside the siblings R → C and R → D. A holds the rule it created B under; no node holds anything else.
 * The link under test joins C and B, so A reads exactly one of its endpoints and D none.
 */
function tree(): Tree {
  const { root, a, state: granted, ruleId } = delegated()
  const b = identity()
  const underA = create(granted, a, b, { basis: ruleId })
  const c = identity()
  const withC = create(underA.state, root, c)
  const d = identity()
  return { state: create(withC.state, root, d).state, r: root, a, b, c, d, admissionOfB: underA.admissionId }
}

interface Ready extends Tree {
  /** The tree once C holds a rule under which it may open a link. */
  readonly ready: NetworkState
  readonly openRule: NetworkRuleId
}

/** The tree once the root let C open links under its own rule. */
function ready(): Ready {
  const base = tree()
  const granted = issue(base.state, base.r, base.c.nodeId, { actions: ['peer.open'], targets: [{ kind: 'node', id: base.c.nodeId }] })
  return { ...base, ready: granted.state, openRule: granted.ruleId }
}

interface Linked {
  readonly base: Ready
  readonly op: PeerOpenOperation
  readonly outcome: NetworkOutcome
  /** The tree once C opened the link to B; throws naming a refusal. */
  readonly opened: NetworkState
}

/** C opens the link to B under its rule, with B's consent. */
function linked(): Linked {
  const base = ready()
  const op = opening(base.c, base.b, { basis: base.openRule })
  const outcome = send(base.ready, base.c, op)
  return { base, op, outcome, opened: ok(outcome) }
}

interface OpenInit {
  /** The endpoint that proposed the link; the actor when absent. */
  readonly proposer?: Identity
  readonly linkId?: NetworkPeerLinkId
  readonly basis?: RuleBasis
  readonly approvals?: readonly ApprovalProof[]
  readonly expiresAt?: number
  /** Replaces the other endpoint's consent as a whole. */
  readonly consent?: LinkConsent
}

/** A `peer.open` operation `actor` submits for the link between itself and `other`, carrying `other`'s consent. */
function opening(actor: Identity, other: Identity, init: OpenInit = {}): PeerOpenOperation {
  const proposer = init.proposer ?? actor
  const expiresAt = init.expiresAt ?? LATER
  const draft: PeerOpenOperation = {
    type: 'peer.open',
    linkId: init.linkId ?? newLinkId(),
    left: proposer.nodeId,
    right: (proposer === actor ? other : actor).nodeId,
    basis: init.basis ?? 'root',
    approvals: [...init.approvals ?? []],
    consent: { endpointId: other.nodeId, expiresAt, signature: 'AAAA' },
  }
  return { ...draft, consent: init.consent ?? consentOf(other, draft, expiresAt) }
}

/** A `peer.close` operation naming one link and why it ends. */
const closing = (linkId: NetworkPeerLinkId, reason = 'revoked'): PeerCloseOperation => ({ type: 'peer.close', linkId, reason })

const newLinkId = (): NetworkPeerLinkId => brandString<NetworkPeerLinkId>(randomUUID())
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const signerOf = (who: Identity): NetworkSigner => ({ sign: message => signMessage(who.privateKeyPem, message) })

/** `by`'s consent to the link `op` names: its pinned key over the canonical link message ending in `expiresAt`. */
function consentOf(by: Identity, op: Pick<PeerOpenOperation, 'linkId' | 'left' | 'right'>, expiresAt = LATER): LinkConsent {
  const message = peerLinkMessage(op.linkId, op.left, op.right, expiresAt)
  return { endpointId: by.nodeId, expiresAt, signature: signMessage(by.privateKeyPem, message) }
}

/** One peer use of the executor, as the gate describes it when it asks for a permit. */
const useOf = (actor: Identity, executor: Identity): AuthorizationInput => ({
  actorId: actor.nodeId,
  action: 'peer.use',
  targets: [{ kind: 'node', id: executor.nodeId }],
  resource: peerUseResource('delegate', { prompt: 'Pair me with the builder' }),
  approvals: [],
})

/** One record without one member. */
function without(record: object, member: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== member))
}

const UNLINKED = { reason: 'DENIED', retry: 'never', detail: 'no open peer link binds the two endpoints' }

/** Assert one submission was refused with `reason`, the given retry class, and exactly `detail`. */
function refusal(outcome: NetworkOutcome, reason: string, detail: string, retry = 'never'): void {
  expect(no(outcome)).toMatchObject({ reason, retry, detail })
}

/** The detail of the NetworkError one call raised; throws naming anything else. */
const detailOf = (body: () => unknown): string => failure(body).detail

/** Assert one parser detail exactly, or against a pattern when it lists a long closed set. */
function expectDetail(actual: string, expected: string | RegExp): void {
  if (typeof expected === 'string') expect(actual).toBe(expected)
  else expect(actual).toMatch(expected)
}

describe('peer.open', () => {
  it('records the link both endpoints consented to and shows it to them, to the root, and to nobody else', () => {
    const { base, op, outcome, opened } = linked()
    const { r, a, b, c, d, ready } = base
    const link = sole(opened.peerLinks)
    expect(outcome).toMatchObject({ ok: true, replayed: false, receipt: { revision: revisionOf(ready) + 1, affectedIds: [op.linkId] } })
    expect(link).toStrictEqual({
      linkId: op.linkId,
      left: c.nodeId,
      right: b.nodeId,
      openedRevision: revisionOf(ready) + 1,
      consent: op.consent,
    })
    const decision = sole(opened.decisions.slice(revisionOf(ready)))
    expect(decision).toStrictEqual({
      networkId: opened.network.networkId,
      revision: revisionOf(ready) + 1,
      committedAt: NOW,
      opId: decision.opId,
      commandDigest: decision.commandDigest,
      actor: c.nodeId,
      initiation: { entry: 'caller' },
      operation: 'peer.open',
      subject: op.linkId,
      basis: op.basis,
      affectedIds: [op.linkId],
      recipients: [c.nodeId, b.nodeId],
      consumedApprovals: [],
      delta: { kind: 'peerLink.opened', link },
    })
    expect(peerLinkOf(opened, op.linkId)).toBe(link)
    expect(openPeerLinkBetween(opened, c.nodeId, b.nodeId)).toBe(link)
    expect(openPeerLinkBetween(opened, b.nodeId, c.nodeId)).toBe(link)
    expect(openPeerLinkBetween(ready, c.nodeId, b.nodeId)).toBeUndefined()
    const seen = (viewer: Identity): readonly NetworkPeerLink[] => topologyView(opened, viewer.nodeId).peerLinks
    expect(seen(r)).toStrictEqual([link])
    expect(seen(c)).toStrictEqual([link])
    expect(seen(b)).toStrictEqual([link])
    expect(seen(a)).toStrictEqual([])
    expect(seen(d)).toStrictEqual([])
    expect(topologyView(opened, r.nodeId, { atRevision: revisionOf(ready) }).peerLinks).toStrictEqual([])
    expect(foldDecisions(seedOf(opened), opened.decisions)).toStrictEqual(opened)
  })

  it('answers a resubmission of the same envelope with the original receipt and commits nothing twice', () => {
    const { base, op } = linked()
    const envelope = signed(base.c, command(base.ready, base.c, op))
    const first = applyNetworkCommand(base.ready, envelope, NOW)
    const again = applyNetworkCommand(ok(first), envelope, NOW)
    expect(first).toMatchObject({ ok: true, replayed: false, receipt: { opId: envelope.command.opId } })
    expect(again).toMatchObject({
      ok: true,
      replayed: true,
      receipt: { opId: envelope.command.opId, revision: revisionOf(base.ready) + 1 },
    })
    if (!again.ok) throw new Error('the resubmission was refused')
    expect(again.state).toBe(ok(first))
  })

  it('lets the other endpoint submit instead, and demands a rule of every endpoint but the root', () => {
    const { ready: unruled, r, b, c } = ready()
    const granted = issue(unruled, r, b.nodeId, { actions: ['peer.open'], targets: [{ kind: 'node', id: b.nodeId }] })
    const opened = ok(send(granted.state, b, opening(b, c, { proposer: c, basis: granted.ruleId })))
    expect(sole(opened.peerLinks)).toMatchObject({ left: c.nodeId, right: b.nodeId, consent: { endpointId: c.nodeId } })
    expect(opened.decisions.at(-1)).toMatchObject({ actor: b.nodeId, recipients: [c.nodeId, b.nodeId], basis: granted.ruleId })

    // The root links a joined node under no rule at all; that node cannot open the same link itself.
    const joinedTree = joined()
    const { root, x } = joinedTree
    refusal(send(joinedTree.state, x, opening(x, root)), 'DENIED', 'only the root acts without a basis rule')
    const aside = issue(joinedTree.state, root, x.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: x.nodeId }] })
    refusal(send(aside.state, x, opening(x, root, { basis: aside.ruleId })), 'DENIED', 'the named basis does not authorize this request')
    const byRoot = ok(send(aside.state, root, opening(root, x)))
    expect(byRoot.decisions.at(-1)).toMatchObject({ actor: root.nodeId, basis: 'root', recipients: [root.nodeId, x.nodeId] })
  })

  it('refuses an actor that is no endpoint, a link id already used, or an endpoint the network never registered', () => {
    const { base, op, opened } = linked()
    const { ready, r, b, c, d, openRule } = base
    const noEndpoint = 'only an endpoint opens a peer link'
    refusal(send(ready, d, opening(c, b, { basis: openRule })), 'DENIED', noEndpoint)
    refusal(send(ready, r, opening(c, b, { basis: openRule })), 'DENIED', noEndpoint)
    const stranger = identity()
    const unregistered: readonly NetworkOutcome[] = [
      send(ready, c, opening(c, stranger, { basis: openRule })),
      send(ready, c, opening(c, stranger, { basis: openRule, proposer: stranger })),
    ]
    for (const outcome of unregistered) {
      refusal(outcome, 'NOT_FOUND', 'both endpoints must be registered nodes')
      expect(outcome.state).toBe(ready)
    }
    refusal(send(opened, c, opening(c, b, { basis: openRule, linkId: op.linkId })), 'INVALID_COMMAND', 'link id already used')
    refusal(send(ready, c, opening(c, c, { basis: openRule })), 'INVALID_COMMAND', 'the two endpoints of a link differ')
  })

  it('refuses a link with an endpoint on a closed admission path, whichever end submits', () => {
    const base = ready()
    const { r, a, b, c, openRule } = base
    const cut = perform(base.ready, a, withdraw(base.admissionOfB)).state
    const closedPath = 'an endpoint has no open admission path'
    refusal(send(cut, c, opening(c, b, { basis: openRule })), 'DENIED', closedPath)
    refusal(send(cut, b, opening(b, c, { basis: openRule })), 'DENIED', closedPath)
    refusal(send(cut, r, opening(r, b)), 'DENIED', closedPath)
    // The open path of the other endpoint is no excuse for the closed one, but two open endpoints still link.
    expect(sole(ok(send(cut, r, opening(r, c))).peerLinks)).toMatchObject({ left: r.nodeId, right: c.nodeId })
  })

  it('refuses a second open link between the same pair, whichever end proposes it', () => {
    const { base, opened } = linked()
    const { r, b, c, openRule } = base
    const bound = 'an open link already binds these endpoints'
    refusal(send(opened, c, opening(c, b, { basis: openRule })), 'DENIED', bound)
    refusal(send(opened, b, opening(b, c, { proposer: b })), 'DENIED', bound)
    // A node outside the pair may still link either endpoint.
    expect(ok(send(opened, r, opening(r, c, { proposer: c }))).peerLinks).toHaveLength(2)
  })

  it('refuses a consent from the wrong endpoint, one that expired, or one that is not the other endpoint\'s own signature', () => {
    const base = ready()
    const { ready: state, b, c, d, r, openRule } = base
    const genuine = opening(c, b, { basis: openRule })
    const opposite = 'the consent must come from the endpoint opposite the actor'
    refusal(send(state, c, { ...genuine, consent: consentOf(c, genuine) }), 'INVALID_PROOF', opposite)
    refusal(send(state, c, { ...genuine, consent: consentOf(d, genuine) }), 'INVALID_PROOF', opposite)
    refusal(send(state, c, opening(c, b, { basis: openRule, expiresAt: NOW })), 'EXPIRED', 'the link consent expired')
    const foreign = 'the consent is not the other endpoint\'s signature over this link'
    const { linkId, left, right } = genuine
    const signedByB = (message: string): LinkConsent => ({ ...genuine.consent, signature: signMessage(b.privateKeyPem, message) })
    const others: readonly LinkConsent[] = [
      { endpointId: b.nodeId, expiresAt: LATER, signature: 'AAAA' },
      { ...consentOf(d, genuine), endpointId: b.nodeId },
      { ...consentOf(r, genuine), endpointId: b.nodeId },
      signedByB(peerLinkMessage(linkId, left, right, LATER + 1)),
      signedByB(peerLinkMessage(linkId, right, left, LATER)),
      signedByB(peerLinkMessage(newLinkId(), left, right, LATER)),
      { ...genuine.consent, expiresAt: LATER + 1 },
    ]
    for (const consent of others) {
      const outcome = send(state, c, { ...genuine, consent })
      refusal(outcome, 'INVALID_PROOF', foreign)
      expect(outcome.state).toBe(state)
    }
    refusal(send(state, c, { ...genuine, consent: { ...genuine.consent, signature: '' } }),
      'INVALID_COMMAND', 'consent.signature must be a string of 1 to 512 characters')
    expect(sole(ok(send(state, c, genuine)).peerLinks)).toMatchObject({ linkId, consent: genuine.consent })
  })

  it('stops at a deny rule the other endpoint holds, and at one the actor holds', () => {
    const base = ready()
    const { ready: state, r, b, c, openRule } = base
    const proposal = opening(c, b, { basis: openRule })
    const atOther = issue(state, r, b.nodeId, { actions: ['peer.open'], targets: [{ kind: 'node', id: c.nodeId }], effect: 'deny' })
    refusal(send(atOther.state, c, proposal), 'DENIED', 'a deny rule blocks the link at the other endpoint')
    const atActor = issue(state, r, c.nodeId, { actions: ['peer.open'], targets: [{ kind: 'node', id: b.nodeId }], effect: 'deny' })
    refusal(send(atActor.state, c, proposal), 'DENIED', 'a deny rule or a closed admission path blocks the request')
    // A deny rule for another action stands in nobody's way.
    const aside = issue(state, r, b.nodeId, { actions: ['peer.use'], targets: [{ kind: 'node', id: c.nodeId }], effect: 'deny' })
    expect(sole(ok(send(aside.state, c, proposal)).peerLinks)).toMatchObject({ linkId: proposal.linkId })
  })

  it('needs each issuer\'s approval under an individual rule, records it, and takes none under a delegated one', () => {
    const base = tree()
    const own = { actions: ['peer.open' as const], targets: [{ kind: 'node' as const, id: base.c.nodeId }] }
    const individual = issue(base.state, base.r, base.c.nodeId, { ...own, mode: 'individual' })
    const op = opening(base.c, base.b, { basis: individual.ruleId })
    const submit = (approvals: readonly ApprovalProof[]): NetworkOutcome => send(individual.state, base.c, { ...op, approvals })
    refusal(submit([]), 'APPROVAL_REQUIRED', 'missing approval from 1 required approver(s)', 'afterApproval')
    refusal(submit([approve(base.b, individual.state, op)]), 'INVALID_PROOF', 'an approval nobody required')
    refusal(submit([approve(base.r, individual.state, op, 'approver', NOW)]), 'EXPIRED', 'the signature expired')
    const approval = approve(base.r, individual.state, op)
    const opened = ok(send(individual.state, base.c, { ...op, approvals: [approval] }))
    expect(opened.decisions.at(-1)).toMatchObject({
      consumedApprovals: [approval.signature],
      delta: { kind: 'peerLink.opened', link: { linkId: op.linkId } },
    })
    const plain = ready()
    const delegatedOp = opening(plain.c, plain.b, { basis: plain.openRule })
    const stray = approve(plain.r, plain.ready, delegatedOp)
    refusal(send(plain.ready, plain.c, { ...delegatedOp, approvals: [stray] }), 'INVALID_PROOF', 'approvals nobody required')
  })
})

describe('peer.close', () => {
  it('closes the link from either endpoint alone, without a rule, and records a final closure', () => {
    for (const closer of ['b', 'c'] as const) {
      const { base, op, opened } = linked()
      const who = base[closer]
      const closed = ok(send(opened, who, closing(op.linkId, 'pairing withdrawn')))
      const link = sole(opened.peerLinks)
      const shut: NetworkPeerLink = { ...link, closedRevision: revisionOf(opened) + 1, closedBy: who.nodeId }
      expect(closed.peerLinks).toStrictEqual([shut])
      expect(closed.decisions.at(-1)).toMatchObject({
        operation: 'peer.close',
        actor: who.nodeId,
        subject: op.linkId,
        basis: 'root',
        affectedIds: [op.linkId],
        recipients: [base.c.nodeId, base.b.nodeId],
        reason: 'pairing withdrawn',
        consumedApprovals: [],
        delta: { kind: 'peerLink.closed', link: shut },
      })
      expect(peerLinkOf(closed, op.linkId)).toStrictEqual(shut)
      expect(openPeerLinkBetween(closed, base.c.nodeId, base.b.nodeId)).toBeUndefined()
      expect(topologyView(closed, base.r.nodeId).peerLinks).toStrictEqual([shut])
      expect(foldDecisions(seedOf(closed), closed.decisions)).toStrictEqual(closed)
    }
  })

  it('refuses an unknown link, a close from outside the link, and a second close', () => {
    const { base, op, opened } = linked()
    refusal(send(base.ready, base.b, closing(newLinkId())), 'NOT_FOUND', 'unknown peer link')
    refusal(send(opened, base.a, closing(op.linkId)), 'DENIED', 'only an endpoint closes a peer link')
    refusal(send(opened, base.d, closing(op.linkId)), 'DENIED', 'only an endpoint closes a peer link')
    const closed = ok(send(opened, base.b, closing(op.linkId)))
    const already = 'the peer link is already closed'
    // The closure is read before the actor: an outsider is told the link is already closed.
    for (const outsider of [base.a, base.b, base.c]) refusal(send(closed, outsider, closing(op.linkId)), 'DENIED', already)
  })

  it('never revives a closed link id, and lets a newly signed link take its place', () => {
    const { base, op, opened } = linked()
    const { b, c, openRule } = base
    const closed = ok(send(opened, b, closing(op.linkId)))
    refusal(send(closed, c, opening(c, b, { basis: openRule, linkId: op.linkId })), 'INVALID_COMMAND', 'link id already used')
    const fresh = opening(c, b, { basis: openRule })
    const reopened = ok(send(closed, c, fresh))
    const [old, newLink] = reopened.peerLinks
    if (old === undefined || newLink === undefined) throw new Error('both links must be kept')
    expect(old).toBe(sole(closed.peerLinks))
    expect(newLink).toStrictEqual({
      linkId: fresh.linkId,
      left: c.nodeId,
      right: b.nodeId,
      openedRevision: revisionOf(closed) + 1,
      consent: fresh.consent,
    })
    expect(openPeerLinkBetween(reopened, b.nodeId, c.nodeId)).toBe(newLink)
    const again = ok(send(reopened, c, closing(fresh.linkId, 'paired again')))
    expect(again.peerLinks.map(link => [link.linkId, link.closedRevision, link.closedBy])).toStrictEqual([
      [op.linkId, revisionOf(opened) + 1, b.nodeId],
      [fresh.linkId, revisionOf(reopened) + 1, c.nodeId],
    ])
    expect(again.decisions.at(-1)).toMatchObject({ reason: 'paired again' })
    expect(foldDecisions(seedOf(again), again.decisions)).toStrictEqual(again)
  })
})

describe('peer.use over a link', () => {
  it('refuses a peer.use permit between two nodes until a link opens, and again once it closes', async () => {
    const base = ready()
    const use = issue(base.ready, base.r, base.c.nodeId, { actions: ['peer.use'], targets: [{ kind: 'node', id: base.b.nodeId }] })
    const input = useOf(base.c, base.b)
    const rejected = { kind: 'rejected', rejection: UNLINKED }
    expect(await issuePermit(use.state, input, base.b.nodeId, signerOf(base.r), NOW)).toMatchObject(rejected)
    expect(refuseData(use.state, input, base.b.nodeId, NOW)).toMatchObject(UNLINKED)
    const op = opening(base.c, base.b, { basis: base.openRule })
    const opened = ok(send(use.state, base.c, op))
    const issued = {
      kind: 'permit',
      permit: {
        actorId: base.c.nodeId,
        executorId: base.b.nodeId,
        action: 'peer.use',
        resourceDigest: resourceDigestOf(input.resource),
      },
    }
    expect(await issuePermit(opened, input, base.b.nodeId, signerOf(base.r), NOW)).toMatchObject(issued)
    expect(refuseData(opened, input, base.b.nodeId, NOW)).toBeUndefined()
    const closed = ok(send(opened, base.b, closing(op.linkId)))
    expect(await issuePermit(closed, input, base.b.nodeId, signerOf(base.r), NOW)).toMatchObject(rejected)
    expect(refuseData(closed, input, base.b.nodeId, NOW)).toMatchObject(UNLINKED)
  })

  it('serves both directions of the link and asks for it only between two registered nodes', () => {
    const base = ready()
    const toB = issue(base.ready, base.r, base.c.nodeId, { actions: ['peer.use'], targets: [{ kind: 'node', id: base.b.nodeId }] })
    const back = issue(toB.state, base.r, base.b.nodeId, { actions: ['peer.use'], targets: [{ kind: 'node', id: base.c.nodeId }] }).state
    expect(refuseData(back, useOf(base.c, base.b), base.b.nodeId, NOW)?.detail).toBe(UNLINKED.detail)
    expect(refuseData(back, useOf(base.b, base.c), base.c.nodeId, NOW)?.detail).toBe(UNLINKED.detail)
    const opened = ok(send(back, base.c, opening(base.c, base.b, { basis: base.openRule })))
    expect(refuseData(opened, useOf(base.c, base.b), base.b.nodeId, NOW)).toBeUndefined()
    expect(refuseData(opened, useOf(base.b, base.c), base.c.nodeId, NOW)).toBeUndefined()
    // A rule that allows nothing else is not enough, and the link is asked for before the rules are read.
    expect(refuseData(opened, useOf(base.c, base.a), base.a.nodeId, NOW)).toMatchObject(UNLINKED)
    const stranger = identity()
    const unknownActor = { ...useOf(base.c, base.b), actorId: stranger.nodeId }
    expect(refuseData(opened, unknownActor, base.b.nodeId, NOW))
      .toMatchObject({ reason: 'DENIED', retry: 'never', detail: 'a deny rule matches, or the actor has no open admission path' })
    const unknownExecutor: AuthorizationInput = { ...useOf(base.c, base.b), targets: [{ kind: 'node', id: stranger.nodeId }] }
    expect(refuseData(opened, unknownExecutor, stranger.nodeId, NOW))
      .toMatchObject({ reason: 'DENIED', retry: 'never', detail: 'the execution node is not live on an open path' })
  })
})

describe('peer links on the wire and in the history', () => {
  const NEW_OPERATIONS = [
    'endpoint\\.register', 'endpoint\\.release', 'queue\\.register', 'queue\\.close', 'subtree\\.join', 'subtree\\.freeze',
    'subtree\\.succeed', 'subtree\\.restore', 'subtree\\.adopt',
  ].join(', ')
  const NEW_KINDS = [
    'endpoint\\.registered', 'endpoint\\.released', 'subtree\\.joined', 'subtree\\.adopted', 'subtree\\.frozen', 'subtree\\.succeeded',
    'subtree\\.restored', 'queue\\.registered', 'queue\\.closed',
  ].join(', ')
  const OPERATION_TYPES = new RegExp(
    `^operation\\.type must be one of .*, op\\.abort, peer\\.open, peer\\.close, ${NEW_OPERATIONS}$`,
  )
  const DECISION_OPERATIONS = new RegExp(
    `^decision\\.operation must be one of .*, op\\.abort, peer\\.open, peer\\.close, ${NEW_OPERATIONS}$`,
  )
  const DELTA_KINDS = new RegExp(
    `^delta\\.kind must be one of .*, op\\.aborted, peerLink\\.opened, peerLink\\.closed, ${NEW_KINDS}$`,
  )
  const DECISION_SHAPE = /^decision must carry networkId, revision, committedAt, opId, .* and only reason$/
  const OPEN_SHAPE = 'peer.open must carry exactly type, linkId, left, right, basis, approvals, consent'
  const CONSENT_SHAPE = 'consent must carry exactly endpointId, expiresAt, signature'
  const LINK_SHAPE = 'link must carry linkId, left, right, openedRevision, consent and only closedRevision, closedBy'

  it('parseEnvelope rebuilds both operations and refuses an unknown field or a malformed consent', () => {
    const { base, op, opened } = linked()
    const open = signed(base.c, command(base.ready, base.c, op))
    const shut = signed(base.b, command(opened, base.b, closing(op.linkId)))
    expect(parseEnvelope(wire(open))).toStrictEqual({ command: open.command, signature: open.proof.signature })
    expect(parseEnvelope(wire(shut))).toStrictEqual({ command: shut.command, signature: shut.proof.signature })
    const envelopeOf = (operation: unknown): unknown => wire({ ...shut, command: { ...shut.command, operation } })
    const malformed: readonly (readonly [unknown, string | RegExp])[] = [
      [{ ...op, extra: 1 }, OPEN_SHAPE],
      [{ ...op, consent: undefined }, OPEN_SHAPE],
      [{ ...op, linkId: 'nope' }, 'peer.open.linkId must be a lowercase UUID'],
      [{ ...op, right: 'nope' }, 'peer.open.right must be a lowercase UUID'],
      [{ ...op, basis: 'nope' }, 'basis must be a lowercase UUID'],
      [{ ...op, consent: { endpointId: op.consent.endpointId, expiresAt: LATER } }, CONSENT_SHAPE],
      [{ ...op, consent: { ...op.consent, extra: 1 } }, CONSENT_SHAPE],
      [{ ...op, consent: { ...op.consent, endpointId: 'nope' } }, 'consent.endpointId must be a lowercase UUID'],
      [{ ...op, consent: { ...op.consent, expiresAt: -1 } }, 'consent.expiresAt must be a non-negative safe integer'],
      [{ ...op, consent: { ...op.consent, expiresAt: 1.5 } }, 'consent.expiresAt must be a non-negative safe integer'],
      [{ ...op, consent: { ...op.consent, signature: 'not+base64url' } }, 'consent.signature must be base64url'],
      [{ ...closing(op.linkId), extra: 1 }, 'peer.close must carry exactly type, linkId, reason'],
      [{ ...closing(op.linkId), linkId: 'nope' }, 'peer.close.linkId must be a lowercase UUID'],
      [{ ...closing(op.linkId), reason: '' }, 'reason must be a string of 1 to 512 characters'],
      [{ type: 'peer.reopen', linkId: op.linkId }, OPERATION_TYPES],
    ]
    for (const [operation, detail] of malformed) {
      const actual = detailOf(() => parseEnvelope(envelopeOf(operation)))
      expectDetail(actual, detail)
      refusal(applyNetworkCommand(base.ready, envelopeOf(operation), NOW), 'INVALID_COMMAND', actual)
    }
  })

  it('parseDecision rebuilds both link deltas and refuses a malformed link', () => {
    const { base, op, opened } = linked()
    const closed = ok(send(opened, base.b, closing(op.linkId)))
    const decisions = closed.decisions.slice(revisionOf(base.ready))
    for (const decision of decisions) expect(parseDecision(wire(decision))).toStrictEqual(decision)
    const [openDecision, closeDecision] = decisions
    if (openDecision === undefined || closeDecision === undefined) throw new Error('the link needs two decisions')
    if (openDecision.delta.kind !== 'peerLink.opened' || closeDecision.delta.kind !== 'peerLink.closed') throw new Error('wrong deltas')
    const { link } = openDecision.delta
    const withLink = (patch: Record<string, unknown>): unknown => ({ ...openDecision, delta: { ...openDecision.delta, link: patch } })
    const malformed: readonly (readonly [unknown, string | RegExp])[] = [
      [{ ...openDecision, extra: 1 }, DECISION_SHAPE],
      [{ ...openDecision, operation: 'peer.reopen' }, DECISION_OPERATIONS],
      [{ ...openDecision, delta: { ...openDecision.delta, kind: 'peerLink.reopened' } }, DELTA_KINDS],
      [withLink(without(link, 'consent')), LINK_SHAPE],
      [withLink({ ...link, extra: 1 }), LINK_SHAPE],
      [withLink({ ...link, openedRevision: -1 }), 'link.openedRevision must be a non-negative safe integer'],
      [withLink({ ...link, left: 'nope' }), 'link.left must be a lowercase UUID'],
      [withLink({ ...link, consent: { ...link.consent, signature: 'a+b' } }), 'consent.signature must be base64url'],
      [withLink({ ...link, consent: without(link.consent, 'expiresAt') }), CONSENT_SHAPE],
    ]
    for (const [decision, detail] of malformed) {
      expectDetail(detailOf(() => parseDecision(wire(decision))), detail)
    }
    const shut = closeDecision.delta.link
    const closedLink = (patch: Record<string, unknown>): unknown => ({
      ...closeDecision,
      delta: { ...closeDecision.delta, link: { ...shut, ...patch } },
    })
    const revision = 'link.closedRevision must be a non-negative safe integer'
    expectDetail(detailOf(() => parseDecision(closedLink({ closedRevision: 'x' }))), revision)
    expectDetail(detailOf(() => parseDecision(closedLink({ closedBy: 'nope' }))), 'link.closedBy must be a lowercase UUID')
    // The closing endpoint is optional on a closed record.
    const anonymous = parseDecision(wire(closedLink({ closedBy: undefined })))
    expect(anonymous).toMatchObject({ delta: { link: { closedRevision: shut.closedRevision } } })
    expect(anonymous).not.toHaveProperty('delta.link.closedBy')
  })

  it('show each link decision to its endpoints, to whoever reads an endpoint, and to nobody else', () => {
    const { base, op, opened } = linked()
    const closed = ok(send(opened, base.c, closing(op.linkId)))
    const decisions = closed.decisions.slice(revisionOf(base.ready))
    const pair = [base.c.nodeId, base.b.nodeId]
    expect(decisions.map(decision => [decision.operation, decision.delta.kind, decision.recipients])).toStrictEqual([
      ['peer.open', 'peerLink.opened', pair],
      ['peer.close', 'peerLink.closed', pair],
    ])
    for (const decision of decisions) {
      const visible = (viewer: Identity): boolean => decisionVisibleTo(closed, readDomainOf(closed, viewer.nodeId), decision)
      expect([base.c, base.b, base.r, base.a, base.d].map(visible)).toStrictEqual([true, true, true, true, false])
    }
    const before = revisionOf(base.ready)
    const both = ['peerLink.opened', 'peerLink.closed']
    for (const viewer of [base.r, base.a, base.b, base.c]) {
      const page = visibleChanges(closed, viewer.nodeId, before, CHANGE_PAGE_MAX)
      expect([page.decisions.map(decision => decision.delta.kind), page.throughRevision]).toStrictEqual([both, revisionOf(closed)])
    }
    // The cursor of a viewer that reads no endpoint still advances past the two invisible decisions.
    const page = visibleChanges(closed, base.d.nodeId, before, CHANGE_PAGE_MAX)
    expect([page.decisions, page.throughRevision]).toStrictEqual([[], revisionOf(closed)])
    const closers = (viewer: Identity): (NetworkNodeId | undefined)[] =>
      topologyView(closed, viewer.nodeId).peerLinks.map(link => link.closedBy)
    expect(closers(base.a)).toStrictEqual([])
    expect(closers(base.d)).toStrictEqual([])
    expect(closers(base.r)).toStrictEqual([base.c.nodeId])
  })
})
