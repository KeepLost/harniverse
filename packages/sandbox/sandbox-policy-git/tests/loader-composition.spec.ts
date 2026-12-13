/**
 * REAL-composition proof: a test-only cordis.yml booted through the vendored Loader mounts the function plugin,
 * and a Session whose header directory is a linked worktree resolves a policy that carries the repository Git
 * directory.
 */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import * as SandboxPolicyGit from '@deepseek-ai/dsh-sandbox-policy-git'
import SessionStore from '@deepseek-ai/dsh-session'
import SystemPrompt, { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import { agentIn, cleanup, scratch, settled, trackReads, worktree } from './harness.ts'

const PLUGIN = '@deepseek-ai/dsh-sandbox-policy-git'

let root: string | undefined
let context: Context | undefined

afterEach(cleanup)
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})
afterEach(() => { vi.restoreAllMocks() })

/** Modules the composition names, keyed by the plugin specifier the Loader imports. */
const modules = new Map<string, unknown>([
  [PLUGIN, SandboxPolicyGit],
  ['@deepseek-ai/dsh-agent', AgentRegistry],
  ['@deepseek-ai/dsh-fs-local', LocalFileSystem],
  ['@deepseek-ai/dsh-sandbox-policy', SandboxPolicyService],
  ['@deepseek-ai/dsh-session', SessionStore],
  ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
])

/** Boot a test-only cordis.yml through the real Loader. */
async function boot(lines: readonly string[]): Promise<Context> {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-sandbox-policy-git-loader-')))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [...lines, ''].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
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

/** The plugin names the composition's yml lists. */
function listed(ctx: Context): string[] {
  return [...ctx.loader.entries()].filter(entry => entry.fiber !== undefined).map(entry => entry.options.name)
}

/** An Agent announced in the composed registry for a Session opened in `cwd`, after the plugin's read of `cwd`. */
async function openedIn(ctx: Context, cwd: string, name: string) {
  const { agent, register } = agentIn(ctx, cwd, name)
  register()
  await settled()
  return agent
}

describe('Loader composition', () => {
  it('mounts the plugin from a yml beside the policy, and the policy of a worktree Session names the Git directory', async () => {
    const { base, repo } = await scratch()
    const linked = await worktree(repo, base, 'linked')
    const ctx = await boot([
      "- name: '@deepseek-ai/dsh-fs-local'",
      '  config:',
      `    cwd: ${JSON.stringify(base)}`,
      "- name: '@deepseek-ai/dsh-sandbox-policy'",
      '  config:',
      '    mode: workspace-write',
      `    workspaceRoot: ${JSON.stringify(base)}`,
      "- name: '@deepseek-ai/dsh-session'",
      "- name: '@deepseek-ai/dsh-agent'",
      "- name: '@deepseek-ai/dsh-system-prompt'",
      `- name: ${JSON.stringify(PLUGIN)}`,
    ])
    trackReads(ctx.fs)

    expect(listed(ctx)).toContain(PLUGIN)
    const agent = await openedIn(ctx, linked, 'composed')
    const session = agent.session

    expect(ctx.sandboxPolicy.resolve({ session })).toEqual({
      mode: 'workspace-write', workspaceRoot: linked, additionalWritableRoots: [join(repo, '.git')], sessionId: session.id,
    })
    const context = renderContextSnapshot(await ctx.systemPrompt.assemble({ agent, scope: agent }))
    expect(context).toContain(`Additional writable directories: ${JSON.stringify([join(repo, '.git')])}.`)
  })

  it('keeps the function-plugin namespace free of a default export', () => {
    // A default export beside the named form makes the Loader discard the namespace (postmortem 0001).
    expect('default' in SandboxPolicyGit).toBe(false)
    expect(SandboxPolicyGit.name).toBe('sandbox-policy-git')
    expect(SandboxPolicyGit.inject).toEqual(['fs', 'sandboxPolicy'])
  })
})
