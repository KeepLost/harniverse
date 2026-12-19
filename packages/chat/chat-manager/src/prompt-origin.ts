/**
 * The manager's half of the prompt origin. Its `llm/prompt-origin` listener
 * accepts a bot origin only for a bridge Grant and records whether the session
 * runs in a bot-facing workspace; its `user/message` projection names the
 * sender to the model for exactly the prompts whose logged origin says so.
 * @module @deepseek-ai/dsh-chat-manager/prompt-origin
 */

import { realpath } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-chat-adapter'
import { DEFAULT_GRANT_ID_REF } from '@deepseek-ai/dsh-chat-harniverse-client'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, Message, MessageSource, PromptOrigin, PromptOriginPrincipal } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionMessageProjection } from '@deepseek-ai/dsh-session/surface'

/** The Grant names `ensureBridgeGrant` and `dsh chat init` register: `chat-bridge`, or that and a fourteen-digit timestamp. */
const BRIDGE_GRANT_NAME = /^chat-bridge(?:-\d{14})?$/u

/** The platform identity of a bot prompt: all the model may learn of its sender. */
interface BotSender {
  platform: string
  platformUserId: string
}

/** What the listener needs from the manager. */
interface PromptOriginHost {
  /**
   * The default workspaces configured on the bots. A session whose working
   * directory is one of them is in a bot-facing workspace.
   * @returns absolute workspace paths.
   */
  botWorkspaces(): readonly string[]
}

/**
 * Whether a Grant carries the name the bridge is registered under.
 * @param name - the Grant's name.
 * @returns true for `chat-bridge` or `chat-bridge-<timestamp>`.
 */
function isBridgeGrantName(name: string): boolean {
  return BRIDGE_GRANT_NAME.test(name)
}

/**
 * The model-visible marker of one bot prompt: the platform user id and the
 * platform, on the line the prompt text starts with.
 * @param sender - the platform identity the logged origin records.
 * @param platformTitle - the platform's display title, or its id.
 * @returns the marker, ended by a newline.
 */
function botIdentityMarker(sender: BotSender, platformTitle: string): string {
  return `[User ${sender.platformUserId} from ${platformTitle}]\n`
}

/** The platform identity a bot origin carries, or undefined when it lacks one. */
function declaredSender(origin: PromptOrigin): BotSender | undefined {
  if (origin.platform === undefined || origin.platformUserId === undefined) return undefined
  return { platform: origin.platform, platformUserId: origin.platformUserId }
}

/** Read the platform identity of a logged origin that is a model-visible bot prompt, or undefined for any other. */
function markedSender(source: MessageSource): BotSender | undefined {
  if (!('origin' in source)) return undefined
  const origin: unknown = source.origin
  if (typeof origin !== 'object' || origin === null) return undefined
  const record = origin as { channel?: unknown; modelVisible?: unknown; platform?: unknown; platformUserId?: unknown }
  if (record.channel !== 'bot' || record.modelVisible !== true) return undefined
  if (typeof record.platform !== 'string' || typeof record.platformUserId !== 'string') return undefined
  return { platform: record.platform, platformUserId: record.platformUserId }
}

/**
 * Put the marker at the head of the message's text without moving a block:
 * it opens the first text block, and a message with no text block gets one
 * trailing block. The `image/offload` projection locates images by their
 * position in the durable block list and applies them to this projection, so
 * no block may shift.
 * @param message - the logged message.
 * @param marker - the marker text.
 * @returns a frozen copy; the logged message is untouched.
 */
function withMarker(message: Message, marker: string): Message {
  const content: ContentBlock[] = [...message.content]
  const index = content.findIndex(block => block.type === 'text')
  const head = content[index]
  if (head?.type === 'text') content[index] = { ...head, text: marker + head.text }
  else content.push({ type: 'text', text: marker })
  return deepFreeze({ ...message, content })
}

/**
 * The `user/message` projection that makes a model-visible bot prompt name
 * its sender. It reads the logged origin alone, so the derived message is a
 * function of the log.
 * @param platformTitle - resolves a platform id to its display title.
 * @returns the projection to register on the session store.
 */
function botIdentityProjection(platformTitle: (platform: string) => string): SessionMessageProjection<'user/message'> {
  return {
    type: 'user/message',
    project(event) {
      const sender = markedSender(event.data.source)
      if (sender === undefined) return new Map()
      return new Map([[event.seq, withMarker(event.data, botIdentityMarker(sender, platformTitle(sender.platform)))]])
    },
  }
}

/** Whether a principal is the Grant of the embedded bridge or of a `dsh chat` registered under the bridge's name. */
async function isBridgeGrant(ctx: Context, principal: PromptOriginPrincipal | undefined): Promise<boolean> {
  if (principal?.kind !== 'grant') return false
  // The owner may rename the embedded Grant, so it is recognized by its id alone.
  const embedded = (await ctx.credentials.resolve(credentialRef(DEFAULT_GRANT_ID_REF)))?.value
  if (embedded === principal.grantId) return true
  const grants = await ctx.authentication.listGrants()
  return grants.some(grant => grant.id === principal.grantId && grant.kind === 'api-client' && isBridgeGrantName(grant.name))
}

/** Resolve a path that exists; an absent one has no realpath and is compared as the string it is. */
async function realPath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch {
    // ENOENT and alike: a bot default workspace need not exist yet.
    return undefined
  }
}

/** Whether two paths name one directory, by realpath while both exist and as strings otherwise. */
async function sameDirectory(left: string, right: string): Promise<boolean> {
  const [realLeft, realRight] = await Promise.all([realPath(left), realPath(right)])
  if (realLeft !== undefined && realRight !== undefined) return realLeft === realRight
  return left === right
}

/** Whether the session's working directory is one of the bots' default workspaces. */
async function inBotFacingWorkspace(ctx: Context, host: PromptOriginHost, sessionId: SessionId): Promise<boolean> {
  const cwd = ctx.sessions.get(sessionId)?.header.cwd
  if (cwd === undefined) return false
  for (const workspace of host.botWorkspaces()) {
    if (await sameDirectory(cwd, workspace)) return true
  }
  return false
}

/**
 * Register the manager's `llm/prompt-origin` listener and the identity-marker
 * projection. Both leave with the registering scope.
 * @param ctx - the manager's context.
 * @param host - the manager's bot registry.
 */
export function registerPromptOrigin(ctx: Context, host: PromptOriginHost): void {
  ctx.on('llm/prompt-origin', async ({ principal, sessionId, origin }, next) => {
    if (origin.channel !== 'bot') return next()
    const identity = declaredSender(origin)
    if (identity === undefined || !await isBridgeGrant(ctx, principal)) return undefined
    const facing = await inBotFacingWorkspace(ctx, host, sessionId)
    return { channel: 'bot', ...identity, ...(facing ? { modelVisible: true } : {}) }
  })
  ctx.sessions.registerMessageProjection(
    botIdentityProjection(platform => ctx.chatAdapters.platform(platform)?.label ?? platform),
  )
}
