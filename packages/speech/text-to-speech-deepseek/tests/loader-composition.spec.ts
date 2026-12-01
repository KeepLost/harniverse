/**
 * Real Loader composition: the file-backed credentials store, the synthesis registry, and the provider row, against a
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
import { SpeechSynthesisError } from '@deepseek-ai/dsh-text-to-speech'
import TextToSpeech from '@deepseek-ai/dsh-text-to-speech'
import type { SynthesisAvailability, SynthesisProviderId } from '@deepseek-ai/dsh-text-to-speech'
import * as provider from '../src/index.ts'
import { audio, failed, serviceDouble } from './service-double.ts'

const KEY = credentialRef('DEEPSEEK_API_KEY')
const id = 'deepseek-tts' as SynthesisProviderId
let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function load(credentials: Record<string, string>, baseURL: string, row: string[] = []): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-text-to-speech-deepseek-loader-'))
  const credentialsPath = join(root, 'credentials.yaml')
  await writeFile(credentialsPath, Object.entries(credentials).map(([key, value]) => `${key}: ${value}\n`).join(''), { mode: 0o600 })
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-credentials-local'", '  config:', `    path: ${JSON.stringify(credentialsPath)}`, '    watch: false',
    "- name: '@deepseek-ai/dsh-text-to-speech'",
    "- name: '@deepseek-ai/dsh-text-to-speech-deepseek'", '  config:', `    baseURL: ${JSON.stringify(baseURL)}`,
    ...row,
    '',
  ].join('\n'))
  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-credentials-local', CredentialsLocal],
    ['@deepseek-ai/dsh-text-to-speech', TextToSpeech],
    ['@deepseek-ai/dsh-text-to-speech-deepseek', provider],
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

/** The provider's availability, inspected the way a request would inspect its credential. */
const availability = (loaded: Context): Promise<SynthesisAvailability | undefined> =>
  Promise.resolve(loaded.get('textToSpeech')?.provider(id)?.availability?.())

/** Drain one synthesis through the loaded composition. */
async function speak(loaded: Context, text = '你好'): Promise<Uint8Array> {
  const tts = loaded.get('textToSpeech')!
  const chunks: Uint8Array[] = []
  for await (const chunk of tts.synthesize(tts.resolve({ provider: id, text }), new AbortController().signal)) chunks.push(chunk)
  return new Uint8Array(Buffer.concat(chunks))
}

describe('real Loader composition', () => {
  it('speaks with the stored credential, follows the store on the next request, and stops once none is stored', async () => {
    const double = await serviceDouble(audio(new Uint8Array([1, 2]), new Uint8Array([3, 4])))
    const loaded = await load({ DEEPSEEK_API_KEY: 'sk-live' }, double.baseURL)
    expect(loaded.get('textToSpeech')!.listProviders().map(row => [row.id, row.location, row.maxCharacters])).toEqual([['deepseek-tts', 'cloud', 5000]])
    await expect(availability(loaded)).resolves.toEqual({ phase: 'ready' })
    expect(await speak(loaded)).toEqual(new Uint8Array([1, 2, 3, 4]))
    await loaded.credentials.set(KEY, 'sk-rotated')
    expect(await speak(loaded)).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(double.requests.map(request => [request.method, request.path, request.headers.authorization])).toEqual([
      ['POST', '/v1/tools/tts', 'Bearer sk-live'],
      ['POST', '/v1/tools/tts', 'Bearer sk-rotated'],
    ])
    expect(JSON.parse(Buffer.from(double.requests[0]!.body).toString('utf8'))).toEqual({
      text: '你好', voice_id: 'stella', format: 'pcm', filter_markdown: false,
    })
    await loaded.credentials.unset(KEY)
    await expect(availability(loaded)).resolves.toEqual({ phase: 'unavailable', reason: 'api-key-missing' })
    await expect(speak(loaded)).rejects.toThrow('no API key')
    expect(double.requests).toHaveLength(2)
  })

  it('publishes the service refusal as the synthesis failure', async () => {
    const double = await serviceDouble(failed(401, 'Authentication Fails (invalid key)'))
    const loaded = await load({ DEEPSEEK_API_KEY: 'sk-wrong' }, double.baseURL)
    const failure = await speak(loaded).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SpeechSynthesisError)
    expect(failure).toMatchObject({ code: 'api-key-invalid', message: 'The DeepSeek API key was rejected (HTTP 401)' })
    expect(double.requests).toHaveLength(1)
  })

  it('stays unavailable while the store holds no credential and contacts no service', async () => {
    const double = await serviceDouble(audio(new Uint8Array([9])))
    // A name no layer holds: the environment and the repository's `.env` may carry the real `DEEPSEEK_API_KEY`.
    const loaded = await load({}, double.baseURL, ['    apiKeyEnv: RA_TEST_KEY'])
    await expect(availability(loaded)).resolves.toEqual({ phase: 'unavailable', reason: 'api-key-missing' })
    await expect(speak(loaded)).rejects.toThrow('no API key; store RA_TEST_KEY')
    expect(double.requests).toEqual([])
  })
})
