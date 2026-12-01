/**
 * The QQ platform: the replaceable transports, the per-app mount shared by configured and
 * managed bots, and the {@link ChatPlatformDescriptor} a host reads to list, validate, and mount
 * QQ apps.
 * @module @deepseek-ai/dsh-chat-adapter-qq/platform
 */

import type { Context } from '@deepseek-ai/cordis'
import { ChatAdapterError, type ChatPlatformDescriptor } from '@deepseek-ai/dsh-chat-adapter'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { userAgent } from '@deepseek-ai/dsh-identity'
import WebSocket from 'ws'
import { classify, QqAdapter } from './adapter.ts'
import { DEFAULT_API_ORIGIN, QqApi, SANDBOX_API_ORIGIN } from './api.ts'
import { INTENT_GROUP_AND_C2C, type SocketLike } from './gateway.ts'
import { AccessToken, DEFAULT_TOKEN_URL, type FetchLike } from './token.ts'

/** Bot AppID: five to twenty digits. */
export const APP_ID_PATTERN = /^\d{5,20}$/

/** Environments a managed app may select. */
const SITES = [
  { value: 'production', label: '正式环境' },
  { value: 'sandbox', label: '沙箱环境' },
] as const

/** One configured app. */
export interface AppConfig {
  /** Bot AppID; it becomes the adapter's `botId`. */
  appId: string
  /** Credential reference holding the AppSecret. */
  secretRef: string
  /** Talk to the sandbox API instead of the production one. */
  sandbox: boolean
}

/** Replaceable transports; tests substitute a fake platform and socket. */
export const internals: { fetch: FetchLike; createSocket: (url: string) => SocketLike } = {
  fetch: (input, init) => globalThis.fetch(input, init),
  // `ws` is a structural superset of SocketLike.
  createSocket: url => new WebSocket(url, { headers: { 'user-agent': userAgent() } }),
}

/** Build the REST client of one app: a token cache over the shared fetch, invalidated when the platform rejects its token. */
function apiFor(appId: string, secret: () => Promise<string>, baseUrl: string, fetch: FetchLike = internals.fetch): QqApi {
  const tokens = new AccessToken({ appId, secret, tokenUrl: DEFAULT_TOKEN_URL, fetch })
  return new QqApi({
    appId,
    baseUrl,
    token: signal => tokens.get(signal),
    invalidateToken: () => { tokens.invalidate() },
    fetch,
  })
}

/**
 * Resolve the API origin of a managed app.
 * @param value - typed environment; blank selects the production API.
 * @returns one of the declared origins.
 * @throws {ChatAdapterError} `network` when the value is not a declared environment.
 */
function apiOrigin(value: string | undefined): string {
  const typed = value?.trim() ?? ''
  if (typed === '' || typed === 'production') return DEFAULT_API_ORIGIN
  if (typed === 'sandbox') return SANDBOX_API_ORIGIN
  throw new ChatAdapterError('network', 'qq', 'the environment is not a supported choice')
}

/**
 * Mount one adapter for an app in the calling scope. The secret must resolve now: a missing
 * credential or a malformed AppID fails the mount instead of a later connection attempt.
 * @param ctx - scope owning the registration.
 * @param app - the app to mount.
 */
export async function mountApp(ctx: Context, app: AppConfig): Promise<void> {
  if (!APP_ID_PATTERN.test(app.appId)) throw new Error(`chat-adapter-qq: ${JSON.stringify(app.appId)} is not a QQ AppID`)
  const ref = credentialRef(app.secretRef)
  if (await ctx.credentials.resolve(ref) === undefined) throw new Error(`chat-adapter-qq: credential ${app.secretRef} is unset`)
  const secret = async (): Promise<string> => {
    const current = await ctx.credentials.resolve(ref)
    if (current === undefined) throw new Error(`credential ${app.secretRef} is unset`)
    return current.value.trim()
  }
  const fetch: FetchLike = (input, init) => internals.fetch(input, init)
  const adapter = new QqAdapter({
    api: apiFor(app.appId, secret, app.sandbox ? SANDBOX_API_ORIGIN : DEFAULT_API_ORIGIN, fetch),
    intents: INTENT_GROUP_AND_C2C,
    fetch,
    createSocket: url => internals.createSocket(url),
    warn: (message, error) => { ctx.logger.warn(`${message}: ${error instanceof Error ? error.message : String(error)}`) },
  })
  ctx.effect(() => ctx.chatAdapters.register(adapter))
}

/** The QQ platform as a host-listable, probe-able, mountable channel. */
export const qqDescriptor: ChatPlatformDescriptor = {
  platform: 'qq',
  label: 'QQ',
  fields: [
    {
      key: 'appId', label: 'AppID', secret: false, required: true, placeholder: '102xxxxxxx',
      hint: 'QQ 开放平台（q.qq.com）机器人「开发设置」中的 AppID',
    },
    { key: 'appSecret', label: 'AppSecret', secret: true, required: true, hint: '同一页面上与 AppID 配套的 AppSecret' },
    { key: 'sandbox', label: '环境', secret: false, required: false, hint: '留空使用正式环境', options: SITES },
  ],
  async probe(values, signal) {
    const appId = values.appId?.trim() ?? ''
    if (!APP_ID_PATTERN.test(appId)) throw new ChatAdapterError('auth-failed', 'qq', 'the value is not a QQ AppID')
    const secret = values.appSecret?.trim() ?? ''
    if (secret === '') throw new ChatAdapterError('auth-failed', 'qq', 'the AppSecret is empty')
    const api = apiFor(appId, () => Promise.resolve(secret), apiOrigin(values.sandbox))
    try {
      const self = await api.self(signal)
      return { botId: appId, displayName: self.username === undefined || self.username === '' ? appId : self.username }
    } catch (error) {
      throw classify(error, 'run')
    }
  },
  async mount(ctx, bot) {
    const secretRef = bot.secretRefs.appSecret
    if (secretRef === undefined) throw new Error('chat-adapter-qq: the managed bot has no appSecret credential')
    await mountApp(ctx, { appId: bot.values.appId?.trim() ?? '', secretRef, sandbox: apiOrigin(bot.values.sandbox) === SANDBOX_API_ORIGIN })
  },
}
