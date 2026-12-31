/**
 * The one-shot app's ordinary command-line provider over a real Loader tree:
 * the task and per-run controls become injected runner config, a subcommand
 * publishes its list operation, while help and usage errors leave the
 * consumer pending.
 */

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { internals, provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { afterEach, describe, expect, it } from 'vitest'
import { apply, HEADLESS_STARTUP_SERVICE, type HeadlessStartupValues } from '../src/startup.ts'

/** What one boot of the fixture tree observed. */
interface Observed {
  exits: number[]
  out: string
  runnerConfig?: unknown
}

const disposers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  internals.stdout = process.stdout
  internals.stderr = process.stderr
})

/**
 * Mount the real provider over a runner stand-in.
 * @param args - the invocation's inner arguments.
 * @returns the resolved service value and observed runner/process effects.
 */
async function bootStartup(args: string[]): Promise<{ task: HeadlessStartupValues | undefined; observed: Observed }> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-headless-startup-'))
  const observed: Observed = { exits: [], out: '' }
  writeFileSync(join(dir, 'row.mjs'), 'export function apply(_ctx, config) { globalThis.__headlessStartupObserved.runnerConfig = config }\n')
  // Loader imports through Node's resolver, so this fixture delegates to the
  // source-plane plugin already imported by the test.
  writeFileSync(join(dir, 'startup.mjs'), `
export const name = 'headless-startup'
export const inject = ['cmdlineArgs']
export const apply = ctx => globalThis.__headlessStartupApply(ctx)
`)
  const rowUrl = pathToFileURL(join(dir, 'row.mjs')).href
  writeFileSync(join(dir, 'cordis.yml'), [
    '- id: headless-runner',
    `  name: ${rowUrl}`,
    `  inject: [${HEADLESS_STARTUP_SERVICE}]`,
    '  config:',
    '    operation: !!js ctx.headlessStartup.operation',
    '    task: !!js ctx.headlessStartup.task',
    '    sessionId: !!js ctx.headlessStartup.sessionId',
    '    json: !!js ctx.headlessStartup.json',
    '    progress: !!js ctx.headlessStartup.progress',
    '    model: !!js ctx.headlessStartup.model',
    '    permission: !!js ctx.headlessStartup.permission',
    '    timeoutMs: !!js ctx.headlessStartup.timeoutMs',
    '    toolPlan: !!js ctx.headlessStartup.toolPlan',
    '- id: headless-startup',
    `  name: ${pathToFileURL(join(dir, 'startup.mjs')).href}`,
    '',
  ].join('\n'))
  const observing = { write: (chunk: string) => { observed.out += chunk; return true } }
  internals.stdout = observing
  internals.stderr = observing
  const globals = globalThis as unknown as {
    __headlessStartupApply: typeof apply
    __headlessStartupObserved: Observed
  }
  globals.__headlessStartupApply = apply
  globals.__headlessStartupObserved = observed

  const ctx = new Context()
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  provideCmdline(ctx, { args, exit: code => void observed.exits.push(code) })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(join(dir, 'cordis.yml')).href } })
  await ctx.loader.await()
  disposers.push(async () => { await ctx.fiber.dispose() })
  return {
    task: ctx.get(HEADLESS_STARTUP_SERVICE) as HeadlessStartupValues | undefined,
    observed,
  }
}

describe('headless command-line provider', () => {
  it('joins the task positional into the runner config', async () => {
    const { task, observed } = await bootStartup(['run', 'the', 'tests'])
    expect(task).toEqual({ operation: 'run', task: 'run the tests' })
    expect(observed.runnerConfig).toEqual({ operation: 'run', task: 'run the tests' })
    expect(observed.exits).toEqual([])
  })

  it('accepts a pipe marker and an exact session id', async () => {
    const { task } = await bootStartup(['--session-id', 'session-a', '--json', '-'])
    expect(task).toEqual({ operation: 'run', task: '-', json: true, sessionId: 'session-a' })
  })

  it('threads the per-run controls into the runner config without judging the model', async () => {
    const { task, observed } = await bootStartup([
      '--model', 'nonsense///', '--permission', 'read-only', '--timeout', '90s', 'do', 'it',
    ])
    expect(task).toEqual({ operation: 'run', task: 'do it', model: 'nonsense///', permission: 'read-only', timeoutMs: 90_000 })
    expect(observed.runnerConfig).toMatchObject({ model: 'nonsense///', permission: 'read-only', timeoutMs: 90_000 })
    expect(observed.exits).toEqual([])
  })

  it('threads --tool-plan into the runner config, choosing among the shipped plan ids', async () => {
    const { task, observed } = await bootStartup(['--tool-plan', 'chat', 'do', 'it'])
    expect(task).toEqual({ operation: 'run', task: 'do it', toolPlan: 'chat' })
    expect(observed.runnerConfig).toEqual({ operation: 'run', task: 'do it', toolPlan: 'chat' })
    expect(observed.exits).toEqual([])
  })

  it('names the shipped plans when --tool-plan is not one of them', async () => {
    const { task, observed } = await bootStartup(['--tool-plan', 'everything', 'do', 'it'])
    expect(observed.out).toContain('error: option \'--tool-plan <plan>\' argument \'everything\' is invalid. Allowed choices are development, investigation, cordis, native, chat.')
    expect(task).toBeUndefined()
    expect(observed.exits).toEqual([1])
  })

  it('lists --tool-plan in its help', async () => {
    const { observed } = await bootStartup(['--help'])
    expect(observed.out).toContain('--tool-plan <plan>')
    expect(observed.out).toContain('start the new session on a shipped tool plan')
  })

  it.each([
    { text: '500ms', timeoutMs: 500 },
    { text: '5', timeoutMs: 5_000 },
    { text: '2m', timeoutMs: 120_000 },
    { text: '1h', timeoutMs: 3_600_000 },
    { text: '2147483647ms', timeoutMs: 2_147_483_647 },
  ])('reads --timeout $text as $timeoutMs ms', async ({ text, timeoutMs }) => {
    expect((await bootStartup(['--timeout', text, 'task'])).task).toEqual({ operation: 'run', task: 'task', timeoutMs })
  })

  it.each(['0', '-1', '1.5', 'abc', '5x', '2147483648ms', '600h'])('rejects the duration %s before publishing', async (text) => {
    const { task, observed } = await bootStartup(['--timeout', text, 'task'])
    expect(observed.out).toContain('error: --timeout takes a positive whole number of ms, s, m or h')
    expect(task).toBeUndefined()
    expect(observed.runnerConfig).toBeUndefined()
    expect(observed.exits).toEqual([1])
  })

  it('rejects a permission outside the three shipped modes before publishing', async () => {
    const { task, observed } = await bootStartup(['--permission', 'operator', 'task'])
    expect(observed.out).toContain("error: option '--permission <mode>' argument 'operator' is invalid")
    expect(task).toBeUndefined()
    expect(observed.exits).toEqual([1])
  })

  it.each(['sessions', 'models'])('publishes the %s list operation without a task', async (operation) => {
    const { task, observed } = await bootStartup([operation])
    expect(task).toEqual({ operation })
    expect(observed.runnerConfig).toEqual({ operation })
    expect(observed.exits).toEqual([])
  })

  it.each([['--json', 'sessions'], ['models', '--model', 'p/m'], ['--permission', 'read-only', 'models']])(
    'rejects run options handed to a list operation ($args)', async (...args) => {
      const { task, observed } = await bootStartup(args)
      expect(observed.out).toContain('takes no options')
      expect(task).toBeUndefined()
      expect(observed.runnerConfig).toBeUndefined()
      expect(observed.exits).toEqual([1])
    },
  )

  it('defaults to stdin when no positional task was supplied', async () => {
    expect((await bootStartup([])).task).toEqual({ operation: 'run', task: '-' })
    expect((await bootStartup(['--session-id', ' '])).observed.exits).toEqual([1])
  })

  it.each([{ args: ['   '] }, { args: ['-', 'ambiguous'] }, { args: ['--json', '--progress', 'ambiguous'] }])('rejects invalid task syntax ($args)', async ({ args }) => {
    const { task, observed } = await bootStartup(args)
    expect(observed.out).toContain('error:')
    expect(task).toBeUndefined()
    expect(observed.runnerConfig).toBeUndefined()
    expect(observed.exits).toEqual([1])
  })

  it('prints its own help and leaves the runner pending', async () => {
    const { task, observed } = await bootStartup(['--help'])
    expect(observed.out).toContain('dsh --profile headless')
    for (const text of ['--model <id>', '--permission <mode>', '--timeout <duration>', 'sessions', 'models']) {
      expect(observed.out).toContain(text)
    }
    expect(task).toBeUndefined()
    expect(observed.runnerConfig).toBeUndefined()
    expect(observed.exits).toEqual([0])
  })
})
