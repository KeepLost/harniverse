/**
 * The IM-platform identity a user message's logged origin names. The Host
 * records the channel every prompt entered through on `source.origin` and
 * sets `modelVisible` only on a bot prompt it named the sender of in the
 * model request; the label a bubble shows rests on the same two fields, so
 * the page marks exactly the prompts whose sender the model could see.
 */

/** The platform identity of one model-visible bot prompt. */
export interface BotPromptOrigin {
  readonly platform: string
  readonly platformUserId: string
}

/**
 * Read the platform identity of a model-visible bot prompt.
 * @param source - the `source` of a `user/message` event, read structurally.
 * @returns the platform and platform user id; undefined for a prompt from the
 *   web or the command line, for a bot prompt the Host did not mark
 *   model-visible, and for a source that names no complete identity.
 */
export function botPromptOrigin(source: unknown): BotPromptOrigin | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const origin: unknown = (source as { origin?: unknown }).origin
  if (typeof origin !== 'object' || origin === null) return undefined
  const record = origin as { channel?: unknown; modelVisible?: unknown; platform?: unknown; platformUserId?: unknown }
  if (record.channel !== 'bot' || record.modelVisible !== true) return undefined
  if (typeof record.platform !== 'string' || typeof record.platformUserId !== 'string') return undefined
  return { platform: record.platform, platformUserId: record.platformUserId }
}
