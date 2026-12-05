/** `readOnly` keeps the reading tools and registers none of the mutating ones. */
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished } from 'vitest'
import * as ToolFs from '../src/index.ts'
import { provideWorkingDirectoryFixture } from './patch/fixtures.ts'
import { setup } from './patch/harness.ts'

it('registers only the reading tools under readOnly', async () => {
  const t = await setup({ readOnly: true, applyPatch: false })
  expect(t.ctx.tools.get('read')?.name).toBe('read')
  for (const name of ['write', 'edit', 'apply_patch']) expect(t.ctx.tools.get(name)).toBeUndefined()
})

it('keeps every mutating tool registered by default', async () => {
  const t = await setup({ applyPatch: false })
  expect(t.ctx.tools.get('read')?.name).toBe('read')
  for (const name of ['write', 'edit']) expect(t.ctx.tools.get(name)?.name).toBe(name)
})

async function composing(providerRoot: string, workspace: string): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  provideWorkingDirectoryFixture(ctx, workspace)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(LocalFileSystem, { cwd: providerRoot })
  return ctx
}

it('rejects applyPatch under readOnly at load', async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'dsh-tool-fs-read-only-')))
  onTestFinished(() => rm(workspace, { recursive: true, force: true }))
  const providerRoot = join(workspace, 'provider')
  await mkdir(providerRoot)
  await expect((await composing(providerRoot, workspace)).plugin(ToolFs, { readOnly: true, applyPatch: true })).rejects.toThrow(
    'tool-fs: `applyPatch` registers a mutating tool and cannot combine with `readOnly`',
  )
})

it('needs no sandbox policy under readOnly, because no mutating tool asks for one', async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'dsh-tool-fs-read-only-')))
  onTestFinished(() => rm(workspace, { recursive: true, force: true }))
  const providerRoot = join(workspace, 'provider')
  await mkdir(providerRoot)
  class ConfiningFileSystem extends LocalFileSystem {
    override get sandboxMode(): SandboxMode {
      return 'workspace-write'
    }
  }
  const compose = async (): Promise<Context> => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    provideWorkingDirectoryFixture(ctx, workspace)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(ConfiningFileSystem, { cwd: providerRoot })
    return ctx
  }
  await expect((await compose()).plugin(ToolFs, { readOnly: true })).resolves.toBeDefined()
  await expect((await compose()).plugin(ToolFs)).rejects.toThrow('tool-fs: the mounted filesystem confines but ctx.sandboxPolicy is missing')
})
