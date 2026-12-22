/**
 * The bundle's substance is its patch file: the `dsh.bundle.patch` manifest
 * field must name a real, parseable patch list.
 */

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as yaml from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { evaluate } from '@deepseek-ai/cordis-plugin-loader'

describe('dsh-base bundle', () => {
  it('declares a parseable patch list through the dsh.bundle.patch manifest field', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(
      readFileSync(resolve(root, 'package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>
      dsh?: { bundle?: { patch?: string } }
    }
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    const parsed = yaml.load(
      readFileSync(resolve(root, manifest.dsh!.bundle!.patch!), 'utf8'),
      { schema: entryListSchema },
    )
    expect(Array.isArray(parsed)).toBe(true)
    // The base layer is one insert list over the empty profile root.
    const rows = (parsed as {
      insert?: { id?: string; name?: string; disabled?: unknown; config?: Record<string, unknown> }[]
    }[]).flatMap(
      patch => patch.insert ?? [],
    )
    expect(rows.length).toBeGreaterThan(50)
    expect(rows.some(row => row.id === 'agent-loop')).toBe(true)
    expect(rows.filter(row => row.id === 'session-telemetry-otel')).toHaveLength(0)
    expect(manifest.dependencies).not.toHaveProperty('@deepseek-ai/dsh-session-telemetry-otel')
    expect(rows.filter(row => row.id === 'subagent-codex')).toHaveLength(0)
    expect(rows.filter(row => row.id === 'subagent-claude-code')).toHaveLength(0)
    expect(manifest.dependencies).not.toHaveProperty('@deepseek-ai/dsh-subagent-codex')
    expect(manifest.dependencies).not.toHaveProperty('@deepseek-ai/dsh-subagent-claude-code')
    expect(rows.find(row => row.id === 'llm-pi-ai')).toMatchObject({
      name: '@deepseek-ai/dsh-llm-pi-ai',
    })
    expect(rows.find(row => row.id === 'llm-pi-ai')).not.toHaveProperty('disabled')
    expect(rows.find(row => row.id === 'llm-deepseek')).toMatchObject({
      name: '@deepseek-ai/dsh-llm-deepseek',
      disabled: true,
    })
    expect(rows.filter(row => row.id === 'web-deepseek-api')).toEqual([expect.objectContaining({
      name: '@deepseek-ai/dsh-web-deepseek-api',
    })])
    expect(rows.filter(row => row.id === 'web-search-exa')).toEqual([expect.objectContaining({
      name: '@deepseek-ai/dsh-web-search-exa',
    })])
    expect(rows.filter(row => row.id === 'web-search-perplexity')).toEqual([expect.objectContaining({
      name: '@deepseek-ai/dsh-web-search-perplexity',
    })])
    expect(rows.filter(row => row.id === 'web-search-cloudflare')).toEqual([expect.objectContaining({
      name: '@deepseek-ai/dsh-web-search-cloudflare',
    })])
    expect(manifest.dependencies).toMatchObject({
      '@deepseek-ai/dsh-web-deepseek-api': 'workspace:^',
      '@deepseek-ai/dsh-web-search-cloudflare': 'workspace:^',
      '@deepseek-ai/dsh-web-search-exa': 'workspace:^',
      '@deepseek-ai/dsh-web-search-perplexity': 'workspace:^',
    })
    const searchProviderExpression = (rows.find(row => row.id === 'web')?.config?.['searchProvider'] as {
      __jsExpr?: string
    } | undefined)?.__jsExpr
    if (searchProviderExpression === undefined) throw new Error('web.searchProvider must be a !!js expression')
    expect(evaluate({ process: { env: {} } }, searchProviderExpression)).toBe('deepseek-search-api')
    expect(evaluate({ process: { env: { DSH_WEB_SEARCH_PROVIDER: 'exa' } } }, searchProviderExpression)).toBe('exa')
    expect(evaluate({ process: { env: { DSH_WEB_SEARCH_PROVIDER: 'perplexity' } } }, searchProviderExpression)).toBe('perplexity')
    expect(rows.find(row => row.id === 'tool-web')?.config).toMatchObject({
      search: false,
      fetch: false,
    })
    expect(rows.find(row => row.id === 'spill-policy')).toMatchObject({ disabled: true })
    expect(rows.find(row => row.id === 'tool-result-pruner')).toMatchObject({ disabled: true })
    expect(rows.find(row => row.id === 'tool-result-artifacts')).toMatchObject({
      name: '@deepseek-ai/dsh-tool-result-artifacts',
      config: { maxResultTextChars: 50000, pageChars: 12000 },
    })
    // The derived index lives under the harness home: a restart reuses it
    // instead of re-reading every stored log.
    const indexPath = (rows.find(row => row.id === 'session-query-sqlite')?.config as {
      path?: { __jsExpr?: string }
    } | undefined)?.path?.__jsExpr
    if (indexPath === undefined) throw new Error('session-query-sqlite path must be a !!js expression')
    expect(evaluate({ dshHomePath: (...parts: string[]) => join('/home', ...parts) }, indexPath))
      .toBe(join('/home', 'session-query', 'index.db'))
    expect(rows.find(row => row.id === 'session-query-sqlite')?.config).toMatchObject({
      openAt: 'first-search',
    })
    expect(rows.find(row => row.id === 'session-delivery')).toMatchObject({
      name: '@deepseek-ai/dsh-session-delivery-local',
    })
    expect(rows.find(row => row.id === 'supervision')).toMatchObject({
      name: '@deepseek-ai/dsh-supervision',
    })
    expect(manifest.dependencies).toHaveProperty('@deepseek-ai/dsh-supervision', 'workspace:^')
    expect(rows.find(row => row.id === 'tool-session-query')).toMatchObject({
      name: '@deepseek-ai/dsh-tool-session-query',
    })
    expect(rows.find(row => row.id === 'tool-session-delivery')).toMatchObject({
      name: '@deepseek-ai/dsh-tool-session-delivery',
    })
    expect(rows.find(row => row.id === 'tool-subagent')).toMatchObject({
      name: '@deepseek-ai/dsh-tool-subagent',
    })
    for (const id of [
      'tool-subagent-control',
      'tool-subagent-fork',
      'tool-subagent-report',
    ]) {
      expect(rows.find(row => row.id === id)).toBeUndefined()
    }
    expect(rows.find(row => row.id === 'tools')?.config).toBeUndefined()
  })

  it('gates each shell stack on the boot-published shell backend with a symmetric flag pair', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const parsed = yaml.load(
      readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8'),
      { schema: entryListSchema },
    )
    if (!Array.isArray(parsed)) throw new TypeError('base patch must parse to a patch list')
    const rows = parsed.flatMap((patch): Record<string, unknown>[] =>
      typeof patch === 'object' && patch !== null
        ? (patch as { insert?: Record<string, unknown>[] }).insert ?? []
        : [],
    )
    // The shell stacks gate on `$DSH_SHELL_BACKEND`, published by app boot
    // from the `shell-registry:` user settings section. Each stack's executor
    // and tool rows carry the same flag, inverted between the bash and pwsh
    // twins, so exactly one shell stack mounts per host; an unset value (a
    // tree mounted without the boot bridge) falls back to the platform split.
    // Evaluate with scoped contexts (the `with` scope shadows the global
    // `process`) so every outcome pins on every host.
    const outcomes = [
      { env: undefined, platform: 'win32', bash: true, pwsh: false },
      { env: undefined, platform: 'linux', bash: false, pwsh: true },
      { env: 'bash', platform: 'win32', bash: false, pwsh: true },
      { env: 'pwsh', platform: 'linux', bash: true, pwsh: false },
    ] as const
    for (const [id, stack] of [
      ['bash-sandbox', 'bash'],
      ['tool-bash', 'bash'],
      ['pwsh-sandbox', 'pwsh'],
      ['tool-pwsh', 'pwsh'],
    ] as const) {
      const row = rows.find(candidate => candidate.id === id)
      if (row === undefined) throw new Error(`base patch must mount ${id}`)
      const expression = (row.disabled as { __jsExpr?: string } | undefined)?.__jsExpr
      if (expression === undefined) throw new Error(`${id} must gate on a !!js disabled expression`)
      for (const outcome of outcomes) {
        const scope = { process: { platform: outcome.platform, env: { DSH_SHELL_BACKEND: outcome.env } } }
        const label = `${id} on ${outcome.platform} with DSH_SHELL_BACKEND=${String(outcome.env)}`
        expect(Boolean(evaluate(scope, expression)), label).toBe(outcome[stack])
      }
    }
    // The settings namespace the boot bridge reads is registered in the same
    // layer, ahead of both stacks.
    const order = rows.map(row => row.id)
    const switchboardAt = order.indexOf('shell-registry-settings')
    expect(switchboardAt).toBeGreaterThanOrEqual(0)
    expect(switchboardAt).toBeLessThan(order.indexOf('bash-sandbox'))
    expect(switchboardAt).toBeLessThan(order.indexOf('pwsh-sandbox'))
    // The platform layer folded into these rows: no separate patch file ships.
    expect(existsSync(resolve(root, 'windows.cordis.patch.yml'))).toBe(false)
  })
})
