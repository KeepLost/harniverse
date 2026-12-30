/**
 * Failure-path tests for the lazy packaged-ripgrep resolution. The success
 * path (the real `@vscode/ripgrep` module) is exercised throughout
 * tools.spec.ts; here the module is mocked to throw at evaluation, proving a
 * missing or corrupt platform package (`--omit=optional`, partial install)
 * surfaces as a per-call `SEARCH_FAILED` — not a composition-load failure.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'
import { resolveRgPath } from '@deepseek-ai/dsh-tool-fs-search'

/** A subprocess service that must never be reached: resolution fails first. */
class UnreachedSubprocess extends SubprocessRuntime {
  override async resolveExecutable(command: string): Promise<string> { return command }
  override spawnTerminal(): Promise<never> {
    throw new Error('search tools spawn pipes, never terminals')
  }
  override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
    throw new Error('spawn must not be reached when the binary cannot be resolved')
  }
}

// Any access to the mocked module's surface throws — the shape a missing
// platform package produces at module evaluation.
vi.mock('@vscode/ripgrep', () => new Proxy({}, {
  get() {
    throw new Error('platform package @vscode/ripgrep-win32-x64 is not installed')
  },
}))

describe('lazy packaged-ripgrep resolution', () => {
  it('fails the first search call with SEARCH_FAILED instead of failing module load', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(UnreachedSubprocess)
    await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: true })
    // The resolution rejects before any spawn.
    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('missing-platform-package'),
      name: 'glob',
      arguments: { pattern: '*' },
    })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_FAILED' } })
  })

  it('keeps failing every subsequent call (the resolution is memoized)', async () => {
    await expect(resolveRgPath()).rejects.toThrow(/platform package/)
    await expect(resolveRgPath()).rejects.toThrow(/platform package/)
  })
})
