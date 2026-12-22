/**
 * Web runtime glue behavior: dist resolution through the bundle's own hook,
 * the frontend-static child claiming the fallback seat, the web-surface
 * prompt context and bash runtime variables, and URL-line printing with the
 * runtime's bind-dependent LAN snapshot.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as HarnessSource from '@deepseek-ai/dsh-harness-source'
import SystemPrompt, { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { apply, Config, internals } from '../src/index.ts'

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  networkInterfaces: () => ({
    lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    en0: [{ family: 'IPv4', internal: false, address: '192.168.1.5' }],
  }),
}))

let dist: string | undefined

afterEach(() => {
  vi.restoreAllMocks()
  internals.resolveDistIndex = originalResolve
  if (dist !== undefined) rmSync(dist, { recursive: true, force: true })
  dist = undefined
})

const originalResolve = internals.resolveDistIndex

/** Stage a dist fixture and point the bundle's resolver at it. */
function stageDist(): string {
  dist = mkdtempSync(join(tmpdir(), 'dsh-web-app-'))
  mkdirSync(join(dist, 'dist'))
  const index = join(dist, 'dist', 'index.html')
  writeFileSync(index, '<head></head><body>shell</body>')
  internals.resolveDistIndex = () => index
  return index
}

type FallbackHandler = (
  req: { method: string; url: string; headers: Record<string, string> },
  res: { writeHead: (status: number, headers?: Record<string, string>) => void; end: (body?: string | Buffer) => void },
) => Promise<void>

/** A fake webServer capturing the fallback seat and index taps. */
function fakeHttpServer(host: '127.0.0.1' | '0.0.0.0' = '127.0.0.1'): {
  server: WebServer
  seat: () => FallbackHandler | undefined
} {
  let fallback: FallbackHandler | undefined
  const server = {
    host,
    port: 4567,
    protocol: 'http:',
    registerFallback: (handler: FallbackHandler) => {
      fallback = handler
      return () => { fallback = undefined }
    },
    applyIndexTaps: (html: string) => html,
  } as unknown as WebServer
  return { server, seat: () => fallback }
}

async function fallbackRequest(handler: FallbackHandler, path: string): Promise<{ status: number; body: string }> {
  let status = 0
  let body = ''
  await handler(
    { method: 'GET', url: path, headers: {} },
    {
      writeHead: (value) => { status = value },
      end: (value) => { body = value?.toString() ?? '' },
    },
  )
  return { status, body }
}

/** A fake Loader whose settlement the test controls (the URL line waits on it). */
function provideLoader(ctx: Context, settle: () => Promise<void> = async () => {}): void {
  ctx.provide('loader', { await: settle } as never)
}

interface BashContribution {
  name: string
  variables: Record<string, { description: string }>
  resolve: () => Record<string, string>
}

describe('web-app runtime glue', () => {
  it('mounts the console logger needed for host-side Web diagnostics', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

    expect(manifest.dependencies).toHaveProperty(
      '@deepseek-ai/cordis-plugin-logger-console',
      'workspace:^',
    )
    expect(patch).toMatch(
      /id: logger-console\s+name: '@deepseek-ai\/cordis-plugin-logger-console'\s+config:\s+levels:\s+default: 2/,
    )
    expect(patch).toMatch(/id: session-reference\s+name: '@deepseek-ai\/dsh-session-reference'/)
    expect(patch).toMatch(/id: file-reference-local\s+name: '@deepseek-ai\/dsh-file-reference-local'/)
    expect(patch).toMatch(/id: ui-reference\s+name: '@deepseek-ai\/dsh-client-ui-reference'/)
    expect(patch).toMatch(/id: harness-source\s+name: '@deepseek-ai\/dsh-harness-source'/)
    expect(manifest.dependencies).toMatchObject({
      '@deepseek-ai/dsh-client-ui-reference': 'workspace:^',
      '@deepseek-ai/dsh-file-reference-local': 'workspace:^',
      '@deepseek-ai/dsh-session-reference': 'workspace:^',
      '@deepseek-ai/dsh-harness-source': 'workspace:^',
    })
  })

  it('composes the chat bot manager with the platform descriptors and without a standalone bridge or client row', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

    expect(patch).toMatch(/id: chat-adapters\s+name: '@deepseek-ai\/dsh-chat-adapter'\n/)
    expect(patch).toMatch(/id: chat-telegram\s+name: '@deepseek-ai\/dsh-chat-adapter-telegram'\s+config:\s+bots: \[\]/)
    expect(patch).toMatch(/id: chat-feishu\s+name: '@deepseek-ai\/dsh-chat-adapter-feishu'\s+config:\s+apps: \[\]/)
    expect(patch).toMatch(/id: chat-qq\s+name: '@deepseek-ai\/dsh-chat-adapter-qq'\s+config:\s+apps: \[\]/)
    expect(patch).toMatch(/id: chat-manager\s+name: '@deepseek-ai\/dsh-chat-manager'\s+config:\s+dshHome: !!js dshHomePath\(\)/)
    // The manager mounts the bridge and its client itself, inside its own scope.
    expect(patch).not.toMatch(/name: '@deepseek-ai\/dsh-chat-bridge'/)
    expect(patch).not.toMatch(/name: '@deepseek-ai\/dsh-chat-harniverse-client'/)
    expect(manifest.dependencies).toMatchObject({
      '@deepseek-ai/dsh-chat-adapter': 'workspace:^',
      '@deepseek-ai/dsh-chat-adapter-feishu': 'workspace:^',
      '@deepseek-ai/dsh-chat-adapter-qq': 'workspace:^',
      '@deepseek-ai/dsh-chat-adapter-telegram': 'workspace:^',
      '@deepseek-ai/dsh-chat-manager': 'workspace:^',
    })
  })


  it('composes the peer host and the network gate with no config expression to read', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
    /** The row's id line and its own properties, without the comment of the next row. */
    const row = (id: string): string => new RegExp(`    - id: ${id}\\n(?:      [^\\n]*\\n?)*`).exec(patch)?.[0] ?? ''

    // Both rows inject nothing, and the help route mounts them where `dshHomePath()` is not readable.
    expect(row('peer-host')).toContain("name: '@deepseek-ai/dsh-peer-host'")
    expect(row('peer-host')).not.toContain('config:')
    expect(row('network-gate')).toContain("name: '@deepseek-ai/dsh-network-gate'")
    expect(row('network-gate')).not.toContain('config:')
    expect(manifest.dependencies).toMatchObject({ '@deepseek-ai/dsh-network-gate': 'workspace:^' })
  })

  it('names the derived index with a bare file the plugin resolves under the harness home', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

    // The usage-error route mounts this row where `dshHomePath()` is not readable.
    expect(patch).toMatch(/^- id: session-query-sqlite\n  config:\n    path: web\.db\n    openAt: first-search\n/m)
  })

  it('mounts dist serving, prompt section, bash variables, and prints the URL with the LAN snapshot', async () => {
    stageDist()
    const ctx = new Context()
    const { server, seat } = fakeHttpServer('0.0.0.0')
    ctx.provide('webServer', server)
    const contributions: BashContribution[] = []
    ctx.provide('shellEnv', {
      register: (contribution: BashContribution) => {
        contributions.push(contribution)
        return () => {}
      },
    } as never)
    provideLoader(ctx)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: true, surfaceContext: true, trustedHosts: ['lab.internal'], trustedOrigins: ['https://ui.example.test'] }))
    await ctx.plugin(SystemPrompt, { persona: '' })
    await ctx.plugin(HarnessSource)
    // Settle the injected registrations.
    await new Promise(resolve => setTimeout(resolve, 0))

    const fallback = seat()
    expect(fallback).toBeDefined() // frontend-static claimed the fallback
    const management = await fallbackRequest(fallback!, '/auth/manage')
    expect(management.status).toBe(200)
    expect(management.body).toContain('shell')
    expect(await fallbackRequest(fallback!, '/missing.js')).toEqual({ status: 404, body: '' })
    expect(ctx.get('webRuntime')).toEqual({
      lanAddresses: ['192.168.1.5'],
      trustedHosts: ['192.168.1.5', 'lab.internal'],
      trustedOrigins: ['https://ui.example.test'],
    })
    expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567 (LAN: http://192.168.1.5:4567)')
    expect(log).toHaveBeenCalledWith('dsh web trust: hosts=["192.168.1.5","lab.internal"] origins=["https://ui.example.test"] same-origin-only=false')
    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.sections.some(entry => entry.name === 'harness:source')).toBe(false)
    // The harness-source plugin contributes its own context; web-app adds the
    // web-surface one after it (−99 immediately before −98).
    expect(assembly.contexts.map(entry => entry.name)).toEqual(['harness:source', 'app:web-surface', 'deployment:persona'])
    const source = assembly.contexts.find(entry => entry.name === HarnessSource.HARNESS_SOURCE_CONTEXT)
    expect(source?.text.startsWith(`The Harniverse implementation checkout is at ${HarnessSource.HARNESS_SOURCE_ROOT}. `)).toBe(true)
    expect(source?.text).not.toContain('downstream')
    expect(source?.text).not.toContain('NOT affiliated')
    const context = assembly.contexts.find(entry => entry.name === 'app:web-surface')
    const renderedContext = renderContextSnapshot(assembly)
    expect(renderedContext).toContain('Harniverse implementation checkout')
    expect(context?.text).toContain('http://127.0.0.1:4567')
    // The single update contract: the receiver is always on; no-refresh
    // reloads additionally need the rebuild watcher.
    expect(context?.text).toContain('pnpm run dev:web')
    const webRuntime = contributions.find(contribution => contribution.name === 'web-runtime')
    expect(webRuntime?.resolve()).toEqual({ DSH_WEB_URL: 'http://127.0.0.1:4567' })
    await ctx.fiber.dispose()
  })

  it('stays quiet with printUrl off', async () => {
    stageDist()
    const ctx = new Context()
    ctx.provide('webServer', fakeHttpServer().server)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: false, surfaceContext: true, trustedHosts: [] }))
    await ctx.plugin(SystemPrompt, { persona: '' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).not.toHaveBeenCalled()
    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.contexts.find(entry => entry.name === 'app:web-surface')?.text)
      .toContain('rebuilding the affected Web artifacts')
    await ctx.fiber.dispose()
  })

  it('skips only the surface context when disabled (the one-shot layer): no web-surface prompt, no bash variables, checkout root still named', async () => {
    stageDist()
    const ctx = new Context()
    ctx.provide('webServer', fakeHttpServer().server)
    const contributions: BashContribution[] = []
    ctx.provide('shellEnv', {
      register: (contribution: BashContribution) => {
        contributions.push(contribution)
        return () => {}
      },
    } as never)
    apply(ctx, new Config({ printUrl: false, surfaceContext: false, trustedHosts: [] }))
    await ctx.plugin(SystemPrompt, { persona: '' })
    // The harness-source plugin is mounted by the composition, not gated by
    // web-app's surfaceContext; the one-shot layer keeps the checkout fact.
    await ctx.plugin(HarnessSource)
    await new Promise(resolve => setTimeout(resolve, 0))
    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.contexts.map(entry => entry.name)).toEqual(['harness:source', 'deployment:persona'])
    expect(contributions).toEqual([])
    await ctx.fiber.dispose()
  })

  it('prints the loopback-only URL line when no LAN snapshot exists', async () => {
    stageDist()
    const ctx = new Context()
    ctx.provide('webServer', fakeHttpServer().server)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: true, surfaceContext: true, trustedHosts: [] }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567')
    await ctx.fiber.dispose()
  })

  it('defers the URL line until Loader settlement and drops it on failure or teardown', async () => {
    stageDist()
    // Settlement path: the line waits for loader.await() so supervisors can
    // RPC immediately after observing it.
    const settled = new Context()
    settled.provide('webServer', fakeHttpServer().server)
    let release: () => void
    const settlement = new Promise<void>((resolve) => { release = resolve })
    provideLoader(settled, () => settlement)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    apply(settled, new Config({ printUrl: true, surfaceContext: true, trustedHosts: [] }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).not.toHaveBeenCalled()
    release!()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567')
    await settled.fiber.dispose()

    // Failed path: Loader reports the sibling failure; the app prints no URL
    // for a process that is about to exit.
    log.mockClear()
    const failed = new Context()
    failed.provide('webServer', fakeHttpServer().server)
    provideLoader(failed, async () => { throw new Error('boot failed') })
    apply(failed, new Config({ printUrl: true, surfaceContext: true, trustedHosts: [] }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).not.toHaveBeenCalled()
    await failed.fiber.dispose()

    // Torn-down path: settlement resolves after the webserver is gone — no
    // line, no crash.
    log.mockClear()
    const torn = new Context()
    const child = torn.plugin((childCtx: Context) => {
      childCtx.provide('webServer', fakeHttpServer().server)
    })
    await child
    let releaseTorn: () => void
    const tornSettlement = new Promise<void>((resolve) => { releaseTorn = resolve })
    provideLoader(torn, () => tornSettlement)
    apply(torn, new Config({ printUrl: true, surfaceContext: true, trustedHosts: [] }))
    await child.dispose() // the webServer service goes away
    releaseTorn!()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).not.toHaveBeenCalled()
    await torn.fiber.dispose()
  })

  it('fails loud when the prompt section resolves against a portless webserver', async () => {
    stageDist()
    const ctx = new Context()
    // A webserver whose bound port is gone (torn down mid-request): the
    // section must throw, never render a URL with an undefined port.
    const { server } = fakeHttpServer()
    Object.defineProperty(server, 'port', { get: () => undefined })
    ctx.provide('webServer', server)
    apply(ctx, new Config({ printUrl: false, surfaceContext: true, trustedHosts: [] }))
    await ctx.plugin(SystemPrompt, { persona: '' })
    await new Promise(resolve => setTimeout(resolve, 0))
    await expect(ctx.systemPrompt.assemble()).rejects.toThrow('webServer service missing')
    await ctx.fiber.dispose()
  })

  it('fails loud when the web runtime variable resolves without a webserver', async () => {
    stageDist()
    const ctx = new Context()
    const contributions: BashContribution[] = []
    ctx.provide('shellEnv', {
      register: (contribution: BashContribution) => {
        contributions.push(contribution)
        return () => {}
      },
    } as never)
    const child = ctx.plugin((childCtx: Context) => {
      childCtx.provide('webServer', fakeHttpServer().server)
    })
    await child
    apply(ctx, new Config({ printUrl: false, surfaceContext: true, trustedHosts: [] }))
    await new Promise(resolve => setTimeout(resolve, 0))
    const webRuntime = contributions.find(contribution => contribution.name === 'web-runtime')
    expect(webRuntime).toBeDefined()
    await child.dispose()
    expect(() => webRuntime?.resolve()).toThrow('web-app: webServer service missing while resolving Web runtime')
    await ctx.fiber.dispose()
  })

  it('defaults absent trusted origins to an empty fence while keeping explicit hosts', async () => {
    stageDist()
    const ctx = new Context()
    ctx.provide('webServer', fakeHttpServer().server)
    apply(ctx, { printUrl: false, surfaceContext: false, trustedHosts: ['explicit.host'] })
    await ctx.plugin((active: Context) => { active.effect(() => () => {}) })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(ctx.get('webRuntime')).toEqual({
      lanAddresses: [],
      trustedHosts: ['explicit.host'],
      trustedOrigins: [],
    })
    await ctx.fiber.dispose()
  })

  it('resolves the real built frontend dist through the package exports, failing loud unbuilt', () => {
    // The production resolver (not the test hook). A built checkout resolves
    // the frontend package's index.html; a dist-less one (the CI coverage
    // lane runs before any build) must fail with the build hint, never a
    // silent fallback.
    try {
      expect(originalResolve()).toMatch(/dist[/\\]index\.html$/)
    } catch (error) {
      expect((error as Error).message).toContain('frontend dist not built')
    }
  })
})
