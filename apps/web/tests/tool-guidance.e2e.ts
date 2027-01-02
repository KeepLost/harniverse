// Web e2e scenario: how a session's tool plan presents its tools. The
// sections tool plugins register are written for direct calls ("use the read
// tool"), so a classic session reads all of them; a `future` session reaches
// its tools through programs and reads each declared one's guide beside its
// declaration instead, with no direct-call prose anywhere in the request.
//
// Zero model calls: no replay fixture mounts, so a stray stream fails loud.
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, type WebScaffold } from './scaffold.ts'

/** One assembled prompt, named from the scaffold's own registry so the test adds no package dependency. */
type PromptAssembly = Awaited<ReturnType<WebScaffold['ctx']['systemPrompt']['assemble']>>

const SHIPPED_PRESETS = fileURLToPath(new URL('../../cli/config/agent-presets', import.meta.url))

/** Guidance written for direct calls; some names are on demand and some are declared up front in the development plan. */
const DIRECT_CALL_GUIDANCE = ['tool:read', 'tool:glob', 'tool:grep', 'tool:edit', 'tool:write', 'tool:apply_patch', 'tool:bash', 'tool:jobs',
  'tool:web_search', 'tool:web_fetch', 'tool:session-query', 'tool:goal', 'tool:workflow', 'tool:subagent',
  'tool:peer', 'tool:remote_host', 'tool:network_topology', 'tool:network_relation', 'tool:network_queue', 'tool:network_transfer']
/** The opening of the `read` guide as the shipped tool declares it. */
const READ_GUIDE = 'Use it for every file read'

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
    for (const name of DIRECT_CALL_GUIDANCE) expect(sections).toContain(name)
    expect(assembly.sections.find(section => section.name === 'tools:sdk')).toBeUndefined()
  })

  it('presents a planned session through declarations and guides only, carrying the rest for inspect', async () => {
    const assembly = await promptFor('development', 'future', 'development')
    expect(assembly.tools.map(tool => tool.name).sort()).toEqual(['context_compact', 'run_code'])
    expect(toolSections(assembly)).toEqual([])
    const sdk = assembly.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    const sections = assembly.sections.filter(s => s.text).map(s => s.name)
    const start = sections.indexOf('context:file-reference')
    expect(sections.slice(start, start + 3)).toEqual(['context:file-reference', 'ui:deliverable-file-references', 'tools:sdk'])
    expect(sdk).toContain('inspect<T>(value: T): Inspected<T>')
    expect(sdk).toContain('Module names, descriptions and function names alone do not count.')
    expect(sdk).toContain('declaration.to_json()')
    expect(sdk).toContain('Call a tool as `await tools.<module>.<member>(args)`')
    for (const declaration of ['`tools.files.read(', '`tools.shell.bash(', '`tools.jobs.output(', '`tools.todo.write(', '`tools.skills.load(']) expect(sdk).toContain(declaration)
    expect(sdk).toContain(READ_GUIDE)
    expect(sdk).toContain('wait again or pass a larger `timeout_ms` instead of polling')
    expect(sdk).toContain('check `exitCode` before building on a result')
    expect(sdk).not.toMatch(/sandbox_permissions|justification\?:/)
    expect(sdk).toContain('`context_compact` — Inspect compactable history')
    expect(sdk).toContain('Index:')
    expect(sdk).toContain('## Tool directory')
    expect(sdk).toMatch(/tools\.files — .*workspace changes/)
    expect(sdk).toMatch(/tools\.web — .*search public sources/)
    expect(sdk).toMatch(/tools\.network — .*topology/)
    expect(sdk).toMatch(/tools\.sessions — .*For decisions in other conversations/)
    expect(sdk).toContain('tools.subagents — To delegate independent work')
    expect(sdk).toContain('tools.subagents.profiles — For repeat delegations')
    // The one section left that speaks of reading a file names no tool the model cannot call.
    expect(assembly.sections.find(section => section.name === 'context:file-reference')?.text).toContain('Read such a file when its contents are needed')
    expect(sdk).not.toContain('Use the read tool')
    // On-demand signatures stay out of the request until inspection.
    expect(sdk).not.toContain('web_search')
    const agent = scaffold.ctx.agents.get(SessionId('tool-guidance-development'))!
    const entries = scaffold.ctx.tools.entries(agent)
    expect(entries.filter(entry => !entry.resident).map(entry => entry.definition.name)).toContain('web_search')
    expect(entries.some(entry => entry.definition.name === 'context_compact')).toBe(false)
    const paths = entries.map(({ module, definition }) => `${module}.${definition.sdk?.name ?? definition.name}`)
    expect(paths).toEqual(expect.arrayContaining(['resources.quota', 'cordis.inspect.list', 'cordis.define', 'cordis.run']))
    if (process.platform !== 'win32') expect(paths).toEqual(expect.arrayContaining(['terminal.send', 'terminal.signal', 'terminal.open']))
    expect(paths).toEqual(expect.arrayContaining(['workflow.ralph', 'compaction.history']))
    expect(paths).toEqual(expect.arrayContaining(['goals.create', 'goals.get', 'goals.update', 'subagents.launch', 'subagents.profiles.define']))
    expect(new Set(paths).size).toBe(paths.length)
  })
})
