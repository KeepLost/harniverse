import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createProbe, type AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '../src/index.ts'
import { assemble } from './assemble.ts'
import { textEvents } from './mock-server.ts'

/**
 * Refused ports to try for the provider stand-in. The set shares no port with the one
 * `dsh-http-proxy`'s own suite tries, so the two never race for a port when they run side by side.
 */
const REFUSED_PORTS = [6666, 6667, 6566, 5060, 4190, 2049, 1723, 1720, 1719, 995]

/** An operator's endpoint that happens to live on a port the Fetch standard blocks. */
const MODEL = 'glm-on-refused-port'

/** Chat-completion request bodies the stand-in received. */
let completions: unknown[] = []
let modelsHeaders: IncomingMessage['headers'] = {}

const origin: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
  let body = ''
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
  request.on('end', () => {
    if (request.url === '/v1/chat/completions') {
      completions.push(JSON.parse(body))
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of textEvents) response.write(`data: ${event}\n\n`)
      response.end()
      return
    }
    if (request.url === '/v1/models') {
      modelsHeaders = request.headers
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'live-only' }] }))
      return
    }
    response.writeHead(500); response.end('unexpected path')
  })
})

/**
 * Reserve the first refused port that is free and hand it back for the stand-in to bind, proving on
 * the way that global fetch refuses it.
 * @returns a promise settling with the base URL of the reserved loopback port.
 */
function reserveRefusedPort(): Promise<string> {
  return new Promise((resolve, reject) => {
    const attempt = (index: number): void => {
      const port = REFUSED_PORTS[index]
      if (port === undefined) {
        reject(new Error(`no port the Fetch standard blocks is free for this test: ${REFUSED_PORTS.join(', ')}`))
        return
      }
      const probe = createProbe()
      probe.once('error', (error: NodeJS.ErrnoException) => {
        const { code } = error
        if (code === 'EADDRINUSE' || code === 'EACCES' || code === 'EPERM') { probe.close(() => { attempt(index + 1) }); return }
        reject(error)
      })
      probe.listen(port, '127.0.0.1', () => {
        const base = `http://127.0.0.1:${String((probe.address() as AddressInfo).port)}`
        probe.close(() => {
          void fetch(`${base}/v1/models`).then(
            () => { reject(new Error(`global fetch reached ${base}: the port is no longer one the Fetch standard blocks`)) },
            (error: unknown) => {
              const { cause, message } = error as Error & { cause?: Error }
              if (cause?.message === 'bad port') resolve(base)
              else reject(new Error(`global fetch did not refuse ${base} as a bad port: ${message}`))
            },
          )
        })
      })
    }
    attempt(0)
  })
}

let baseURL: string
let ctx: Context

beforeAll(async () => {
  vi.stubEnv('PI_TEST_KEY', 'test-key')
  const base = await reserveRefusedPort()
  await new Promise<void>((resolve) => { origin.listen(Number(new URL(base).port), '127.0.0.1', resolve) })
  baseURL = `${base}/v1`
  ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, {
    providers: {
      gateway: { api: 'openai-completions', apiKeyEnv: 'PI_TEST_KEY', baseURL, models: [{ id: MODEL }] },
    },
  })
})

afterAll(async () => {
  origin.closeAllConnections()
  await new Promise<void>((resolve) => { origin.close(() => { resolve() }) })
  vi.unstubAllEnvs()
})

afterEach(() => {
  completions = []
  modelsHeaders = {}
})

describe('a provider route on a port global fetch refuses', () => {
  it('streams the provider answer through the shipping adapter', async () => {
    const result = await assemble(ctx, {
      provider: 'gateway',
      model: MODEL,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })

    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(completions).toHaveLength(1)
    expect(completions[0]).toMatchObject({ model: MODEL, stream: true })
  })

  it('interrogates the endpoint for the models it serves', async () => {
    const models = await ctx.llm.discoverModels('llm-pi-ai', {
      provider: 'gateway',
      mode: 'endpoint',
      baseURL,
      apiKey: 'probe-key',
    })

    expect(models).toEqual([{ id: 'live-only', name: 'live-only', source: 'endpoint' }])
    expect(modelsHeaders.authorization).toBe('Bearer probe-key')
  })
})
