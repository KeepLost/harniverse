/**
 * The `ctx.chatBridge` service surface: adapter run state and per-bot defaults
 * for new owner sessions. Owner bindings live on the Host: the bridge reads
 * them and manages none.
 * @module @deepseek-ai/dsh-chat-bridge/types
 */

/** Run state of one mounted adapter. */
export type AdapterRunState = 'running' | 'reconnecting' | 'credential-rejected' | 'conflict' | 'stopped'

/** An adapter's run state and, for every state but `running` and `stopped`, the sentence `/status` shows. */
export interface AdapterStatus {
  readonly state: AdapterRunState
  readonly message?: string
}

/** Defaults a bot applies to new sessions of owners. Members never read them. */
export interface ChatBotSettings {
  /** Absolute workspace directory for new sessions of owners. */
  workspace?: string
  /** Model for new sessions of owners. */
  model?: { provider: string; model: string; reasoningEffort?: string }
  /** Agent Preset id for new sessions of owners. */
  agentProfile?: string
}

/**
 * Settings of the bot `(platform, botId)`.
 * @returns the bot's settings, or undefined for none.
 */
export type BotSettingsProvider = (platform: string, botId: string) => ChatBotSettings | undefined

/** What a host plugin may read on the running chat bridge. */
export interface ChatBridgeService {
  /**
   * Run state of one mounted adapter.
   * @param platform - platform id of the adapter.
   * @param botId - bot id of the adapter.
   * @returns the state, or undefined while the adapter is not attached.
   */
  adapterState(platform: string, botId: string): AdapterStatus | undefined
  /**
   * Provide per-bot defaults, consulted whenever a new session of an owner is created; the first provider
   * that returns settings for the bot wins.
   * @param provider - settings of the bot `(platform, botId)`, or undefined for none.
   * @returns a disposer that removes this registration.
   */
  useBotSettings(provider: BotSettingsProvider): () => void
}
