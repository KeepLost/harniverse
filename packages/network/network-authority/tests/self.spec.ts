/**
 * The lifecycle sequences over a scripted self: what each step reads and answers when the host, the committer, or the
 * projection does not cooperate, without booting a home for every refusal.
 */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { HostAccountId, NetworkDecision, NetworkId, NetworkOpId, NetworkState, SignedDecision } from '@deepseek-ai/dsh-network-governance'
import type { NetworkOperation } from '@deepseek-ai/dsh-network-governance'
import { describe, expect, it } from 'vitest'
import { identity } from '../../network-governance/tests/harness.ts'
import type { AuthorityRecord, NetworkApplyResult } from '../src/index.ts'
import { followDeparture, hostConnectorOf, mergeSubtree, resolveMerge, type AuthoritySelf } from '../src/merge.ts'

const NETWORK = brandString<NetworkId>('11111111-2222-4333-8444-555555555555')
const OTHER = brandString<NetworkId>('99999999-8888-4777-8666-555544443333')
const account = brandString<HostAccountId>('uid:1')
const OP = brandString<NetworkOpId>('op')

/** A scripted self: the records a root or a node holds, the channel its host answers through, and what its committer does. */
function scripted(init: {
  record: AuthorityRecord
  state?: NetworkState
  slot?: Record<string, unknown>
  terminated?: SignedDecision
  hostView?: Record<string, unknown>
  commit?: (operation: NetworkOperation) => NetworkApplyResult
}): { self: AuthoritySelf; ctx: Context; calls: string[] } {
  const calls: string[] = []
  const record = init.record
  const state = init.state ?? { network: { networkId: NETWORK, rootId: record.kind === 'none' ? undefined : record.rootId, rootKey: 'KEY', hosts: [] } } as unknown as NetworkState
  const view = { account: { hostAccountId: account, requiredGovernance: true, exceptions: [], ...(init.slot === undefined ? {} : { placeholder: init.slot }), ...(init.terminated === undefined ? {} : { terminated: { opId: 'op', decision: init.terminated } }) } }
  const ctx = {
    get: (name: string) => name === 'networkHost' ? { hostAccountId: account, launch: 'managed' }
      : name === 'networkHostClient' ? { call: async (method: string) => { calls.push(method); return init.hostView ?? view } } : undefined,
  } as unknown as Context
  const self: AuthoritySelf = {
    store: { record, state } as AuthoritySelf['store'],
    ctx, home: '/nowhere',
    self: () => record.kind === 'none' ? undefined : record.kind === 'root' ? record.rootId : record.nodeId,
    revision: () => state.decisions.length, controlOrigin: () => undefined, now: () => 1,
    exclusive: job => job(),
    signer: async () => { throw new Error('no signing here') },
    sync: async () => ({ throughRevision: state.decisions.length }),
    command: async (operation) => {
      calls.push(`command:${operation.type}`)
      return init.commit?.(operation) ?? {
        ok: true, replayed: false, receipt: { opId: OP, revision: 1, affectedIds: [] }, record: {} as SignedDecision,
      }
    },
    rootPort: () => ({
      apply: async () => ({ ok: false, rejection: { reason: 'DENIED', retry: 'never', detail: 'refused by the scripted root' } }),
      committed: async () => undefined,
    }),
    enter: async (request) => { calls.push(`enter:${request.type}`) },
    rebindTo: async (slot) => { calls.push(`rebind:${slot.networkId}`) },
    adoptPending: async () => { calls.push('adopt') },
    asRoot: () => undefined,
  }
  return { self, ctx, calls }
}

/** A root frozen for a merge into `OTHER`. */
function frozenRoot(): { record: AuthorityRecord; state: NetworkState } {
  const root = identity()
  const successor = { networkId: OTHER, rootId: root.nodeId, rootKey: root.publicKey, opId: OP, digest: 'AAAA', phase: 'frozen' as const }
  const decision = { networkId: NETWORK, revision: 1, committedAt: 1, opId: OP, commandDigest: 'AAAA', actor: root.nodeId, initiation: { entry: 'caller' }, operation: 'subtree.freeze', subject: 'OTHER', basis: 'root', affectedIds: [], recipients: [], consumedApprovals: [], delta: { kind: 'subtree.frozen', successor } } as unknown as NetworkDecision
  return {
    record: { kind: 'root', networkId: NETWORK, rootId: root.nodeId, rootKey: root.publicKey, hostAccountId: account, createdAt: 0, hosts: [] },
    state: {
      network: { networkId: NETWORK, rootId: root.nodeId, hosts: [] },
      nodes: [], edges: [], admissions: [], rules: [], hosts: [], peerLinks: [], endpoints: [], registrations: [],
      successor, decisions: [decision],
    },
  }
}

describe('a frozen root reading its host', () => {
  it('records nothing while its committer refuses the merge, and thaws only on a sealed termination its committer accepts', async () => {
    const { record, state } = frozenRoot()
    const admission = { decision: { networkId: OTHER }, signature: 'SIG' } as unknown as SignedDecision
    const refused = scripted({ record, state, slot: { networkId: OTHER, admission }, commit: () => ({ ok: false, rejection: { reason: 'INVALID_PROOF', retry: 'never', detail: 'another tree' } }) })
    expect(await resolveMerge(refused.self)).toEqual({ kind: 'waiting', reason: 'another tree' })
    const termination = { decision: { networkId: OTHER, opId: 'op', operation: 'op.abort' }, signature: 'SIG' } as unknown as SignedDecision
    const sealed = scripted({ record, state, terminated: termination, commit: () => ({ ok: false, rejection: { reason: 'INVALID_PROOF', retry: 'never', detail: 'a foreign seal' } }) })
    expect(await resolveMerge(sealed.self)).toEqual({ kind: 'waiting', reason: 'a foreign seal' })
    const thawed = scripted({ record, state, terminated: termination })
    expect(await resolveMerge(thawed.self)).toMatchObject({ kind: 'restored' })
    expect(thawed.calls).toEqual(['host.status', 'command:subtree.restore'])
  })

  it('refuses to merge from a home bound to no network, and follows a moved domain once its slot moved', async () => {
    const loose = scripted({ record: { kind: 'none' } })
    await expect(mergeSubtree(loose.self, { opId: OP } as never, { hostAccountId: account, canonicalHome: '/x' }))
      .rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    // A connector that throws the authority's own error keeps it; the entry log holds the merge before anything is signed.
    const { record, state } = frozenRoot()
    const handover = { opId: OP, networkId: NETWORK, rootId: record.kind === 'root' ? record.rootId : undefined, rootKey: 'KEY', digest: 'AAAA', expiresAt: 2, consent: { approverId: 'x', role: 'child', expiresAt: 2, signature: 's' }, snapshot: { networkId: NETWORK, digest: 'AAAA', nodes: [], edges: [] } } as never
    const refused = scripted({ record, state })
    await expect(mergeSubtree({ ...refused.self, signer: async () => ({ publicKey: 'KEY', sign: async () => 'SIG' }) }, handover, {
      hostAccountId: account, canonicalHome: '/x', connector: async () => { throw new (await import('@deepseek-ai/dsh-network-governance')).NetworkError('DENIED', 'no carrier') },
    })).rejects.toMatchObject({ reason: 'DENIED' })
    expect(refused.calls).toEqual(['enter:subtree.join'])
    // An entry log that cannot hold the merge refuses it before the host is reached.
    const full = scripted({ record, state })
    await expect(mergeSubtree({
      ...full.self, signer: async () => ({ publicKey: 'KEY', sign: async () => 'SIG' }),
      enter: async () => { throw new (await import('@deepseek-ai/dsh-network-governance')).NetworkError('ENTRY_LOG_UNAVAILABLE', 'the medium is full') },
    }, handover, { hostAccountId: account, canonicalHome: '/x' })).rejects.toMatchObject({ reason: 'ENTRY_LOG_UNAVAILABLE', detail: 'the medium is full' })
    expect(full.calls).toEqual([])
    // A connector reaching a host that refuses to place the slot answers the typed refusal.
    await expect(mergeSubtree({ ...scripted({ record, state }).self, signer: async () => ({ publicKey: 'KEY', sign: async () => 'SIG' }) }, handover, {
      hostAccountId: account, canonicalHome: '/x', connector: async () => ({ call: async () => { throw { reason: 'DENIED', detail: 'no slot', retry: 'never' } } }),
    })).rejects.toMatchObject({ reason: 'DENIED', detail: 'no slot' })
    // A home with its own account's channel and no carrier reaches that one service; one with neither reaches nothing.
    const ownChannel = { call: async () => undefined }
    const alone: Context = { get: (name: string) => name === 'networkHostClient' ? ownChannel : undefined } as unknown as Context
    expect(await hostConnectorOf(alone)(undefined)).toBe(ownChannel)
    const bare: Context = { get: () => undefined } as unknown as Context
    await expect(hostConnectorOf(bare)(undefined)).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
  })

  it('follows a handed-over domain only once its host slot names the successor', async () => {
    const root = identity()
    const node = identity()
    const successor = { networkId: OTHER, rootId: root.nodeId, rootKey: root.publicKey, opId: OP, digest: 'AAAA', phase: 'succeeded' as const }
    const succeeded = { networkId: NETWORK, revision: 1, committedAt: 1, opId: OP, commandDigest: 'AAAA', actor: root.nodeId, initiation: { entry: 'caller' }, operation: 'subtree.succeed', subject: OTHER, basis: 'root', affectedIds: [], recipients: [], consumedApprovals: [], delta: { kind: 'subtree.succeeded', successor } } as unknown as NetworkDecision
    const record: AuthorityRecord = { kind: 'node', networkId: NETWORK, rootId: root.nodeId, rootKey: root.publicKey, nodeId: node.nodeId, hostAccountId: account, joinedAt: 0 }
    const state = {
      network: { networkId: NETWORK, rootId: root.nodeId, rootKey: root.publicKey, hosts: [] },
      nodes: [], edges: [], decisions: [succeeded], successor,
    } as unknown as NetworkState
    const placeholder = { networkId: NETWORK, rootId: root.nodeId, rootKey: root.publicKey, parentId: root.nodeId, parentKey: root.publicKey, instanceId: node.nodeId, admission: { decision: {}, signature: 'SIG' } }
    const waiting = scripted({ record, state, hostView: { account: { hostAccountId: account, placeholder } } })
    expect(await followDeparture(waiting.self, async () => { throw new Error('a moved node destroys nothing') })).toBe(false)
    expect(waiting.calls).toEqual(['host.status'])
    const moved = scripted({
      record, state, hostView: { account: { hostAccountId: account, placeholder: { ...placeholder, networkId: OTHER } } },
    })
    expect(await followDeparture(moved.self, async () => { throw new Error('a moved node destroys nothing') })).toBe(true)
    expect(moved.calls).toEqual(['host.status', `rebind:${OTHER}`])
  })
})
