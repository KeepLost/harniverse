import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, TOOL_RUNTIME_SCHEDULER } from '@deepseek-ai/dsh-tools'
import { navigation } from '../src/navigation.ts'
import { readPlanSelection } from '../src/plan.ts'
import type { ToolExecutionResult, ToolExecutionToken, ToolPlanDraft } from '@deepseek-ai/dsh-tools'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'

class Runtime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fixture'
  last?: PtcRunRequest
  constructor(ctx: Context, private readonly restrictedUnit = true) { super(ctx) }
  override get supportsRestricted(): boolean { return this.restrictedUnit }
  override get timeout(): { defaultMs: number; maxMs: number } { return { defaultMs: 5_000, maxMs: 60_000 } }
  resolve(request: PtcRunRequest) { this.last = request; return { ...request, cwd: '/test', timeoutMs: 5_000 } }
  async run(): Promise<PtcRunResult> { return { output: [] } }
}

async function mount(runtime: true | false | 'general' = true) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const runtimeFiber = runtime === false ? undefined : await ctx.plugin(Runtime, runtime !== 'general')
  const id = SessionId('test')
  const agent = { id, session: ctx.sessions.create(id), status: 'idle' } as Agent
  let scope!: Context
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, agent).ctx }, { inject: ['tools', 'systemPrompt', 'sessions'] }))
  const templates = [
    { id: 'development', demand: ['read'], native: ['write'] },
    { id: 'chat', requiresRuntime: false },
  ]
  const dispose = scope.tools.presentPlans(templates)
  const execute = vi.fn(async () => 'success')
  const register = (name: string, providerId?: string, guide?: string) => ctx.tools.register({
    ...defineTool({ name, description: name, sdk: { module: 'files', ...guide === undefined ? {} : { guide } }, parameters: {}, output: {
      schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }],
    }, execute }),
    ...providerId === undefined ? {} : { providerId },
  })
  register('read', 'tool-files', 'READ GUIDE')
  const remove = register('write', 'tool-files', 'WRITE GUIDE')
  const input = (name: string) => ({ name, agent, callId: CallId('call'), arguments: {}, signal: new AbortController().signal })
  const draft = (template: string, overrides: ToolPlanDraft['overrides'] = []): ToolPlanDraft => {
    const { revision, catalog } = ctx.tools.toolPlan(agent)!
    return { template, revision, catalog, overrides, changeId: `edit-${revision}` }
  }
  return { ctx, agent, scope, templates, dispose, input, execute, remove, register, draft, runtimeFiber }
}

describe('session-owned tool plans', () => {
  it('drops stale references and keeps images beside live declaration feedback', async () => {
    const { ctx, agent, input } = await mount()
    ctx.tools.initializeToolPlan(agent)
    const run = () => ctx.tools.execute({ ...input('run_code'), arguments: { code: 'inspect', description: 'test' } })
    vi.spyOn(ctx.ptcRuntime, 'run').mockImplementationOnce(async (spec) => {
      spec.restricted?.roots?.[0]?.onReference?.('removed')
      return { output: [] }
    }).mockImplementationOnce(async (spec) => {
      spec.restricted?.roots?.[0]?.onReference?.('read')
      return { output: [{ type: 'image', attachment: { attachmentId: 'sha256:fixture' as never, mediaType: 'image/png', bytes: 4, width: 1, height: 1 } }] }
    })
    expect((await run()).content[0]).toHaveProperty('text', '(run_code completed with no output)')
    const result = await run()
    expect(result.content[0]?.type).toBe('image')
    expect(result.content[1]).toHaveProperty('text', expect.stringContaining('tools.files.read('))
  })
  it('blocks a guessed SDK call before policy and supplies a declaration even if caught', async () => {
    const { ctx, agent, input, execute } = await mount()
    ctx.tools.initializeToolPlan(agent)
    const policy: string[] = []
    agent.session.append('turn/start', { turn: 1 })
    ctx.on('tools/pre-execute', (exec, next) => { policy.push(exec.name); return next() })
    vi.spyOn(ctx.ptcRuntime, 'run').mockImplementation(async (spec) => {
      await expect(spec.bindings[0]!.functions.read!({}, new AbortController().signal)).rejects.toThrow(/did not run/)
      return { output: [] }
    })
    const result = await ctx.tools.execute({ ...input('run_code'), arguments: { code: 'try read', description: 'test' } })
    expect(result.content[0]).toHaveProperty('text', expect.stringContaining('tools.files.read('))
    expect(policy).toEqual(['run_code'])
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects nested transport calls and gives the full SDK path for mistaken direct calls', async () => {
    const { ctx, agent, input, draft } = await mount()
    const nested: ToolExecutionResult[] = []
    ctx.tools.register(defineTool({ name: 'outer', description: 'outer', parameters: {}, output: {
      schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }],
    }, async execute(_, exec) {
      nested.push(await ctx.tools.execute({ ...input('run_code'), parent: exec.token }))
      return 'done'
    } }))
    ctx.tools.register(defineTool({ name: 'create_goal', description: 'create', sdk: { module: 'goals', name: 'create' }, parameters: {}, output: {
      schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }],
    }, execute: async () => 'done' }))
    ctx.tools.initializeToolPlan(agent)
    ctx.tools.applyToolPlan(agent, draft('', [{ id: 'outer', mode: 'resident', native: true }, { id: 'create_goal', mode: 'demand', native: false }]))
    expect(await text(ctx.tools.execute(input('outer')))).toBe('ok')
    expect(nested[0]).toMatchObject({ isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } })
    expect(await text(ctx.tools.execute(input('create_goal')))).toContain('tools.goals.create')
    expect(ctx.tools.toolPlan(agent)?.members.find(member => member.id === 'create_goal')?.name).toBe('create')
  })

  it('restores enabled history operations as direct-only without mutating old records or enabling disabled ones', async () => {
    const { ctx, agent, input } = await mount()
    for (const name of ['compact', 'reset']) {
      ctx.tools.register(defineTool({ name, history: 'rewrite', description: name, parameters: {}, output: {
        schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }],
      }, execute: async () => name }))
    }
    agent.session.append('tools/plan', { revision: 4, template: 'old', changeId: 'old', members: [
      { name: 'compact', mode: 'demand', native: false }, { name: 'reset', mode: 'disabled', native: false },
    ] })
    ctx.tools.initializeToolPlan(agent)
    expect(ctx.tools.entries(agent)).toEqual([])
    expect((await ctx.tools.execute(input('compact'))).isError).toBe(false)
    expect((await ctx.tools.execute(input('reset'))).isError).toBe(true)
    expect(agent.session.latestEvent(['tools/plan'])?.data).toMatchObject({ revision: 4, members: [{ native: false }, { native: false }] })
  })

  it('denies uninitialized and disabled entries before approval, including forged nested calls', async () => {
    const { ctx, agent, execute, input } = await mount()
    const gate = vi.fn(async () => ({ kind: 'allow' as const }))
    ctx.on('tools/pre-execute', gate)
    expect((await ctx.tools.execute(input('write'))).isError).toBe(true)
    ctx.tools.initializeToolPlan(agent, 'chat')
    expect((await ctx.systemPrompt.assemble({ scope: agent })).tools).toEqual([])
    for (const name of ['read', 'write', 'run_code']) {
      expect((await ctx.tools.execute(input(name))).isError).toBe(true)
      expect((await ctx.tools.execute({ ...input(name), parent: Symbol() as ToolExecutionToken })).isError).toBe(true)
    }
    expect(gate).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('copies the template, exposes only explicit Native entries and refuses stale approvals', async () => {
    const { ctx, agent, templates, execute, input, draft, register, remove } = await mount()
    ctx.tools.initializeToolPlan(agent)
    templates.splice(0)
    expect((await ctx.systemPrompt.assemble({ scope: agent })).tools.map(t => t.name)).toEqual(['run_code', 'write'])
    expect((await ctx.tools.execute(input('read'))).isError).toBe(true)
    expect((await ctx.tools.execute({ ...input('read'), parent: Symbol() as ToolExecutionToken })).isError).toBe(true)
    expect((await ctx.tools.execute(input('write'))).isError).toBe(false)
    const scheduler = ctx.tools[TOOL_RUNTIME_SCHEDULER]
    const prepared = await scheduler.prepare(input('write'))
    const stale = draft('')
    remove()
    register('write')
    expect((await scheduler.dispatch(prepared.exec)).result.isError).toBe(true)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(() => ctx.tools.applyToolPlan(agent, stale)).toThrow(/conflict/)
    register('later')
    expect(ctx.tools.get('later', agent)).toBeUndefined()
  })

  it('previews without publishing, commits once and restores the selection from a fork', async () => {
    const { ctx, agent, scope, input, draft, dispose } = await mount()
    ctx.tools.initializeToolPlan(agent)
    const edit = draft('chat')
    expect(ctx.tools.toolPlan(agent, edit)).toMatchObject({ headerChanged: true, bytes: 0 })
    expect(ctx.tools.get('read', agent)).toBeDefined()
    const prepared = await ctx.tools[TOOL_RUNTIME_SCHEDULER].prepare(input('write'))
    const committed = ctx.tools.applyToolPlan(agent, edit)
    expect((await ctx.tools[TOOL_RUNTIME_SCHEDULER].dispatch(prepared.exec)).result.isError).toBe(true)
    expect(ctx.tools.applyToolPlan(agent, edit)).toEqual(committed)
    expect(() => ctx.tools.applyToolPlan(agent, { ...edit, changeId: 'another' })).toThrow(/conflict/)
    expect(agent.session.seq).toBe(2)
    const child = { session: ctx.sessions.fork(agent.session, undefined, SessionId('fork')) } as Agent
    const childScope = createScope(scope, child, { parent: agent })
    ctx.tools.initializeToolPlan(child)
    expect(ctx.tools.selection(child)?.template).toBe('chat')
    await childScope.dispose()
    dispose()
    expect(ctx.tools.get('write', agent)).toBeUndefined()
  })
})

const text = async (promise: Promise<ToolExecutionResult>): Promise<string> => {
  const result = await promise
  const first = result.content[0]
  return result.isError ? `error: ${first?.type === 'text' ? first.text : ''}` : 'ok'
}

describe('tool plan management', () => {
  it('refuses malformed or conflicting template declarations', async () => {
    const { ctx, scope, templates, dispose } = await mount()
    expect(() => ctx.tools.presentPlans(templates)).toThrow(/requires a scoped context/)
    expect(() => scope.tools.presentPlans([])).toThrow(/at least one template/)
    expect(() => scope.tools.presentPlans([{ id: 'a' }, { id: 'a' }])).toThrow(/unique ids/)
    expect(() => scope.tools.presentPlans([{ id: 'other' }])).toThrow(/conflicts with the templates already declared/)
    dispose()
    expect(() => scope.tools.presentPlans([{ id: 'later', requiresRuntime: false }])).not.toThrow()
  })

  it('renders no tool for a planned scope without a selection and projects only enabled registered members', async () => {
    const { ctx, agent, register } = await mount()
    expect((await ctx.systemPrompt.assemble({ scope: agent })).tools).toEqual([])
    expect((await ctx.systemPrompt.assemble()).tools.map(tool => tool.name)).toEqual(['read', 'write'])
    expect(ctx.tools.toolPlan(agent)).toBeUndefined()
    expect(() => ctx.tools.applyToolPlan(agent, { template: '', revision: 1, catalog: '', changeId: 'x', overrides: [] })).toThrow(/runs without a tool plan/)
    expect(ctx.tools.entries(agent)).toEqual([])
    ctx.tools.initializeToolPlan(agent)
    expect(ctx.tools.entries(agent).map(entry => [entry.definition.name, entry.module, entry.resident])).toEqual([
      ['read', 'files', false],
    ])
    register('later')
    expect(ctx.tools.get('later', agent)).toBeUndefined()
    expect(ctx.tools.get('read', agent)).toBeDefined()
    const seq = agent.session.seq
    ctx.tools.initializeToolPlan(agent)
    expect(agent.session.seq).toBe(seq)
  })

  it('keeps prompt guidance for direct calls only, and shows the guide beside a declaration the SDK alone reaches', async () => {
    const { ctx, agent, draft } = await mount()
    const guidance = (name: string, tools: string[]) => ctx.systemPrompt.section({ name: `tool:${name}`, order: 100, tools, text: `${tools.join('+')} GUIDANCE` })
    guidance('read', ['read'])
    guidance('write', ['write'])
    guidance('ghost', ['never-registered'])
    ctx.systemPrompt.context({ name: 'providers', order: 1, tools: ['read'], text: 'READ PROVIDERS' })
    const named = (assembly: Awaited<ReturnType<typeof ctx.systemPrompt.assemble>>) =>
      assembly.sections.filter(section => section.name.startsWith('tool:')).map(section => [section.name, section.text])
    const providers = (assembly: Awaited<ReturnType<typeof ctx.systemPrompt.assemble>>) =>
      assembly.contexts.filter(entry => entry.name === 'providers').map(entry => entry.text)

    // An unplanned scope calls both tools directly, so it reads both; a tool
    // nobody registers leaves its contribution out.
    expect(named(await ctx.systemPrompt.assemble())).toEqual([['tool:read', 'read GUIDANCE'], ['tool:write', 'write GUIDANCE']])
    expect(providers(await ctx.systemPrompt.assemble())).toEqual(['READ PROVIDERS'])
    const names = async () => named(await ctx.systemPrompt.assemble({ scope: agent }))
    const contexts = async () => providers(await ctx.systemPrompt.assemble({ scope: agent }))

    ctx.tools.initializeToolPlan(agent)
    // `read` is reached through the SDK only: its prompt guidance, written for a
    // direct call, stays out and its guide stands beside the declaration;
    // `write` takes direct calls and stays out of the SDK.
    expect(await names()).toEqual([['tool:write', 'write GUIDANCE']])
    expect(await contexts()).toEqual([])
    expect(ctx.tools.entries(agent).map(entry => entry.definition.name)).toEqual(['read'])
    expect(navigation(ctx.tools.entries(agent)).setup).toContain('\\"description\\":\\"READ GUIDE\\"')
    expect(navigation(ctx.tools.entries(agent)).system).not.toContain('GUIDANCE')

    ctx.tools.applyToolPlan(agent, draft('development', [{ id: 'read', mode: 'resident', native: false }]))
    expect(await names()).toEqual([['tool:write', 'write GUIDANCE']])
    expect(await contexts()).toEqual([])
    expect(navigation(ctx.tools.entries(agent)).system).toContain('`tools.files.read(')
    expect(navigation(ctx.tools.entries(agent)).system).toContain('READ GUIDE')
    expect(navigation(ctx.tools.entries(agent)).setup).not.toContain('tools.files.write')

    // Declaring that `read` also takes direct calls brings its guidance back.
    ctx.tools.applyToolPlan(agent, draft('development', [{ id: 'read', mode: 'resident', native: true }]))
    expect(await names()).toEqual([['tool:read', 'read GUIDANCE'], ['tool:write', 'write GUIDANCE']])
    expect(await contexts()).toEqual(['READ PROVIDERS'])
    expect(navigation(ctx.tools.entries(agent)).system).not.toContain('GUIDANCE')

    // A plan that enables nothing reads no tool guidance and no SDK usage rule at all.
    ctx.tools.applyToolPlan(agent, draft('chat'))
    expect((await ctx.systemPrompt.assemble({ scope: agent })).sections.find(section => section.name === 'tools:sdk')?.text).toBe('')
    expect(await names()).toEqual([])
    expect(await contexts()).toEqual([])
    expect(navigation(ctx.tools.entries(agent)).system).toBe(navigation([]).system)
  })

  it('restores, copies, and refuses what it cannot read', async () => {
    const { ctx, agent, scope } = await mount()
    const plain = { id: SessionId('plain'), session: ctx.sessions.create(SessionId('plain')) } as Agent
    expect(() =>{  ctx.tools.initializeToolPlan(plain) }).toThrow(/composed without tool plan templates/)
    const child = { id: SessionId('child'), session: ctx.sessions.create(SessionId('child')) } as Agent
    const childScope = createScope(scope, child, { parent: agent })
    child.session.append('tools/plan', { revision: 'one', template: 'x', changeId: 'c', members: [] } as never)
    expect(() =>{  ctx.tools.initializeToolPlan(child) }).toThrow(/cannot read/)
    const fresh = { id: SessionId('fresh'), session: ctx.sessions.create(SessionId('fresh')) } as Agent
    const freshScope = createScope(scope, fresh, { parent: agent })
    expect(() =>{  ctx.tools.initializeToolPlan(fresh, { copyFrom: plain }) }).toThrow(/runs without a tool plan to copy/)
    await freshScope.dispose()
    ctx.tools.initializeToolPlan(agent)
    const copied = { id: SessionId('copied'), session: ctx.sessions.create(SessionId('copied')) } as Agent
    const copiedScope = createScope(scope, copied, { parent: agent })
    ctx.tools.initializeToolPlan(copied, { copyFrom: agent })
    expect(ctx.tools.selection(copied)).toEqual({ ...ctx.tools.selection(agent)!, members: [{ name: 'read', mode: 'demand', native: false }, { name: 'write', mode: 'resident', native: true }] })
    expect(copied.session.events.at(-1)).toMatchObject({ type: 'tools/plan', data: { revision: 1, changeId: 'inherit:development' } })
    await copiedScope.dispose()
    await childScope.dispose()
  })

  it('lists every registered tool the selection does not name as disabled, never the transport', async () => {
    const { ctx, agent, register, draft, execute, input } = await mount()
    ctx.tools.initializeToolPlan(agent)
    register('late', 'mcp:docs')
    const committed = ctx.tools.toolPlan(agent)!
    expect(committed.members.map(member => [member.id, member.mode, member.native, member.available, member.external])).toEqual([
      ['read', 'demand', false, true, false],
      ['write', 'resident', true, true, false],
      ['late', 'disabled', false, true, true],
    ])
    const preview = ctx.tools.toolPlan(agent, draft('', [{ id: 'late', mode: 'resident', native: false }]))!
    expect(preview.members.map(member => [member.id, member.mode])).toEqual([['read', 'demand'], ['write', 'resident'], ['late', 'resident']])
    ctx.tools.applyToolPlan(agent, draft('', [{ id: 'late', mode: 'resident', native: false }]))
    expect(ctx.tools.selection(agent)?.members.map(member => member.name)).toEqual(['read', 'write', 'late'])
    // A provider that declares no SDK module sits at the `tools` root.
    ctx.tools.register(defineTool({ name: 'root', description: 'root', parameters: {}, output: {
      schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }],
    }, execute }))
    ctx.tools.applyToolPlan(agent, draft('', [{ id: 'root', mode: 'demand', native: false }]))
    expect(await text(ctx.tools.execute(input('root')))).toContain('tools.root')
    expect(ctx.tools.entries(agent).map(entry => [entry.definition.name, entry.module, entry.resident]))
      .toContainEqual(['root', '', false])
  })

  it('previews members, re-imports a named template, and refuses stale or unknown drafts', async () => {
    const { ctx, agent, register, draft, input } = await mount()
    register('plain')
    ctx.tools.initializeToolPlan(agent)
    const preview = ctx.tools.toolPlan(agent, draft('', [{ id: 'read', mode: 'disabled', native: false }, { id: 'plain', mode: 'resident', native: true }]))!
    expect(preview).toMatchObject({ revision: 2, template: 'development', headerChanged: true, templates: ['development', 'chat'] })
    expect(preview.members.map(member => [member.id, member.provider, member.mode, member.native, member.available])).toEqual([
      ['read', 'tool-files', 'disabled', false, true],
      ['write', 'tool-files', 'resident', true, true],
      ['plain', 'builtin', 'resident', true, true],
    ])
    expect(() => ctx.tools.toolPlan(agent, { ...draft('nowhere') })).toThrow(/no tool plan template "nowhere"/)
    const imported = draft('chat')
    expect(ctx.tools.toolPlan(agent, imported)).toMatchObject({ revision: 2, template: 'chat', bytes: 0, headerChanged: true })
    expect(ctx.tools.applyToolPlan(agent, imported)).toMatchObject({ revision: 2, template: 'chat', bytes: 0, headerChanged: false })
    expect(() => ctx.tools.applyToolPlan(agent, { ...imported, overrides: [{ id: 'read', mode: 'demand', native: false }] })).toThrow(/conflicts: this change id was already committed with other content/)
    expect(ctx.tools.applyToolPlan(agent, imported)).toMatchObject({ revision: 2, template: 'chat' })
    ctx.tools.applyToolPlan(agent, draft('development', []))
    const slow = Promise.withResolvers<string>()
    ctx.tools.register({
      ...defineTool({ name: 'slow', description: 'slow', parameters: {}, output: {
        schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }],
      }, execute: () => slow.promise }), providerId: 'test',
    })
    ctx.tools.applyToolPlan(agent, draft('', [{ id: 'slow', mode: 'demand', native: true }]))
    const pending = ctx.tools.execute({ ...input('slow'), callId: CallId('slow') })
    expect(ctx.tools.toolPlan(agent)?.running).toBe(true)
    slow.resolve('done')
    await pending
    expect(ctx.tools.toolPlan(agent)?.running).toBe(false)
  })

  it('refuses a template that needs a restricted runtime where none is composed', async () => {
    const { ctx, agent } = await mount(false)
    expect(() =>{  ctx.tools.initializeToolPlan(agent) }).toThrow(/restricted evaluation unit/)
    ctx.tools.initializeToolPlan(agent, 'chat')
    expect(ctx.tools.selection(agent)?.template).toBe('chat')
  })

  it('runs run_code in the restricted unit with the SDK bootstrap, and refuses without one', async () => {
    const { ctx, agent, input } = await mount()
    ctx.tools.initializeToolPlan(agent)
    const runtime = ctx.get('ptcRuntime') as Runtime
    const result = await ctx.tools.execute({ ...input('run_code'), arguments: { code: 'return 1', description: 'count' } })
    if (result.isError) throw new Error(JSON.stringify(result.error))
    expect(runtime.last).toMatchObject({ timeoutMs: 5_000 })
    expect(runtime.last?.restricted?.roots?.[0]?.setup).toContain('globalThis.tools = tools')
    expect(runtime.last?.restricted?.roots?.[0]?.declaration).toContain('"read"(args:')
    expect(Object.keys(runtime.last!.bindings[0]!.functions)).toEqual(['read'])
    expect(await text(ctx.tools.execute({ ...input('run_code'), arguments: { code: 'return 1', description: 'x', sandbox_permissions: 'workspace-write', justification: 'wider' } })))
      .toMatch(/error: .*not available to a session on a tool plan/)
    // A runtime swapped for one without the unit after the plan was imported leaves the plan intact and refuses the program.
    const swapped = await mount()
    swapped.ctx.tools.initializeToolPlan(swapped.agent)
    await swapped.runtimeFiber!.dispose()
    await swapped.ctx.plugin(Runtime, false)
    expect(swapped.ctx.tools.selection(swapped.agent)?.template).toBe('development')
    expect(await text(swapped.ctx.tools.execute({ ...swapped.input('run_code'), arguments: { code: 'return 1', description: 'x' } })))
      .toMatch(/error: .*restricted evaluation unit/)
  })
})

describe('tool plan helpers', () => {
  it('reads a recorded selection and refuses every malformed shape', () => {
    const member = { name: 'read', mode: 'demand', native: false }
    expect(readPlanSelection({ revision: 1, template: 't', changeId: 'c', members: [member] }))
      .toEqual({ revision: 1, template: 't', members: [member] })
    for (const data of [
      null, 'x', 7,
      { revision: 0, template: 't', members: [] }, { revision: 1.5, template: 't', members: [] }, { revision: '1', template: 't', members: [] },
      { revision: 1, template: 7, members: [] }, { revision: 1, template: 't', members: 'x' },
      { revision: 1, template: 't', members: ['x'] },
      { revision: 1, template: 't', members: [{ name: 1, mode: 'demand', native: false }] },
      { revision: 1, template: 't', members: [{ name: 'a', mode: 'other', native: false }] },
      { revision: 1, template: 't', members: [{ name: 'a', mode: 'demand', native: 'yes' }] },
    ]) {
      expect(readPlanSelection(data)).toBeUndefined()
    }
  })

  it('keeps serving a selection after its template declaration is gone', async () => {
    const { ctx, agent, dispose, draft } = await mount()
    expect(ctx.tools.has('read')).toBe(true)
    ctx.tools.initializeToolPlan(agent, 'chat')
    dispose()
    expect(ctx.tools.plans(agent)).toBeUndefined()
    expect(ctx.tools.toolPlan(agent)).toMatchObject({ revision: 1, templates: [] })
    expect(ctx.tools.applyToolPlan(agent, draft('', [{ id: 'read', mode: 'disabled', native: false }]))).toMatchObject({ revision: 2, templates: [] })
    expect(ctx.tools.entries(agent)).toEqual([])
    expect(() => ctx.tools.toolPlan(agent, { ...draft('nowhere') })).toThrow(/no tool plan template "nowhere"; offered: none/)
  })
})
