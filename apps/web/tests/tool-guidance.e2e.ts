// Web e2e scenario: tool guidance follows the session's tool plan. The
// sections tool plugins register name the tools they are about, and the
// registry keeps each one only where the model can act on it. A classic
// session reads all of it; a `future` session reads it up front only for
// tools it declares up front, carries the rest beside the declaration
// `inspect` shows, and a plan that enables nothing reads none.
//
// Zero model calls: no replay fixture mounts, so a stray stream fails loud.
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, type WebScaffold } from './scaffold.ts'

/** One assembled prompt, named from the scaffold's own registry so the test adds no package dependency. */
type PromptAssembly = Awaited<ReturnType<WebScaffold['ctx']['systemPrompt']['assemble']>>

const SHIPPED_PRESETS = fileURLToPath(new URL('../../cli/config/agent-presets', import.meta.url))

/** Guidance the development plan reaches only on demand: none may sit in the prompt. */
const ON_DEMAND = ['tool:web_search', 'tool:web_fetch', 'tool:session-query', 'tool:goal', 'tool:workflow', 'tool:peer',
  'tool:remote_host', 'tool:network_topology', 'tool:network_relation', 'tool:network_queue', 'tool:network_transfer']
/** Guidance the development plan declares up front. */
const RESIDENT = ['tool:read', 'tool:glob', 'tool:grep', 'tool:edit', 'tool:write', 'tool:apply_patch', 'tool:bash', 'tool:jobs']

describe('web e2e: tool guidance follows the tool plan', () => {
  let scaffold: WebScaffold

  beforeAll(async () => {
    scaffold = await launchWebScaffold({
      agentPresets: { roots: [{ path: SHIPPED_PRESETS, trust: 'system' }], default: 'standard' },
    })
  })
  afterAll(async () => { await scaffold.close() })

  /** Create one session through the wire face the browser uses and assemble its prompt. */
  async function promptFor(id: string, agentProfile: string, toolPlan?: string): Promise<PromptAssembly> {
    const response = await scaffold.ctx.apiProxy.sessions.create({
      rpcId: `tool-guidance-${id}` as never,
      payload: { sessionId: SessionId(`tool-guidance-${id}`), cwd: scaffold.workspaceCwd, agentProfile, ...(toolPlan ? { choices: { toolPlan } } : {}) },
    })
    if (!response.result.ok) throw new Error(`session.create failed: ${response.result.error.message}`)
    const agent = scaffold.ctx.agents.get(response.result.value.sessionId)
    if (agent === undefined) throw new Error('the created session has no agent')
    return await scaffold.ctx.systemPrompt.assemble({ scope: agent })
  }

  const toolSections = (assembly: PromptAssembly): string[] =>
    assembly.sections.filter(section => section.name.startsWith('tool:') && section.text.length > 0).map(section => section.name)

  it('reads every tool guidance in a classic session', async () => {
    const assembly = await promptFor('standard', 'standard')
    const sections = toolSections(assembly)
    for (const name of [...RESIDENT, ...ON_DEMAND]) expect(sections).toContain(name)
    expect(assembly.sections.find(section => section.name === 'tools:sdk')).toBeUndefined()
  })

  it('keeps only the declared-up-front guidance in a planned session and carries the rest for inspect', async () => {
    const assembly = await promptFor('development', 'future', 'development')
    const sections = toolSections(assembly)
    for (const name of RESIDENT) expect(sections).toContain(name)
    for (const name of ON_DEMAND) expect(sections).not.toContain(name)
    const agent = scaffold.ctx.agents.get(SessionId('tool-guidance-development'))!
    const onDemand = scaffold.ctx.tools.entries(agent).filter(entry => !entry.resident)
    expect(onDemand.map(entry => entry.definition.name)).toContain('web_search')
    expect(onDemand.find(entry => entry.definition.name === 'web_search')?.guidance).toContain('Use the web_search tool')
  })

  it('reads no tool guidance and no SDK usage rule in a pure conversation', async () => {
    const assembly = await promptFor('chat', 'future', 'chat')
    expect(toolSections(assembly)).toEqual([])
    expect(assembly.sections.find(section => section.name === 'tools:sdk')?.text).toBe('')
    expect(assembly.tools).toEqual([])
  })
})
