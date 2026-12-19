/**
 * The closed IM command table. Every slash command is listed here; text that
 * starts with `/` and names anything else is refused, never forwarded to the
 * model. There is deliberately no permission, context, export, or generic
 * API command.
 * @module @deepseek-ai/dsh-chat-bridge/commands
 */

import type { Actor } from './members.ts'
import { assertNever } from './never.ts'

/** Who may run a command: `pairing` only a sender who is not paired yet, `everyone` any sender. */
export type CommandScope = 'pairing' | 'everyone' | 'grantable' | 'answer' | 'owner'

/** One command row. */
export interface CommandSpec {
  scope: CommandScope
  usage: string
  summary: string
}

/** Every command the bridge understands. */
export const COMMAND_TABLE = {
  id: { scope: 'everyone', usage: '/id', summary: 'show your platform and platform user id' },
  help: { scope: 'everyone', usage: '/help', summary: 'list the commands you can use' },
  whoami: { scope: 'everyone', usage: '/whoami', summary: 'show your role; an owner also sees the workspace and session of this chat' },
  status: { scope: 'everyone', usage: '/status', summary: 'show the connection state of the bridge' },
  pair: { scope: 'pairing', usage: '/pair <code>', summary: 'pair as owner with a one-time pairing code' },
  new: { scope: 'grantable', usage: '/new [profile]', summary: 'start a fresh session' },
  ask: { scope: 'grantable', usage: '/ask <text>', summary: 'send a prompt explicitly' },
  stop: { scope: 'grantable', usage: '/stop', summary: 'cancel the running turn' },
  steer: { scope: 'grantable', usage: '/steer <text>', summary: 'redirect the running turn' },
  queue: { scope: 'grantable', usage: '/queue', summary: 'list your queued prompts' },
  unqueue: { scope: 'grantable', usage: '/unqueue [n]', summary: 'remove a queued prompt' },
  model: { scope: 'grantable', usage: '/model [provider/model]', summary: 'show or pick the model' },
  title: { scope: 'grantable', usage: '/title <text>', summary: 'rename the session' },
  compact: { scope: 'grantable', usage: '/compact', summary: 'compact the conversation context' },
  plan: { scope: 'grantable', usage: '/plan [args]', summary: 'enter or leave plan mode' },
  approve: { scope: 'answer', usage: '/approve <id>', summary: 'approve a pending tool request once' },
  reject: { scope: 'answer', usage: '/reject <id>', summary: 'reject a pending tool request' },
  answer: { scope: 'answer', usage: '/answer <id> <answers>', summary: 'answer a pending question' },
  sessions: { scope: 'owner', usage: '/sessions', summary: 'list the sessions of this chat\'s workspace' },
  session: { scope: 'owner', usage: '/session <n>', summary: 'switch this chat to one of those sessions' },
  ws: { scope: 'owner', usage: '/ws [n]', summary: 'show or pick the workspace for new sessions' },
  reset: { scope: 'owner', usage: '/reset', summary: 'start the conversation over with a fresh context' },
  invite: { scope: 'owner', usage: '/invite <member>', summary: 'issue a one-time pairing code for a member' },
  members: { scope: 'owner', usage: '/members', summary: 'list configured members' },
  revoke: { scope: 'owner', usage: '/revoke <member>', summary: 'unbind a paired member' },
} as const satisfies Record<string, CommandSpec>

/** A command name in the closed table. */
export type CommandName = keyof typeof COMMAND_TABLE

/** The parse of one inbound message body. */
export type ParsedInput =
  | { kind: 'text'; text: string }
  | { kind: 'command'; name: CommandName; args: string }
  | { kind: 'unknown'; name: string }

/**
 * Classify a message body. Any text whose first character is `/` is a command invocation.
 * The name is the lowercase first token, so a path-like `/etc/passwd` is an unknown command, never a prompt.
 * @param controlText - the decoration-free body.
 * @returns plain text, a known command with its argument string, or an unknown command.
 */
export function parseInput(controlText: string): ParsedInput {
  const text = controlText.trim()
  if (!text.startsWith('/')) return { kind: 'text', text }
  const gap = text.search(/\s/)
  const name = (gap < 0 ? text.slice(1) : text.slice(1, gap)).toLowerCase()
  if (!Object.hasOwn(COMMAND_TABLE, name)) return { kind: 'unknown', name }
  return { kind: 'command', name: name as CommandName, args: gap < 0 ? '' : text.slice(gap).trim() }
}

/** Why a known command is unavailable to a sender. */
export type Denial = 'not-granted' | 'owner-only' | 'already-paired'

/**
 * Decide whether an identified sender may run a command. `answer` commands are decided per pending request by the caller.
 * @param actor - the sender's actor.
 * @param name - a known command.
 * @returns undefined when allowed, otherwise the reason.
 */
export function authorize(actor: Actor, name: CommandName): Denial | undefined {
  const scope: CommandScope = COMMAND_TABLE[name].scope
  switch (scope) {
    case 'pairing': return 'already-paired'
    case 'everyone':
    case 'answer': return undefined
    case 'grantable': return actor.commands.has(name) ? undefined : 'not-granted'
    case 'owner': return actor.role === 'owner' ? undefined : 'owner-only'
    /* v8 ignore next 2 -- CommandScope is a closed union */
    default: return assertNever(scope)
  }
}

const HELP_HEADER = 'Commands you can use:'

function row(name: CommandName): string {
  return `${COMMAND_TABLE[name].usage} - ${COMMAND_TABLE[name].summary}`
}

/**
 * Render the help text for one sender.
 * @param actor - the sender's actor.
 * @returns one line per command the sender may use.
 */
export function helpText(actor: Actor): string {
  const lines = (Object.keys(COMMAND_TABLE) as CommandName[])
    .filter(name => authorize(actor, name) === undefined)
    .map(row)
  return [HELP_HEADER, ...lines, 'Any other message is sent to the assistant.'].join('\n')
}

/**
 * Render the help text for a sender who is neither an owner nor a member.
 * @returns the pairing command, the commands everyone has, and the rule for everything else.
 */
export function strangerHelp(): string {
  const lines = (Object.keys(COMMAND_TABLE) as CommandName[])
    .filter(name => COMMAND_TABLE[name].scope === 'pairing' || COMMAND_TABLE[name].scope === 'everyone')
    .map(row)
  return [HELP_HEADER, ...lines, 'Anything else you send is ignored until you are paired.'].join('\n')
}
