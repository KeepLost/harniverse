/**
 * Real Loader composition: the file-backed credentials store, the speech registry, and the provider row, against a
 * loopback double of the service. Only the service is faked.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type {} from '@deepseek-ai/dsh-credentials'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import SpeechService from '@deepseek-ai/dsh-speech'
import type { SpeechPreparation } from '@deepseek-ai/dsh-speech'
import * as speechDeepseek from '../src/index.ts'
import { dropped, failed, recognized, serviceDouble } from './fixtures/service-double.ts'
import { SECOND_BYTES, wav } from './fixtures/wav.ts'

const KEY = credentialRef('DEEPSEEK_API_KEY')
let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function load(credentials: Record<string, string>, baseURL: string, row: string[] = []): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-speech-deepseek-loader-'))
  const credentialsPath = join(root, 'credentials.yaml')
  await writeFile(credentialsPath, Object.entries(credentials).map(([key, value]) => `${key}: ${value}\n`).join(''), { mode: 0o600 })
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-credentials-local'", '  config:', `    path: ${JSON.stringify(credentialsPath)}`, '    watch: false',
    "- name: '@deepseek-ai/dsh-speech'",
    "- name: '@deepseek-ai/dsh-speech-deepseek'", '  config:', `    baseURL: ${JSON.stringify(baseURL)}`,
    ...row,
    '',
  ].join('\n'))
  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-credentials-local', CredentialsLocal],
    ['@deepseek-ai/dsh-speech', SpeechService],
    ['@deepseek-ai/dsh-speech-deepseek', speechDeepseek],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await context.loader.await()
  for (const row of context.loader.entries()) {
    if (row.fiber !== undefined) await row.fiber.await()
    if (!row.disabled && row.fiber !== undefined && row.fiber.state === FiberState.FAILED) await row.fiber.await()
  }
  return context
}

const recording = (): Uint8Array => wav(SECOND_BYTES)

/** Readiness of the registered recognizer, as the Settings page observes it. */
const inspect = (loaded: Context): Promise<SpeechPreparation> | undefined => loaded.speech.recognizer('deepseek')?.inspect?.()

describe('real Loader composition', () => {
  it('recognizes a recording with the stored credential and follows the store on the next request', async () => {
    const double = await serviceDouble(recognized(' 你好 '), recognized('rotated'))
    const loaded = await load({ DEEPSEEK_API_KEY: 'sk-live' }, double.baseURL)
    expect(loaded.speech.listRecognizers().map(recognizer => [recognizer.id, recognizer.location])).toEqual([['deepseek', 'cloud']])
    loaded.speech.configure({ recognizer: 'deepseek' })
    await expect(inspect(loaded)).resolves.toEqual({ status: 'ready' })
    await expect(loaded.speech.transcribe({ wav: recording() })).resolves.toEqual({ text: '你好' })
    await loaded.credentials.set(KEY, 'sk-rotated')
    await expect(loaded.speech.transcribe({ wav: recording() })).resolves.toEqual({ text: 'rotated' })
    expect(double.requests.map(request => [request.method, request.path, request.headers.authorization])).toEqual([
      ['POST', '/v1/tools/asr', 'Bearer sk-live'],
      ['POST', '/v1/tools/asr', 'Bearer sk-rotated'],
    ])
    const first = double.requests[0]
    expect(first?.headers['content-type']).toMatch(/^multipart\/form-data; boundary=dsh-speech-/u)
    expect(first?.headers['user-agent']).toBeTruthy()
    const sent = recording()
    expect(Buffer.from(first?.body ?? []).includes(Buffer.from(sent))).toBe(true)
    await loaded.credentials.unset(KEY)
    await expect(inspect(loaded)).resolves.toMatchObject({ status: 'unprepared' })
    await expect(loaded.speech.transcribe({ wav: recording() })).rejects.toThrow('no API key')
    expect(double.requests).toHaveLength(2)
  })

  it('publishes the service refusal as the transcription failure', async () => {
    const double = await serviceDouble(failed(429, 'too many requests'))
    const loaded = await load({ DEEPSEEK_API_KEY: 'sk-live' }, double.baseURL)
    loaded.speech.configure({ recognizer: 'deepseek' })
    await expect(loaded.speech.transcribe({ wav: recording() }))
      .rejects.toThrow('the DeepSeek speech recognition service is rate limiting the request: too many requests')
    expect(double.requests).toHaveLength(1)
  })

  it('reports a dropped connection as the transport failure without retrying', async () => {
    const double = await serviceDouble(dropped)
    const loaded = await load({ DEEPSEEK_API_KEY: 'sk-live' }, double.baseURL)
    loaded.speech.configure({ recognizer: 'deepseek' })
    await expect(loaded.speech.transcribe({ wav: recording() })).rejects.toThrow('the cloud recognizer request failed')
    expect(double.requests).toHaveLength(1)
  })

  it('stays unprepared while the store holds no credential and contacts no service', async () => {
    const double = await serviceDouble(recognized('never'))
    // A name no layer holds: the environment and the repository's `.env` may carry the real `DEEPSEEK_API_KEY`.
    const loaded = await load({}, double.baseURL, ['    apiKeyEnv: SPEECH_TEST_ABSENT_KEY'])
    loaded.speech.configure({ recognizer: 'deepseek' })
    await expect(inspect(loaded)).resolves.toMatchObject({ status: 'unprepared' })
    await expect(loaded.speech.transcribe({ wav: recording() })).rejects.toThrow('no API key')
    expect(double.requests).toEqual([])
  })
})
