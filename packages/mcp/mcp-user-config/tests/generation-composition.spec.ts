/** The shipped MCP rows, real Loader/Profile generations, and a local SDK server. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dump, load } from 'js-yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader, { type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import Include, { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import AgentPresets from '@deepseek-ai/dsh-agent-presets'
import Capabilities from '@deepseek-ai/dsh-capabilities'
import { SettingsProvider, type SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import SystemPrompt, { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import McpResources from '@deepseek-ai/dsh-mcp-resources'
import { mcpResourceTemplateMemberId, mcpServerCapabilityId } from '@deepseek-ai/dsh-mcp-client'
import { CallId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as Bridge from '../src/index.ts'
import type { McpManagementService } from '../src/management.ts'

class MemorySettings extends SettingsProvider {
  override readonly writable = true
  protected load(): Promise<Record<string, unknown>> { return Promise.resolve({}) }
  protected persist(_ns: SettingsNamespace, _section: Record<string, unknown>): Promise<void> { return Promise.resolve() }
}

let root = ''
let context: Context | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root) await rm(root, { recursive: true, force: true })
  root = ''
})

const repo = resolve(import.meta.dirname, '../../../..')
const fixture = fileURLToPath(new URL('../../mcp-client/tests/resource-fixture-server.ts', import.meta.url))
function server(serverName: string) {
  return { id: 'docs', serverName, transport: 'stdio', command: process.execPath, args: [fixture], reconnect: { enabled: false } }
}

// Limit the composition to shipped MCP ownership rows and their real host services.
async function boot(): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-mcp-generation-'))
  const profiles = join(root, 'profiles')
  for (const id of ['standard', 'code', 'cordis', 'minimal']) {
    const rows = load(await readFile(join(repo, 'apps/cli/config/agent-presets', id, 'agent.cordis.yml'), 'utf8'), { schema: entryListSchema }) as EntryOptions[]
    const mcp = rows.filter(row => row.name === '@deepseek-ai/dsh-mcp-user-config')
    expect(mcp).toHaveLength(id === 'minimal' ? 0 : 1)
    await mkdir(join(profiles, id), { recursive: true })
    await writeFile(join(profiles, id, 'agent.cordis.yml'), dump(mcp))
  }
  const patches = load(await readFile(join(repo, 'packages/bundle/base/cordis.patch.yml'), 'utf8'), { schema: entryListSchema }) as { insert?: EntryOptions[] }[]
  const mcpRows = patches.flatMap(patch => patch.insert ?? []).filter(row => ['mcp-resources', 'mcp-user-config-settings'].includes(row.id))
  expect(mcpRows.map(row => row.id).sort()).toEqual(['mcp-resources', 'mcp-user-config-settings'])
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, dump([
    { name: '@deepseek-ai/dsh-system-prompt' }, { name: '@deepseek-ai/dsh-tools' },
    { name: 'test:settings' }, { name: '@deepseek-ai/dsh-capabilities' }, ...mcpRows,
    { name: '@deepseek-ai/dsh-agent-presets', config: { default: 'standard', roots: [{ path: profiles, trust: 'system' }], includeUserRoot: false } },
  ]))
  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt], ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['test:settings', MemorySettings], ['@deepseek-ai/dsh-capabilities', Capabilities],
    ['@deepseek-ai/dsh-agent-presets', AgentPresets], ['@deepseek-ai/dsh-mcp-resources', McpResources],
    ['@deepseek-ai/dsh-mcp-user-config', Bridge],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  return ctx
}

function caller(parent: object): Agent {
  const agent = {} as Agent
  bindScopeParent(agent, parent)
  return agent
}

/** Await one server's shared connection settling (owner fleet is async). */
async function waitForServer(ctx: Context, id: string): Promise<void> {
  await vi.waitFor(() => {
    const handle = ctx.get('mcpConnections')?.get(id)
    if (handle === undefined || !handle.connected()) throw new Error(`server "${id}" not connected yet`)
  }, { timeout: 10_000 })
}

function call(ctx: Context, agent: Agent, serverName: string, uri: string) {
  return ctx.tools.execute({ agent, name: 'read_mcp_resource', arguments: { server: serverName, uri },
    callId: CallId('profile-read'), signal: new AbortController().signal })
}

describe('shipped MCP Profile composition', () => {
  it('exposes resources in Standard-family Profiles, leaves Minimal empty, and pins existing generations', async () => {
    const ctx = await boot()
    const settings = ctx.get('settings') as MemorySettings
    await settings.replace(Bridge.MCP_SETTINGS_NAMESPACE, { servers: [server('docs')] })
    await waitForServer(ctx, 'docs')
    const original = await ctx.agentPresets.standingKeyFor('standard')
    const oldAgent = caller(original)
    const oldChild = caller(oldAgent)
    const oldAssembly = await ctx.systemPrompt.assemble({ scope: oldAgent })
    expect(renderPrompt(oldAssembly)).not.toContain('### MCP server:')
    const prompt = renderContextSnapshot(oldAssembly)
    expect(prompt).toContain('### MCP server: docs\n\nServe documentation resources. Literal braces {{stay literal}}.')
    expect(prompt).toContain('server argument: ["docs"]')
    for (const id of ['code', 'cordis']) {
      const agent = caller(await ctx.agentPresets.standingKeyFor(id))
      expect((await call(ctx, agent, 'docs', 'docs://guide')).isError).toBe(false)
    }
    const minimal = caller(await ctx.agentPresets.standingKeyFor('minimal'))
    expect(ctx.tools.schemas(minimal).map(tool => tool.name)).not.toContain('read_mcp_resource')
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble({ scope: minimal }))).not.toContain('MCP')
    expect((await call(ctx, minimal, 'docs', 'docs://guide')).isError).toBe(true)

    const target = { kind: 'agent-profile', agentProfile: 'standard' } as const
    const view = { scope: original }
    const snapshot = await ctx.capabilities.snapshot(target, view)
    const templateId = mcpResourceTemplateMemberId('docs', 'docs://search/{query}')
    const plan = await ctx.capabilities.plan(target, [{
      capabilityId: mcpServerCapabilityId('docs'), members: [templateId],
    }], snapshot.revision, view)
    expect(plan.blockers).toEqual([])
    await ctx.capabilities.apply(plan.id, snapshot.revision)
    const narrowed = await ctx.agentPresets.standingKeyFor('standard')
    expect(narrowed).not.toBe(original)
    const narrowAgent = caller(narrowed)
    const result = await call(ctx, narrowAgent, 'docs', 'docs://search/testing')
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.content)).toContain('Results for the templated query.')
    expect((await call(ctx, narrowAgent, 'docs', 'docs://guide')).isError).toBe(true)
    expect((await call(ctx, oldAgent, 'docs', 'docs://guide')).isError).toBe(false)
    expect(await ctx.agentPresets.standingKeyFor('standard')).toBe(narrowed)

    await settings.replace(Bridge.MCP_SETTINGS_NAMESPACE, { servers: [server('replacement')] })
    await waitForServer(ctx, 'docs')
    const next = await ctx.agentPresets.standingKeyFor('standard')
    expect(next).not.toBe(narrowed)
    const nextAgent = caller(next)
    expect((await call(ctx, nextAgent, 'replacement', 'docs://guide')).isError).toBe(false)
    expect((await call(ctx, nextAgent, 'docs', 'docs://guide')).isError).toBe(true)
    // The connection fleet is global: the settings row kept its stable id and
    // swapped the public serverName, so the pinned narrow generation keeps its
    // captured member selection (template-only) while its calls now ride the
    // replacement transport under the captured "docs" name.
    expect((await call(ctx, narrowAgent, 'docs', 'docs://search/testing')).isError).toBe(false)
    expect((await call(ctx, narrowAgent, 'docs', 'docs://guide')).isError).toBe(true)
    // Attributed instructions ride the live connection: the pinned generation
    // shows the replacement server's own instructions in its runtime context.
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble({ scope: narrowAgent }))).toContain('### MCP server: replacement')
    expect((await call(ctx, oldChild, 'docs', 'docs://guide')).isError).toBe(false)

    const nextView = { scope: next }
    const nextSnapshot = await ctx.capabilities.snapshot(target, nextView)
    const unload = await ctx.capabilities.plan(target, [{ capabilityId: mcpServerCapabilityId('replacement'), selection: 'unload' }], nextSnapshot.revision, nextView)
    expect(unload.blockers).toEqual([])
    await ctx.capabilities.apply(unload.id, nextSnapshot.revision)
    const excluded = caller(await ctx.agentPresets.standingKeyFor('standard'))
    expect(ctx.tools.schemas(excluded).map(tool => tool.name)).not.toContain('read_mcp_resource')
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble({ scope: excluded }))).not.toContain('replacement')
    expect((await call(ctx, excluded, 'replacement', 'docs://guide')).isError).toBe(true)
    expect((await call(ctx, nextAgent, 'replacement', 'docs://guide')).isError).toBe(false)

    await settings.replace(Bridge.MCP_SETTINGS_NAMESPACE, { servers: [] })
    const empty = caller(await ctx.agentPresets.standingKeyFor('standard'))
    expect(ctx.tools.schemas(empty).map(tool => tool.name)).not.toContain('read_mcp_resource')
    expect((await call(ctx, nextAgent, 'replacement', 'docs://guide')).isError).toBe(true)
  }, 30_000)

  it('serves every Standard-family generation from one shared owner per server', async () => {
    const ctx = await boot()
    const settings = ctx.get('settings') as MemorySettings
    await settings.replace(Bridge.MCP_SETTINGS_NAMESPACE, { servers: [server('docs')] })
    await waitForServer(ctx, 'docs')
    const standard = caller(await ctx.agentPresets.standingKeyFor('standard'))
    const code = caller(await ctx.agentPresets.standingKeyFor('code'))
    expect((await call(ctx, standard, 'docs', 'docs://guide')).isError).toBe(false)
    expect((await call(ctx, code, 'docs', 'docs://guide')).isError).toBe(false)
    // One process-global handle serves both compositions, and the host root
    // registry stays clean: exposure is per composition, connection is not.
    const registry = ctx.get('mcpConnections')
    expect(registry?.get('docs')).toBeDefined()
    expect(registry?.get('docs')).toBe(registry?.get('docs'))
    expect(ctx.tools.get('mcp__docs__add')).toBeUndefined()

    // The management Remote reads the live fleet and restarts it in place.
    const management = ctx.get('mcpManagement') as McpManagementService
    const row = management.status().find(candidate => candidate.id === 'docs')
    expect(row).toMatchObject({ id: 'docs', serverName: 'docs', state: 'connected' })
    expect(row?.tools.map(tool => tool.name)).toContain('ping')
    expect(row!.connectedAtMs).toBeDefined()
    await management.restart('docs')
    await vi.waitFor(() => {
      const restarted = management.status().find(next => next.id === 'docs')
      if (restarted?.state !== 'connected') throw new Error('restart not connected yet')
    }, { timeout: 10_000 })
    expect((await call(ctx, standard, 'docs', 'docs://guide')).isError).toBe(false)
  }, 30_000)

  it('attributes instructions from every configured server inside one profile generation', async () => {
    const ctx = await boot()
    const settings = ctx.get('settings') as MemorySettings
    await settings.replace(Bridge.MCP_SETTINGS_NAMESPACE, {
      servers: [server('docs'), { ...server('notes'), id: 'notes' }],
    })
    await waitForServer(ctx, 'docs')
    await waitForServer(ctx, 'notes')
    const standard = caller(await ctx.agentPresets.standingKeyFor('standard'))
    const prompt = renderContextSnapshot(await ctx.systemPrompt.assemble({ scope: standard }))
    expect(prompt).toContain('### MCP server: docs')
    expect(prompt).toContain('### MCP server: notes')
    expect((await call(ctx, standard, 'docs', 'docs://guide')).isError).toBe(false)
    expect((await call(ctx, standard, 'notes', 'docs://guide')).isError).toBe(false)
  }, 30_000)

  it('rejects continuously changing settings and recovers once discovery stabilizes', async () => {
    const ctx = await boot()
    const settings = ctx.get('settings') as MemorySettings
    let discoveries = 0
    const release = ctx.capabilities.registerAdapter(() => ({
      id: 'test:settings-churn',
      async snapshot() {
        discoveries += 1
        await settings.replace(Bridge.MCP_SETTINGS_NAMESPACE, {
          servers: [{ ...server(`revision-${discoveries}`), enabled: false }],
        })
        return { complete: true, entries: [] }
      },
    }))
    await expect(ctx.agentPresets.standingKeyFor('standard'))
      .rejects.toThrow('configuration changed repeatedly during composition; retry assembly')
    expect(discoveries).toBe(3)
    release()
    const key = await ctx.agentPresets.standingKeyFor('standard')
    expect(await ctx.agentPresets.standingKeyFor('standard')).toBe(key)
    expect(ctx.tools.schemas(caller(key)).map(tool => tool.name)).not.toContain('read_mcp_resource')
  })

  it('retries a settings replacement during asynchronous catalog discovery', async () => {
    const ctx = await boot()
    const settings = ctx.get('settings') as MemorySettings
    await settings.replace(Bridge.MCP_SETTINGS_NAMESPACE, { servers: [server('before')] })
    let changed = false
    ctx.capabilities.registerAdapter(() => ({
      id: 'test:settings-race',
      async snapshot() {
        if (!changed) {
          changed = true
          await settings.replace(Bridge.MCP_SETTINGS_NAMESPACE, { servers: [server('after')] })
        }
        return { complete: true, entries: [] }
      },
    }))
    const key = await ctx.agentPresets.standingKeyFor('standard')
    const agent = caller(key)
    await waitForServer(ctx, 'docs')
    expect((await call(ctx, agent, 'after', 'docs://guide')).isError).toBe(false)
    expect((await call(ctx, agent, 'before', 'docs://guide')).isError).toBe(true)
    expect(await ctx.agentPresets.standingKeyFor('standard')).toBe(key)
  }, 15_000)
})
