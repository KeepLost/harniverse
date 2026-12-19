import type { IncomingMessage } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, AttachmentStore, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type {
  ImageAttachmentLimits,
  ImageAttachmentRef,
  ImageRequestPolicy,
  RequestImageAttachment,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import LlmRuntime, {
  createUserMessage, CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, MessageId, ReasoningEffortId, userAgent,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmWireAttempt, StreamChunk } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { enforceAttributionFetch } from '@deepseek-ai/dsh-llm-pi-ai/src/adapter.ts'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { resolveProfiles } from '../src/config.ts'
import { assemble } from './assemble.ts'
import type { AssembledResult } from './assemble.ts'
import { anthropicTextEvents, closeMockServers, mockServer, textEvents } from './mock-server.ts'

afterEach(async () => {
  vi.unstubAllEnvs()
  await closeMockServers()
})

const IMAGE_REF: ImageAttachmentRef = {
  attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
  mediaType: 'image/png',
  bytes: 1,
  width: 1,
  height: 1,
}

/** Attachment store stub whose request path always projects IMAGE_REF unchanged. */
class ProjectingStubStore extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 1024,
    maxImagesPerMessage: 4,
    maxMessageImageBytes: 4096,
    maxImagePixels: 1024,
    mediaTypes: ['image/png'],
  }

  override validateImage(_input: SaveImageAttachment): Promise<void> {
    return Promise.reject(new Error('not used'))
  }

  override saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    return Promise.reject(new Error('not used'))
  }

  override readImage(_value: ImageAttachmentRef): Promise<StoredImageAttachment> {
    throw new Error('request dispatch must not read the stored original')
  }

  override readImageRequest(_value: ImageAttachmentRef): Promise<RequestImageAttachment> {
    return Promise.resolve({
      attachment: IMAGE_REF,
      variantId: ImageVariantId(`sha256:${'e'.repeat(64)}`),
      data: Uint8Array.of(1),
      mediaType: IMAGE_REF.mediaType,
      bytes: 1,
      width: 1,
      height: 1,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: false,
    })
  }
}

async function harness(baseURL: string, overrides: Record<string, unknown> = {}): Promise<Context> {
  vi.stubEnv('PI_TEST_KEY', 'test-key')
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, {
    providers: { deepseek: { apiKeyEnv: 'PI_TEST_KEY', baseURL, ...overrides } },
  })
  return ctx
}

/** Direct adapter over the real profile resolver, with a fixed key per call. */
function adapterOf(
  providers: Record<string, LlmPiAi.PiAiProviderProfile>,
  apiKey: string | undefined = 'test-key',
): PiAiAdapter {
  return new PiAiAdapter({
    profiles: () => resolveProfiles(providers),
    resolveApiKey: () => Promise.resolve(apiKey),
  })
}

beforeEach(() => {
  // Configuration carries only the reference; these mounts resolve it from
  // the environment, which is the whole credential plane without a seam.
  vi.stubEnv('PI_TEST_KEY', 'test-key')
})

describe('PiAiAdapter provider routing', () => {
  it('reports one compact wire record without copying conversation fields', async () => {
    const server = await mockServer([{ events: textEvents }])
    const adapter = adapterOf({ deepseek: { api: 'openai-completions', baseURL: server.url, models: [{ id: 'm' }] } })
    const records: LlmWireAttempt[] = []
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'deepseek',
      model: 'm',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
      wireExchangeId: 'exchange-1',
      onWireAttempt: record => records.push(record),
    })) chunks.push(chunk)

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      exchangeId: 'exchange-1',
      attempt: 1,
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'm',
      method: 'POST',
      outcome: 'success',
      response: { status: 200 },
      request: {
        bytes: expect.any(Number) as number,
        fingerprint: expect.any(String) as string,
      },
    })
    expect(records[0]?.request).not.toHaveProperty('parameters.messages')
    expect(records[0]?.request).not.toHaveProperty('parameters.tools')
  })

  it('reports provider status and normalized failure facts for an HTTP error', async () => {
    const server = await mockServer([{
      status: 400,
      body: JSON.stringify({ error: { message: 'bad request', type: 'invalid_request_error', code: 'bad' } }),
    }])
    const adapter = adapterOf({ deepseek: { api: 'openai-completions', baseURL: server.url, models: [{ id: 'm' }] } })
    const records: LlmWireAttempt[] = []
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'deepseek', model: 'm', messages: [], wireExchangeId: 'exchange-error',
      onWireAttempt: record => records.push(record),
    })) chunks.push(chunk)

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      exchangeId: 'exchange-error',
      outcome: 'http-error',
      response: { status: 400 },
      failure: { code: 'INVALID_REQUEST', message: 'bad request', status: 400 },
    })
  })

  it('resolves a catalog model dynamically and uses a private endpoint', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, {
      model: 'deepseek-flash',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'hi' }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 1 })
    expect(server.paths).toEqual(['/chat/completions'])
  })

  it('merges profile headers with Harness attribution winning', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url, {
      headers: { 'x-company': 'private', 'User-Agent': 'wrong' },
    })
    await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(server.headers[0]?.['x-company']).toBe('private')
    expect(server.headers[0]?.['user-agent']).toBe(userAgent())
  })

  it('forwards common stream options and profile reasoning', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url, {
      reasoning: 'max',
      cacheRetention: 'none',
      transport: 'sse',
      timeoutMs: 5000,
      websocketConnectTimeoutMs: 3000,
      streamIdleTimeoutMs: 10_000,
      thinkingBudgets: { high: 2048 },
    })
    await assemble(ctx, {
      model: 'deepseek-flash',
      messages: [],
      temperature: 0.2,
      maxTokens: 77,
      sessionId: 'session-for-pi' as never,
    })
    expect(server.requests[0]).toMatchObject({
      model: 'deepseek-flash',
      temperature: 0.2,
      // pi-ai 0.87 sends DeepSeek the legacy `max_tokens` spelling.
      max_tokens: 77,
      thinking: { type: 'enabled' },
      reasoning_effort: 'max',
    })
  })

  it('uses a dynamic request effort and reports unsupported efforts before network I/O', async () => {
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = await harness(server.url, { reasoning: 'max' })

    await assemble(ctx, {
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [],
    })
    expect(server.requests[0]).toMatchObject({ reasoning_effort: 'high' })

    await assemble(ctx, {
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('off'),
      messages: [],
    })
    expect(server.requests[1]).toMatchObject({ thinking: { type: 'disabled' } })
    expect(server.requests[1]).not.toHaveProperty('reasoning_effort')

    const unsupported = await assemble(ctx, {
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('xhigh'),
      messages: [],
    })
    expect(unsupported.finish).toMatchObject({ kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT' } })
    expect(server.requests).toHaveLength(2)
  })

  it('clamps an unspecified request to the nearest supported thinking level', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url)

    await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    // The catalog model supports only high and max; the implicit middle level
    // clamps to high instead of riding a provider default that inlines the
    // chain of thought into the visible text.
    expect(server.requests[0]).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    })
  })

  it('locks thinking off for session-title requests over defaults and explicit efforts', async () => {
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = await harness(server.url, { reasoning: 'max' })

    await assemble(ctx, {
      model: 'deepseek-flash',
      purpose: 'session-title',
      messages: [],
      maxTokens: 32,
    })
    expect(server.requests[0]).toMatchObject({ thinking: { type: 'disabled' } })
    expect(server.requests[0]).not.toHaveProperty('reasoning_effort')

    // An explicit effort does not cross the lock.
    await assemble(ctx, {
      model: 'deepseek-flash',
      purpose: 'session-title',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [],
      maxTokens: 32,
    })
    expect(server.requests[1]).toMatchObject({ thinking: { type: 'disabled' } })
    expect(server.requests[1]).not.toHaveProperty('reasoning_effort')
  })

  it('keeps an explicit defaultReasoningEffort pin off the wire', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: null, low: 'low', medium: 'medium' },
            defaultReasoningEffort: 'default',
          }],
        },
      },
    })

    await assemble(ctx, { provider: 'acme-gateway', model: 'acme-think', messages: [] })
    expect(server.requests[0]).not.toHaveProperty('reasoning_effort')
  })

  it('preserves omitted profile options when constructing the adapter directly', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['deepseek'], adapterOf({
      deepseek: { apiKeyEnv: 'PI_TEST_KEY', baseURL: server.url },
    }))

    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [] })

    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('names a route by its displayName, and by its own key once the profiles drop it', () => {
    const adapter = adapterOf({ 'acme-gateway': {
      displayName: 'Acme Gateway',
      api: 'openai-completions',
      baseURL: 'https://acme.test/v1',
      models: [{ id: 'acme-large' }],
    } })
    expect(adapter.providerInfo('acme-gateway')).toEqual({ id: 'acme-gateway', name: 'Acme Gateway' })

    // The registry and the profiles can disagree for a moment: a refused
    // registration swap leaves the previous routes serving while resolution
    // has already moved on, so a selector may ask about a route the current
    // profiles no longer describe. It gets the key rather than nothing.
    expect(adapter.providerInfo('departed')).toEqual({ id: 'departed', name: 'departed' })
  })

  it('reports unsupported stop sequences rather than silently ignoring them', async () => {
    const server = await mockServer([])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [], stop: ['END'] })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'UNSUPPORTED_OPTION' } })
    expect(server.requests).toEqual([])
  })

  it('reports unknown catalog models before network I/O', async () => {
    const server = await mockServer([])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'not-in-the-catalog', messages: [] })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'UNKNOWN_MODEL' } })
    expect(server.requests).toEqual([])
  })

  it('uses the catalog API implementation, including OpenAI Responses', async () => {
    const server = await mockServer([{ status: 401, body: JSON.stringify({ error: { message: 'expected mock failure' } }) }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: { openai: { apiKeyEnv: 'PI_TEST_KEY', baseURL: `${server.url}/v1` } },
    })
    const result = await assemble(ctx, { provider: 'openai', model: 'gpt-4.1', messages: [] })
    expect(result.finish.kind).toBe('error')
    expect(server.paths).toEqual(['/v1/responses'])
  })

  it('projects request images through readImageRequest with per-model budgets', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ref: ImageAttachmentRef = {
      attachmentId: AttachmentId(`sha256:${'c'.repeat(64)}`),
      mediaType: 'image/png',
      bytes: 4096,
      width: 4096,
      height: 4096,
    }
    const policies: ImageRequestPolicy[] = []
    class ProjectingStore extends AttachmentStore {
      readonly imageLimits: ImageAttachmentLimits = {
        maxImageBytes: 5 * 1024 * 1024,
        maxImagesPerMessage: 20,
        maxMessageImageBytes: 20 * 5 * 1024 * 1024,
        maxImagePixels: 40 * 1000 * 1000,
        mediaTypes: ['image/png'],
      }

      override validateImage(_input: SaveImageAttachment): Promise<void> {
        return Promise.reject(new Error('not used'))
      }

      override saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        return Promise.reject(new Error('not used'))
      }

      override readImage(_value: ImageAttachmentRef): Promise<StoredImageAttachment> {
        throw new Error('request dispatch must not read the stored original')
      }

      override readImageRequest(value: ImageAttachmentRef, policy: ImageRequestPolicy): Promise<RequestImageAttachment> {
        policies.push(policy)
        return Promise.resolve({
          attachment: value,
          variantId: ImageVariantId(`sha256:${'d'.repeat(64)}`),
          data: Uint8Array.of(7, 7, 7),
          mediaType: 'image/png',
          bytes: 3,
          width: 4,
          height: 4,
          depth: 'uchar',
          space: 'srgb',
          hasAlpha: false,
        })
      }
    }

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        openai: {
          apiKeyEnv: 'PI_TEST_KEY',
          baseURL: `${server.url}/v1`,
          models: [{ id: 'gpt-vision', api: 'openai-completions', input: ['text', 'image'], imageMaxBytes: 2048, imagePixelBudget: 'low' }],
        },
      },
    })
    await ctx.plugin(ProjectingStore)

    const result = await assemble(ctx, {
      provider: 'openai',
      model: 'gpt-vision',
      messages: [createUserMessage({
        content: [{ type: 'image', attachment: ref }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })

    expect(result.finish.kind).toBe('stop')
    expect(policies).toEqual([{ maxPixels: 512 * 512, maxBytes: 2048 }])
    expect(JSON.stringify(server.requests[0])).toContain('BwcH')
    expect(JSON.stringify(server.requests[0])).not.toContain('readImage')
  })

  it('resolves an attachment service mounted after the adapter when dispatching an image', async () => {
    const server = await mockServer([{ status: 401, body: JSON.stringify({ error: { message: 'expected mock failure' } }) }])
    const attachmentId = AttachmentId(`sha256:${'a'.repeat(64)}`)
    const ref: ImageAttachmentRef = {
      attachmentId,
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    }
    const readImageRequest = vi.fn((_ref: ImageAttachmentRef, _policy: ImageRequestPolicy): Promise<RequestImageAttachment> =>
      Promise.resolve({
        attachment: ref,
        variantId: ImageVariantId(`sha256:${'b'.repeat(64)}`),
        data: Uint8Array.of(1),
        mediaType: ref.mediaType,
        bytes: 1,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      }))

    class LateAttachmentStore extends AttachmentStore {
      readonly imageLimits: ImageAttachmentLimits = {
        maxImageBytes: 1,
        maxImagesPerMessage: 1,
        maxMessageImageBytes: 1,
        maxImagePixels: 1,
        mediaTypes: ['image/png'],
      }

      override validateImage(_input: SaveImageAttachment): Promise<void> {
        return Promise.reject(new Error('not used'))
      }

      override saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        return Promise.reject(new Error('not used'))
      }

      override readImage(_value: ImageAttachmentRef): Promise<StoredImageAttachment> {
        throw new Error('request dispatch must not read the stored original')
      }

      override readImageRequest(value: ImageAttachmentRef, policy: ImageRequestPolicy): Promise<RequestImageAttachment> {
        return readImageRequest(value, policy)
      }
    }

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: { openai: { apiKeyEnv: 'PI_TEST_KEY', baseURL: `${server.url}/v1` } },
    })
    await ctx.plugin(LateAttachmentStore)

    const result = await assemble(ctx, {
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{ type: 'image', attachment: ref }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })

    expect(result.finish.kind).toBe('error')
    expect(readImageRequest).toHaveBeenCalledWith(ref, expect.anything())
    expect(server.paths).toEqual(['/v1/responses'])
  })

  it('forces one wire request for an SDK-retryable provider failure', async () => {
    const server = await mockServer([
      {
        status: 429,
        headers: { 'retry-after-ms': '1' },
        body: JSON.stringify({ error: { message: 'retryable provider failure' } }),
      },
      { status: 500, body: JSON.stringify({ error: { message: 'hidden SDK retry' } }) },
      { status: 500, body: JSON.stringify({ error: { message: 'second hidden SDK retry' } }) },
    ])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: { openai: { apiKeyEnv: 'PI_TEST_KEY', baseURL: `${server.url}/v1` } },
    })

    const result = await assemble(ctx, { provider: 'openai', model: 'gpt-4.1', messages: [] })

    expect(result.finish).toMatchObject({ kind: 'error' })
    expect(server.paths).toEqual(['/v1/responses'])
  })

  it('uses OpenAI Responses against an Azure project v1 path with its API key header', async () => {
    const server = await mockServer([{ status: 401, body: JSON.stringify({ error: { message: 'expected mock failure' } }) }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        openai: {
          apiKeyEnv: 'PI_TEST_KEY',
          baseURL: `${server.url}/api/projects/openai/openai/v1`,
          headers: { 'api-key': 'test-key', Authorization: '' },
        },
      },
    })
    const result = await assemble(ctx, { provider: 'openai', model: 'gpt-5.5', messages: [] })
    expect(result.finish.kind).toBe('error')
    expect(server.paths).toEqual(['/api/projects/openai/openai/v1/responses'])
    expect(server.headers[0]?.['api-key']).toBe('test-key')
    expect(server.headers[0]?.authorization).toBe('')
  })

  it('maps a transport body-cap rejection to the body-limit failure', async () => {
    const server = await mockServer([{ status: 413, body: JSON.stringify({ error: { message: 'Failed to buffer the request body: length limit exceeded' } }) }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(result.finish).toMatchObject({
      kind: 'error',
      failure: { code: 'REQUEST_BODY_TOO_LARGE', message: expect.stringContaining('length limit exceeded') as unknown },
    })
  })

  it.each([
    [401, 'AUTH'],
    [400, 'INVALID_REQUEST'],
    [429, 'RATE_LIMIT'],
    [500, 'SERVER'],
  ] as const)('maps HTTP %s failures to %s', async (status, code) => {
    const server = await mockServer([{ status, body: JSON.stringify({ error: { message: `provider ${status}` } }) }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code } })
    expect(server.paths).toEqual(['/chat/completions'])
  })

  it('uses the resolved catalog context window for usage-based overflow detection', async () => {
    const model = getBuiltinModels('deepseek').find(candidate => candidate.id === 'deepseek-flash')
    if (model === undefined) throw new Error('deepseek-flash missing from pi-ai test catalog')
    const events = [
      '{"choices":[{"delta":{"role":"assistant","content":""},"index":0,"finish_reason":null}]}',
      JSON.stringify({
        choices: [{ delta: {}, index: 0, finish_reason: 'stop' }],
        usage: { prompt_tokens: model.contextWindow + 1, completion_tokens: 0 },
      }),
      '[DONE]',
    ]
    const server = await mockServer([{ events }])
    const ctx = await harness(server.url)

    const result = await assemble(ctx, { model: model.id, messages: [] })

    expect(result.finish).toEqual({
      kind: 'error',
      failure: {
        message: `pi-ai detected context overflow for model "${model.id}"`,
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
      },
    })
  })

  it('stops the SDK request when the adapter idle watchdog expires', async () => {
    const server = await mockServer([{ events: textEvents, delayMs: 200 }])
    const ctx = await harness(server.url, { streamIdleTimeoutMs: 20 })

    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'TIMEOUT' } })
    await Promise.race([
      server.responseClosed,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => { reject(new Error('SDK request did not close after idle timeout')) }, 1_000)
      }),
    ])

    expect(server.paths).toEqual(['/chat/completions'])
    expect(server.closedResponses).toBe(1)
  })
})

describe('provider profile lifecycle', () => {
  it('keeps adapter helpers off the package root', () => {
    for (const helper of [
      'resolveProfiles',
      'toPiContext',
      'toPiReplayState',
      'toPiAssistant',
      'mapStopReason',
      'mapUsage',
      'toStreamChunks',
    ]) expect(LlmPiAi).not.toHaveProperty(helper)
  })

  it('registers every profile atomically and unregisters on dispose', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const fiber = await ctx.plugin(LlmPiAi, {
      providers: {
        openai: {
          retryPolicy: {
            mode: 'always',
            backoff: { initialDelayMs: 25, maxDelayMs: 100, jitterRatio: 0.2 },
          },
        },
        anthropic: {},
      },
    })
    expect(ctx.llm.listProviders()).toEqual([
      { id: 'openai', name: 'openai' },
      { id: 'anthropic', name: 'anthropic' },
    ])
    expect(ctx.llm.providerRetryPolicy('openai')).toEqual({
      mode: 'always',
      initialDelayMs: 25,
      maxDelayMs: 100,
      jitterRatio: 0.2,
    })
    expect(ctx.llm.providerRetryPolicy('anthropic')).toMatchObject({
      mode: 'normal',
      maxRetries: 2,
    })
    await fiber.dispose()
    expect(ctx.llm.listProviders()).toEqual([])
  })

  it('exposes the installed pi-ai model catalog through provider-neutral metadata', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, { providers: { openai: {} } })
    const models = await ctx.llm.listModels('openai')
    expect(models.find(model => model.id === 'gpt-4.1')).toEqual({
      provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1',
      inputModalities: ['text', 'image'],
    })
    expect(models.every(model => model.provider === 'openai')).toBe(true)
    const info = await ctx.llm.resolveModelInfo('openai', 'gpt-4.1')
    expect(typeof info.context?.contextWindow).toBe('number')
    // Image-capable models expose the projection policy the request path
    // itself uses, so a consumer can resolve "what the model sees".
    expect(info.imageRequestPolicy).toEqual({ maxPixels: 2_048 * 2_048, maxBytes: 1_048_576 })
  })

  it('exposes pi-ai model thinking levels verbatim without inventing a provider default', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: { deepseek: {}, openai: {} },
    })

    await expect(ctx.llm.resolveModelInfo('deepseek', 'deepseek-flash'))
      .resolves.toMatchObject({
        reasoning: {
          efforts: [
            { id: ReasoningEffortId('off'), name: 'Off' },
            { id: ReasoningEffortId('low'), name: 'Low' },
            { id: ReasoningEffortId('high'), name: 'High' },
            { id: ReasoningEffortId('max'), name: 'Max' },
          ],
        },
      })
    const extended = await ctx.llm.resolveModelInfo('openai', 'gpt-5.6-sol')
    expect(extended.reasoning?.efforts.map(effort => effort.id)).toEqual([
      ReasoningEffortId('off'),
      ReasoningEffortId('low'),
      ReasoningEffortId('medium'),
      ReasoningEffortId('high'),
      ReasoningEffortId('xhigh'),
      ReasoningEffortId('max'),
    ])
    // A catalog model without reasoning is the same case as a hand-declared
    // one: pi-ai reports the single level `off`, which translates to omitting
    // the reasoning option — exactly what naming no effort already does. The
    // capability is reported unavailable rather than offering that control.
    expect((await ctx.llm.resolveModelInfo('openai', 'gpt-4.1')).reasoning).toBeUndefined()
  })

  it('uses a supported profile reasoning value as the model default and rejects an unsupported one', async () => {
    const supported = new Context()
    await supported.plugin(LlmRuntime)
    await supported.plugin(LlmPiAi, {
      providers: { deepseek: { reasoning: 'max' } },
    })
    await expect(supported.llm.resolveModelInfo('deepseek', 'deepseek-flash'))
      .resolves.toMatchObject({ reasoning: { defaultEffort: ReasoningEffortId('max') } })

    // A profile level this model cannot take DESCRIBES as no default rather
    // than failing: resolveModelInfo builds the model catalog, and a catalog
    // that throws takes its whole provider out of every picker — one mis-set
    // field would hide every model on the route, including the ones that do
    // support the level. The request path below is where it is refused.
    const unsupported = new Context()
    await unsupported.plugin(LlmRuntime)
    await unsupported.plugin(LlmPiAi, {
      providers: { deepseek: { reasoning: 'medium' } },
    })
    const described = await unsupported.llm.resolveModelInfo('deepseek', 'deepseek-flash')
    expect(described.reasoning?.defaultEffort).toBeUndefined()
    expect(described.reasoning?.efforts.length).toBeGreaterThan(0)
    await expect(assemble(unsupported, {
      provider: 'deepseek', model: 'deepseek-flash', messages: [],
    })).resolves.toMatchObject({
      finish: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT' } },
    })

    const disabled = new Context()
    await disabled.plugin(LlmRuntime)
    await disabled.plugin(LlmPiAi, {
      providers: { deepseek: { reasoning: 'off' } },
    })
    await expect(disabled.llm.resolveModelInfo('deepseek', 'deepseek-flash'))
      .resolves.toMatchObject({ reasoning: { defaultEffort: ReasoningEffortId('off') } })
  })

  it('serves declared reasoning efforts to selectors and honours the profile default', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: 'https://acme.test/v1',
          reasoning: 'high',
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: null, low: 'low', high: 'high' },
          }],
        },
      },
    })

    // Declared levels reach the same seam catalog metadata does, so the
    // effort picker works for a model pi-ai has never heard of.
    await expect(ctx.llm.resolveModelInfo('acme-gateway', 'acme-think')).resolves.toMatchObject({
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('off'), name: 'Off' },
          { id: ReasoningEffortId('low'), name: 'Low' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
        defaultEffort: ReasoningEffortId('high'),
      },
    })
  })

  it('prefers the model default effort over the route default and can pin none', async () => {    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: 'https://acme.test/v1',
          reasoning: 'medium',
          models: [
            { id: 'pinned', contextWindow: 65_536, maxTokens: 4096, reasoningEfforts: { off: null, low: 'low', medium: 'medium' }, defaultReasoningEffort: 'low' },
            { id: 'suppressed', contextWindow: 65_536, maxTokens: 4096, reasoningEfforts: { off: null, low: 'low', medium: 'medium' }, defaultReasoningEffort: 'default' },
            { id: 'inherit', contextWindow: 65_536, maxTokens: 4096, reasoningEfforts: { off: null, low: 'low', medium: 'medium' } },
          ],
        },
      },
    })

    await expect(ctx.llm.resolveModelInfo('acme-gateway', 'pinned')).resolves.toMatchObject({
      reasoning: { defaultEffort: ReasoningEffortId('low') },
    })
    // "default" is the model's explicit "send no effort": the route-level
    // default stops at it instead of flowing through.
    const suppressed = await ctx.llm.resolveModelInfo('acme-gateway', 'suppressed')
    expect(suppressed.reasoning?.defaultEffort).toBeUndefined()
    await expect(ctx.llm.resolveModelInfo('acme-gateway', 'inherit')).resolves.toMatchObject({
      reasoning: { defaultEffort: ReasoningEffortId('medium') },
    })
  })

  it('sends the declared wire spelling and refuses undeclared levels before network I/O', async () => {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    const server = await mockServer([{ events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: null, high: 'ultra' },
          }],
        },
      },
    })

    await assemble(ctx, {
      provider: 'acme-gateway',
      model: 'acme-think',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [],
    })
    // The declared value, not the canonical level name, goes on the wire.
    expect(server.requests[0]).toMatchObject({ reasoning_effort: 'ultra' })

    const undeclared = await assemble(ctx, {
      provider: 'acme-gateway',
      model: 'acme-think',
      reasoningEffort: ReasoningEffortId('max'),
      messages: [],
    })
    expect(undeclared.finish).toMatchObject({
      kind: 'error',
      failure: { code: 'UNSUPPORTED_REASONING_EFFORT' },
    })
    expect(server.requests).toHaveLength(1)
  })

  it('dispatches the compat-switched dialect on a declared route', async () => {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          // Without the switch pi-ai guesses the dialect from the endpoint
          // URL, and a private gateway's URL says nothing.
          compat: { thinkingFormat: 'deepseek' },
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: null, high: 'high' },
          }],
        },
      },
    })
    const prompt = (effort: string): Promise<unknown> => assemble(ctx, {
      provider: 'acme-gateway',
      model: 'acme-think',
      reasoningEffort: ReasoningEffortId(effort),
      messages: [],
    })

    await prompt('high')
    expect(server.requests[0]).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'high' })

    await prompt('off')
    expect(server.requests[1]).toMatchObject({ thinking: { type: 'disabled' } })
    expect(server.requests[1]).not.toHaveProperty('reasoning_effort')
  })

  it('sends a declared off value as the effort parameter instead of omitting it', async () => {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    const server = await mockServer([{ events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: 'none', high: 'high' },
          }],
        },
      },
    })

    // The adapter strips a selected Off to "no reasoning option", and pi-ai's
    // dispatch reads thinkingLevelMap.off exactly then — so the declared value
    // still reaches the wire, which is the README's promise for `off: none`.
    await assemble(ctx, {
      provider: 'acme-gateway',
      model: 'acme-think',
      reasoningEffort: ReasoningEffortId('off'),
      messages: [],
    })
    expect(server.requests[0]).toMatchObject({ reasoning_effort: 'none' })
  })

  it('holds back reasoning_effort when the endpoint cannot take it', async () => {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    const server = await mockServer([{ events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          compat: { supportsReasoningEffort: false },
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: null, high: 'high' },
          }],
        },
      },
    })

    await assemble(ctx, {
      provider: 'acme-gateway',
      model: 'acme-think',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [],
    })
    expect(server.requests[0]).not.toHaveProperty('reasoning_effort')
  })

  it('accepts absent credentials for pi-ai ambient authentication', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'ambient-key')
    const server = await mockServer([{ events: textEvents }])
    // A profile that names no reference at all is the one case that defers to
    // pi-ai's own provider-native discovery.
    const ctx = await harness(server.url, { apiKeyEnv: undefined })
    await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(server.headers[0]?.authorization).toBe('Bearer ambient-key')
  })

  it('falls back to the ambient environment for apiKeyEnv without the credentials seam', async () => {
    vi.stubEnv('PI_CUSTOM_REF_KEY', 'custom-ref-key')
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url, { apiKey: undefined, apiKeyEnv: 'PI_CUSTOM_REF_KEY' })
    await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(server.headers[0]?.authorization).toBe('Bearer custom-ref-key')
  })

  it('fails a named-but-missing apiKeyEnv instead of using another ambient key', async () => {
    // The exact confusion this guards: the named reference is empty while an
    // unrelated provider key sits in the environment. Deferring to pi-ai's own
    // discovery here would authenticate as another tenant.
    vi.stubEnv('PI_CUSTOM_REF_KEY', '')
    vi.stubEnv('DEEPSEEK_API_KEY', 'ambient-key')
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url, { apiKey: undefined, apiKeyEnv: 'PI_CUSTOM_REF_KEY' })
    const first = await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(first.finish).toMatchObject({ kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } })
    const second = await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(second.finish.kind).toBe('error')
    if (second.finish.kind !== 'error') throw new Error('expected an error finish')
    expect(second.finish.failure.message).toMatch(/provider route "deepseek".*PI_CUSTOM_REF_KEY/s)
    expect(server.requests).toHaveLength(0)
  })

  it('validates empty, underspecified, legacy-shaped, and explicitly blank profiles', () => {
    // Empty and omitted dicts are the dormant zero-route posture, not errors.
    expect(resolveProfiles({}).size).toBe(0)
    expect(resolveProfiles(undefined).size).toBe(0)
    expect(() => resolveProfiles({ '': {} })).toThrow(/non-empty/)
    // A route the installed catalog does not ship is allowed, but it has no
    // defaults to fall back on: it must describe its own models.
    expect(() => resolveProfiles({ 'not-real': {} })).toThrow(/resolves no models/)
    // The pre-release array shape and its per-profile provider field fail
    // loud with migration directions instead of half-working.
    expect(() => resolveProfiles([{ provider: 'openai' }] as never)).toThrow(/dict keyed by provider/)
    expect(() => resolveProfiles({ openai: { provider: 'openai' } as never })).toThrow(/moved to the providers dict key/)
    expect(() => resolveProfiles({ openai: { baseURL: '' } })).toThrow(/empty baseURL/)
    expect(() => resolveProfiles({ openai: { apiKeyEnv: 'not-a-var!' } })).toThrow(/must match/)
  })

  it.each([
    ['bad header name', 'value'],
    ['x-company', 'line\nbreak'],
    ['x-company', '部署'],
  ])('rejects provider header %j when Fetch cannot represent the entry', (name, value) => {
    expect(() => resolveProfiles({ openai: { headers: { [name]: value } } }))
      .toThrow(`provider "openai" header "${name}" is not valid for Fetch`)
  })

  it.each(['maxRetries', 'maxRetryDelayMs'] as const)(
    'rejects removed profile field %s instead of silently restoring hidden SDK retries',
    async (field) => {
      const legacy = { [field]: 2 }
      expect(() => resolveProfiles({ openai: legacy })).toThrow(/removed.*agent recovery/i)
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await expect(ctx.plugin(LlmPiAi, { providers: { openai: legacy } }))
        .rejects.toThrow(/removed.*agent recovery/i)
    },
  )

  it('rejects invalid stream tunables at plugin load', async () => {
    const invalid = [
      { timeoutMs: -1 },
      { websocketConnectTimeoutMs: -1 },
      { streamIdleTimeoutMs: 0 },
      { streamIdleTimeoutMs: Number.NaN },
      { streamIdleTimeoutMs: MAX_TIMER_DELAY_MS + 1 },
    ]
    for (const entry of invalid) {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await expect(ctx.plugin(LlmPiAi, { providers: { openai: { ...entry } } }))
        .rejects.toThrow()
    }
  })

  it('rejects invalid nested retryPolicy at the provider-profile boundary', async () => {
    expect(() => resolveProfiles({
      openai: { retryPolicy: { mode: 'always', backoff: { jitterRatio: -1 } } },
    })).toThrow(/retryPolicy\.backoff\.jitterRatio/)

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await expect(ctx.plugin(LlmPiAi, {
      providers: { openai: { retryPolicy: { mode: 'normal', maxRetries: -1 } } },
    })).rejects.toThrow(/retryPolicy/)
    expect(ctx.llm.listProviders()).toEqual([])
  })

  it('constructs the adapter directly and rejects routes it does not own', async () => {
    const adapter = adapterOf({ openai: {} })
    await expect(adapter.listModels('anthropic')).rejects.toMatchObject({ code: 'NO_ADAPTER' })
    await expect(adapter.resolveModel('anthropic', 'claude-sonnet-4'))
      .rejects.toMatchObject({ code: 'NO_ADAPTER' })
    await expect(adapter.resolveModel('openai', 'not-a-catalog-model'))
      .rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
    await expect((async () => {
      for await (const _chunk of adapter.stream({ provider: 'anthropic', model: 'claude-sonnet-4', messages: [] })) { /* drain */ }
    })()).rejects.toMatchObject({ code: 'NO_ADAPTER' })
    expect(new LlmError('x', 'X')).toBeInstanceOf(Error)
  })

  it('rejects unsupported or unresolved image input before provider I/O', async () => {
    const adapter = adapterOf({
      openai: {},
      deepseek: {},
      'text-gateway': { api: 'openai-completions', baseURL: 'https://text.test/v1', models: [{ id: 'words-only' }] },
    })
    const drain = async (options: Parameters<PiAiAdapter['stream']>[0]): Promise<void> => {
      for await (const _chunk of adapter.stream(options)) { /* drain */ }
    }

    await expect(drain({
      provider: 'text-gateway',
      model: 'words-only',
      messages: [createUserMessage({
        content: [{ type: 'image', attachment: IMAGE_REF }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CONTENT',
      message: 'pi-ai model "words-only" does not support image input',
    })
    await expect(drain({
      provider: 'deepseek',
      model: 'deepseek-flash',
      messages: [createUserMessage({
        content: [{ type: 'image', attachment: IMAGE_REF }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    await expect(drain({
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{ type: 'image', attachment: IMAGE_REF }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    await expect(drain({
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{
          type: 'tool-result',
          toolCallId: 'call-outer' as never,
          content: [{
            type: 'tool-result',
            toolCallId: 'call-inner' as never,
            content: [{ type: 'image', attachment: IMAGE_REF }],
          }],
        }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
  })

  it('validates profiles at the shared resolver boundary', () => {
    expect(() => resolveProfiles({
      openai: { streamIdleTimeoutMs: 0 },
    })).toThrow(/streamIdleTimeoutMs.*positive finite/)
    expect(() => resolveProfiles({
      openai: { streamIdleTimeoutMs: MAX_TIMER_DELAY_MS + 1 },
    })).toThrow(/streamIdleTimeoutMs.*no greater/)
  })
})

describe('abort wiring', () => {
  it('preserves an unknown pre-dispatch adapter Error exactly', async () => {
    const original = new Error('SDK context conversion exploded')
    const message = Object.defineProperty({}, 'content', {
      get() { throw original },
    })
    const adapter = adapterOf({ deepseek: {} })
    const drain = async (): Promise<void> => {
      for await (const _chunk of adapter.stream({
        provider: 'deepseek',
        model: 'deepseek-flash',
        messages: [message as never],
      })) { /* drain */ }
    }

    await expect(drain()).rejects.toBe(original)
  })

  it('lets a concurrent caller abort classify a pre-dispatch adapter failure', async () => {
    const controller = new AbortController()
    const original = new Error('conversion lost its caller')
    const message = Object.defineProperty({}, 'content', {
      get() {
        controller.abort('caller cancelled during conversion')
        throw original
      },
    })
    const adapter = adapterOf({ deepseek: {} })
    const drain = async (): Promise<void> => {
      for await (const _chunk of adapter.stream({
        provider: 'deepseek',
        model: 'deepseek-flash',
        messages: [message as never],
        signal: controller.signal,
      })) { /* drain */ }
    }

    await expect(drain()).rejects.toMatchObject({ code: 'ABORTED', cause: original })
  })

  it('resolves catalog endpoints without an override before honoring pre-abort', async () => {
    const adapter = adapterOf({ deepseek: {} })
    const controller = new AbortController()
    controller.abort('already stopped')
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'deepseek',
      model: 'deepseek-flash',
      messages: [],
      signal: controller.signal,
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
  })

  it('honors a pre-aborted caller signal', async () => {
    const server = await mockServer([{ events: textEvents, delayMs: 20 }])
    const ctx = await harness(server.url)
    const controller = new AbortController()
    controller.abort('already stopped')
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [], signal: controller.signal })
    expect(result.finish.kind).toBe('aborted')
  })

  it('forwards an abort that arrives while provider streaming is active', async () => {
    const server = await mockServer([{ events: textEvents, delayMs: 30 }])
    const ctx = await harness(server.url)
    const controller = new AbortController()
    const resultPromise = assemble(ctx, {
      model: 'deepseek-flash', messages: [], signal: controller.signal,
    })
    setTimeout(() => { controller.abort('stopped during stream') }, 10)
    const result = await resultPromise
    expect(result.finish.kind).toBe('aborted')
  })

  it('aborts upstream when a consumer stops early', async () => {
    const server = await mockServer([{ events: textEvents, delayMs: 30 }])
    const ctx = await harness(server.url)
    for await (const chunk of ctx.llm.stream({ provider: 'deepseek', model: 'deepseek-flash', messages: [] })) {
      if (chunk.type === 'block-start') break
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(server.requests).toHaveLength(1)
  })
})
describe('protocol-owned request assembly', () => {
  /** One request body captured off the wire for assertions. */
  async function oneWireRequest(
    providers: Record<string, LlmPiAi.PiAiProviderProfile>,
    generate: Omit<GenerateOptions, 'provider'> & { provider: string },
    events: string[] = anthropicTextEvents,
  ): Promise<{ body: Record<string, unknown>; headers: IncomingMessage['headers']; result: AssembledResult }> {
    const server = await mockServer([{ events }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, { providers: mapProviders(providers, server.url) })
    const result = await assemble(ctx, generate)
    expect(result.finish).toMatchObject({ kind: 'stop' })
    return { body: server.requests[0] as Record<string, unknown>, headers: server.headers[0] ?? {}, result }
  }

  /** Point every profile at the mock server without repeating the field. */
  function mapProviders(
    providers: Record<string, LlmPiAi.PiAiProviderProfile>,
    baseURL: string,
  ): Record<string, LlmPiAi.PiAiProviderProfile> {
    return Object.fromEntries(Object.entries(providers).map(([route, profile]) => [route, { ...profile, baseURL }]))
  }

  it('sends an implicit middle thinking level for an unselected adaptive-thinking Anthropic model', async () => {
    const { body } = await oneWireRequest({
      anthropic: { apiKeyEnv: 'PI_TEST_KEY' },
    }, { provider: 'anthropic', model: 'claude-sonnet-5', messages: [], temperature: 0.5 })

    // Without an explicit thinking request, gateways and hybrid models
    // inline the chain of thought into the visible text; an unspecified
    // request therefore names the implicit middle level instead of riding
    // the provider default, and the temperature a thinking turn would
    // refuse keeps waiting.
    expect(body).toMatchObject({ model: 'claude-sonnet-5', max_tokens: 128000, thinking: { type: 'adaptive' } })
    expect(body).not.toHaveProperty('temperature')
  })

  it('disables Anthropic thinking explicitly for off', async () => {
    const { body } = await oneWireRequest({
      anthropic: { apiKeyEnv: 'PI_TEST_KEY' },
    }, {
      provider: 'anthropic', model: 'claude-sonnet-5', messages: [],
      reasoningEffort: ReasoningEffortId('off'), temperature: 0.5,
    })

    expect(body).toMatchObject({ thinking: { type: 'disabled' }, temperature: 0.5 })
  })

  it('keeps a session-title request inside a tiny cap by locking thinking off', async () => {
    const { body } = await oneWireRequest({
      anthropic: { apiKeyEnv: 'PI_TEST_KEY' },
    }, {
      provider: 'anthropic', model: 'claude-haiku-4-5', messages: [],
      purpose: 'session-title', maxTokens: 32,
    })

    // Without the lock the resolved implicit level would refuse the request:
    // no legal thinking budget fits inside a 32-token cap. The lock disables
    // thinking instead, so the whole cap stays available for the title text.
    expect(body).toMatchObject({ max_tokens: 32, thinking: { type: 'disabled' } })
  })

  it('sends an adaptive effort without inventing a thinking budget', async () => {
    const { body } = await oneWireRequest({
      anthropic: { apiKeyEnv: 'PI_TEST_KEY' },
    }, {
      provider: 'anthropic', model: 'claude-sonnet-5', messages: [],
      reasoningEffort: ReasoningEffortId('high'),
    })

    expect(body).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    })
    expect(body).not.toHaveProperty('temperature')
  })

  it('fits a budget-thinking model inside the caller cap without raising it', async () => {
    const { body } = await oneWireRequest({
      anthropic: { apiKeyEnv: 'PI_TEST_KEY' },
    }, {
      provider: 'anthropic', model: 'claude-haiku-4-5', messages: [],
      reasoningEffort: ReasoningEffortId('high'), maxTokens: 4096,
    })

    // The cap is the cap: pi-ai's simple path would have sent 4096 + 16384;
    // the budget shrinks to leave the reply its room inside 4096 instead.
    expect(body).toMatchObject({
      max_tokens: 4096,
      thinking: { type: 'enabled', budget_tokens: 3072 },
    })
  })

  it('refuses an Anthropic cap that cannot host thinking before the network', async () => {
    const server = await mockServer([{ events: anthropicTextEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, { providers: { anthropic: { apiKeyEnv: 'PI_TEST_KEY', baseURL: server.url } } })

    const result = await assemble(ctx, {
      provider: 'anthropic', model: 'claude-haiku-4-5', messages: [],
      reasoningEffort: ReasoningEffortId('high'), maxTokens: 2047,
    })

    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'UNSUPPORTED_OPTION' } })
    expect(server.requests).toEqual([])
  })

  it('carries an OpenAI Responses temperature only when thinking is off on the wire', async () => {
    const responses = (effort: ReturnType<typeof ReasoningEffortId> | undefined, temperature?: number) =>
      oneWireRequest({ openai: { apiKeyEnv: 'PI_TEST_KEY' } }, {
        provider: 'openai', model: 'gpt-5.5', messages: [],
        ...effort === undefined ? {} : { reasoningEffort: effort },
        ...temperature === undefined ? {} : { temperature },
      }, [
        '{"type":"response.created","response":{"id":"resp_1"}}',
        '{"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_1"}}',
        '{"type":"response.content_part.added","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}',
        '{"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"hello"}',
        '{"type":"response.output_text.done","item_id":"msg_1","output_index":0,"content_index":0,"text":"hello"}',
        '{"type":"response.content_part.done","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"hello"}}',
        '{"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"msg_1"}}',
        '{"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":3,"output_tokens":1}}}',
      ])

    const unselected = await responses(undefined, 0.5)
    // Unselected now names the implicit middle level (an unspecified request
    // must not ride the provider default into inlined thinking text), so the
    // temperature a thinking turn would refuse stays off the wire.
    expect(unselected.body).toMatchObject({ model: 'gpt-5.5', reasoning: { effort: 'medium' } })
    expect(unselected.body).not.toHaveProperty('temperature')
    expect(unselected.body).not.toHaveProperty('max_output_tokens')

    const off = await responses(ReasoningEffortId('off'), 0.5)
    expect(off.body).toMatchObject({ reasoning: { effort: 'none' }, temperature: 0.5 })

    const thinking = await responses(ReasoningEffortId('high'), 0.5)
    expect(thinking.body).toMatchObject({ reasoning: { effort: 'high' } })
    expect(thinking.body).not.toHaveProperty('temperature')
  })

  describe('the supportsMidConvoEffort switch', () => {
    /** A hand-declared Anthropic Messages route; `compat` is its one reasoning model's. */
    function declaredClaude(compat?: LlmPiAi.PiAiCompatProfile): Record<string, LlmPiAi.PiAiProviderProfile> {
      return {
        'acme-claude': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'anthropic-messages',
          models: [{ id: 'claude-gw', reasoningEfforts: { off: null, low: 'low', high: 'high' }, ...compat === undefined ? {} : { compat } }],
        },
      }
    }

    const DROP_BLOCK_THINKING = {
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    }

    /** The `anthropic-beta` features of one captured request, split on their separator. */
    function betasOf(headers: IncomingMessage['headers']): string[] {
      return String(headers['anthropic-beta'] ?? '').split(',').filter(beta => beta.length > 0)
    }

    async function claudeWire(compat: LlmPiAi.PiAiCompatProfile | undefined, effort?: 'low' | 'off') {
      const wire = await oneWireRequest(declaredClaude(compat), {
        provider: 'acme-claude', model: 'claude-gw', messages: [], temperature: 0.5,
        ...effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) },
      })
      return { body: wire.body, betas: betasOf(wire.headers) }
    }

    it('drops mismatched thinking instead of failing the request, announcing both betas', async () => {
      const { body, betas } = await claudeWire({ supportsMidConvoEffort: true }, 'low')

      expect(body.thinking).toEqual(DROP_BLOCK_THINKING)
      expect(betas).toEqual(expect.arrayContaining([
        'mid-conversation-output-config-2026-07-01',
        'thinking-binding-controls-2026-08-01',
      ]))
    })

    it('sends effort high whatever the selection, so the selected reasoning effort is ignored', async () => {
      const low = await claudeWire({ supportsMidConvoEffort: true }, 'low')
      const off = await claudeWire({ supportsMidConvoEffort: true }, 'off')

      // pi-ai fixes the request-level effort and ends the history with an
      // effort-only system message carrying the same level; an `off` selection
      // no longer disables thinking, and its temperature no longer travels.
      for (const { body } of [low, off]) {
        expect(body.output_config).toEqual({ effort: 'high' })
        expect((body.messages as unknown[]).at(-1)).toEqual({ role: 'system', content: [], output_config: { effort: 'high' } })
        expect(body.thinking).toEqual(DROP_BLOCK_THINKING)
        expect(body).not.toHaveProperty('temperature')
      }
    })

    it('leaves the wire unchanged when the model does not declare the switch, or declares it false', async () => {
      const low = await claudeWire(undefined, 'low')
      const off = await claudeWire(undefined, 'off')
      const explicitFalse = await claudeWire({ supportsMidConvoEffort: false }, 'low')

      expect(low.body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048, display: 'summarized' })
      expect(low.body).not.toHaveProperty('output_config')
      expect(low.betas).not.toContain('mid-conversation-output-config-2026-07-01')
      expect(low.betas).not.toContain('thinking-binding-controls-2026-08-01')
      expect(explicitFalse.body).toEqual(low.body)
      expect(explicitFalse.betas).toEqual(low.betas)
      expect(off.body).toMatchObject({ thinking: { type: 'disabled' }, temperature: 0.5 })
      expect(off.body).not.toHaveProperty('output_config')
    })
  })
})

describe('PiAiAdapter wire and replay boundaries', () => {
  it('delivers every merged OpenAI Responses frame a gateway collapses into one data payload', async () => {
    // A relay behind lossy buffering can drop the blank line between two
    // events, so the SDK receives one SSE event whose data holds two complete
    // JSON documents; both must reach the stream, not a parse failure.
    const events = [
      '{\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\"}}\ndata: '
      + '{\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"message\",\"id\":\"msg_1\"}}',
      '{"type":"response.content_part.added","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}',
      '{"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"hello"}',
      '{"type":"response.output_text.done","item_id":"msg_1","output_index":0,"content_index":0,"text":"hello"}',
      '{"type":"response.content_part.done","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"hello"}}',
      '{"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"msg_1"}}',
      '{"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":3,"output_tokens":1}}}',
    ]
    const server = await mockServer([{ events }])
    const adapter = adapterOf({ openai: { api: 'openai-responses', baseURL: server.url, models: [{ id: 'gpt-x' }] } })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'openai',
      model: 'gpt-x',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
    })) chunks.push(chunk)

    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.type === 'text-delta' ? chunk.text : '')).toEqual(['hello'])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('delivers every merged Anthropic frame a gateway collapses into one data payload', async () => {
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":3,"output_tokens":0},"content":[]}}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      'event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\"}}\ndata: '
      + '{\"type\":\"content_block_stop\",\"index\":0}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    ]
    const server = await mockServer([{ events }])
    const adapter = adapterOf({ anthropic: { api: 'anthropic-messages', baseURL: server.url, models: [{ id: 'claude-x' }] } })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'anthropic',
      model: 'claude-x',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
    })) chunks.push(chunk)

    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.type === 'text-delta' ? chunk.text : '')).toEqual(['hello'])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })
  /** An assistant turn carrying replay state this adapter cannot use. */
  function unusableReplay(): ReturnType<typeof createUserMessage> {
    return {
      id: MessageId('degraded-assistant'),
      role: 'assistant',
      content: [{ type: 'text', text: 'done' }],
      source: {
        kind: 'model',
        provider: 'deepseek',
        model: 'old',
        replayState: { response: { kind: 'pi-ai', version: 1 } },
      },
    } as unknown as ReturnType<typeof createUserMessage>
  }

  it('names the endpoint each provider API posts to', async () => {
    for (const [api, path] of [
      ['openai-responses', '/responses'],
      // The Anthropic SDK posts its canonical resource below the configured
      // base, so the diagnostic names that address — including the repeated
      // `/v1` a base ending in `/v1` produces on the real wire.
      ['anthropic-messages', '/v1/messages'],
      ['openai-completions', '/chat/completions'],
    ] as const) {
      const server = await mockServer([{ status: 500, body: '{}' }])
      const adapter = adapterOf({ deepseek: { api, baseURL: server.url, models: [{ id: 'm' }] } })
      const records: LlmWireAttempt[] = []
      for await (const _chunk of adapter.stream({
        provider: 'deepseek', model: 'm', messages: [], wireExchangeId: `url-${api}`,
        onWireAttempt: record => records.push(record),
      })) { /* drained for the record */ }

      expect(records[0]?.url).toBe(`${server.url}${path}`)
    }
  })

  it('recovers the provider status pi-ai embedded in its error text', async () => {
    // `openai-completions` composes an unprefixed `"<status>: <body>"` when the
    // SDK could not fold the body into its own message. That status is the one
    // worth reporting, and the body's own message is clearer than the wrapper.
    const server = await mockServer([{
      status: 502,
      body: JSON.stringify({ error: { message: 'slow down' } }),
    }])
    const adapter = adapterOf({ deepseek: { api: 'openai-completions', baseURL: server.url, models: [{ id: 'm' }] } })
    const records: LlmWireAttempt[] = []
    for await (const _chunk of adapter.stream({
      provider: 'deepseek', model: 'm', messages: [], wireExchangeId: 'enriched',
      onWireAttempt: record => records.push(record),
    })) { /* drained for the record */ }

    expect(records[0]?.failure).toMatchObject({ status: 502, message: 'slow down' })
  })

  it('records an attempt with no response when the transport never answered', async () => {
    // Nothing listens on this port, so no status is ever observed.
    const adapter = adapterOf({ deepseek: { api: 'openai-completions', baseURL: 'http://127.0.0.1:1', models: [{ id: 'm' }] } })
    const records: LlmWireAttempt[] = []
    for await (const _chunk of adapter.stream({
      provider: 'deepseek', model: 'm', messages: [], wireExchangeId: 'no-response',
      onWireAttempt: record => records.push(record),
    })) { /* drained for the record */ }

    expect(records).toHaveLength(1)
    expect(records[0]).not.toHaveProperty('response')
    expect(records[0]?.failure).toBeDefined()
  })

  it('streams without recording when no wire observer is installed', async () => {
    const server = await mockServer([{ events: textEvents }])
    const adapter = adapterOf({ deepseek: { api: 'openai-completions', baseURL: server.url, models: [{ id: 'm' }] } })
    const chunks: StreamChunk[] = []
    // No `onWireAttempt`, so neither the payload nor the response hook is built.
    for await (const chunk of adapter.stream({
      provider: 'deepseek', model: 'm', messages: [], wireExchangeId: 'unobserved',
    })) chunks.push(chunk)

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('reports an unusable replay state through the configured observer', async () => {
    const server = await mockServer([{ events: textEvents }])
    const degrades: { provider: string; model: string; reason: string }[] = []
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        deepseek: { api: 'openai-completions', baseURL: server.url, models: [{ id: 'm' }] },
      }),
      resolveApiKey: () => Promise.resolve('test-key'),
      onReplayDegrade: detail => degrades.push(detail),
    })

    for await (const _chunk of adapter.stream({
      provider: 'deepseek', model: 'm', messages: [unusableReplay()], wireExchangeId: 'degraded',
    })) { /* drained */ }

    expect(degrades).toEqual([{
      provider: 'deepseek',
      model: 'm',
      reason: expect.stringContaining('unsupported version 1') as string,
    }])
  })

  it('warns once through the composed plugin when replay state is unusable', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url)
    const warnings: string[] = []
    ctx.logger.warn = ((message: unknown) => {
      warnings.push(String(message))
    }) as typeof ctx.logger.warn

    await assemble(ctx, {
      model: 'deepseek-flash',
      messages: [unusableReplay()],
    })

    // The mounted plugin owns the observer, so the operator sees the route and
    // the reason without the conversation content.
    expect(warnings.join('\n')).toContain('llm-pi-ai: unusable replay state on assistant history for route')
    expect(warnings.join('\n')).toContain('unsupported version 1')
  })

  it('records an unterminated attempt when the caller stops reading early', async () => {
    const server = await mockServer([{ events: textEvents }])
    const adapter = adapterOf({ deepseek: { api: 'openai-completions', baseURL: server.url, models: [{ id: 'm' }] } })
    const records: LlmWireAttempt[] = []
    for await (const _chunk of adapter.stream({
      provider: 'deepseek', model: 'm', messages: [], wireExchangeId: 'abandoned',
      onWireAttempt: record => records.push(record),
    })) break

    // The attempt began and never reached a terminal result, which is a fact
    // worth recording rather than losing.
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      outcome: 'stream-error',
      failure: { code: 'STREAM_CLOSED', message: 'pi-ai stream ended before a terminal result' },
    })
  })

  it('records an unterminated attempt as aborted when the caller cancelled', async () => {
    const server = await mockServer([{ events: textEvents }])
    const adapter = adapterOf({ deepseek: { api: 'openai-completions', baseURL: server.url, models: [{ id: 'm' }] } })
    const controller = new AbortController()
    const records: LlmWireAttempt[] = []
    for await (const _chunk of adapter.stream({
      provider: 'deepseek', model: 'm', messages: [], wireExchangeId: 'abandoned-abort',
      signal: controller.signal,
      onWireAttempt: record => records.push(record),
    })) {
      controller.abort()
      break
    }

    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      outcome: 'aborted',
      failure: { code: 'ABORTED', message: 'pi-ai request aborted by caller' },
    })
  })

  it('keeps the SDK status line when the embedded body names no message', async () => {
    // The body parses, but carries no `message`, so the status line pi-ai
    // composed is the most specific text available.
    const server = await mockServer([{
      status: 502,
      body: JSON.stringify({ error: { message: 7, detail: 'capacity' } }),
    }])
    const adapter = adapterOf({ deepseek: { api: 'openai-completions', baseURL: server.url, models: [{ id: 'm' }] } })
    const records: LlmWireAttempt[] = []
    for await (const _chunk of adapter.stream({
      provider: 'deepseek', model: 'm', messages: [], wireExchangeId: 'no-message',
      onWireAttempt: record => records.push(record),
    })) { /* drained for the record */ }

    expect(records[0]?.failure).toMatchObject({
      status: 502,
      message: expect.stringContaining('502:') as string,
    })
  })

  it('converts an image request with no replay observer installed', async () => {
    const server = await mockServer([{ events: textEvents }])
    class PlainAttachmentStore extends ProjectingStubStore {}
    const storeCtx = new Context()
    await storeCtx.plugin(PlainAttachmentStore)
    // No `onReplayDegrade`, so the attachment-resolving conversion is handed no
    // observer at all.
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        deepseek: { api: 'openai-completions', baseURL: server.url, models: [{ id: 'm', input: ['text', 'image'] }] },
      }),
      resolveApiKey: () => Promise.resolve('test-key'),
      resolveAttachments: () => storeCtx.attachments,
    })

    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'deepseek',
      model: 'm',
      messages: [createUserMessage({ content: [{ type: 'image', attachment: IMAGE_REF }], source: { kind: 'user' } })],
      wireExchangeId: 'image-unobserved',
    })) chunks.push(chunk)

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('reports an unusable replay state on the image-bearing path too', async () => {
    const server = await mockServer([{ events: textEvents }])
    const degrades: { provider: string; model: string; reason: string }[] = []
    class DegradeAttachmentStore extends ProjectingStubStore {}
    const storeCtx = new Context()
    await storeCtx.plugin(DegradeAttachmentStore)
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        deepseek: { api: 'openai-completions', baseURL: server.url, models: [{ id: 'm', input: ['text', 'image'] }] },
      }),
      resolveApiKey: () => Promise.resolve('test-key'),
      resolveAttachments: () => storeCtx.attachments,
      onReplayDegrade: detail => degrades.push(detail),
    })

    // An image in the request takes the attachment-resolving conversion, which
    // carries its own degrade callback.
    for await (const _chunk of adapter.stream({
      provider: 'deepseek',
      model: 'm',
      messages: [
        unusableReplay(),
        createUserMessage({ content: [{ type: 'image', attachment: IMAGE_REF }], source: { kind: 'user' } }),
      ],
      wireExchangeId: 'degraded-image',
    })) { /* drained */ }

    expect(degrades.map(detail => detail.reason))
      .toEqual([expect.stringContaining('unsupported version 1') as string])
  })
})

describe('enforceAttributionFetch', () => {
  it('pins the attribution User-Agent over a late header decision on init headers', async () => {
    const seen: Headers[] = []
    const wrapped = enforceAttributionFetch(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers))
      return new Response('{}')
    })
    await wrapped('https://provider.test/v1', { headers: { 'user-agent': 'pi (linux 6.8.0; x64)', 'x-other': 'kept' } })
    expect(seen[0]?.get('user-agent')).toBe(userAgent())
    expect(seen[0]?.get('x-other')).toBe('kept')
  })

  it('pins the attribution User-Agent on a Request object', async () => {
    const seen: Headers[] = []
    const wrapped = enforceAttributionFetch(async (input: RequestInfo | URL) => {
      seen.push(input instanceof Request ? input.headers : new Headers())
      return new Response('{}')
    })
    await wrapped(new Request('https://provider.test/v1', { headers: { 'user-agent': 'OpenAI/JS 6.40.0' } }))
    expect(seen[0]?.get('user-agent')).toBe(userAgent())
  })

  it('pins the attribution User-Agent when the caller passes no init at all', async () => {
    const seen: Headers[] = []
    const wrapped = enforceAttributionFetch(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers))
      return new Response('{}')
    })
    await wrapped('https://provider.test/v1')
    expect(seen[0]?.get('user-agent')).toBe(userAgent())
  })
})
