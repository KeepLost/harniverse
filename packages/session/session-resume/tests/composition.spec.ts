/**
 * The shipped composition through a real Loader over two Host runs: real storage, Session persistence and
 * projections, the production agent loop, and a scripted model. The first run leaves a Turn open when its tree
 * stops; the second run's startup scan resumes the session and its request carries the continuation text.
 */
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LlmRuntime, { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as SessionResume from '../src/index.ts'
import * as SessionResumeInvariant from '../src/invariant.ts'
import { CONTINUATION_TEXT, sessionResumeDomain } from '../src/domain.ts'

const SESSION = SessionId('interrupted-session')
const FIRST_PROMPT = 'Write the release notes'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** One Host run over the shared roots, composed exactly as the shipped rows name them. */
async function boot(adapter: MockAdapter): Promise<Context> {
  const modules = new Map<string, unknown>(([
    ['session', SessionStore], ['session-projection', SessionProjectionRegistry], ['storage', Storage],
    ['storage-json', StorageJson], ['storage-domain', StorageDomain], ['session-persistence-jsonl', JsonlPersistence],
    ['llm', LlmRuntime], ['system-prompt', SystemPrompt], ['tools', ToolRuntime], ['agent', AgentRegistry],
    ['agent-loop', AgentLoop], ['commands', CommandRuntime], ['session-resume', SessionResume],
    ['session-resume/invariant', SessionResumeInvariant],
  ] as const).map(([name, plugin]) => [`@deepseek-ai/dsh-${name}`, plugin]))
  const configs: Record<string, object> = {
    'storage-json': { root: join(root!, 'storage') },
    'storage-domain': { backend: 'json' },
    'session-persistence-jsonl': { root: join(root!, 'sessions'), compression: 'none' },
    'agent-loop': { agents: [] },
  }
  const configPath = join(root!, 'cordis.yml')
  await writeFile(configPath, [...modules.keys()].map(name =>
    `- name: '${name}'\n${configs[name.replace('@deepseek-ai/dsh-', '')] === undefined ? '' : `  config: ${JSON.stringify(configs[name.replace('@deepseek-ai/dsh-', '')])}\n`}`).join(''))
  context = new Context()
  context.baseUrl = pathToFileURL(root!).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await context.loader.await()
  expect([...context.loader.entries()].filter(entry => entry.fiber === undefined && !entry.disabled)
    .map(entry => entry.options.name)).toEqual([])
  expect('default' in SessionResume).toBe(false)
  // The composition composes no Agent Profile roster: an un-profiled session runs on the deployment persona.
  context.effect(() => context!.llm.registerAdapter(['mock'], adapter))
  return context
}

const text = (content: readonly ContentBlock[]): string => content.map(block => block.type === 'text' ? block.text : block.type).join('')

function idle(ctx: Context, agent: Agent): Promise<void> {
  if (agent.status === 'idle') return Promise.resolve()
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

/** Remove the stored `turn/end` and everything after it, as a crash before the Host wrote it leaves the log. */
async function crashLog(): Promise<void> {
  const dir = join(root!, 'sessions')
  const files = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map(entry => join(entry.parentPath, entry.name))
  for (const file of files) {
    const lines = (await readFile(file, 'utf8')).split('\n')
    if (!lines.some(line => line.includes(SESSION))) continue
    const end = lines.findIndex(line => line.includes('"type":"turn/end"'))
    if (end > 0) await writeFile(file, `${lines.slice(0, end).join('\n')}\n`)
  }
}

describe('session resume through the Loader', () => {
  it('continues the interrupted session after a restart with the logged continuation request', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-session-resume-loader-'))
    const first = await boot(new MockAdapter(['hang']))
    const handle = await first.agents.create({
      sessionId: SESSION,
      meta: { cwd: root },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    handle.agent.session.append('resume/mode', { mode: 'on' })
    const running = new Promise<void>((resolve) => {
      const dispose = first.on('agent/status', ({ status }) => {
        if (status === 'running') {
          dispose()
          resolve()
        }
      })
    })
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: FIRST_PROMPT }], source: { kind: 'user' } }))
    await running
    // Stopping drops queued marker writes, so wait until the Turn's marker is committed.
    const domain = first.storageDomain.get(sessionResumeDomain.name)
    if (domain === undefined) throw new Error('the first Host has no open session resume domain')
    await vi.waitFor(() => { expect(domain.table('running').get(SESSION)).toBeDefined() }, { timeout: 10_000 })
    await first.fiber.dispose()
    context = undefined
    await crashLog()

    const adapter = new MockAdapter([textResponse('Continuing the release notes.')])
    const second = await boot(adapter)
    const continued = (agent: Agent): boolean =>
      agent.session.events.some(event => event.type === 'user/message' && event.data.source.kind === 'session-resume')
    await vi.waitFor(() => {
      const agent = second.agents.get(SESSION)
      expect(agent !== undefined && continued(agent)).toBe(true)
    }, { timeout: 15_000 })
    const agent = second.agents.get(SESSION)!
    await idle(second, agent)

    expect(adapter.requests).toHaveLength(1)
    const users = adapter.requests[0]!.messages.filter(message => message.role === 'user')
    expect(users.map(message => [message.source?.kind, text(message.content)])).toEqual([
      ['user', FIRST_PROMPT],
      ['session-resume', CONTINUATION_TEXT],
    ])
    const ends = agent.session.events.filter(event => event.type === 'turn/end')
    expect(ends.map(event => event.data.reason.kind)).toEqual(['interrupted', 'completed'])
    expect(second.sessionProjections.snapshot(agent.session).values.resume).toEqual({ mode: 'on', pending: false })
  }, 60_000)
})
