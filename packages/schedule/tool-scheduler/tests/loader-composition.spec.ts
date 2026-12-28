import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SchedulerService from '@deepseek-ai/dsh-scheduler'
import * as SchedulerInvariant from '@deepseek-ai/dsh-scheduler/invariant'
import * as ToolScheduler from '@deepseek-ai/dsh-tool-scheduler'
import * as ToolSchedulerInvariant from '@deepseek-ai/dsh-tool-scheduler/invariant'

interface RegisteredTool {
  name: string
  execute: (args: unknown, exec: unknown) => Promise<unknown>
  output: { render: (args: unknown, value: unknown) => { text: string }[] }
}

/** Live state shared by the stub services the Loader composition mounts. */
interface StubState {
  tools: Map<string, RegisteredTool>
  session: Session
  agent?: Agent
  followups: UserMessage[]
}

function stubPlugin(state: StubState) {
  return {
    name: 'tool-scheduler-composition-stubs',
    apply: (ctx: Context): void => {
      const signal = new AbortController().signal
      const agentOf = (): Agent => {
        if (state.agent === undefined) {
          state.agent = {
            id: state.session.id,
            session: state.session,
            options: {},
            status: 'idle',
            whenIdle: () => Promise.resolve(),
            followup: (message: UserMessage) => { state.followups.push(message) },
            runMaintenance: <T>(task: (agentSignal: AbortSignal) => Promise<T>): Promise<T> => task(signal),
          } as unknown as Agent
        }
        return state.agent
      }
      ctx.provide('agents', {
        get: (id: string) => (state.session !== undefined && id === state.session.id ? agentOf() : undefined),
        roots: () => (state.session === undefined ? [] : [agentOf()]),
        list: () => (state.session === undefined ? [] : [agentOf()]),
        isOwnedBy: () => false,
        create: async () => { throw new Error('not used in this composition') },
        resume: async () => { throw new Error('not used in this composition') },
        closeIfIdle: async () => 'busy' as const,
      })
      ctx.provide('tools', {
        register: (definition: RegisteredTool) => {
          state.tools.set(definition.name, definition)
          return () => state.tools.delete(definition.name)
        },
      })
      ctx.provide('systemPrompt', {
        context: () => () => undefined,
      })
    },
  }
}

let root: string | undefined
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Boot one Loader composition over the given storage root. */
async function boot(state: StubState): Promise<Context> {
  const context = new Context()
  contexts.push(context)
  const configPath = join(root!, 'cordis.yml')
  const { writeFile } = await import('node:fs/promises')
  await writeFile(configPath, [
    '- name: \'@deepseek-ai/dsh-session\'',
    '- name: \'@deepseek-ai/dsh-storage\'',
    '- name: \'@deepseek-ai/dsh-storage-json\'',
    '  config:',
    `    root: ${JSON.stringify(root!)}`,
    '- name: \'@deepseek-ai/dsh-storage-domain\'',
    '  config:',
    '    backend: json',
    '- name: \'@deepseek-ai/dsh-scheduler\'',
    '- name: \'@deepseek-ai/dsh-tool-scheduler\'',
    '- name: \'tool-scheduler-composition-stubs\'',
    '',
  ].join('\n'))
  context.baseUrl = pathToFileURL(root!).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-storage', Storage],
    ['@deepseek-ai/dsh-storage-json', StorageJson],
    ['@deepseek-ai/dsh-storage-domain', StorageDomain],
    ['@deepseek-ai/dsh-scheduler', SchedulerService],
    ['@deepseek-ai/dsh-scheduler/invariant', SchedulerInvariant],
    ['@deepseek-ai/dsh-tool-scheduler', ToolScheduler],
    ['@deepseek-ai/dsh-tool-scheduler/invariant', ToolSchedulerInvariant],
    ['tool-scheduler-composition-stubs', stubPlugin(state)],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  return context
}

describe('tool-scheduler real Loader composition', () => {
  it('registers the preset-scoped tools and creates through them end to end', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-tool-scheduler-loader-'))
    const state: StubState = { session: undefined as never, followups: [], tools: new Map() }
    const context = await boot(state)
    const session = context.sessions.create(SessionId('tool-scheduler-loader'))
    state.session = session

    expect([...state.tools.keys()]).toEqual(['schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete'])
    expect(context.scheduler).toBeDefined()

    const create = state.tools.get('schedule_create')!
    const args = { name: 'Checklist', prompt: 'run the nightly checklist', after_minutes: 1 / 60000 }
    const result = await create.execute(args, { agent: context.agents.get(session.id) }) as { scheduleId: string; nextDue: string }
    expect(create.output.render(args, result)[0]?.text.replace(result.scheduleId, '<id>').replace(result.nextDue, '<due>'))
      .toMatchInlineSnapshot('"Scheduled task <id> created; the first run is at <due> in the current session."')
    expect(context.scheduler.list()[0]).toMatchObject({ name: 'Checklist', createdBy: { kind: 'model', sessionId: session.id } })

    await vi.waitFor(() => {
      expect(state.followups).toHaveLength(1)
    }, { timeout: 5_000 })
    expect((state.followups[0]!.content[0] as { text: string }).text.endsWith('\n\nrun the nightly checklist')).toBe(true)
    expect(state.followups[0]!.source).toMatchObject({ kind: 'plugin', plugin: 'schedule' })
    expect(typeof (state.followups[0]!.source as unknown as { scheduleId: string }).scheduleId).toBe('string')
    const dispatch = session.events.find(event => event.type === 'schedule/dispatch')
    expect(dispatch).toBeDefined()
  })
})
