// Real-host smoke: spawn `dsh web` with a real key, walk the full flow
// list in a real chromium, screenshot every screen into .artifacts/ for the
// figma comparison pass. Self-skips without DEEPSEEK_API_KEY (repo e2e
// convention); vitest.web.config.ts loads the repo-root .env before this file
// runs (the CLI only auto-loads .env from its cwd — a temp dir here, so
// sessions never land in the repo's .sessions).
//
// Selector convention: CSS Modules hash as [hash]_[local], so class-substring
// selectors are unreliable — anchor on data-* attributes (data-variant /
// data-sample) or visible text. The one [class*=] use below
// (frame/handle) rides local names that survive hashing as suffixes; prefer
// data-* for anything new.
//
// Flow order matters: chat rounds first (the bash round reuses the first
// send's session), geometry and theme after, reload recovery last. Tests run
// sequentially in-file.
import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { REPO_ROOT, connectFreshWorkspace, newEnglishPage, probeFreePort, requireDist, saveFailureShot } from './support.ts'

const WEB_SURFACE_PROMPT = fileURLToPath(new URL('./snapshots/web-runtime-context/web-surface-prompt.expected.md', import.meta.url))
const ENABLE_DEEPSEEK_OVERLAY = fileURLToPath(new URL('./enable-deepseek.overlay.yml', import.meta.url))
const ENABLE_CHILD_PROFILE_OVERLAY = fileURLToPath(new URL('./enable-child-profile.overlay.yml', import.meta.url))

function waitForReadyLine(child: ChildProcess): Promise<string> {
  return new Promise((resolveReady, reject) => {
    let out = ''
    const timer = setTimeout(() => { reject(new Error(`dsh web not ready in 90s; output:\n${out}`)) }, 90_000)
    const onData = (chunk: Buffer): void => {
      out += chunk.toString()
      const match = /dsh web: (http:\/\/[^\s]+)/.exec(out)
      if (match?.[1] !== undefined) {
        clearTimeout(timer)
        resolveReady(match[1])
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`dsh web exited early (code ${code}); output:\n${out}`))
    })
  })
}

async function rpc<T>(baseUrl: string, method: string, payload: unknown): Promise<T> {
  const response = await fetch(`${baseUrl}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: `smoke-${method}`,
      method,
      expectedPrincipal: { kind: 'bypass' },
      payload,
    }),
  })
  if (!response.ok) throw new Error(`${method} failed over HTTP ${response.status}: ${await response.text()}`)
  const body = await response.json() as {
    result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }
  }
  if (!body.result.ok) throw new Error(`${method} failed: ${body.result.error.code}: ${body.result.error.message}`)
  return body.result.value
}

/** One `data:` frame of a server-sent event stream, before its payload is narrowed. */
interface SseFrame {
  type?: string
  method?: string
  payload: unknown
}

/**
 * Read a server-sent event stream up to the first `data:` frame `accept`
 * admits, leaving the reader open for the next frame.
 * @param reader - the response body's reader.
 * @param accept - picks the frame the caller is waiting for.
 * @returns the first admitted frame.
 */
async function sseFrame<T extends SseFrame>(
  reader: ReadableStreamDefaultReader<Uint8Array>, accept: (frame: SseFrame) => boolean,
): Promise<T> {
  const decoder = new TextDecoder()
  let buffered = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) throw new Error('event stream closed before the expected frame')
    buffered += decoder.decode(value, { stream: true })
    const frames = buffered.split('\n\n')
    buffered = frames.pop() ?? ''
    for (const frame of frames) {
      // The open-time comment line carries no data.
      const data = frame.split('\n').find(line => line.startsWith('data: '))
      if (data === undefined) continue
      const parsed = JSON.parse(data.slice('data: '.length)) as SseFrame
      if (accept(parsed)) return parsed as T
    }
  }
}

interface HistoryPage {
  events: { event: { type: string; data: unknown } }[]
  hasMore: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function providerTitle(page: HistoryPage): string | undefined {
  for (let index = page.events.length - 1; index >= 0; index--) {
    const event = page.events[index]!.event
    if (event.type !== 'session/title' || !isRecord(event.data)) continue
    const source = event.data.source
    if (typeof event.data.title === 'string' && isRecord(source) && source.kind === 'provider') {
      return event.data.title
    }
  }
  return undefined
}

function hasAssistantMarker(page: HistoryPage, marker: string): boolean {
  return page.events.some(({ event }) => {
    if (event.type !== 'assistant/message' || !isRecord(event.data) || !isRecord(event.data.message)) return false
    const content = event.data.message.content
    if (!Array.isArray(content)) return false
    return content.some(block =>
      isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.includes(marker))
  })
}

function hasTurnEnd(page: HistoryPage): boolean {
  return page.events.some(({ event }) => event.type === 'turn/end')
}

async function history(baseUrl: string, sessionId: string): Promise<HistoryPage> {
  return rpc<HistoryPage>(baseUrl, 'session.history', { sessionId, maxMessages: 10 })
}

async function waitForProviderTitle(baseUrl: string, sessionId: string): Promise<string> {
  let observed: string | undefined
  await expect.poll(async () => {
    observed = providerTitle(await history(baseUrl, sessionId))
    return observed
  }, { timeout: 90_000 }).toEqual(expect.any(String))
  if (observed === undefined) throw new Error('provider-backed session title was not observed')
  return observed
}

async function waitForAssistantMarker(baseUrl: string, sessionId: string, marker: string): Promise<void> {
  await expect.poll(async () => hasAssistantMarker(await history(baseUrl, sessionId), marker), {
    timeout: 120_000,
  }).toBe(true)
}

/** Real-host smoke screenshot: evidence for the figma comparison, not a failure artifact. */
async function screen(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(REPO_ROOT, '.artifacts', `w5-${name}.png`) })
}

/** First column track (px string) of the frame grid. */
async function firstTrack(page: Page): Promise<string> {
  return (await page.locator('[class*="frame"]').evaluate(
    el => getComputedStyle(el).gridTemplateColumns)).split(' ')[0]!
}

/** Last column track (details) as a number of pixels. */
async function detailsTrack(page: Page): Promise<number> {
  const cols = await page.locator('[class*="frame"]').evaluate(
    el => getComputedStyle(el).gridTemplateColumns)
  return Number(cols.split(' ').pop()!.replace('px', ''))
}

// Readiness gate: `dsh web` serves every production manifest plugin; until every UI
// plugin's client bundle exists and exports apply, the loader fail-louds and
// the frame never appears.
const UI_PLUGIN_DIRS = [
  'connection', 'runtime', 'ui-theme', 'locale', 'ui-layout', 'ui-sidebar',
  'ui-settings', 'ui-settings-general', 'ui-settings-models', 'ui-conversation',
  'ui-model-selection', 'ui-user-questions', 'ui-trajectory', '../session-query/session-log-export',
]
const ROUND_DONE_MARKER = 'WEB_ROUND_DONE'
const notReady = UI_PLUGIN_DIRS.filter((dir) => {
  const bundle = join(REPO_ROOT, 'packages/client', dir, 'lib/client.js')
  return !existsSync(bundle) || !readFileSync(bundle, 'utf8').includes('exports.apply')
})
if (notReady.length > 0) console.warn(`[smoke-real] skipped — client bundles not ready: ${notReady.join(', ')}`)

describe('dsh web keyless CLI smoke', () => {
  it('listens on 127.0.0.1 by default', async () => {
    requireDist()
    const sessionsDir = mkdtempSync(join(tmpdir(), 'dsh-web-keyless-'))
    const tsxLoader = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx')).href
    const child = spawn(
      process.execPath,
      ['--import', tsxLoader, join(REPO_ROOT, 'apps/cli/src/bin.ts'), '--profile', 'web', '--port', '0'],
      {
        cwd: sessionsDir,
        env: {
          ...process.env,
          DEEPSEEK_API_KEY: 'keyless-web-no-call',
          DSH_HOME: join(sessionsDir, '.dsh'),
          DSH_AGENTS_HOME: join(sessionsDir, '.agents'),
          TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.json'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    try {
      const readyUrl = await waitForReadyLine(child)
      expect(readyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect((await fetch(readyUrl)).status).toBe(200)
    } finally {
      const closed = child.exitCode === null
        ? new Promise<void>((resolveClose) => { child.once('close', () => { resolveClose() }) })
        : Promise.resolve()
      if (child.exitCode === null) child.kill('SIGTERM')
      await closed
      expect(child.exitCode).toBe(0)
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  it('exposes the opt-in parent-private Profile catalog over HTTP and shuts down cleanly', async () => {
    requireDist()
    const sessionsDir = mkdtempSync(join(tmpdir(), 'dsh-web-child-profile-'))
    const tsxLoader = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx')).href
    const child = spawn(
      process.execPath,
      [
        '--import', tsxLoader, join(REPO_ROOT, 'apps/cli/src/bin.ts'),
        '--profile', 'web', '--patch', ENABLE_CHILD_PROFILE_OVERLAY,
        '--dangerously-skip-authentication',
      ],
      {
        cwd: sessionsDir,
        env: {
          ...process.env,
          DSH_HOME: join(sessionsDir, '.dsh'),
          DSH_AGENTS_HOME: join(sessionsDir, '.agents'),
          TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.json'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    try {
      const baseUrl = await waitForReadyLine(child)
      const created = await rpc<{ sessionId: string }>(baseUrl, 'session.create', {})
      const catalog = await rpc<{ profiles: unknown[] }>(baseUrl, 'subagent.profiles', {
        parentSessionId: created.sessionId,
      })
      expect(catalog).toEqual({ profiles: [] })
    } finally {
      const closed = child.exitCode === null
        ? new Promise<void>((resolveClose) => { child.once('close', () => { resolveClose() }) })
        : Promise.resolve()
      if (child.exitCode === null) child.kill('SIGTERM')
      await closed
      expect(child.exitCode).toBe(0)
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  it('routes web runtime context and workspace instructions through the real CLI request', async () => {
    requireDist()
    const workspace = mkdtempSync(join(tmpdir(), 'dsh-web-workspace-'))
    mkdirSync(join(workspace, '.git'))
    writeFileSync(join(workspace, 'AGENTS.md'), 'web-workspace-context-probe\n')

    interface NativeProviderRequest {
      messages?: { role?: string; content?: string }[]
      tools?: { function?: { name?: string } }[]
    }
    let resolveProviderRequests!: (requests: NativeProviderRequest[]) => void
    const requests: NativeProviderRequest[] = []
    const providerRequests = new Promise<NativeProviderRequest[]>((resolve) => {
      resolveProviderRequests = resolve
    })
    const provider = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { body += chunk })
      request.on('end', () => {
        const parsed = JSON.parse(body) as NativeProviderRequest
        if ((parsed.tools?.length ?? 0) > 0) requests.push(parsed)
        if (requests.length === 1) resolveProviderRequests(requests)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end([
          'data: {"choices":[{"delta":{"role":"assistant","content":null,"reasoning_content":""}}]}',
          'data: {"choices":[{"delta":{"content":"done"}}]}',
          'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
          'data: [DONE]',
          '',
        ].join('\n\n'))
      })
    })
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve))
    const address = provider.address()
    if (address === null || typeof address === 'string') throw new Error('mock provider did not bind a TCP port')
    const tsxLoader = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx')).href
    const child = spawn(
      process.execPath,
      [
        '--import', tsxLoader, join(REPO_ROOT, 'apps/cli/src/bin.ts'), 'web',
        '--patch', ENABLE_DEEPSEEK_OVERLAY, '--port', '0', '--dangerously-skip-authentication',
      ],
      {
        cwd: workspace,
        env: {
          ...process.env,
          DEEPSEEK_API_KEY: 'keyless-web-workspace',
          DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}`,
          DSH_HOME: join(workspace, '.dsh'),
          DSH_AGENTS_HOME: join(workspace, '.agents'),
          TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.json'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    try {
      const baseUrl = await waitForReadyLine(child)
      // A session created without a directory takes the OS user home, never
      // the CLI launch directory; the workspace session names its directory.
      const described = await rpc<{ cwd: string }>(baseUrl, 'host.describe', {})
      expect(described.cwd).toBe(homedir())
      const created = await rpc<{ sessionId: string }>(baseUrl, 'session.create', { cwd: workspace })
      await rpc<{ accepted: true }>(baseUrl, 'session.prompt', {
        sessionId: created.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 'go' }],
      })
      const capturedRequests = await Promise.race([
        providerRequests,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => { reject(new Error('provider request not received in 10s')) }, 10_000).unref()
        }),
      ])
      const captured = capturedRequests[0]
      if (captured === undefined) {
        throw new Error('provider did not receive the workspace projection request')
      }
      const workspaceMessage = captured.messages?.find(message =>
        message.role === 'user' && message.content?.includes('web-workspace-context-probe'))
      const runtimeContextMessage = captured.messages?.find(message =>
        message.role === 'user' && message.content?.includes('Harniverse Web GUI'))
      const expectedWebSection = readFileSync(WEB_SURFACE_PROMPT, 'utf8').trimEnd()
        .replace('{{webUrl}}', baseUrl)
      expect(runtimeContextMessage?.content).toContain(expectedWebSection)
      expect(workspaceMessage).toMatchInlineSnapshot(`
        {
          "content": "<system-reminder>
        The following workspace instructions may be relevant to your work. Use them as guidance when applicable. More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.

        Instructions from: AGENTS.md

        web-workspace-context-probe

        </system-reminder>",
          "role": "user",
        }
      `)
      expect(captured.tools?.map(tool => tool.function?.name)
        .filter(name => name === 'web_search' || name === 'web_fetch'))
        .toEqual(['web_fetch', 'web_search'])
    } finally {
      const closed = child.exitCode === null
        ? new Promise<void>((resolveClose) => { child.once('close', () => { resolveClose() }) })
        : Promise.resolve()
      if (child.exitCode === null) child.kill('SIGTERM')
      await closed
      await new Promise<void>(resolveClose => provider.close(() => { resolveClose() }))
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('retries a partial transport failure through the shipped Web composition', async () => {
    requireDist()
    const workspace = mkdtempSync(join(tmpdir(), 'dsh-web-retry-'))
    const promptMarker = 'WEB_RETRY_REQUEST'
    const recoveredMarker = 'WEB_RETRY_RECOVERED'
    let mainAttempts = 0
    const provider = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { body += chunk })
      request.on('end', () => {
        // The title auxiliary request frames the first human message as JSON;
        // classifying by that framing keeps this mock independent of the
        // composition's configured title output budget.
        const titleRequest = body.includes('Generate the session title from this JSON array of human messages')
        const mainRequest = !titleRequest && body.includes(promptMarker)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        if (!mainRequest) {
          response.end([
            'data: {"choices":[{"delta":{"content":"Web retry title"}}]}',
            'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}',
            'data: [DONE]',
            '',
          ].join('\n\n'))
          return
        }
        mainAttempts++
        if (mainAttempts === 1) {
          response.write('data: {"choices":[{"delta":{"content":"WEB_RETRY_DISCARDED"}}]}\n\n')
          setTimeout(() => { response.destroy() }, 20)
          return
        }
        response.end([
          `data: {"choices":[{"delta":{"content":"${recoveredMarker}"}}]}`,
          'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
          'data: [DONE]',
          '',
        ].join('\n\n'))
      })
    })
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve))
    const address = provider.address()
    if (address === null || typeof address === 'string') throw new Error('mock provider did not bind a TCP port')
    const tsxLoader = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx')).href
    const child = spawn(
      process.execPath,
      [
        '--import', tsxLoader, join(REPO_ROOT, 'apps/cli/src/bin.ts'), 'web',
        '--patch', ENABLE_DEEPSEEK_OVERLAY, '--port', '0', '--dangerously-skip-authentication',
      ],
      {
        cwd: workspace,
        env: {
          ...process.env,
          DEEPSEEK_API_KEY: 'keyless-web-retry',
          DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}`,
          DSH_HOME: join(workspace, '.dsh'),
          TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.json'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    try {
      const baseUrl = await waitForReadyLine(child)
      const created = await rpc<{ sessionId: string }>(baseUrl, 'session.create', {})
      await rpc<{ accepted: true }>(baseUrl, 'session.prompt', {
        sessionId: created.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: promptMarker }],
      })
      let page: HistoryPage | undefined
      await expect.poll(async () => {
        page = await history(baseUrl, created.sessionId)
        return hasAssistantMarker(page, recoveredMarker)
      }, { timeout: 20_000 }).toBe(true)
      if (page === undefined) throw new Error('retry history was not observed')
      const retry = page.events.find(({ event }) => event.type === 'llm/retry')?.event
      expect(mainAttempts).toBe(2)
      expect(retry?.data).toMatchObject({
        turn: 1,
        step: 1,
        retry: 1,
        maxRetries: 2,
        failure: { code: 'TRANSPORT' },
      })
      expect(JSON.stringify(page.events)).toContain('WEB_RETRY_DISCARDED')
    } finally {
      const closed = child.exitCode === null
        ? new Promise<void>((resolveClose) => { child.once('close', () => { resolveClose() }) })
        : Promise.resolve()
      if (child.exitCode === null) child.kill('SIGTERM')
      await closed
      await new Promise<void>(resolveClose => provider.close(() => { resolveClose() }))
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('reports the metered requests of a real round through usage.read and usage.summary', async () => {
    requireDist()
    const workspace = mkdtempSync(join(tmpdir(), 'dsh-web-usage-'))
    const promptMarker = 'WEB_USAGE_REQUEST'
    const searchMarker = 'WEB_USAGE_SEARCH'
    const pageMarker = 'WEB_USAGE_PAGE'
    const doneMarker = 'WEB_USAGE_DONE'
    const sse = (lines: string[]): string => `${[...lines, 'data: [DONE]', ''].join('\n\n')}\n`
    /** One OpenAI-style function call, split over the deltas the adapter assembles. */
    const toolCall = (index: number, id: string, name: string, args: Record<string, unknown>): string[] => [
      `data: {"choices":[{"delta":{"tool_calls":[{"index":${index},"id":"${id}","type":"function","function":{"name":"${name}","arguments":""}}]}}]}`,
      `data: {"choices":[{"delta":{"tool_calls":[{"index":${index},"function":{"arguments":${JSON.stringify(JSON.stringify(args))}}}]}}]}`,
    ]
    const json = (payload: unknown): string => JSON.stringify(payload)
    // The first attempt of the closing request fails on the wire, so the round shows one request that needed a retry.
    let failClosingRequestOnce = true
    const provider = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { body += chunk })
      request.on('end', () => {
        if (failClosingRequestOnce && body.includes(searchMarker) && body.includes(pageMarker)) {
          failClosingRequestOnce = false
          response.writeHead(500, { 'content-type': 'application/json' })
          response.end(json({ error: { message: 'injected server failure' } }))
          return
        }
        response.writeHead(200, { 'content-type': request.url === '/chat/completions' ? 'text/event-stream' : 'application/json' })
        // The DeepSeek Search and Fetch APIs answer from the same mock, behind the
        // base URL the overlay below pins.
        if (request.url === '/v1/tools/search') {
          response.end(json({ results: [
            { url: 'https://example.invalid/one', title: 'One', snippet: `${searchMarker} one`, date: null },
            { url: 'https://example.invalid/two', title: 'Two', snippet: `${searchMarker} two`, date: null },
          ] }))
          return
        }
        if (request.url === '/v1/tools/fetch') {
          response.end(json({ content: `${pageMarker} fetched body` }))
          return
        }
        // The title auxiliary request frames the first human message as JSON.
        if (body.includes('Generate the session title from this JSON array of human messages')) {
          response.end(sse([
            'data: {"choices":[{"delta":{"content":"Usage ledger round"}}]}',
            'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}',
          ]))
          return
        }
        // The first request of the round runs one search and one fetch; every
        // later request carries their results and ends the round.
        if (!body.includes(pageMarker) && !body.includes(searchMarker)) {
          response.end(sse([
            'data: {"choices":[{"delta":{"role":"assistant","reasoning_content":""}}]}',
            ...toolCall(0, 'call_usage_1', 'web_search', { queries: ['usage ledger one', 'usage ledger two'] }),
            ...toolCall(1, 'call_usage_2', 'web_fetch', { url: 'https://example.invalid/page', provider: 'deepseek-fetch-api' }),
            'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":30,"completion_tokens":5}}',
          ]))
          return
        }
        response.end(sse([
          `data: {"choices":[{"delta":{"content":"${doneMarker}"}}]}`,
          'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":40,"completion_tokens":7}}',
        ]))
      })
    })
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve))
    const bound = provider.address()
    if (bound === null || typeof bound === 'string') throw new Error('mock provider did not bind a TCP port')
    const apiBase = `http://127.0.0.1:${bound.port}`
    // The adapter and the Search / Fetch API providers answer from the mock.
    const overlay = join(workspace, 'usage-ledger.overlay.yml')
    writeFileSync(overlay, [
      '- id: llm-deepseek',
      '  disabled: false',
      '- id: web-deepseek-api',
      '  config:',
      `    baseURL: ${apiBase}/v1/tools`,
      '',
    ].join('\n'))
    const tsxLoader = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx')).href
    const child = spawn(
      process.execPath,
      [
        '--import', tsxLoader, join(REPO_ROOT, 'apps/cli/src/bin.ts'), 'web',
        '--patch', overlay, '--port', '0', '--dangerously-skip-authentication',
      ],
      {
        cwd: workspace,
        env: {
          ...process.env,
          DEEPSEEK_API_KEY: 'keyless-web-usage',
          DEEPSEEK_BASE_URL: apiBase,
          DSH_HOME: join(workspace, '.dsh'),
          DSH_AGENTS_HOME: join(workspace, '.agents'),
          TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.json'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    /** The raw result of one unary call, so a refusal can be asserted. */
    type RpcOutcome = { ok: boolean; error?: { code: string; details?: unknown } }
    const rpcResult = async (baseUrl: string, method: string, payload: unknown): Promise<RpcOutcome> => {
      const response = await fetch(`${baseUrl}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: `usage-${method}`, method, expectedPrincipal: { kind: 'bypass' }, payload }),
      })
      return (await response.json() as { result: RpcOutcome }).result
    }
    try {
      const baseUrl = await waitForReadyLine(child)
      const created = await rpc<{ sessionId: string }>(baseUrl, 'session.create', {})
      await rpc<{ accepted: true }>(baseUrl, 'session.prompt', {
        sessionId: created.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: promptMarker }],
      })
      // The round, its turn boundary, and its provider-backed title all land before the ledger is read.
      await expect.poll(async () => {
        const page = await history(baseUrl, created.sessionId)
        return hasAssistantMarker(page, doneMarker) && hasTurnEnd(page) && providerTitle(page) !== undefined
      }, { timeout: 30_000 }).toBe(true)

      type UsageRow = {
        family: string
        kind?: string
        turn: number | null
        step: number | null
        inputTokens?: number
        outputTokens?: number
        provider?: string
        tool?: string
        vendor?: string
        requests?: number
        ok?: boolean
        finish?: string
        attempts?: number
        retries?: number
        ttftMs?: number | null
        decodeMs?: number | null
        durationMs?: number | null
        endpoint?: string
        api?: string
        outcome?: string
        status?: number | null
        code?: string
        requestBytes?: number
      }
      const page = await rpc<{ rows: UsageRow[]; deletions: unknown[]; pendingSessions: number }>(baseUrl, 'usage.read', { sessionIds: [created.sessionId] })
      expect(page.deletions).toEqual([])
      expect(page.pendingSessions).toBe(0)
      const brief = (row: UsageRow): string[] => [
        row.family, row.kind ?? '', String(row.turn), String(row.step), String(row.inputTokens ?? 0), String(row.outputTokens ?? 0),
        row.provider ?? '', row.tool ?? '', row.vendor ?? '', String(row.requests ?? 0), String(row.ok ?? ''),
      ]
      // Wire attempts are asserted below; the metered rows are these, and the
      // turn boundaries and tool calls ride along whether or not they metered anything.
      const metered = [
        ['llm', 'step', '1', '1', '30', '5', 'deepseek-official', '', '', '0', ''],
        ['llm', 'step', '1', '2', '40', '7', 'deepseek-official', '', '', '0', ''],
        ['llm', 'title', 'null', 'null', '1', '1', 'deepseek-official', '', '', '0', ''],
        ['vendor', '', '1', '1', '0', '0', '', 'web_search', 'deepseek-search-api', '2', 'true'],
        ['vendor', '', '1', '1', '0', '0', '', 'web_fetch', 'deepseek-fetch-api', '1', 'true'],
        ['turn', 'start', '1', 'null', '0', '0', '', '', '', '0', ''],
        ['turn', 'end', '1', 'null', '0', '0', '', '', '', '0', ''],
        ['tool', '', '1', '1', '0', '0', '', 'web_search', '', '0', 'true'],
        ['tool', '', '1', '1', '0', '0', '', 'web_fetch', '', '0', 'true'],
      ].sort()
      expect(page.rows.filter(row => row.family !== 'attempt').map(brief).sort()).toEqual(metered)

      const llm = await rpc<{ rows: unknown[]; totals: { requests: number; inputTokens: number; outputTokens: number } }>(baseUrl, 'usage.summary', {
        family: 'llm', by: ['kind'], sessionIds: [created.sessionId],
      })
      expect(llm.rows).toEqual([
        { kind: 'step', requests: 2, inputTokens: 70, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: expect.any(Number) as number, lastTime: expect.any(Number) as number },
        { kind: 'title', requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, firstTime: expect.any(Number) as number, lastTime: expect.any(Number) as number },
      ])
      expect(llm.totals).toMatchObject({ requests: 3, inputTokens: 71, outputTokens: 13 })
      const vendor = await rpc<{ rows: unknown[]; totals: { requests: number } }>(baseUrl, 'usage.summary', { family: 'vendor', by: ['tool', 'vendor'] })
      expect(vendor.rows).toEqual([
        { tool: 'web_fetch', vendor: 'deepseek-fetch-api', requests: 1, firstTime: expect.any(Number) as number, lastTime: expect.any(Number) as number },
        { tool: 'web_search', vendor: 'deepseek-search-api', requests: 2, firstTime: expect.any(Number) as number, lastTime: expect.any(Number) as number },
      ])
      expect(vendor.totals.requests).toBe(3)

      // Each request states why it ended and what its wire cost; the retried request counts both attempts.
      const steps = page.rows.filter(row => row.family === 'llm' && row.kind === 'step').sort((left, right) => left.step! - right.step!)
      const measured = (row: UsageRow): unknown[] =>
        [row.finish, row.attempts, row.retries, row.ttftMs !== null, row.decodeMs !== null, row.durationMs !== null, row.endpoint]
      expect(steps.map(measured)).toEqual([
        ['tool-calls', 1, 0, true, true, true, apiBase],
        ['stop', 2, 1, true, true, true, apiBase],
      ])
      expect(page.rows.find(row => row.kind === 'title')).toMatchObject({ finish: '', attempts: 0, ttftMs: null, durationMs: null, endpoint: '' })

      const attempts = await rpc<{ rows: UsageRow[] }>(baseUrl, 'usage.read', { family: 'attempt', sessionIds: [created.sessionId] })
      expect(attempts.rows.map(row => [row.turn, row.step, row.outcome, row.status, row.code])).toEqual([
        [1, 1, 'success', 200, ''],
        [1, 2, 'http-error', 500, 'SERVER'],
        [1, 2, 'success', 200, ''],
      ])
      expect(attempts.rows.every(row => row.api === 'openai-completions' && row.endpoint === apiBase && (row.durationMs ?? -1) >= 0 && (row.requestBytes ?? 0) > 0)).toBe(true)

      const failures = await rpc<{ rows: Array<{ outcome?: string; status?: number | null; code?: string; requests: number; stats: { durationMs: { count: number } } }> }>(baseUrl, 'usage.summary', {
        family: 'attempt', by: ['outcome', 'status', 'code'], stats: ['durationMs'], sessionIds: [created.sessionId],
      })
      expect(failures.rows.map(row => [row.outcome, row.status, row.code, row.requests, row.stats.durationMs.count])).toEqual([
        ['http-error', 500, 'SERVER', 1, 1],
        ['success', 200, '', 2, 2],
      ])
      const finishes = await rpc<{ rows: Array<{ finish?: string; requests: number; stats: { ttftMs: { count: number } } }> }>(baseUrl, 'usage.summary', {
        family: 'llm', by: ['finish'], stats: ['ttftMs'], sessionIds: [created.sessionId],
      })
      // A title request's dispatch path logs no attempt, so it times nothing.
      expect(finishes.rows.map(row => [row.finish ?? '', row.requests, row.stats.ttftMs.count])).toEqual([['', 1, 0], ['stop', 1, 1], ['tool-calls', 1, 1]])

      // The turn boundaries and tool calls summarize over the same ledger as the metered families.
      const boundaries = await rpc<{ rows: unknown[]; totals: { requests: number } }>(baseUrl, 'usage.summary', {
        family: 'turn', by: ['kind'], sessionIds: [created.sessionId],
      })
      expect(boundaries.rows).toEqual([
        { kind: 'end', requests: 1, firstTime: expect.any(Number) as number, lastTime: expect.any(Number) as number },
        { kind: 'start', requests: 1, firstTime: expect.any(Number) as number, lastTime: expect.any(Number) as number },
      ])
      expect(boundaries.totals.requests).toBe(2)
      const calls = await rpc<{ rows: unknown[]; totals: { requests: number } }>(baseUrl, 'usage.summary', {
        family: 'tool', by: ['tool', 'ok'], sessionIds: [created.sessionId],
      })
      expect(calls.rows).toEqual([
        { tool: 'web_fetch', ok: true, requests: 1, firstTime: expect.any(Number) as number, lastTime: expect.any(Number) as number },
        { tool: 'web_search', ok: true, requests: 1, firstTime: expect.any(Number) as number, lastTime: expect.any(Number) as number },
      ])
      expect(calls.totals.requests).toBe(2)

      // The cumulative snapshot is the whole ledger since this process started;
      // a sampler diffs successive snapshots at its own interval.
      type SnapshotHistograms = Record<'ttftMs' | 'decodeMs' | 'durationMs', { count: number }>
        & Record<'inputTokens' | 'outputTokens', { count: number; sum: number }>
      const snapshot = await rpc<{
        startTime: number
        pendingSessions: number
        counters: Record<string, number>
        histograms: SnapshotHistograms
      }>(baseUrl, 'usage.summary', { cumulative: true })
      expect(snapshot.startTime).toBeGreaterThan(0)
      expect(snapshot.pendingSessions).toBe(0)
      expect(snapshot.counters).toEqual({
        requests: 3, attempts: 3, toolCalls: 2, turns: 1, vendorRequests: 3,
        inputTokens: 71, outputTokens: 13, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      })
      // Every request carries tokens; only the two stepped requests timed a wire attempt.
      const observed = Object.fromEntries(Object.entries(snapshot.histograms).map(([measure, histogram]) => [measure, histogram.count]))
      expect(observed).toEqual({ ttftMs: 2, decodeMs: 2, durationMs: 2, inputTokens: 3, outputTokens: 3 })
      expect(snapshot.histograms.inputTokens.sum).toBe(71)

      // GET on the same path streams the ledger as server-sent events: the
      // open-time envelope, then the replay a consumer pulls one page at a time.
      const stream = await fetch(`${baseUrl}/api/usage.read?sessionIds=${encodeURIComponent(created.sessionId)}`)
      expect(stream.status).toBe(200)
      expect(stream.headers.get('content-type')).toBe('text/event-stream')
      if (stream.body === null) throw new Error('usage.read stream opened without a body')
      const reader = stream.body.getReader()
      // One replayed page frame: the unary page under the stream's own method name.
      type StreamedPage = SseFrame & {
        payload: { type: string; page: { rows: UsageRow[]; deletions: unknown[]; pendingSessions: number; nextCursor?: string } }
      }
      try {
        const envelope = await sseFrame<SseFrame>(reader, frame => frame.method === 'connection.authenticated')
        expect(envelope.type).toBe('server-request')
        const replayed = await sseFrame<StreamedPage>(reader, frame => frame.method === 'usage/page')
        expect(replayed.payload.type).toBe('usage/page')
        // The replay carries what the unary read answered, in ledger order, within one page.
        expect(replayed.payload.page.rows).toEqual(page.rows)
        expect(replayed.payload.page.deletions).toEqual([])
        expect(replayed.payload.page.pendingSessions).toBe(0)
        expect(replayed.payload.page.nextCursor).toBeUndefined()
      } finally {
        // Past the replay the tail waits for the next settlement; a consumer ends by closing the body.
        await reader.cancel()
      }

      // A request the schemas admit but the ledger refuses carries the ledger's closed code.
      expect(await rpcResult(baseUrl, 'usage.summary', { family: 'llm', by: ['tool'] })).toEqual({
        ok: false,
        error: { code: 'usage-request-rejected', message: expect.any(String) as string, details: { reason: 'SESSION_QUERY_INVALID_FILTER' } },
      })
    } finally {
      const closed = child.exitCode === null
        ? new Promise<void>((resolveClose) => { child.once('close', () => { resolveClose() }) })
        : Promise.resolve()
      if (child.exitCode === null) child.kill('SIGTERM')
      await closed
      await new Promise<void>(resolveClose => provider.close(() => { resolveClose() }))
      rmSync(workspace, { recursive: true, force: true })
    }
  }, 120_000)

  it('DSH_TOOLS_MODE=code collapses the provider wire tools to run_code with the SDK prompt section', async () => {
    requireDist()
    const workspace = mkdtempSync(join(tmpdir(), 'dsh-web-code-mode-'))

    interface PtcProviderRequest {
      messages?: { role?: string; content?: string }[]
      tools?: { function?: { name?: string } }[]
    }
    let resolveProviderRequest!: (request: PtcProviderRequest) => void
    const providerRequest = new Promise<PtcProviderRequest>((resolve) => {
      resolveProviderRequest = resolve
    })
    const provider = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { body += chunk })
      request.on('end', () => {
        resolveProviderRequest(JSON.parse(body) as PtcProviderRequest)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end([
          'data: {"choices":[{"delta":{"role":"assistant","content":null,"reasoning_content":""}}]}',
          'data: {"choices":[{"delta":{"content":"done"}}]}',
          'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
          'data: [DONE]',
          '',
        ].join('\n\n'))
      })
    })
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve))
    const address = provider.address()
    if (address === null || typeof address === 'string') throw new Error('mock provider did not bind a TCP port')
    const tsxLoader = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx')).href
    const child = spawn(
      process.execPath,
      [
        '--import', tsxLoader, join(REPO_ROOT, 'apps/cli/src/bin.ts'), 'web',
        '--patch', ENABLE_DEEPSEEK_OVERLAY, '--port', '0', '--dangerously-skip-authentication',
      ],
      {
        cwd: workspace,
        env: {
          ...process.env,
          DEEPSEEK_API_KEY: 'keyless-web-code-mode',
          DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}`,
          DSH_TOOLS_MODE: 'code',
          DSH_HOME: join(workspace, '.dsh'),
          DSH_AGENTS_HOME: join(workspace, '.agents'),
          TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.json'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    try {
      const baseUrl = await waitForReadyLine(child)
      const created = await rpc<{ sessionId: string }>(baseUrl, 'session.create', {})
      await rpc<{ accepted: true }>(baseUrl, 'session.prompt', {
        sessionId: created.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 'go' }],
      })
      const captured = await Promise.race([
        providerRequest,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => { reject(new Error('provider request not received in 10s')) }, 10_000).unref()
        }),
      ])
      expect(captured.tools?.map(tool => tool.function?.name)).toEqual(['run_code'])
      const system = captured.messages?.find(message => message.role === 'system')
      expect(system?.content).toContain('## Writing code for run_code')
      expect(system?.content).toContain('declare const tools')
    } finally {
      const closed = child.exitCode === null
        ? new Promise<void>((resolveClose) => { child.once('close', () => { resolveClose() }) })
        : Promise.resolve()
      if (child.exitCode === null) child.kill('SIGTERM')
      await closed
      await new Promise<void>(resolveClose => provider.close(() => { resolveClose() }))
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!process.env.DEEPSEEK_API_KEY || notReady.length > 0)('web smoke (real host, real key)', () => {
  let child: ChildProcess
  let sessionsDir: string
  let baseUrl: string
  let browser: Browser
  let page: Page
  const pageErrors: string[] = []

  beforeAll(async () => {
    requireDist()
    sessionsDir = mkdtempSync(join(tmpdir(), 'dsh-web-w5-'))
    const port = await probeFreePort()
    // tsx boot mirrors the runtime half of the root dsh script. Isolate
    // the host-level Harness and shared-agent homes inside the temp world; tsx
    // also needs the repo's loader and tsconfig paths pointed at explicitly.
    const tsxLoader = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx')).href
    child = spawn(
      process.execPath,
      [
        '--import', tsxLoader, join(REPO_ROOT, 'apps/cli/src/bin.ts'), 'web',
        // Launcher flags come first: the first token the launcher does not own
        // starts the web app's own arguments.
        // Pin the in-browser picker: the shipped `-auto` row would resolve to
        // the native OS chooser on this bind, and no page can drive that.
        '--patch', fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url)),
        '--port', String(port),
      ],
      {
        cwd: sessionsDir,
        env: {
          ...process.env,
          DSH_HOME: join(sessionsDir, '.dsh'),
          DSH_AGENTS_HOME: join(sessionsDir, '.agents'),
          TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.json'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    baseUrl = (await waitForReadyLine(child)).replace('0.0.0.0', '127.0.0.1')
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    page.on('pageerror', e => pageErrors.push(String(e)))
    await page.goto(baseUrl, { waitUntil: 'load' })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    if (child !== undefined && child.exitCode === null) {
      const gone = new Promise<void>(resolveExit => child.once('exit', () => { resolveExit() }))
      child.kill('SIGTERM')
      await Promise.race([gone, new Promise(r => setTimeout(r, 10_000).unref())])
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    if (sessionsDir !== undefined) rmSync(sessionsDir, { recursive: true, force: true })
  })

  it('cold start: loading page settles into the three-column frame', async () => {
    onTestFailed(() => saveFailureShot(page, 'w5-cold-start'))
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    expect(await page.locator('text=Failed to load plugins').count()).toBe(0)
    const template = await page.locator('[class*="frame"]').evaluate(el => getComputedStyle(el).gridTemplateColumns)
    expect(template.split(' ').length).toBe(3)
    await screen(page, '01-cold-start')
  })

  it('empty-state first send completes a real model round', async () => {
    onTestFailed(() => saveFailureShot(page, 'w5-first-round'))
    // This scenario spawns its own server against a fresh $DSH_HOME with the
    // DeepSeek credential inherited from the environment, so no onboarding
    // step mounts and the page is immediately interactive.
    // Fresh world: connect a Workspace so the composer starts live.
    await connectFreshWorkspace(page, sessionsDir)
    const input = page.locator('textarea').first()
    await input.waitFor({ timeout: 10_000 })
    await screen(page, '02-empty-state')
    const prompt = `Please answer this request carefully: explain event sourcing in two sentences, ending with exactly ${ROUND_DONE_MARKER}.`
    await input.fill(prompt)
    await input.press('Enter')
    // The first send must keep the session tree mounted; a near-empty body
    // reveals a duplicate runtime bundle with incompatible scope tags.
    await page.waitForFunction(() => document.body.innerText.length > 50, undefined, { timeout: 15_000 })
    expect(pageErrors).toEqual([])
    await page.waitForFunction(
      () => document.title !== 'Harniverse' && document.title.endsWith(' — Harniverse'),
      undefined,
      { timeout: 15_000 },
    )
    await expect.poll(async () => (await rpc<{ items: { sessionId: string }[] }>(baseUrl, 'session.list', {})).items.length, {
      timeout: 15_000,
    }).toBe(1)
    const sessions = await rpc<{ items: { sessionId: string }[] }>(baseUrl, 'session.list', {})
    const sessionId = sessions.items[0]?.sessionId
    if (sessionId === undefined) throw new Error('created Web session was not listed')
    const durableTitle = await waitForProviderTitle(baseUrl, sessionId)
    await page.waitForFunction(
      expected => document.title === `${expected} — Harniverse`,
      durableTitle,
      { timeout: 15_000 },
    )
    const sessionTree = page.getByRole('tree', { name: 'Sessions' })
    const projectRow = sessionTree.getByRole('treeitem').first()
    if (await projectRow.getAttribute('aria-expanded') === 'false') await projectRow.click()
    await Promise.all([
      sessionTree.getByText(durableTitle, { exact: true }).waitFor({ timeout: 10_000 }),
      page.getByRole('navigation').getByText(durableTitle, { exact: true }).waitFor({ timeout: 10_000 }),
    ])
    await waitForAssistantMarker(baseUrl, sessionId, ROUND_DONE_MARKER)
    await page.locator('p').filter({ hasText: ROUND_DONE_MARKER }).waitFor({ timeout: 10_000 })
    await screen(page, '04-round-complete')
  }, 150_000)

  it('view tabs: Chat and Trajectory switch', async () => {
    onTestFailed(() => saveFailureShot(page, 'w5-tabs'))
    await page.locator('button', { hasText: /Trajectory/i }).first().click()
    await screen(page, '05-trajectory-tab')
    await page.getByLabel('Trajectory timeline').waitFor()
    await expect.poll(() => page.getByRole('tab', { name: 'Waterfall' }).count()).toBe(0)
    await page.locator('button', { hasText: /^Chat$/i }).first().click()
    await screen(page, '07-back-to-chat')
  })

  it('bash differential rendering: tool row click leaves the default details column closed', async () => {
    onTestFailed(() => saveFailureShot(page, 'w5-tool-details'))
    const input = page.locator('textarea').first()
    await input.fill('请用 bash 工具运行命令 echo w5marker 然后告诉我结果')
    await input.press('Enter')
    // Wait for the tool ROW, not response text (the reply echoes any marker).
    // Bash renders through the third-party sample registration. Match that
    // exact row: other clickable variants (for example Think disclosure)
    // may precede the tool call in document order.
    const toolRow = page.locator('[data-sample="bash"]')
    await toolRow.waitFor({ timeout: 120_000 })
    await screen(page, '08-bash-round')
    expect(await detailsTrack(page)).toBe(0)
    await toolRow.click()
    // Tool rows do not drive layout.openDetails; the default column stays closed.
    expect(await detailsTrack(page)).toBe(0)
    await screen(page, '09-details-closed')
  }, 150_000)

  it('sidebar drag widens the column and resets across reload', async () => {
    onTestFailed(() => saveFailureShot(page, 'w5-drag'))
    const before = await firstTrack(page)
    const handle = page.locator('[class*="handle"]').first()
    const box = await handle.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.move(box!.x + box!.width / 2, box!.y + 300)
    await page.mouse.down()
    await page.mouse.move(box!.x + 70, box!.y + 300, { steps: 6 })
    await page.mouse.up()
    const after = await firstTrack(page)
    expect(after).not.toBe(before)
    await screen(page, '10-sidebar-dragged')
    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    expect(await firstTrack(page)).toBe(before)
  })

  it('dark mode: the body attribute cascades the token sheets', async () => {
    onTestFailed(() => saveFailureShot(page, 'w5-dark'))
    // The body attribute is the documented cascade mechanism; the Settings
    // gesture is owned by settings-chrome.e2e.ts — drive the attribute
    // directly here.
    const dark = await page.evaluate(() => {
      document.body.setAttribute('data-ds-dark-theme', '')
      return getComputedStyle(document.body).backgroundColor
    })
    await screen(page, '11-dark-mode')
    const light = await page.evaluate(() => {
      document.body.removeAttribute('data-ds-dark-theme')
      return getComputedStyle(document.body).backgroundColor
    })
    expect(dark).not.toBe(light)
  })

  it('reload recovery: history replays after a fresh boot', async () => {
    onTestFailed(() => saveFailureShot(page, 'w5-reload'))
    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await page.locator('p').filter({ hasText: ROUND_DONE_MARKER }).waitFor({ timeout: 30_000 })
    await screen(page, '12-reload-recovery')
  })

  it('stayed clean: no page errors across every flow', () => {
    expect(pageErrors).toEqual([])
  })
})
