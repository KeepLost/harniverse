import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dump, load } from 'js-yaml'
import { describe, expect, it } from 'vitest'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

/**
 * Keyless REAL-composition coverage for ACP mode: a test-only cordis.yml boots
 * the headless app through the Loader with the preset roster holding the
 * SHIPPED ACP preset, and scripted external agents answer in real child
 * processes. The turn must run on the external agent, never the model loop.
 * The person's image must reach the agent and the agent's must enter the
 * session log as an attachment. A session must be asked which agent it runs,
 * and run the one picked.
 */

/** A valid 1x1 PNG, as the protocol's image block carries it. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const fixtures = fileURLToPath(new URL('./fixtures/composition/', import.meta.url))
const fakeAgent = fileURLToPath(new URL('./fake-agent.ts', import.meta.url))
const shipped = fileURLToPath(new URL('../../../../apps/cli/config/agent-presets/acp/', import.meta.url))
const repoTsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))

/** One launch written for the scripted agent: its scenario file and its wire log. */
interface Launch {
  command: string
  args: string[]
  env: Record<string, string>
}

/** What the driving script reports: the session's durable events, and what the preset offered. */
interface Report {
  types: string[]
  messages: ContentBlock[][]
  /** The content block types of every tool result. */
  results: string[][]
  entered: string[]
  choices: { id: string; default?: string; values: { id: string; label: string; available: boolean }[] }[]
  /** The agent every record in the log names, in order. */
  chosen: string[]
  replies: string[]
  /** Why the preset refused the pick, when it did. */
  refusal?: string
}

/** The shipped composition, as the roster reads it: one row whose config names the agents. */
interface Composition {
  id: string
  name: string
  config: { agents: Record<string, Record<string, unknown>>; default?: string }
}

/**
 * Point one agent at the scripted one. The entry keeps what it names — a
 * known agent's id — and takes the launch the script answers on.
 */
function scripted(cwd: string, name: string, reply: string): Launch {
  writeFileSync(join(cwd, `${name}.json`), JSON.stringify({ turns: [{ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } }] }] }))
  return {
    command: process.execPath,
    args: [fakeAgent],
    env: { ACP_FAKE_SCENARIO: join(cwd, `${name}.json`), ACP_FAKE_LOG: join(cwd, `${name}.log`) },
  }
}

/** The JSON-RPC methods one scripted agent was asked, in order. */
const asked = (cwd: string, name: string): string[] => {
  const file = join(cwd, `${name}.log`)
  return existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').map(line => (JSON.parse(line) as { method: string }).method)
    : []
}

describe('ACP mode through a real cordis.yml and the shipped preset', () => {
  it('drives the turn on the external agent the preset names', async () => {
    const { stderr } = await runLoaderSmoke({
      label: 'agent-acp composition smoke',
      tempDirPrefix: 'agent-acp-e2e-',
      binScript: join(fixtures, 'driver.ts'),
      libBinScript: join(fixtures, 'driver.ts'),
      configPath: join(fixtures, 'cordis.yml'),
      tsconfigPath: repoTsconfig,
      env: { DSH_TEST_REPORT: 'report.json' },
      prepare: (cwd) => {
        // The shipped preset with its four agents replaced by one: the single-agent form.
        cpSync(shipped, join(cwd, 'presets', 'acp'), { recursive: true })
        const composition = join(cwd, 'presets', 'acp', 'agent.cordis.yml')
        const rows = load(readFileSync(composition, 'utf8')) as Composition[]
        writeFileSync(composition, dump([{
          id: rows[0]?.id,
          name: rows[0]?.name,
          config: { ...scripted(cwd, 'only', 'the external agent answers'), permission: 'ask' },
        }]))
        writeFileSync(join(cwd, 'only.json'), JSON.stringify({
          imagePrompts: true,
          turns: [{
            updates: [
              // A read tool whose result carries the image it read.
              {
                sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'completed',
                content: [{ type: 'content', content: { type: 'image', data: PNG, mimeType: 'image/png' } }],
              },
              { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the external agent answers' } },
            ],
          }],
        }))
      },
      inspect: (cwd) => {
        const report = JSON.parse(readFileSync(join(cwd, 'report.json'), 'utf8')) as Report
        // The composition's own title record is written whenever its title service settles.
        expect(report.types.filter(type => type !== 'session/title')).toEqual([
          'turn/start', 'step/start', 'user/message', 'user/message', 'acp/agent', 'acp/session',
          'assistant/chunk', 'assistant/chunk', 'assistant/chunk', 'assistant/message', 'tool/call', 'tool/result',
          'step/end', 'step/start', 'assistant/chunk', 'assistant/chunk', 'assistant/message', 'step/end', 'turn/end',
        ])
        // A preset that drives one agent asks nothing before the session starts.
        expect(report.choices).toEqual([])
        expect(report.chosen).toEqual(['default'])
        // Harness plugins still inject their context into the log; only the person's text reaches the external agent.
        expect(report.entered).toEqual(['plugin', 'user'])
        expect(report.messages).toEqual([[{ type: 'tool-call', id: 't1', name: 'read', arguments: 'Read' }], [{ type: 'text', text: 'the external agent answers' }]])
        // The image the agent's tool read is a stored attachment of the session log, where the result's text would be.
        expect(report.results).toEqual([['image']])
        const requests = readFileSync(join(cwd, 'only.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method: string; params?: unknown })
        expect(requests.map(entry => entry.method)).toEqual(['initialize', 'session/new', 'session/prompt'])
        expect(requests[2]?.params).toMatchObject({
          sessionId: 'external-1',
          prompt: [{ type: 'text', text: 'hello from the harness' }, { type: 'image', data: PNG, mimeType: 'image/png' }],
        })
      },
    })
    expect(stderr).not.toContain('UNHANDLED')
    expect(stderr).not.toContain('the model loop ran')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('asks which agent the session runs, and runs the one picked', async () => {
    const { stderr } = await runLoaderSmoke({
      label: 'agent-acp shipped preset smoke',
      tempDirPrefix: 'agent-acp-e2e-agents-',
      binScript: join(fixtures, 'driver.ts'),
      libBinScript: join(fixtures, 'driver.ts'),
      configPath: join(fixtures, 'cordis.yml'),
      tsconfigPath: repoTsconfig,
      env: { DSH_TEST_REPORT: 'report.json', DSH_TEST_PICK: 'codex' },
      prepare: (cwd) => {
        // The shipped preset as it ships, with every agent's launch pointed at the scripted one.
        cpSync(shipped, join(cwd, 'presets', 'acp'), { recursive: true })
        const composition = join(cwd, 'presets', 'acp', 'agent.cordis.yml')
        const rows = load(readFileSync(composition, 'utf8')) as Composition[]
        const row = rows[0]
        if (row === undefined) throw new Error('the shipped ACP preset holds no row')
        for (const name of Object.keys(row.config.agents)) row.config.agents[name] = { ...row.config.agents[name], ...scripted(cwd, name, `from ${name}`) }
        writeFileSync(composition, dump(rows))
      },
      inspect: (cwd) => {
        const report = JSON.parse(readFileSync(join(cwd, 'report.json'), 'utf8')) as Report
        // What a person is offered: the shipped names, each one startable on this host.
        expect(report.choices).toEqual([{
          id: 'agent',
          default: 'claude',
          values: [
            { id: 'claude', label: 'Claude Code', available: true },
            { id: 'codex', label: 'Codex', available: true },
            { id: 'gemini', label: 'Gemini CLI', available: true },
            { id: 'antigravity', label: 'Google Antigravity', available: true },
          ],
        }])
        // The pick is recorded before anything runs, and only the picked agent starts.
        expect(report.chosen).toEqual(['codex'])
        expect(report.replies).toEqual(['from codex'])
        // The record leads the log: nothing ran before the pick was written.
        const types = report.types.filter(type => type !== 'session/title')
        expect(types.slice(0, 6)).toEqual(['acp/agent', 'turn/start', 'step/start', 'user/message', 'user/message', 'acp/session'])
        expect(asked(cwd, 'codex')).toEqual(['initialize', 'session/new', 'session/prompt'])
        for (const idle of ['claude', 'gemini', 'antigravity']) expect(asked(cwd, idle)).toEqual([])
      },
    })
    expect(stderr).not.toContain('UNHANDLED')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('refuses to start a session on an agent this host cannot launch, saying why', async () => {
    const { stderr } = await runLoaderSmoke({
      label: 'agent-acp refused pick smoke',
      tempDirPrefix: 'agent-acp-e2e-refused-',
      binScript: join(fixtures, 'driver.ts'),
      libBinScript: join(fixtures, 'driver.ts'),
      configPath: join(fixtures, 'cordis.yml'),
      tsconfigPath: repoTsconfig,
      env: { DSH_TEST_REPORT: 'report.json', DSH_TEST_PICK: 'gone' },
      prepare: (cwd) => {
        cpSync(shipped, join(cwd, 'presets', 'acp'), { recursive: true })
        const composition = join(cwd, 'presets', 'acp', 'agent.cordis.yml')
        const rows = load(readFileSync(composition, 'utf8')) as Composition[]
        const row = rows[0]
        if (row === undefined) throw new Error('the shipped ACP preset holds no row')
        row.config.agents = { claude: { ...row.config.agents.claude, ...scripted(cwd, 'claude', 'from claude') }, gone: { command: 'no-such-agent-launcher-anywhere', args: [] } }
        writeFileSync(composition, dump(rows))
      },
      inspect: (cwd) => {
        const report = JSON.parse(readFileSync(join(cwd, 'report.json'), 'utf8')) as Report
        expect(report.choices).toEqual([{
          id: 'agent',
          default: 'claude',
          values: [{ id: 'claude', label: 'Claude Code', available: true }, { id: 'gone', label: 'gone', available: false }],
        }])
        // The agent that could have run never did: the session was not created.
        expect(asked(cwd, 'claude')).toEqual([])
        const refusal = 'agent-presets: preset "acp", choice "agent": "gone" cannot start a session on this host'
        expect(report.refusal).toMatch(new RegExp(`^${refusal}: cannot find "no-such-agent-launcher-anywhere"`))
        expect(report.types).toBeUndefined()
      },
    })
    expect(stderr).not.toContain('UNHANDLED')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
