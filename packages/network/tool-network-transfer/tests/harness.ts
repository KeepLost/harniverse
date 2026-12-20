/**
 * Shared fixtures of the transfer tool suites: a test `cordis.yml` booted through the real Loader, with the tool rows
 * alone or beside the rows of the app that mount the real transfer service.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as ToolNetworkTransfer from '@deepseek-ai/dsh-tool-network-transfer'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as Transfer from '@deepseek-ai/dsh-network-transfer'

/** The modules a test `cordis.yml` names. */
const MODULES: Readonly<Record<string, unknown>> = {
  '@deepseek-ai/dsh-system-prompt': SystemPrompt,
  '@deepseek-ai/dsh-tools': ToolRuntime,
  '@deepseek-ai/dsh-tool-network-transfer': ToolNetworkTransfer,
  '@deepseek-ai/dsh-storage': Storage,
  '@deepseek-ai/dsh-storage-domain': StorageDomain,
  '@deepseek-ai/dsh-storage-json': StorageJson,
  '@deepseek-ai/dsh-network-transfer': Transfer,
}

/** Options of one boot. */
export interface BootOptions {
  /** Mount the rows of the app that hold the real transfer service: its storage and the service. */
  readonly app?: boolean
  /** Config lines of the tool row. */
  readonly config?: readonly string[]
}

const contexts: Context[] = []
const homes: string[] = []

/** Create one temporary home. */
export async function temporary(prefix = 'tool-network-transfer-'): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix))
  homes.push(home)
  return home
}

/** Dispose every root this harness booted and remove every temporary home. */
export async function cleanup(): Promise<void> {
  while (contexts.length) await contexts.pop()?.fiber.dispose()
  while (homes.length) await rm(homes.pop() as string, { recursive: true, force: true })
}

/** Boot one test `cordis.yml` through the real Loader on a fresh root. */
export async function boot(options: BootOptions = {}): Promise<Context> {
  const home = await temporary()
  const configPath = join(home, 'cordis.yml')
  const config = options.config ?? []
  await writeFile(configPath, [
    ...(options.app === true ? [
      "- name: '@deepseek-ai/dsh-storage'",
      "- name: '@deepseek-ai/dsh-storage-json'",
      '  config:',
      `    root: ${JSON.stringify(join(home, 'storages'))}`,
      "- name: '@deepseek-ai/dsh-storage-domain'",
      '  config:',
      '    backend: json',
      "- name: '@deepseek-ai/dsh-network-transfer'",
      '  config:',
      `    dshHome: ${JSON.stringify(home)}`,
    ] : []),
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-tool-network-transfer'",
    ...(config.length === 0 ? [] : ['  config:', ...config]),
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(home).href + '/'
  try {
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    ctx.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        const module = MODULES[specifier]
        if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
        return module
      },
    } as unknown as NonNullable<typeof ctx.loader.internal>
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await ctx.loader.await()
    for (const row of ctx.loader.entries()) {
      if (!row.disabled && row.fiber !== undefined && row.fiber.state === FiberState.FAILED) await row.fiber.await()
    }
    return ctx
  } catch (error) {
    // A root that did not boot is disposed here: its storage must not stay open under the next boot of the same files.
    contexts.splice(contexts.indexOf(ctx), 1)
    await ctx.fiber.dispose()
    throw error
  }
}
