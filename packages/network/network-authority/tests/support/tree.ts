/**
 * A tree over a real host admission registry for the lifecycle suites: members born or joined the way the two
 * enrollment sequences run, their confirmed slots, and node homes bound to their account's host service.
 */
import { generateKeyPairSync } from 'node:crypto'
import { access } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import { createAuthenticationClientGrant } from '@deepseek-ai/dsh-authentication-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HostRegistry } from '../../../network-host-admission/src/registry.ts'
import { emptyHostState } from '../../../network-host-admission/src/state.ts'
import type { HostAccountId, HostState, Placeholder } from '../../../network-host-admission/src/types.ts'
import {
  commandDigest, commandMessage, signMessage,
  type NetworkAdmissionId, type NetworkEdgeId, type NetworkNodeId, type NetworkRuleId, type RuleBasis, type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import {
  admissionHost, approve, birth, grant, identity, LATER, newAdmissionId, newEdgeId, newOpId, newRuleId,
  type GrantInit, type Identity,
} from '../../../network-governance/tests/harness.ts'
import { accepted, boot, commit, envelope, nodeHome, type Rig } from '../harness.ts'

/** One real host admission registry over an in-memory state, and the channels node homes reach it through. */
export class HostRig {
  readonly registry: HostRegistry
  private state: HostState | undefined

  constructor() {
    const host = admissionHost()
    this.registry = new HostRegistry({
      store: {
        load: () => this.state ?? emptyHostState('test-generation'),
        save: async (state) => { this.state = structuredClone(state) },
      },
      now: Date.now, confined: () => true, hostKey: host.publicKey, sign: message => signMessage(host.privateKeyPem, message),
      alive: () => false, systemGrants: [],
    })
  }

  /** The channel of one account: the host methods a node's lifecycle needs, dispatched to the registry. */
  channel(account: HostAccountId): { call(method: string, params: unknown): Promise<unknown> } {
    const registry = this.registry
    const dispatch: Record<string, (params: Record<string, unknown>) => Promise<unknown>> = {
      'host.status': () => registry.view(account),
      'host.release': params => registry.release(account, { decision: params.decision as never }),
      'host.rebind': params => registry.rebind(account, params as never),
      'host.custody': params => registry.custody(params as never),
      'host.prepareJoin': params => registry.prepareJoin(account, params as never),
      'host.confirmJoin': params => registry.confirmJoin(account, params.decision as never),
    }
    return {
      call: async (method, params) => {
        const call = dispatch[method]
        if (call === undefined) throw new Error(`the test channel answers no ${method}`)
        return await call(params as Record<string, unknown>)
      },
    }
  }

  /**
   * Bind one home to its account's host service and to a carrier that reaches every account's service.
   * `refusing` names host methods this home's channels answer with a transport failure instead of dispatching them.
   */
  bind(account: HostAccountId, ...refusing: readonly string[]): (ctx: Context) => void {
    const channel = (target: HostAccountId | undefined): { call(method: string, params: unknown): Promise<unknown> } => {
      const inner = this.channel(target ?? account)
      return {
        call: async (method, params) => {
          if (refusing.includes(method)) throw new Error(`the channel refuses ${method}`)
          return await inner.call(method, params)
        },
      }
    }
    return (ctx) => {
      ctx.provide('networkHost', { hostAccountId: account, launch: 'managed' })
      ctx.provide('networkHostClient', channel(account))
      ctx.provide('networkHostCarrier', { link: async target => channel(target) })
    }
  }

  /** Bind one home to its account's host service without a carrier: it reaches that one service and no other. */
  bindAlone(account: HostAccountId): (ctx: Context) => void {
    return (ctx) => {
      ctx.provide('networkHost', { hostAccountId: account, launch: 'managed' })
      ctx.provide('networkHostClient', this.channel(account))
    }
  }

  /** Bind one home to an account whose host service it cannot reach: the binding names a slot, no channel answers. */
  bindUnreachable(account: HostAccountId): (ctx: Context) => void {
    return (ctx) => { ctx.provide('networkHost', { hostAccountId: account, launch: 'managed' }) }
  }

  /** The slot the host holds for one account, if any. */
  async slot(account: HostAccountId): Promise<Placeholder | undefined> {
    return (await this.registry.view(account)).account.placeholder
  }
}

/** One member of the tree: its identity, the record that admitted it, the ids its birth or join opened, and its account. */
export interface Member {
  readonly who: Identity
  readonly record: SignedDecision
  readonly edge: NetworkEdgeId
  readonly admission: NetworkAdmissionId
  readonly account: HostAccountId
}

let accountCounter = 4000

/** A kernel-style account no other member holds, bound to the harness host service in `rig`. */
export async function accountIn(rig: Rig): Promise<HostAccountId> {
  accountCounter += 1
  const account = brandString<HostAccountId>(`uid:${String(accountCounter)}`)
  await commit(rig, { type: 'host.bind', hostAccountId: account, hostKey: admissionHost().publicKey })
  return account
}

/** The record of one committed answer. */
export function recordOf(rig: Rig, answer: { receipt: { revision: number } }): SignedDecision {
  const record = rig.ctx.networkAuthority.recordAt(answer.receipt.revision)
  if (record === undefined) throw new Error('the commit left no record')
  return record
}

/** Submit one operation as `actor` against the revision the root holds now. */
export async function submit(rig: Rig, actor: Identity, operation: Parameters<typeof envelope>[3]) {
  return await rig.ctx.networkAuthority.apply({ envelope: envelope(rig.networkId, (await rig.status()).revision, actor, operation) })
}

/** Issue one rule to `holder` as `issuer` commits it, and name its id. */
export async function issueTo(rig: Rig, issuer: Identity, holder: Identity, init: GrantInit): Promise<NetworkRuleId> {
  const operation = grant(holder.nodeId, init)
  const ruleId = newRuleId()
  await commit(rig, { ...operation, rule: { ...operation.rule, ruleId } }, issuer)
  return ruleId
}

/** Place the slot of one joined member at the host and confirm it with the record that committed the join. */
export async function placeSlot(rig: Rig, host: HostRig, member: Member, parentId: NetworkNodeId, parentKey: string): Promise<void> {
  await host.registry.prepareJoin(member.account, {
    placeholder: {
      hostAccountId: member.account, networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey,
      instanceId: member.who.nodeId, identityKey: member.who.publicKey, canonicalHome: `/srv/${member.who.nodeId}`,
      parentId, parentKey, controlOrigin: rig.origin as string, since: 0,
    },
    expectedLaunches: [], freeExceptions: [], opId: member.record.decision.opId,
  })
  await host.registry.confirmJoin(member.account, member.record)
}

/**
 * Bear `child` under `parent` on a fresh account, exactly as the birth sequence runs: the host reserves the slot
 * against the exact command, the root commits against that reservation, and the host activates the slot with the record.
 */
export async function bear(
  rig: Rig, host: HostRig, parent: Member | Identity, basis: RuleBasis, child: Identity, init: { parentDeath?: 'survive' | 'cascade' } = {},
): Promise<Member> {
  const who = 'who' in parent ? parent.who : parent
  const account = await accountIn(rig)
  const born = birth(who.nodeId, child, { basis, hostAccountId: account, ...init })
  const command = {
    v: 1 as const, networkId: rig.networkId, opId: newOpId(), expectedRevision: (await rig.status()).revision, actorId: who.nodeId,
    audience: rig.networkId, initiation: { entry: 'caller' as const }, operation: born,
  }
  const ticket = await host.registry.reserve(account, {
    networkId: rig.networkId, rootId: rig.root.nodeId, opId: command.opId, actorId: who.nodeId, parentKey: who.publicKey,
    rootKey: rig.root.publicKey, commandDigest: commandDigest(command), childId: child.nodeId, childKey: child.publicKey,
    canonicalHome: `/srv/${child.nodeId}`, freeExceptions: [], controlOrigin: rig.origin as string,
  })
  const answer = accepted(await rig.ctx.networkAuthority.apply({
    envelope: { command, proof: { signature: signMessage(who.privateKeyPem, commandMessage(command)) }, reservation: ticket },
  }))
  const record = recordOf(rig, answer)
  await host.registry.activate(ticket, record)
  return { who: child, record, edge: born.edgeId, admission: born.admissionId, account }
}

/** Join `child` to `parent` on a fresh account and place its confirmed slot. */
export async function joinIn(rig: Rig, host: HostRig, parent: Identity, child: Identity, basis: RuleBasis = 'root'): Promise<Member> {
  const account = await accountIn(rig)
  const draft = {
    type: 'child.join' as const, edgeId: newEdgeId(), admissionId: newAdmissionId(), parent: parent.nodeId, child: child.nodeId,
    childKey: child.publicKey, hostAccountId: account, basis, approvals: [] as never[], freeExceptions: [] as never[],
    consent: { approverId: child.nodeId, role: 'child' as const, expiresAt: LATER, signature: '' },
  }
  const operation = { ...draft, consent: approve(child, { network: { networkId: rig.networkId } } as never, draft, 'child') }
  const record = recordOf(rig, accepted(await submit(rig, parent, operation as never)))
  const member: Member = { who: child, record, edge: operation.edgeId, admission: operation.admissionId, account }
  await placeSlot(rig, host, member, parent.nodeId, parent.publicKey)
  return member
}

/** Boot the home of one member as a node of the rig through its host binding; the sync timer is off. */
export async function nodeUnder(rig: Rig, host: HostRig, member: Member, serving?: number): Promise<Context> {
  const home = await nodeHome(member.who)
  if (serving !== undefined) {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    await createAuthenticationClientGrant(
      { name: 'owner', publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'), capabilities: ['harniverse.authorize'] },
      { dshHome: home },
    )
  }
  const ctx = await boot(home, {
    ...(serving === undefined ? {} : { serving: 'authenticated' as const, webPort: serving }),
    authority: {
      syncIntervalMs: 0, hostAccountId: member.account,
      ...(serving === undefined ? {} : { controlOrigin: `http://127.0.0.1:${String(serving)}` }),
    },
    bind: host.bind(member.account),
  })
  await ctx.networkAuthority.bindNode({
    networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: member.account,
    controlOrigin: rig.origin as string, admission: member.record,
  })
  return ctx
}

/** A port nothing listens on, for a home that must know its own origin before it boots. */
export async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  return port
}

/** Whether one file exists. */
export async function exists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

/** The root's first child, born with no rule. */
export function firstChild(rig: Rig, host: HostRig): Promise<Member> {
  return bear(rig, host, rig.root, 'root', identity())
}
