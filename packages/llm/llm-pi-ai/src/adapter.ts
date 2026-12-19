/**
 * Generic pi-ai-backed implementation of the Harness LLM seam.
 *
 * Each resolution produces one **immutable** snapshot — the profiles plus a
 * `Models` collection holding the `Provider` each route built — and an
 * operation captures a whole snapshot before its first `await`. A
 * configuration change builds a *new* collection rather than mutating the one
 * in use, because `Models.streamSimple()` is lazy: it resolves the provider
 * when the stream is first consumed, which is after the credential await, so a
 * mutated collection would let a request that started under one configuration
 * finish under another — or fail with a provider that no longer exists. This is
 * what makes the seam's per-step call freeze (`llm.prepareCall()`) hold all the
 * way down: switching models mid-reply takes effect on the next step, never
 * inside the one in flight.
 *
 * Credentials stay outside that collection. The harness resolves a route's key
 * through its own seam and passes it as the request's `apiKey` option, which
 * pi-ai treats as the highest-priority auth override — so `Models` never holds
 * a credential store and the harness keeps its fail-loud reference semantics.
 *
 * @module dsh-llm-pi-ai/adapter
 */

import { clampThinkingLevel, createModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import type {
  Api,
  Model,
  Models,
  ModelThinkingLevel,
  MutableModels,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import {
  attributionHeaders,
  contentHasImage,
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  userAgent,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmFailure,
  LlmReasoningDrop,
  LlmWireAttempt,
  LlmWireAttemptOutcome,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ReasoningEffortId as ReasoningEffortIdType,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { wireDiagnosticHeaders, wireRequestMetadata } from '@deepseek-ai/dsh-llm'
import type { RequestImageBudgetLimits } from '@deepseek-ai/dsh-llm/request-images'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { ResolvedPiAiProviderProfile } from './config.ts'
import { toPiContext } from './context.ts'
import type { ImageRequestPolicy } from '@deepseek-ai/dsh-attachment'
import { piStreamOptions } from './request-options.ts'
import { toStreamChunks } from './stream.ts'

/**
 * The wire protocols whose request options this adapter assembles itself
 * through {@link piStreamOptions}. Every other protocol keeps pi-ai's
 * `streamSimple()` dispatch, which already maps the reasoning selection into
 * that protocol's own fields.
 */
const PROTOCOL_OWNED_OPTIONS: ReadonlySet<string> = new Set([
  'anthropic-messages',
  'openai-responses',
])

/** One resolution's frozen view: the profiles and the collection built from them. */
interface PiAiSnapshot {
  /** The resolved profiles this collection was built from, used as its identity. */
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>
  /** Providers for exactly those profiles; never mutated once published. */
  models: Models
}

/** Constructor options for {@link PiAiAdapter}: the two resolution hooks the plugin owns. */
export interface PiAiAdapterOptions {
  /** Current validated profiles by provider route; called once per operation. */
  profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>
  /**
   * Resolve the credential for one already-resolved profile; called once per
   * stream call and frozen for that call. `undefined` defers to the route's own
   * pi-ai auth, which for an installed catalog route is its provider-native
   * ambient discovery; the plugin allows that only for a profile naming no
   * credential at all, because a named reference that misses throws `LlmError`
   * `MISSING_CREDENTIAL` rather than falling back.
   */
  resolveApiKey: (provider: string, profile: ResolvedPiAiProviderProfile) => Promise<string | ResolvedPiAiCredential | undefined>
  /** Resolve the optional durable attachment service at request time. */
  resolveAttachments?: () => AttachmentStore | undefined
  /**
   * Observe one assistant history message degrading to provider-neutral
   * conversion because its stored replay state is unusable by this build.
   */
  onReplayDegrade?: (detail: { provider: string; model: string; reason: string }) => void
}

/** Credential value and the provider-selected wire authentication form. */
export interface ResolvedPiAiCredential {
  value: string
  authMode: 'api-key' | 'bearer'
}

interface WireAttemptState {
  readonly attempt: number
  readonly request: ReturnType<typeof wireRequestMetadata>
  readonly startedAt: number
  response?: { status: number; headers?: Record<string, string> }
  reported: boolean
}

function wireUrl(model: Model<Api>): string {
  // The SDKs append their canonical resource paths to the configured base:
  // the OpenAI SDK `/responses` and `/chat/completions`, the Anthropic SDK
  // `/v1/messages`. The diagnostic names the address the wire actually hits,
  // including a base whose own trailing `/v1` the Anthropic path repeats.
  const path = model.api === 'openai-responses'
    ? '/responses'
    : model.api === 'anthropic-messages'
      ? '/v1/messages'
      : '/chat/completions'
  return `${model.baseUrl.replace(/\/$/u, '')}${path}`
}

function wireFailure(error: unknown): LlmFailure {
  if (error instanceof LlmError) return error.failure
  return {
    /* v8 ignore next -- pi-ai normalizes a non-Error throw into an Error message
       before it can reach this adapter; the cast keeps the record readable if a
       future provider path ever throws a bare value. */
    message: error instanceof Error ? error.message : String(error),
    code: 'PI_AI_ERROR',
  }
}

/** Recover the status and provider message pi-ai embeds in SDK errors. */
function enrichWireFailure(failure: LlmFailure): LlmFailure {
  /* v8 ignore next -- reached only through a thrown error, and no failure this
     adapter throws carries a status of its own. */
  if (failure.status !== undefined) return failure
  const match = /^(\d{3}):\s*(\{.*\})$/u.exec(failure.message)
  if (match === null) return failure
  // Both groups are mandatory, so a match always names its body and status.
  const bodyText = match[2] as string
  const status = Number(match[1])
  let message = failure.message
  try {
    const body = JSON.parse(bodyText) as { message?: unknown }
    if (typeof body.message === 'string') message = body.message
  } catch {
    // The SDK status line remains useful when its embedded body is not JSON.
  }
  return { ...failure, message, status }
}

function wireOutcome(reason: Extract<StreamChunk, { type: 'finish' }>['reason'], response: WireAttemptState['response']): LlmWireAttemptOutcome {
  if (reason.kind === 'aborted') return 'aborted'
  if (reason.kind === 'error') return response !== undefined && response.status >= 400 ? 'http-error' : 'stream-error'
  return 'success'
}

/** Copy profile stream knobs into pi-ai's common option vocabulary. */
function profileOptions(
  profile: ResolvedPiAiProviderProfile,
  credential: ResolvedPiAiCredential | undefined,
): SimpleStreamOptions {
  return {
    ...credential?.authMode === 'api-key' ? { apiKey: credential.value } : {},
    ...credential?.authMode === 'bearer' && profile.apiKeyEnv !== undefined
      ? { env: { [profile.apiKeyEnv]: credential.value } }
      : {},
    ...profile.cacheRetention === undefined ? {} : { cacheRetention: profile.cacheRetention },
    ...profile.transport === undefined ? {} : { transport: profile.transport },
    ...profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs },
    ...profile.websocketConnectTimeoutMs === undefined ? {} : { websocketConnectTimeoutMs: profile.websocketConnectTimeoutMs },
    // The agent recovery layer owns visible attempts; one adapter call is one SDK attempt.
    maxRetries: 0,
  }
}

/**
 * The profile default this exact model can actually take, for DESCRIBING it.
 * A configured level the model does not support yields none rather than
 * throwing: `resolveModel` builds the model catalog, and a catalog that fails
 * takes its whole provider out of every picker — so one mis-set profile field
 * would hide every model on the route, including the ones that support the
 * level. The request path still refuses, which is where a bad configuration
 * belongs: describing what a model can do must not fail because a deployment
 * asked it for something it cannot.
 * @param model - the resolved model descriptor.
 * @param effort - the profile's configured level, if any.
 * @returns the level when this model supports it, otherwise undefined.
 */
function describableReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel | undefined,
): ModelThinkingLevel | undefined {
  if (effort === undefined) return undefined
  return getSupportedThinkingLevels(model).some(level => level === effort)
    ? effort as ModelThinkingLevel
    : undefined
}

/**
 * Implicit thinking level for a reasoning-capable model when neither the
 * request nor the profile names one: the middle level `medium`, clamped to
 * the model's nearest supported level. A reasoning-capable model always
 * exposes a level beyond `off` — the config layer refuses a hand-declared
 * dict without one, and shipped catalog entries agree — so the clamp lands
 * on a real level.
 * @param model - the resolved model descriptor.
 * @returns the level an unspecified request will send, or `undefined` for
 *   models without a described reasoning capability.
 */
function implicitThinkingLevel(model: Model<Api>): ModelThinkingLevel | undefined {
  if (!model.reasoning) return undefined
  return clampThinkingLevel(model, 'medium')
}

/**
 * The effort an unspecified request starts from: the model's configured
 * default, else the route's. An explicit `default` pin returns
 * `'pinned-none'`: naming no effort is that model's configured answer, and
 * neither the route default nor the implicit middle level crosses it. The
 * implicit level for reasoning-capable models is layered on by the callers,
 * who hold the resolved model descriptor.
 * @param profile - the provider profile the request resolved through.
 * @param model - the model id the profile resolved.
 * @returns the pre-validation level, `'pinned-none'`, or `undefined` when
 *   nothing applies.
 */
function effectiveDefaultEffort(
  profile: ResolvedPiAiProviderProfile,
  model: string,
): ModelThinkingLevel | 'pinned-none' | undefined {
  const configuredDefault = profile.configuredDefaultEffort.get(model)
  if (configuredDefault === 'default') return 'pinned-none'
  if (configuredDefault !== undefined) return configuredDefault
  return profile.reasoning
}

/**
 * Validate an explicit Harness/profile effort without invoking pi-ai's clamp.
 */
function resolveReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel | undefined,
): ModelThinkingLevel | undefined {
  if (effort === undefined) return undefined
  const supported = getSupportedThinkingLevels(model)
  if (supported.some(level => level === effort)) return effort as ModelThinkingLevel
  throw new LlmError(
    `pi-ai provider "${model.provider}" model "${model.id}" does not support reasoning effort "${effort}"`,
    'UNSUPPORTED_REASONING_EFFORT',
  )
}

/**
 * Selectable reasoning efforts for one model, or nothing at all.
 *
 * A model that carries no reasoning metadata — every hand-declared one, and
 * every catalog model pi-ai marks as non-reasoning — is reported by pi-ai as
 * supporting the single level `off`. Passing that through would offer a control
 * that cannot do what it says: `off` is translated to *omitting* the reasoning
 * option, which for such a model is byte-for-byte the same request as naming no
 * effort — so a provider whose own default is to think would keep thinking with
 * `off` selected. Omitting `reasoning` entirely is the seam's way of saying the
 * capability is unavailable, which leaves the surface offering only the
 * provider's default.
 * @param model - the resolved model descriptor.
 * @param defaultLevel - the profile's configured effort, already validated.
 * @returns the `reasoning` field, or an empty object when none can be offered.
 */
function reasoningInfo(
  model: Model<Api>,
  defaultLevel: ModelThinkingLevel | undefined,
): Pick<LlmResolvedModelInfo, 'reasoning'> | Record<string, never> {
  if (!model.reasoning) return {}
  const levels = getSupportedThinkingLevels(model)
  return {
    reasoning: {
      efforts: levels.map(level => ({
        id: ReasoningEffortId(level),
        name: `${level.charAt(0).toUpperCase()}${level.slice(1)}`,
      })),
      ...defaultLevel === undefined ? {} : { defaultEffort: ReasoningEffortId(defaultLevel) },
    },
  }
}

/** Merge deployment headers while removing case-insensitive attribution collisions. */
/**
 * The projection request images are prepared under on this route. Shared with
 * `resolveModel`, so a consumer showing "what the model sees" resolves the
 * exact bytes the request path itself would prepare.
 * @param profile - the resolved provider profile holding the configured budgets.
 * @param model - exact model id.
 * @returns the route's request-image policy.
 */
function requestImagePolicy(profile: ResolvedPiAiProviderProfile, model: string): ImageRequestPolicy {
  const budget = profile.configuredImageBudgets.get(model)
  return {
    maxPixels: budget?.pixelBudget === 'low' ? 512 * 512 : budget?.pixelBudget ?? 2_048 * 2_048,
    maxBytes: budget?.maxBytes ?? 1024 * 1024,
  }
}

function requestHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  credential: ResolvedPiAiCredential | undefined,
): Record<string, string> {
  const attribution = attributionHeaders()
  const reserved = new Set(Object.keys(attribution).map(name => name.toLowerCase()))
  return {
    ...Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => !reserved.has(name.toLowerCase()))),
    ...credential?.authMode === 'bearer' ? { authorization: `Bearer ${credential.value}` } : {},
    ...attribution,
  }
}

/**
 * Wrap the fetch implementation pi-ai uses so the attribution `User-Agent`
 * wins on the wire even where the provider stack sets its own value after
 * merging caller headers (pi-ai's Codex route) or appends to it (the Google
 * SDK). The rewrite happens at request time, after every library header
 * decision, and keeps all other headers untouched.
 * @param underlying - the fetch implementation pi-ai would otherwise call.
 * @returns a fetch implementation pinning the attribution User-Agent.
 */
export function enforceAttributionFetch(underlying: typeof globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers)
    headers.set('user-agent', userAgent())
    if (input instanceof Request) return underlying(new Request(input, { headers }), init)
    return underlying(input, init === undefined ? { headers } : { ...init, headers })
  }
}

/**
 * pi-ai-backed multi-provider adapter. Each operation reads the current
 * profiles, so a configuration change reaches the next request without a
 * restart; model descriptors come from the collection those profiles built.
 */
export class PiAiAdapter extends LlmAdapter {
  private snapshot: PiAiSnapshot | undefined

  constructor(private readonly config: PiAiAdapterOptions) {
    super()
  }

  /**
   * The snapshot for the current profiles. Resolution memoizes its result, so
   * an unchanged configuration is recognized by identity; a changed one gets a
   * brand-new collection, leaving any snapshot an operation already captured
   * untouched for as long as that operation holds it.
   */
  private current(): PiAiSnapshot {
    const profiles = this.config.profiles()
    if (this.snapshot?.profiles === profiles) return this.snapshot
    const models: MutableModels = createModels()
    for (const profile of profiles.values()) models.setProvider(profile.piProvider)
    this.snapshot = { profiles, models }
    return this.snapshot
  }

  /** The profile for one route within one snapshot, or the not-owned failure. */
  private profileOf(snapshot: PiAiSnapshot, provider: string): ResolvedPiAiProviderProfile {
    const profile = snapshot.profiles.get(provider)
    if (profile === undefined) {
      throw new LlmError(`pi-ai adapter does not own provider "${provider}"`, 'NO_ADAPTER')
    }
    return profile
  }

  /** The configured descriptor for one exact route/model pair within one snapshot. */
  private modelOf(snapshot: PiAiSnapshot, provider: string, model: string): Model<Api> {
    this.profileOf(snapshot, provider)
    const resolved = snapshot.models.getModel(provider, model)
    if (resolved === undefined) {
      throw new LlmError(`pi-ai provider "${provider}" has no configured model "${model}"`, 'UNKNOWN_MODEL')
    }
    return resolved
  }

  override providerInfo(provider: string): LlmProviderInfo {
    // The configured name, not the route key: `displayName` exists so a
    // deployment can label a route, and a label only the configuration surface
    // reads would leave every selector showing the raw key.
    return { id: provider, name: this.current().profiles.get(provider)?.displayName ?? provider }
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return this.current().profiles.get(provider)?.retryPolicy
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve().then(() => {
      const snapshot = this.current()
      this.profileOf(snapshot, provider)
      return snapshot.models.getModels(provider).map(model => ({
        provider,
        id: model.id,
        name: model.name,
        inputModalities: [...model.input],
      }))
    })
  }

  override resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve().then(() => {
      const snapshot = this.current()
      const profile = this.profileOf(snapshot, provider)
      const resolvedModel = this.modelOf(snapshot, provider, model)
      // A model-level default wins over the route's; "default" is the model's
      // explicit "send no effort", which neither default crosses. A model
      // that describes reasoning but no configured default still reports the
      // implicit middle level, because that is what an unspecified request
      // sends.
      const configuredDefault = effectiveDefaultEffort(profile, model)
      const defaultLevel = describableReasoningLevel(
        resolvedModel,
        configuredDefault === 'pinned-none' ? undefined : configuredDefault ?? implicitThinkingLevel(resolvedModel),
      )
      // Only a cap the deployment configured is a request default; the
      // catalog's `maxTokens` sizes the model and stops there.
      const configuredMaxTokens = profile.configuredMaxTokens.get(model)
      return {
        provider,
        id: model,
        name: resolvedModel.name,
        inputModalities: [...resolvedModel.input],
        context: { contextWindow: resolvedModel.contextWindow },
        maxOutputTokens: resolvedModel.maxTokens,
        ...configuredMaxTokens === undefined ? {} : { defaultMaxTokens: configuredMaxTokens },
        // The projection policy rides only with an advertised image
        // capability: without one there is no "what the model sees" to
        // resolve.
        ...resolvedModel.input.includes('image') ? { imageRequestPolicy: requestImagePolicy(profile, model) } : {},
        ...reasoningInfo(resolvedModel, defaultLevel),
      }
    })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.stop !== undefined) {
      throw new LlmError('llm-pi-ai does not support GenerateOptions.stop', 'UNSUPPORTED_OPTION')
    }
    // One capture per stream call, taken before any await: the profile, the
    // model descriptor, and the collection all come from the same immutable
    // snapshot, and the credential freezes with them. A configuration change
    // mid-request builds a separate snapshot, so this request finishes under
    // the one it started with and the next call picks up the new one.
    const snapshot = this.current()
    const profile = this.profileOf(snapshot, options.provider)
    const model = this.modelOf(snapshot, options.provider, options.model)
    // An unspecified request on a reasoning-capable model still sends an
    // explicit level: without one, gateways and hybrid models inline their
    // chain of thought into the visible text instead of a thinking block.
    const configuredDefault = effectiveDefaultEffort(profile, model.id)
    // A session-title request locks thinking off before any default or
    // explicit selection applies, mirroring the llm-deepseek deployment lock:
    // the small output budget is reserved for visible title text, and a
    // thinking turn would either burn it or refuse the tiny cap outright.
    const reasoning = options.purpose === 'session-title'
      ? 'off'
      : resolveReasoningLevel(
        model,
        options.reasoningEffort ?? (configuredDefault === 'pinned-none'
          ? undefined
          : configuredDefault ?? implicitThinkingLevel(model)),
      )
    const resolvedCredential = await this.config.resolveApiKey(options.provider, profile)
    const credential = typeof resolvedCredential === 'string'
      ? { value: resolvedCredential, authMode: 'api-key' as const }
      : resolvedCredential

    const consumer = new AbortController()
    const upstream = options.signal === undefined
      ? consumer.signal
      : AbortSignal.any([options.signal, consumer.signal])
    const streamIdleTimeoutMs = profile.streamIdleTimeoutMs
    using watchdog = idleWatchdog(upstream, streamIdleTimeoutMs, 'LLM_STREAM_IDLE_TIMEOUT')
    const exchangeId = options.wireExchangeId ?? crypto.randomUUID()
    let attemptNumber = 0
    let activeAttempt: WireAttemptState | undefined
    const report = (outcome: LlmWireAttemptOutcome, failure?: LlmFailure): void => {
      const attempt = activeAttempt
      if (attempt === undefined || attempt.reported || options.onWireAttempt === undefined) return
      attempt.reported = true
      const response = attempt.response
      const record: LlmWireAttempt = {
        exchangeId,
        attempt: attempt.attempt,
        api: String(model.api),
        provider: options.provider,
        model: options.model,
        url: wireUrl(model),
        method: 'POST',
        request: attempt.request,
        ...response === undefined ? {} : { response },
        ...failure === undefined ? {} : { failure },
        outcome,
        durationMs: Math.max(0, Date.now() - attempt.startedAt),
      }
      options.onWireAttempt(record)
    }
    const onPayload = options.onWireAttempt === undefined
      ? undefined
      : (payload: unknown): undefined => {
        activeAttempt = {
          attempt: ++attemptNumber,
          request: wireRequestMetadata(payload),
          startedAt: Date.now(),
          reported: false,
        }
        return undefined
      }
    const onResponse = options.onWireAttempt === undefined
      ? undefined
      : (response: { status: number; headers: Record<string, string> }): void => {
        /* v8 ignore next -- the SDK reports a payload before its response, so an
           attempt is always active here; the guard keeps a future SDK ordering
           change from writing onto no attempt. */
        if (activeAttempt === undefined) return
        activeAttempt.response = {
          status: response.status,
          ...(() => {
            const headers = wireDiagnosticHeaders(response.headers)
            /* v8 ignore next -- every real HTTP reply carries `date` and
               `content-type`, both of which the diagnostic filter keeps. */
            return headers === undefined ? {} : { headers }
          })(),
        }
      }

    try {
      const containsImage = options.messages.some(message => contentHasImage(message.content))
      if (containsImage && !model.input.includes('image')) {
        throw new LlmError(`pi-ai model "${model.id}" does not support image input`, 'UNSUPPORTED_CONTENT')
      }
      const attachments = containsImage ? this.config.resolveAttachments?.() : undefined
      if (containsImage && attachments === undefined) {
        throw new LlmError('pi-ai image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
      }
      const imagePolicy = requestImagePolicy(profile, options.model)
      const imageBudget: RequestImageBudgetLimits = {
        maxBytes: profile.maxRequestImageBytes,
        maxCount: profile.maxRequestImages,
        byteQuantum: profile.imageOffloadByteQuantum,
        countQuantum: profile.imageOffloadCountQuantum,
      }
      // Every drop this request reports names the protocol that observed it.
      const onReasoningDrop = options.onReasoningDrop
      const reportReasoningDrop = onReasoningDrop === undefined
        ? undefined
        : (drop: LlmReasoningDrop): void => { onReasoningDrop({ ...drop, api: String(model.api) }) }
      // The history conversion reads the observer off the request it converts.
      const contextOptions = reportReasoningDrop === undefined
        ? options
        : { ...options, onReasoningDrop: reportReasoningDrop }
      const onReplayDegrade = this.config.onReplayDegrade === undefined ? undefined : (reason: string): void => {
        this.config.onReplayDegrade?.({ provider: options.provider, model: options.model, reason })
      }
      const context = attachments === undefined
        ? toPiContext(contextOptions, onReplayDegrade)
        : await toPiContext(contextOptions, attachments, imagePolicy, onReplayDegrade, imageBudget)
      const common = {
        ...profileOptions(profile, credential),
        ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) },
        ...onPayload === undefined ? {} : { onPayload },
        ...onResponse === undefined ? {} : { onResponse },
        signal: watchdog.signal,
        // Profile headers are deployment-owned; attribution names are
        // Harness-owned and therefore win collisions.
        headers: requestHeaders(profile.headers, credential),
        fetch: enforceAttributionFetch(globalThis.fetch),
      }
      // The two protocols this adapter assembles itself take their options
      // through the protocol's own vocabulary; every other protocol keeps
      // `streamSimple()`, where its own dispatch already decides reasoning.
      const events = PROTOCOL_OWNED_OPTIONS.has(String(model.api))
        ? snapshot.models.stream(model, context, {
          ...common,
          ...piStreamOptions(model, {
            reasoning,
            thinkingBudgets: profile.thinkingBudgets,
            maxTokens: options.maxTokens,
            temperature: options.temperature,
          }),
        })
        : snapshot.models.streamSimple(model, context, {
          ...common,
          // pi-ai's simple vocabulary types no `off`: its dispatches treat an
          // absent option as the level's own absence, which is `off` there.
          ...reasoning === undefined || reasoning === 'off' ? {} : { reasoning },
          ...profile.thinkingBudgets === undefined ? {} : { thinkingBudgets: profile.thinkingBudgets },
          ...options.temperature === undefined ? {} : { temperature: options.temperature },
          ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
        })
      const iterator = toStreamChunks(events, model.contextWindow, options.signal, reportReasoningDrop)[Symbol.asyncIterator]()
      let exhausted = false
      try {
        while (true) {
          const result = await watchdog.next(iterator)
          const timeout = timeoutOf(watchdog.signal, 'LLM_STREAM_IDLE_TIMEOUT')
          if (timeout !== undefined) throw timeout
          if (result.done) {
            exhausted = true
            return
          }
          if (result.value.type === 'finish') {
            const failure = result.value.reason.kind === 'error' || result.value.reason.kind === 'aborted'
              ? enrichWireFailure(result.value.reason.failure)
              : undefined
            if (failure?.status !== undefined && activeAttempt !== undefined && activeAttempt.response === undefined) {
              activeAttempt.response = { status: failure.status }
            }
            report(wireOutcome(result.value.reason, activeAttempt?.response), failure)
          }
          yield result.value
        }
      } finally {
        if (!exhausted) {
          consumer.abort('pi-ai stream consumer stopped')
          try {
            await iterator.return(undefined)
          } catch (_abortedSdkTeardown) {
            // The stable signal already owns SDK termination; return-time abort cannot add an outcome.
          }
        }
      }
    } catch (error: unknown) {
      if (timeoutOf(watchdog.signal, 'LLM_STREAM_IDLE_TIMEOUT') !== undefined) {
        report('stream-error', wireFailure(error))
        throw new LlmError(`pi-ai stream idle timeout after ${streamIdleTimeoutMs}ms`, 'TIMEOUT', { cause: error })
      }
      if (options.signal?.aborted) {
        report('aborted', enrichWireFailure(wireFailure(error)))
        throw new LlmError('pi-ai request aborted by caller', 'ABORTED', { cause: error })
      }
      report('stream-error', enrichWireFailure(wireFailure(error)))
      throw error
    } finally {
      if (activeAttempt !== undefined && !activeAttempt.reported) {
        report(options.signal?.aborted ? 'aborted' : 'stream-error', options.signal?.aborted
          ? wireFailure(new LlmError('pi-ai request aborted by caller', 'ABORTED'))
          : wireFailure(new LlmError('pi-ai stream ended before a terminal result', 'STREAM_CLOSED')))
      }
      consumer.abort('pi-ai stream consumer stopped')
    }
  }
}
