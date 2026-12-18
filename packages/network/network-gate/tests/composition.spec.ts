/** A real Loader composition of the gate: storage, the domain facility, the authority, and the gate over one home. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { outboundPolicy, runWithOutboundScope } from '@deepseek-ai/dsh-http-proxy'
import * as Authority from '@deepseek-ai/dsh-network-authority'
import { peerCallGateFor } from '@deepseek-ai/dsh-peer-client'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as Gate from '../src/index.ts'
import { STRANGER } from './support/authority.ts'

/** A booted composition: its context and the home it serves. */
interface Rig {
  readonly ctx: Context
  readonly home: string
}

const contexts: Context[] = []
const homes: string[] = []

/** The loopback origin every request of this suite is sent to, and what reached it. */
let origin = ''
const seen: string[] = []
const server: Server = createServer((request, response) => {
  request.resume()
  request.on('end', () => {
    seen.push(`${request.method ?? ''} ${request.url ?? ''}`)
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end(`landed ${String(request.method)} ${String(request.url)}`)
  })
})

afterEach(async () => {
  while (contexts.length) await contexts.pop()?.fiber.dispose()
  while (homes.length) await rm(homes.pop() as string, { recursive: true, force: true })
  seen.length = 0
})

/** Boot the rows a managed start composes, in the order the web-app bundle holds them, through the real Loader. */
async function boot(): Promise<Rig> {
  const home = await mkdtemp(join(tmpdir(), 'network-gate-'))
  homes.push(home)
  const config = join(home, 'cordis.yml')
  await writeFile(config, [
    "- name: '@deepseek-ai/dsh-storage'",
    "- name: '@deepseek-ai/dsh-storage-json'",
    '  config:',
    `    root: ${JSON.stringify(join(home, 'storages'))}`,
    "- name: '@deepseek-ai/dsh-storage-domain'",
    '  config:',
    '    backend: json',
    "- name: '@deepseek-ai/dsh-network-authority'",
    '  config:',
    `    dshHome: ${JSON.stringify(home)}`,
    '    hostAccountId: "uid:1000"',
    "- name: '@deepseek-ai/dsh-network-gate'",
    '  config:',
    `    dshHome: ${JSON.stringify(home)}`,
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(home).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules: Record<string, unknown> = {
    '@deepseek-ai/dsh-storage': Storage,
    '@deepseek-ai/dsh-storage-json': StorageJson,
    '@deepseek-ai/dsh-storage-domain': StorageDomain,
    '@deepseek-ai/dsh-network-authority': Authority,
    '@deepseek-ai/dsh-network-gate': Gate,
  }
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      const module = modules[specifier]
      if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
      return module
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } })
  await ctx.loader.await()
  for (const row of ctx.loader.entries()) {
    if (!row.disabled && row.fiber !== undefined && row.fiber.state === FiberState.FAILED) await row.fiber.await()
  }
  if (ctx.get('networkAuthority') === undefined) throw new Error('the authority row did not mount')
  if (ctx.get('typertGatewayReviewer') === undefined) throw new Error('the gate row did not mount')
  return { ctx, home }
}

/** The failure a denied send surfaces as; the policy fetch rejects where nothing was sent. */
async function failureOf(send: () => Promise<unknown>): Promise<Error & { cause?: unknown }> {
  try {
    await send()
  } catch (error) {
    return error as Error & { cause?: unknown }
  }
  throw new Error('the send was not refused')
}

describe('the gate in a real composition', () => {
  it('mounts beside the authority and lets a home bound to no network send to loopback', async () => {
    const { home } = await boot()
    expect(peerCallGateFor(home)?.linkRequired).toBe(false)
    expect(outboundPolicy()).toBeDefined()
    await expect(fetch(`${origin}/before`, { method: 'POST' })).resolves.toMatchObject({ status: 200 })
    expect(seen).toEqual(['POST /before'])
  })

  it('governs the home from the moment its network is registered: the root sends, a forward without a rule is denied unsent', async () => {
    const { ctx, home } = await boot()
    await ctx.networkAuthority.create({})
    expect(peerCallGateFor(home)?.linkRequired).toBe(true)

    await expect(fetch(`${origin}/loopback`, { method: 'POST' })).resolves.toMatchObject({ status: 200 })
    expect(seen).toEqual(['POST /loopback'])

    const forward = { forward: { instanceId: STRANGER, action: 'POST /api/forbidden' } }
    const failure = await failureOf(() => runWithOutboundScope(forward, () => fetch(`${origin}/forbidden`, { method: 'POST' })))
    expect(failure).toBeInstanceOf(TypeError)
    expect(failure.message).toBe('fetch failed')
    expect(failure.cause).toMatchObject({ name: 'OutboundDeniedError', reason: 'DENIED', detail: 'the execution node is not live on an open path' })
    expect(seen).toEqual(['POST /loopback'])
  })
})

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
      resolve()
    })
  })
})

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
})
