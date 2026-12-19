/**
 * Durable bridge state: member pairings, one-time member codes, conversation
 * bindings, the session registry, duplicate-suppression ids, and mux cursors.
 * One storage domain; only the running bridge writes it. Owner identity is not
 * stored here: the Host holds the owner bindings and the bridge reads them.
 * @module @deepseek-ai/dsh-chat-bridge/state
 */

import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type DomainFacility } from '@deepseek-ai/dsh-storage-domain'

/** A member bound to a configured member id. */
const memberRow = z.object({ role: z.literal('member'), memberId: z.string(), pairedAt: z.number() })

/** An owner pairing as domain version 1 stored it; deleted when the domain opens. */
const legacyOwnerRow = z.object({ role: z.literal('owner'), pairedAt: z.number() })

/** A row of the `members` table. */
export const memberBindingSchema = z.discriminatedUnion('role', [memberRow, legacyOwnerRow])
/** The stored value type of `memberBindingSchema`. */
export type MemberBinding = z.infer<typeof memberBindingSchema>
/** The row `/pair` writes for a member. */
export type MemberRow = z.infer<typeof memberRow>

/** A one-time code `/invite` issued for a configured member. */
const memberCode = z.object({ kind: z.literal('member'), memberId: z.string(), expiresAt: z.number() })

/** An owner pairing code as domain version 1 stored it; deleted when the domain opens. */
const legacyOwnerCode = z.object({ kind: z.literal('owner'), expiresAt: z.number() })

/** A row of the `codes` table. */
export const codeRecordSchema = z.discriminatedUnion('kind', [memberCode, legacyOwnerCode])
/** The stored value type of `codeRecordSchema`. */
export type CodeRecord = z.infer<typeof codeRecordSchema>
/** The row `/invite` writes. */
export type MemberCodeRecord = z.infer<typeof memberCode>

/**
 * The session a conversation currently talks to and the workspace its next
 * session is created in. The workspace fields are set together by `/ws <n>`.
 * Version 1 stored a workspace alias name as `workspace`; that name is dropped when the row is read.
 */
export const bindingRecordSchema = z.object({
  sessionId: z.string().optional(),
  workspaceId: z.string().optional(),
  workspacePath: z.string().optional(),
})
/** The stored value type of `bindingRecordSchema`. */
export type BindingRecord = z.infer<typeof bindingRecordSchema>

/** The workspace a conversation picked with `/ws <n>`. */
export interface PickedWorkspace {
  workspaceId: string
  workspacePath: string
}

/**
 * The workspace a conversation picked for its next sessions.
 * @param binding - the conversation's binding record.
 * @returns the workspace, or undefined when the conversation picked none.
 */
export function pickedWorkspace(binding: BindingRecord | undefined): PickedWorkspace | undefined {
  if (binding?.workspaceId === undefined || binding.workspacePath === undefined) return undefined
  return { workspaceId: binding.workspaceId, workspacePath: binding.workspacePath }
}

/** One session the bridge can talk to: one it created, or one an owner switched a chat to. */
export const sessionRecordSchema = z.object({
  sessionId: z.string(),
  /** `platform:userId` of the identity that registered the session. */
  ownerKey: z.string(),
  botId: z.string(),
  platform: z.string(),
  route: z.object({ kind: z.enum(['direct', 'group']), chatId: z.string(), threadId: z.string().optional() }),
  /** Absolute working directory the session runs in. */
  cwd: z.string(),
  /** The Host workspace the session is accounted under, when it is. */
  workspaceId: z.string().optional(),
  remoteHost: z.string().optional(),
  agentProfile: z.string().optional(),
  createdAt: z.number(),
})
/** The stored value type of `sessionRecordSchema`. */
export type BridgeSessionRecord = z.infer<typeof sessionRecordSchema>

/**
 * Durable bridge state domain. Version 2 declares no owner bindings, owner codes, or bound groups:
 * the Host owns owner identity. A version-1 unit opens in place; its `groups` rows are not loaded.
 */
export const bridgeDomainSpec = defineDomain({
  name: 'chat_bridge',
  version: 2,
  migrateFrom: [1],
  tables: {
    members: domainTable<string, MemberBinding>(memberBindingSchema),
    codes: domainTable<string, CodeRecord>(codeRecordSchema),
    bindings: domainTable<string, BindingRecord>(bindingRecordSchema),
    sessions: domainTable<string, BridgeSessionRecord>(sessionRecordSchema),
    seen: domainTable<string, number>(z.number()),
    cursors: domainTable<string, Record<string, number>>(z.record(z.string(), z.number())),
  },
})

/** The opened bridge state domain. */
export type BridgeState = Domain<typeof bridgeDomainSpec>

/**
 * Open the bridge domain and delete the owner rows domain version 1 could leave in `members` and `codes`.
 * @param facility - the storage-domain facility.
 * @returns the opened domain, with no owner pairing and no owner code left.
 */
export async function openBridgeState(facility: DomainFacility): Promise<BridgeState> {
  const state = await facility.open(bridgeDomainSpec)
  const members = state.table('members')
  for (const [key, row] of members.entries()) {
    if (row.role === 'owner') await members.delete(key)
  }
  const codes = state.table('codes')
  for (const [key, row] of codes.entries()) {
    if (row.kind === 'owner') await codes.delete(key)
  }
  return state
}
