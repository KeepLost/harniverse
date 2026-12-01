/** Request fields and response-head classification of one speech synthesis call. */
import { expect, it } from 'vitest'
import { describeTransport, openSynthesis, type SynthesisCall } from '../src/request.ts'
import { audio, failed, json, raw, serviceDouble } from './service-double.ts'

const never = new AbortController().signal
const call = (baseURL: string): SynthesisCall => ({ url: `${baseURL}/tts`, apiKey: 'sk-key', text: '你好', voice: 'tide' })

it('posts raw PCM for plain text to /tts with a bearer key, refusing redirects, and returns the audio body of a success', async () => {
  const pcm = new Uint8Array([1, 2, 3, 4])
  const { baseURL, requests } = await serviceDouble(audio(pcm.subarray(0, 2), pcm.subarray(2)))
  const opened = await openSynthesis(call(baseURL), async (url, init) => fetch(url, init), never)
  if (opened.kind !== 'audio') throw new Error(`expected audio, got ${opened.kind}`)
  const chunks: Uint8Array[] = []
  for await (const chunk of opened.body) chunks.push(chunk)
  expect(new Uint8Array(Buffer.concat(chunks))).toEqual(pcm)
  expect(requests[0]).toMatchObject({
    method: 'POST',
    path: '/v1/tools/tts',
    headers: { authorization: 'Bearer sk-key', 'content-type': 'application/json' },
  })
  expect(JSON.parse(Buffer.from(requests[0]!.body).toString('utf8'))).toEqual({
    text: '你好', voice_id: 'tide', format: 'pcm', filter_markdown: false,
  })
})

it('refuses redirects', async () => {
  const { baseURL } = await serviceDouble((_request, response) => {
    response.writeHead(307, { location: '/elsewhere' }).end()
  })
  const failure: unknown = await openSynthesis(call(baseURL), async (url, init) => fetch(url, init), never).catch((error: unknown) => error)
  expect(describeTransport(failure)).toMatch(/^fetch failed/u)
})

it('classifies a rejected credential from the status alone', async () => {
  const { baseURL } = await serviceDouble(failed(401, 'Authentication Fails (missing key)'))
  expect(await openSynthesis(call(baseURL), async (url, init) => fetch(url, init), never))
    .toEqual({ kind: 'failed', code: 'api-key-invalid', diagnostic: 'HTTP 401' })
})

it('maps each documented error status to its failure class and keeps the service message', async () => {
  const classes = [[400, 'text-rejected'], [402, 'quota-exceeded'], [404, 'service-unavailable'], [408, 'timeout'], [413, 'text-rejected'],
    [429, 'rate-limited'], [503, 'rate-limited'], [504, 'timeout'], [500, 'service-error']] as const
  for (const [status, code] of classes) {
    const { baseURL } = await serviceDouble(failed(status, 'Content Exists Risk'))
    expect(await openSynthesis(call(baseURL), async (url, init) => fetch(url, init), never), String(status))
      .toEqual({ kind: 'failed', code, diagnostic: `HTTP ${status}: Content Exists Risk` })
  }
})

it('reports a JSON body under status 200 as a failure and bounds what it keeps of an error body', async () => {
  const described = await serviceDouble(failed(200, 'x'.repeat(300)))
  expect(await openSynthesis(call(described.baseURL), async (url, init) => fetch(url, init), never))
    .toEqual({ kind: 'failed', code: 'service-error', diagnostic: `HTTP 200: ${'x'.repeat(200)}` })
  const page = await serviceDouble(raw(502, '<html>bad gateway</html>'))
  expect(await openSynthesis(call(page.baseURL), async (url, init) => fetch(url, init), never))
    .toEqual({ kind: 'failed', code: 'service-error', diagnostic: 'HTTP 502' })
  const shapeless = await serviceDouble(json(503, { detail: 'busy' }))
  expect(await openSynthesis(call(shapeless.baseURL), async (url, init) => fetch(url, init), never))
    .toEqual({ kind: 'failed', code: 'rate-limited', diagnostic: 'HTTP 503' })
  const huge = await serviceDouble(raw(500, 'y'.repeat(17 * 1024)))
  expect(await openSynthesis(call(huge.baseURL), async (url, init) => fetch(url, init), never))
    .toEqual({ kind: 'failed', code: 'service-error', diagnostic: 'HTTP 500' })
})

it('reports a bodiless success as a failure', async () => {
  const bodiless = await serviceDouble((_request, response) => { response.writeHead(204).end() })
  expect(await openSynthesis(call(bodiless.baseURL), async (url, init) => fetch(url, init), never))
    .toEqual({ kind: 'failed', code: 'service-error', diagnostic: 'HTTP 204' })
})

it('passes the cancellation to the transport and names a transport failure with its cause', async () => {
  const seen: AbortSignal[] = []
  const transport = async (url: string, init?: RequestInit): Promise<Response> => {
    if (init?.signal !== undefined && init.signal !== null) seen.push(init.signal)
    return await fetch(url, init)
  }
  const { baseURL } = await serviceDouble(audio(new Uint8Array([1])))
  await openSynthesis(call(baseURL), transport, never)
  expect(seen[0]).toBeInstanceOf(AbortSignal)
  expect(describeTransport(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }))).toBe('fetch failed (ECONNREFUSED)')
  expect(describeTransport(new Error('plain'))).toBe('plain')
  expect(describeTransport('text')).toBe('text')
})
