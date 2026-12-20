/** The entry log's own records: what a request keeps, what the parser rebuilds, and how the fold tells a loss from a failed append. */
import { brandString } from '@deepseek-ai/dsh-brand'
import { describe, expect, it } from 'vitest'
import type { HostAccountId, NetworkId, NetworkNodeId, NetworkOperation, NetworkOpId } from '@deepseek-ai/dsh-network-governance'
import { fullTree } from '../../network-governance/tests/harness.ts'
import { foldEntryLog, parseEntryLogRecord, requestOf } from '../src/entries.ts'

const ID = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-8888-4777-8666-555544443333'
const OP = brandString<NetworkOpId>(OTHER)
const NETWORK = brandString<NetworkId>(ID)
const NODE = brandString<NetworkNodeId>(ID)
const ACCOUNT = brandString<HostAccountId>('uid:1000')
const GAP = { from: 10, to: 20, cause: 'append-failed', detail: 'the medium is full' }
const ENTRY = {
  kind: 'entry', seq: 1, at: 30, networkId: ID, principal: 'uid:1000', auth: 'home-lease', opId: OTHER,
  request: { type: 'endpoint.register', ids: { endpointId: 'https://api.example' } },
}
const MARKER = { kind: 'gap', seq: 2, at: 20, after: 0, gap: GAP }

describe('what a request keeps', () => {
  it('names the operation and its ids, and never a key, a proof, a reason, or a term', () => {
    const tree = fullTree()
    const born = tree.decisions.find(decision => decision.operation === 'child.create')
    if (born === undefined || born.delta.kind !== 'admission.opened') throw new Error('the tree holds no birth')
    const child = born.delta.node
    if (child === undefined) throw new Error('the birth registered no node')
    const birth: NetworkOperation = {
      type: 'child.create', edgeId: born.delta.edge.edgeId, admissionId: born.delta.admission.admissionId, parent: born.delta.edge.parentId,
      child: child.nodeId, childKey: child.identityKey, hostAccountId: child.hostAccountId, parentDeath: 'survive', basis: 'root',
      approvals: [], freeExceptions: [],
    }
    expect(requestOf(birth)).toEqual({
      type: 'child.create',
      ids: {
        edgeId: born.delta.edge.edgeId, admissionId: born.delta.admission.admissionId, parent: born.delta.edge.parentId,
        child: child.nodeId, hostAccountId: child.hostAccountId,
      },
    })
    expect(requestOf({ type: 'host.bind', hostAccountId: ACCOUNT, hostKey: 'KEY' })).toEqual({ type: 'host.bind', ids: { hostAccountId: 'uid:1000' } })
    expect(requestOf({ type: 'subtree.freeze', opId: OP, target: { networkId: NETWORK, rootId: NODE, rootKey: 'KEY' }, digest: 'AAAA' }))
      .toEqual({ type: 'subtree.freeze', ids: { opId: OTHER } })
    expect(requestOf({ type: 'op.abort', reason: 'a reason nobody else reads' })).toEqual({ type: 'op.abort', ids: {} })
  })
})

describe('the records of the log', () => {
  it('rebuild an entry and a gap marker as the authority wrote them', () => {
    expect(parseEntryLogRecord(ENTRY)).toEqual(ENTRY)
    expect(parseEntryLogRecord(MARKER)).toEqual(MARKER)
    for (const cause of ['damaged', 'unreadable']) {
      expect(parseEntryLogRecord({ ...MARKER, gap: { ...GAP, cause, detail: 'readable again' } })).toMatchObject({ gap: { cause } })
    }
  })

  it('refuse every malformed record, so the fold reports it as damaged instead of as an entry', () => {
    const damaged = [
      'x', [], null, undefined, {}, { kind: 'other' }, { kind: 'gap' }, { ...MARKER, extra: 1 },
      { ...MARKER, seq: 0 }, { ...MARKER, seq: 1.5 }, { ...MARKER, at: -1 }, { ...MARKER, after: -1 }, { ...MARKER, after: 'x' },
      { ...MARKER, gap: { ...GAP, cause: 'lost' } }, { ...MARKER, gap: { ...GAP, from: -1 } }, { ...MARKER, gap: { ...GAP, to: 1.5 } },
      { ...MARKER, gap: { ...GAP, detail: '' } }, { ...MARKER, gap: { ...GAP, detail: 'two\nlines' } },
      { ...MARKER, gap: { ...GAP, detail: 'x'.repeat(513) } }, { ...MARKER, gap: { ...GAP, extra: 1 } }, { ...MARKER, gap: 'x' },
      { ...ENTRY, extra: 1 }, { ...ENTRY, seq: 0 }, { ...ENTRY, at: -1 }, { ...ENTRY, networkId: 'nope' },
      { ...ENTRY, networkId: '' }, { ...ENTRY, principal: 'has space' }, { ...ENTRY, principal: '' },
      { ...ENTRY, auth: 'a'.repeat(65) }, { ...ENTRY, opId: 'nope' }, { ...ENTRY, request: {} }, { ...ENTRY, request: { type: 'op.abort' } },
      { ...ENTRY, request: { type: 'op.abort', ids: null } }, { ...ENTRY, request: { type: 'op.abort', ids: [] } },
      { ...ENTRY, request: { type: '', ids: {} } }, { ...ENTRY, request: { type: 'a'.repeat(65), ids: {} } },
      { ...ENTRY, request: { type: 'op.abort', ids: { edgeId: 7 } } }, { ...ENTRY, request: { type: 'op.abort', ids: { edgeId: 'has space' } } },
      { ...ENTRY, request: { type: 'op.abort', ids: { edgeId: 'x'.repeat(2049) } } },
    ]
    for (const record of damaged) expect(parseEntryLogRecord(record), JSON.stringify(record)).toBeUndefined()
    // A request of another operation name is still a record of something asked for.
    expect(parseEntryLogRecord({ ...ENTRY, request: { type: 'later.operation', ids: { ['x'.repeat(2048)]: 'y' } } })).toMatchObject({
      request: { type: 'later.operation' },
    })
  })
})

describe('the fold', () => {
  const entry = (seq: number, at: number, opId = OTHER) => ({ ...ENTRY, seq, at, opId })

  it('keeps every entry in sequence order and hands out the position after the last one, damaged or not', () => {
    const fold = foldEntryLog([['3', entry(3, 33)], ['1', entry(1, 31)], ['2', entry(2, 32)]], 99)
    expect(fold).toEqual({ entries: [entry(1, 31), entry(2, 32), entry(3, 33)], gaps: [], next: 4 })
    // A key that names no position sorts last, is reported, and spends nothing.
    const stray = foldEntryLog([['x', entry(1, 31)], ['1', entry(1, 31)]], 99)
    expect(stray).toEqual({ entries: [entry(1, 31)], gaps: [{ from: 31, to: 99, cause: 'damaged', detail: 'records x are missing or unreadable' }], next: 2 })
    expect(foldEntryLog([['4', 'unreadable']], 99)).toEqual({
      entries: [], gaps: [{ from: 0, to: 99, cause: 'damaged', detail: 'records 4, 1-3 are missing or unreadable' }], next: 5,
    })
  })

  it('reports the positions a run lost, between the records that stand around it', () => {
    const fold = foldEntryLog([['1', entry(1, 31)], ['2', { ...entry(2, 32), seq: 5 }], ['5', entry(5, 35)], ['8', entry(8, 38)]], 99)
    expect(fold).toEqual({
      entries: [entry(1, 31), entry(5, 35), entry(8, 38)],
      gaps: [
        { from: 31, to: 35, cause: 'damaged', detail: 'records 2, 3-4 are missing or unreadable' },
        { from: 35, to: 38, cause: 'damaged', detail: 'records 6-7 are missing or unreadable' },
      ],
      next: 9,
    })
    expect(foldEntryLog([['4', entry(4, 34)]], 99).gaps).toEqual([{ from: 0, to: 34, cause: 'damaged', detail: 'records 1-3 are missing or unreadable' }])
  })

  it('lets a marker own the failed appends after its position, and keeps only a loss it reaches behind', () => {
    const marker = (seq: number, at: number, after: number) => ({ ...MARKER, seq, at, after, gap: { ...GAP, from: at - 5, to: at } })
    // The positions between `after` and the marker were appends that failed: nothing is reported as lost.
    expect(foldEntryLog([['1', entry(1, 31)], ['4', marker(4, 36, 1)], ['5', entry(5, 37)]], 99)).toEqual({
      entries: [entry(1, 31), entry(5, 37)], gaps: [{ from: 31, to: 36, cause: 'append-failed', detail: 'the medium is full' }], next: 6,
    })
    // A record the medium lost before the window opened stays reported, up to the marker's own position.
    expect(foldEntryLog([['5', marker(5, 40, 2)], ['6', entry(6, 41)]], 99).gaps).toEqual([
      { from: 0, to: 40, cause: 'damaged', detail: 'records 1-2 are missing or unreadable' },
      { from: 35, to: 40, cause: 'append-failed', detail: 'the medium is full' },
    ])
    // A marker of another cause explains nothing.
    const unreadable = { ...marker(3, 33, 0), gap: { ...GAP, cause: 'unreadable', from: 30, to: 33 } }
    expect(foldEntryLog([['3', unreadable]], 99).gaps).toEqual([
      { from: 0, to: 33, cause: 'damaged', detail: 'records 1-2 are missing or unreadable' },
      { from: 30, to: 33, cause: 'unreadable', detail: 'the medium is full' },
    ])
    // A marker right behind a sound record explains nothing and reports nothing.
    expect(foldEntryLog([['1', entry(1, 31)], ['2', marker(2, 32, 1)]], 99).gaps).toEqual([{ from: 27, to: 32, cause: 'append-failed', detail: 'the medium is full' }])
  })
})
