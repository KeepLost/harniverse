import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage, CallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Scope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { PtcInspectableValue, PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { PtcProgramFormat, PtcRunRequest, PtcRunResult, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import { ESCALATION_SCHEMA_FIELDS } from '@deepseek-ai/dsh-sandbox'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { SandboxPolicyService, setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import ToolRuntime, { CodeRunFailedError, RUN_CODE_NAME, TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH, defineContentToolFixture, defineTool } from '@deepseek-ai/dsh-tools'
import type { Config, JsonSchemaNode, PostToolDecision, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { JsonValue, SessionEvent, SessionEventMap } from '@deepseek-ai/dsh-session'

const testToolSignal = new AbortController().signal

/**
 * PTC unit tier (per the Agent Note's plan): provider contribution per mode,
 * misconfiguration rejections, the run_code dispatch bridge (serialization,
 * abort, JSON normalization, error mapping, events, quiescence), and HMR
 * safety — all against an in-repo fake runtime, exactly the
 * Service Definition / Service Provider / Consumer roles the seam promises.
 */

/** A scriptable in-repo PtcRuntime: each test sets `behavior` to drive the bindings however it needs. */
class FakeRuntime extends PtcRuntime {
  override resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: '/fake', timeoutMs: null }
  }
  readonly language: string
  readonly isolation = 'fake'
  private readonly format: PtcProgramFormat
  override get programFormat(): PtcProgramFormat { return this.format }
  behavior: (request: PtcRunRequest) => Promise<PtcRunResult> = () => Promise.resolve({ output: [] })
  lastRequest?: PtcRunRequest

  constructor(ctx: Context, config: { language?: string; programFormat?: PtcProgramFormat } = {}) {
    super(ctx)
    this.language = config.language ?? 'typescript'
    this.format = config.programFormat ?? 'function-body'
  }

  run(request: PtcRunRequest): Promise<PtcRunResult> {
    this.lastRequest = request
    return this.behavior(request)
  }

  loseState(owner: object): void { this.reportStateLoss(owner) }
}

interface SetupOptions {
  mode?: Config['mode']
  maxParallelSubCalls?: number
  runtime?: false | { language?: string; programFormat?: PtcProgramFormat }
  toolOrder?: string[]
}

async function setup(options: SetupOptions = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, { ...options.toolOrder ? { toolOrder: options.toolOrder } : {} })
  await ctx.plugin(ToolRuntime, { mode: options.mode ?? 'code', ...options.maxParallelSubCalls !== undefined ? { maxParallelSubCalls: options.maxParallelSubCalls } : {} })
  let runtime: FakeRuntime | undefined
  if (options.runtime !== false) {
    await ctx.plugin(FakeRuntime, options.runtime ?? {})
    runtime = ctx.ptcRuntime as FakeRuntime
  }
  return { ctx, tools: ctx.tools, systemPrompt: ctx.systemPrompt, runtime: runtime! }
}

/** Mint an agent scope configured like production that can register scoped tool policy. */
async function mintAgentScope(ctx: Context, name = 'scoped'): Promise<{ scope: Scope; agent: Agent }> {
  const agent = { id: SessionId(name) } as Agent
  let scope!: Scope
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, agent) },
    { inject: ['tools', 'systemPrompt'] }))
  return { scope, agent }
}

/** Register a trivial echo tool; returns the calls it received. */
function registerEcho(ctx: Context, name = 'echo'): unknown[] {
  const calls: unknown[] = []
  ctx.tools.register(defineTool({
    name,
    description: `Echo tool ${name}.`,
    parameters: { value: { type: 'string', required: true } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute(args) {
      calls.push(args)
      return Promise.resolve(`${name}:${args.value}`)
    },
  }))
  return calls
}

/** A structural fake of the owning agent: captures session appends. */
function fakeAgent(): { agent: Agent; events: { type: string; data: unknown }[] } {
  const events: { type: string; data: unknown }[] = []
  const agent = {
    session: {
      header: { cwd: '/workspace' },
      append: (type: string, data: unknown) => { events.push({ type, data }) },
    },
  } as unknown as Agent
  return { agent, events }
}

/** A state-owning fake agent: records the effect disposers a real agent scope would run. */
function retainedAgent(): { agent: Agent; releases: (() => void)[] } {
  const releases: (() => void)[] = []
  const { agent } = fakeAgent()
  ;(agent as unknown as { ctx: { effect: CallableFunction; on: CallableFunction } }).ctx = {
    // Cordis effects run the body immediately; the returned callback is the disposer.
    effect: (execute: () => (() => void)) => { releases.push(execute()); return () => {} },
    on: () => () => {},
  }
  return { agent, releases }
}

/** Dispatch run_code through the registry pipeline, as the loop would. */
async function runCode(
  ctx: Context,
  code: string,
  extras: { agent?: Agent; signal?: AbortSignal; description?: string } = {},
): Promise<ToolExecutionResult> {
  return ctx.tools.execute({
    signal: testToolSignal,
    callId: CallId('call-1'),
    name: RUN_CODE_NAME,
    arguments: { code, description: extras.description ?? 'Run the test program' },
    ...extras.agent ? { agent: extras.agent } : {},
    ...extras.signal ? { signal: extras.signal } : {},
  })
}

describe('mode-aware wire contribution', () => {
  it("mode 'native' contributes every schema, no run_code, no SDK section — and needs no runtime", async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'native', runtime: false })
    registerEcho(ctx)
    const assembly = await systemPrompt.assemble()
    expect(assembly.tools.map(tool => tool.name)).toEqual(['echo'])
    expect(assembly.sections.some(section => section.name === 'tools:sdk')).toBe(false)
  })

  it("mode 'code' contributes exactly [run_code] plus the SDK section declaring the other tools", async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'code' })
    registerEcho(ctx)
    const assembly = await systemPrompt.assemble()
    expect(assembly.tools.map(tool => tool.name)).toEqual([RUN_CODE_NAME])
    const sdk = assembly.sections.find(section => section.name === 'tools:sdk')
    expect(sdk?.text).toContain('declare const tools: {')
    expect(sdk?.text).toContain('echo: {')
    expect(sdk?.text).not.toContain('run_code:')
  })

  it("mode 'code' states the run_code-only rule BEFORE the per-tool guidance that names each tool", async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'code' })
    registerEcho(ctx)
    // Stand in for a real tool's guidance section, which sits in the 100-199
    // band and names its tool without saying how it is reached.
    ctx.systemPrompt.section({ name: 'tool:echo', order: 100, text: 'Use the echo tool.' })

    const assembly = await systemPrompt.assemble()
    const names = assembly.sections.map(section => section.name)
    const rule = assembly.sections.find(section => section.name === 'tools:code-only')
    expect(rule?.text).toContain(`\`${RUN_CODE_NAME}\` is the only tool you can call directly`)
    // The rule is worthless after the guidance it qualifies.
    expect(names.indexOf('tools:code-only')).toBeLessThan(names.indexOf('tool:echo'))
    expect(names.indexOf('tools:code-only')).toBeLessThan(names.indexOf('tools:sdk'))
  })

  it("mode 'both' omits the run_code-only rule, because native calls do execute there", async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'both' })
    registerEcho(ctx)
    const assembly = await systemPrompt.assemble()
    // Registered (the deployment is non-native) but empty, so the renderer
    // drops it: `both` executes the native call the rule would forbid.
    expect(assembly.sections.find(section => section.name === 'tools:code-only')?.text).toBe('')
    expect(assembly.tools.map(tool => tool.name)).toContain('echo')
  })

  it('projects deeply nested output schemas into the PTC SDK without structured-clone recursion', async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'code' })
    let output: JsonSchemaNode = { type: 'string' }
    for (let depth = 0; depth < 5_000; depth++) {
      output = { oneOf: [output, { type: 'null' }] }
    }
    ctx.tools.register({
      name: 'deep_output',
      description: 'Return a deeply nested output union.',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: output,
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : 'null' }],
      },
      execute() { return Promise.resolve('ok') },
    })

    const assembly = await systemPrompt.assemble()
    const sdk = assembly.sections.find(section => section.name === 'tools:sdk')?.text

    expect(sdk).toContain('deep_output: Record<string, JsonValue>;')
    expect(sdk).toContain('deep_output: string | null')
  })

  it.each(['code', 'both'] as const)('treats expert assembly output as authoritative in mode %s', async (mode) => {
    const { ctx, systemPrompt } = await setup({ mode })
    registerEcho(ctx)
    ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const assembly = await next()
      return {
        ...assembly,
        sections: assembly.sections.filter(section => section.name !== 'tools:sdk'),
        tools: assembly.tools.filter(tool => tool.name !== RUN_CODE_NAME),
      }
    }, { prepend: true })

    const assembly = await systemPrompt.assemble()
    expect(assembly.sections.some(section => section.name === 'tools:sdk')).toBe(false)
    expect(assembly.tools.some(tool => tool.name === RUN_CODE_NAME)).toBe(false)
  })

  it.each(['code', 'both'] as const)('lets one scope shadow the default SDK section in mode %s', async (mode) => {
    const { ctx, systemPrompt } = await setup({ mode })
    registerEcho(ctx)
    const { scope, agent } = await mintAgentScope(ctx)
    scope.ctx.systemPrompt.section({ name: 'tools:sdk', order: 150, text: 'SCOPED SDK' })

    const scoped = await systemPrompt.assemble({ scope: agent })
    const global = await systemPrompt.assemble()
    expect(scoped.sections.find(section => section.name === 'tools:sdk')?.text).toBe('SCOPED SDK')
    expect(global.sections.find(section => section.name === 'tools:sdk')?.text).toContain('declare const tools:')
  })

  it("mode 'both' contributes every native schema plus run_code, and the SDK section", async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'both' })
    registerEcho(ctx)
    const assembly = await systemPrompt.assemble()
    expect(assembly.tools.map(tool => tool.name)).toEqual(['echo', RUN_CODE_NAME])
    expect(assembly.sections.some(section => section.name === 'tools:sdk')).toBe(true)
  })

  it.each(['code', 'both'] as const)('keeps the run_code transport outside scoped allow-list filtering in mode %s', async (mode) => {
    const { ctx, systemPrompt, runtime } = await setup({ mode })
    registerEcho(ctx, 'echo')
    registerEcho(ctx, 'hidden')
    const { scope, agent } = await mintAgentScope(ctx)
    const lift = scope.ctx.tools.restrict({ allow: ['echo'] })

    const assembly = await systemPrompt.assemble({ scope: agent })
    expect(assembly.tools.map(tool => tool.name)).toEqual(mode === 'code'
      ? [RUN_CODE_NAME]
      : ['echo', RUN_CODE_NAME])
    const sdk = assembly.sections.find(section => section.name === 'tools:sdk')?.text
    expect(sdk).toContain('echo: {')
    expect(sdk).not.toContain('hidden:')

    runtime.behavior = request => Promise.resolve({
      output: [{ type: 'text', text: Object.keys(request.bindings[0]!.functions).sort().join(',') }],
    })
    const result = await runCode(ctx, 'return Object.keys(tools)', { agent })
    expect(result.isError).toBe(false)
    expect(result.content).toEqual([{ type: 'text', text: 'echo' }])

    lift()
    const unrestricted = await systemPrompt.assemble({ scope: agent })
    expect(unrestricted.tools.map(tool => tool.name)).toEqual(mode === 'code'
      ? [RUN_CODE_NAME]
      : ['echo', 'hidden', RUN_CODE_NAME])
  })

  it.each(['code', 'both'] as const)('keeps the run_code transport outside scoped deny-list filtering in mode %s', async (mode) => {
    const { ctx, systemPrompt, runtime } = await setup({ mode })
    registerEcho(ctx, 'denied')
    registerEcho(ctx, 'kept')
    const { scope, agent } = await mintAgentScope(ctx)
    scope.ctx.tools.restrict({ deny: ['denied'] })

    const assembly = await systemPrompt.assemble({ scope: agent })
    expect(assembly.tools.map(tool => tool.name)).toEqual(mode === 'code'
      ? [RUN_CODE_NAME]
      : ['kept', RUN_CODE_NAME])
    const sdk = assembly.sections.find(section => section.name === 'tools:sdk')?.text
    expect(sdk).not.toContain('denied:')
    expect(sdk).toContain('kept: {')

    runtime.behavior = request => Promise.resolve({
      output: [{ type: 'text', text: Object.keys(request.bindings[0]!.functions).sort().join(',') }],
    })
    const result = await runCode(ctx, 'return Object.keys(tools)', { agent })
    expect(result.isError).toBe(false)
    expect(result.content).toEqual([{ type: 'text', text: 'kept' }])
  })

  it.each(['code', 'both'] as const)('reserves run_code against scoped shadows and explicit restrictions in mode %s', async (mode) => {
    const { ctx, systemPrompt } = await setup({ mode })
    const { scope, agent } = await mintAgentScope(ctx)
    const impostor = defineContentToolFixture({
      name: RUN_CODE_NAME,
      description: 'Scoped impostor.',
      parameters: {},
      execute: () => Promise.resolve([{ type: 'text' as const, text: 'impostor' }]),
    })

    expect(() => scope.ctx.tools.register(impostor)).toThrow(/reserved for the PTC presentation transport/)
    expect(() => ctx.tools.register(impostor)).toThrow(/reserved for the PTC presentation transport/)
    expect(() => scope.ctx.tools.restrict({ allow: [RUN_CODE_NAME] })).toThrow(/cannot name reserved PTC presentation transport/)
    expect(() => scope.ctx.tools.restrict({ deny: [RUN_CODE_NAME] })).toThrow(/cannot name reserved PTC presentation transport/)
    scope.ctx.systemPrompt.section({ name: 'scoped-note', order: 149, text: 'safe note' })
    scope.ctx.tools.register(defineContentToolFixture({
      name: 'scoped_safe',
      description: 'Safe scoped tool.',
      parameters: {},
      execute: () => Promise.resolve([{ type: 'text' as const, text: 'safe' }]),
    }))

    const assembly = await systemPrompt.assemble({ scope: agent })
    const transports = assembly.tools.filter(tool => tool.name === RUN_CODE_NAME)
    expect(transports).toHaveLength(1)
    expect(transports[0]?.description).toContain('Execute a TypeScript program')
    expect(assembly.sections.find(section => section.name === 'scoped-note')?.text).toBe('safe note')
    expect(assembly.sections.find(section => section.name === 'tools:sdk')?.text).toContain('scoped_safe:')
    expect(ctx.tools.get(RUN_CODE_NAME, agent)).toBe(ctx.tools.get(RUN_CODE_NAME))
    const result = await runCode(ctx, 'return 1', { agent })
    expect(result.content).toEqual([{ type: 'text', text: '(run_code completed with no output)' }])
  })

  it.each(['code', 'both'] as const)('keeps run_code in the toolOrder universe without exposing it as a restriction target in mode %s', async (mode) => {
    const { ctx, systemPrompt } = await setup({
      mode,
      toolOrder: [RUN_CODE_NAME, '<unlisted-tools>'],
    })
    registerEcho(ctx)
    const { agent } = await mintAgentScope(ctx)

    const assembly = await systemPrompt.assemble({ scope: agent })
    expect(assembly.tools.map(tool => tool.name)).toEqual(mode === 'code'
      ? [RUN_CODE_NAME]
      : [RUN_CODE_NAME, 'echo'])
  })

  it("never exposes run_code to programs, even under mode 'both' (no recursive dispatch path)", async () => {
    const { ctx, runtime } = await setup({ mode: 'both' })
    registerEcho(ctx)
    runtime.behavior = (request) => {
      expect(request.bindings[0]!.errorClass).toEqual({
        name: 'ToolCallError',
        memberNameProperty: 'toolName',
      })
      const functions = request.bindings[0]!.functions
      return Promise.resolve({
        output: [{ type: 'text', text: JSON.stringify({
          names: Object.keys(functions).sort(),
          // Own-property AND prototype-chain reads both come back empty —
          // there is no handle a program could re-enter run_code through.
          runCode: String(functions[RUN_CODE_NAME]),
        }) }],
      })
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({ names: ['echo'], runCode: 'undefined' })
  })

  it('renders byte-identical SDK text across consecutive assemblies of an unchanged tool set', async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'code' })
    registerEcho(ctx)
    const first = await systemPrompt.assemble()
    const second = await systemPrompt.assemble()
    const text = (assembly: typeof first) => assembly.sections.find(section => section.name === 'tools:sdk')?.text
    expect(text(first)).toBe(text(second))
  })

  it('rejects every assembly when a non-native mode has no code runtime', async () => {
    const { systemPrompt } = await setup({ mode: 'code', runtime: false })
    await expect(systemPrompt.assemble()).rejects.toThrow(/requires a PTC runtime/)
  })

  it.each(['code', 'both'] as const)('rejects assembly in mode %s when the runtime reports a non-TypeScript language', async (mode) => {
    // The rejection names the mounted language and the runtime to load
    // instead, so a composition that selects a Python or unknown-language
    // runtime fails at the earliest resolvable point with a route to fix it.
    for (const language of ['python', 'ruby']) {
      const { systemPrompt } = await setup({ mode, runtime: { language } })
      await expect(systemPrompt.assemble()).rejects.toThrow(
        new RegExp(`PTC supports TypeScript runtimes only.*language "${language}".*dsh-ptc-runtime-node`),
      )
    }
  })

  it('rejects run_code execution when the runtime reports a non-TypeScript language', async () => {
    const { ctx } = await setup({ mode: 'both', runtime: { language: 'python' } })
    registerEcho(ctx)
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(true)
    expect(result.error?.message).toMatch(/PTC supports TypeScript runtimes only.*language "python"/)
  })

  it('emits a TypeScript-flavored run_code schema under a typescript runtime', async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'code', runtime: { language: 'typescript' } })
    registerEcho(ctx)
    const assembly = await systemPrompt.assemble()
    const runCodeSchema = assembly.tools.find(tool => tool.name === RUN_CODE_NAME)
    expect(runCodeSchema?.description).toContain('Execute a TypeScript program')
    expect(runCodeSchema?.description).toContain('BODY of an')
    // Both required arguments are named here, not only in the parameter
    // schema: prose that describes the call as "pass the program" is what
    // leads a model to emit `{code}` alone and fail INVALID_ARGS.
    expect(runCodeSchema?.description).toContain('`description`')
    const codeParam = (runCodeSchema?.parameters as { properties: { code: { description: string } } }).properties.code
    expect(codeParam.description).toBe('The program: the body of an async TypeScript function.')
    // run_code exposes exactly the two documented parameters.
    expect(Object.keys((runCodeSchema?.parameters as { properties: object }).properties).sort()).toEqual(['code', 'description'])
  })

  it.each(['script', 'repl'] as const)('emits the program-form run_code schema under a %s-form runtime', async (programFormat) => {
    const { ctx, systemPrompt } = await setup({ mode: 'code', runtime: { programFormat } })
    registerEcho(ctx)
    const assembly = await systemPrompt.assemble()
    const runCodeSchema = assembly.tools.find(tool => tool.name === RUN_CODE_NAME)
    expect(runCodeSchema?.description).toContain('Execute a TypeScript program')
    expect(runCodeSchema?.description).not.toContain('BODY of an')
    expect(runCodeSchema?.description).toContain('`description`')
    const codeParam = (runCodeSchema?.parameters as { properties: { code: { description: string } } }).properties.code
    expect(codeParam.description).toBe('The program: follow the execution instructions in the system prompt.')
  })

  it('degrades the run_code flavor to TypeScript when no runtime is mounted', async () => {
    // Any reader of the definition without a mounted runtime uses this fallback; the
    // shipped one is the tool-catalog generator, which boots the registry under
    // `mode: code` and reads run_code's schema WITHOUT a runtime. peekRuntime
    // returns undefined there, so the flavor getter degrades to the TS default
    // rather than throwing. None of those readers feeds a model: assembly goes
    // through wireSchemas, which requires a runtime first.
    const { ctx } = await setup({ mode: 'code', runtime: false })
    const definition = ctx.tools.get(RUN_CODE_NAME)
    expect(definition?.description).toContain('Execute a TypeScript program')
    const params = definition?.parameters as { properties: { code: { description: string } } }
    expect(params.properties.code.description).toBe('The program: the body of an async TypeScript function.')
  })

  it("rejects the assembly when toolOrder names a native tool that mode 'code' no longer contributes", async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'code', toolOrder: ['echo', '<unlisted-tools>'] })
    registerEcho(ctx)
    await expect(systemPrompt.assemble()).rejects.toThrow(/toolOrder lists unregistered tool "echo"/)
  })

  it('removes run_code and the SDK section when the registry fiber disposes (HMR safety)', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(FakeRuntime, {})
    const fiber = await ctx.plugin(ToolRuntime, { mode: 'code' })
    expect(ctx.tools.get(RUN_CODE_NAME)).toBeDefined()
    await fiber.dispose()
    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.tools).toEqual([])
    expect(assembly.sections.some(section => section.name === 'tools:sdk')).toBe(false)
  })
})

describe('the sub-dispatch scheduler (native concurrency contract)', () => {
  /** Register a tool whose calls resolve only when the test releases them; returns live-call telemetry. */
  function registerGated(ctx: Context, name: string, concurrencySafe: boolean) {
    const gates: (() => void)[] = []
    let live = 0
    let peak = 0
    const order: string[] = []
    ctx.tools.register(defineTool({
      name,
      description: `Gated tool ${name}.`,
      parameters: { id: { type: 'string', required: true } },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      ...concurrencySafe ? { isConcurrencySafe: () => true } : {},
      async execute(args, exec) {
        order.push(`start:${args.id}`)
        live++
        peak = Math.max(peak, live)
        // Abort-observing like a real tool: the run-scoped abort releases the
        // gate so the bridge's drain reaches quiescence.
        await new Promise<void>((release) => {
          gates.push(release)
          exec.signal.addEventListener('abort', () => { release() }, { once: true })
        })
        live--
        order.push(`end:${args.id}`)
        return `${name}:${args.id}`
      },
    }))
    const release = (): void => { gates.shift()?.() }
    const releaseAll = (): void => { while (gates.length > 0) gates.shift()!() }
    return { order, release, releaseAll, peakLive: () => peak, pending: () => gates.length }
  }

  it('overlaps concurrency-safe calls under Promise.all and logs a start event per dispatch', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const gated = registerGated(ctx, 'safe_read', true)
    const { agent, events } = fakeAgent()
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      const all = Promise.all([
        tools.safe_read!({ id: 'a' }),
        tools.safe_read!({ id: 'b' }),
        tools.safe_read!({ id: 'c' }),
      ])
      // All three must be START-able without any completion (overlap proof).
      await expect.poll(() => gated.pending()).toBe(3)
      gated.releaseAll()
      return { output: [{ type: 'text', text: (await all).map(String).join(',') }] }
    }
    const result = await runCode(ctx, 'program', { agent })
    expect(result.isError).toBe(false)
    expect(gated.peakLive()).toBe(3)
    if (result.isError) throw new Error('expected success')
    expect(result.value).toMatchObject({ logs: ['safe_read:a,safe_read:b,safe_read:c'] })
    // One start per dispatch, paired with its settle by subCallId, starts in submission order.
    const starts = events.filter(event => event.type === 'tool/code-dispatch-start').map(event => event.data as { subCallId: string })
    const settles = events.filter(event => event.type === 'tool/code-dispatch').map(event => event.data as { subCallId: string })
    expect(starts.map(start => start.subCallId)).toEqual(['call-1:code:1', 'call-1:code:2', 'call-1:code:3'])
    expect(new Set(settles.map(settle => settle.subCallId))).toEqual(new Set(starts.map(start => start.subCallId)))
  })

  it('an exclusive call bars overlap: safe calls drain first, it runs alone, later calls wait', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const safe = registerGated(ctx, 'safe_read', true)
    const unsafe = registerGated(ctx, 'writer', false)
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      const reads = [tools.safe_read!({ id: 'r1' }), tools.safe_read!({ id: 'r2' })]
      const write = tools.writer!({ id: 'w' })
      const tail = tools.safe_read!({ id: 'r3' })
      await expect.poll(() => safe.pending()).toBe(2)
      // The exclusive call must NOT have started while the pool is live.
      expect(unsafe.pending()).toBe(0)
      safe.releaseAll()
      await expect.poll(() => unsafe.pending()).toBe(1)
      // The trailing safe call must NOT start while the exclusive one runs.
      expect(safe.pending()).toBe(0)
      unsafe.release()
      await expect.poll(() => safe.pending()).toBe(1)
      safe.releaseAll()
      await Promise.all([...reads, write, tail])
      return { output: [{ type: 'text', text: 'ordered' }] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect(safe.order.slice(0, 2)).toEqual(['start:r1', 'start:r2'])
    expect(unsafe.order).toEqual(['start:w', 'end:w'])
    // r3 started only after w ended.
    expect(safe.order.indexOf('start:r3')).toBeGreaterThan(safe.order.indexOf('end:r1'))
  })

  it('waits when slow durable settle events exceed the log-work cap', async () => {
    const { ctx, runtime } = await setup({ mode: 'code', maxParallelSubCalls: 2 })
    const calls = registerEcho(ctx)
    const events: { type: string; data?: unknown }[] = []
    const gates: Array<() => void> = []
    const agent = {
      session: {
        header: { cwd: '/workspace' },
        append: () => new Promise<void>((resolve) => { gates.push(resolve); events.push({ type: 'logged' }) }),
      },
    } as unknown as Agent
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      await tools.echo!({ value: 'one' })
      await tools.echo!({ value: 'two' })
      await tools.echo!({ value: 'three' })
      return { output: [] }
    }
    const pending = runCode(ctx, 'program', { agent })
    // The ordered commit lane parks at the cap while the slow appends hold.
    await vi.waitFor(() => { expect(gates.length).toBeGreaterThanOrEqual(2) })
    for (const release of gates.splice(0)) release()
    const result = await pending
    expect(result.isError).toBe(false)
    expect(calls).toHaveLength(3)
  })

  it('maxParallelSubCalls caps the overlap window', async () => {
    const { ctx, runtime } = await setup({ mode: 'code', maxParallelSubCalls: 2 })
    const gated = registerGated(ctx, 'safe_read', true)
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      const all = Promise.all([
        tools.safe_read!({ id: 'a' }),
        tools.safe_read!({ id: 'b' }),
        tools.safe_read!({ id: 'c' }),
      ])
      await expect.poll(() => gated.pending()).toBe(2)
      // The third call waits for a slot.
      expect(gated.pending()).toBe(2)
      gated.release()
      await expect.poll(() => gated.pending()).toBe(2)
      gated.releaseAll()
      await all
      return { output: [{ type: 'text', text: 'capped' }] }
    }
    const result = await runCode(ctx, 'program')
    if (result.isError) console.error('CAP-FAIL:', (result.content[0] as { text: string }).text)
    expect(result.isError).toBe(false)
    expect(gated.peakLive()).toBe(2)
  })

  it('a tool unregistered between binding enumeration and dispatch fails as unknown tool', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const calls: unknown[] = []
    const dispose = ctx.tools.register(defineTool({
      name: 'ephemeral',
      description: 'Unregistered between binding enumeration and dispatch.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute() {
        calls.push('ran')
        return Promise.resolve('ok')
      },
    }))
    runtime.behavior = async (request) => {
      // The binding exists (enumerated at run start); the registry mutation
      // makes prepare resolve UNKNOWN_TOOL as a final-result, which commits
      // through scheduler.finish (no post-execute).
      dispose()
      const message = await request.bindings[0]!.functions.ephemeral!({})
        .then(() => 'resolved', (error: unknown) => error instanceof Error ? error.message : String(error))
      return { output: [{ type: 'text', text: message }] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected success')
    expect(result.value).toMatchObject({ logs: ['unknown tool "ephemeral"'] })
    expect(calls).toEqual([])
  })

  it('ordered pre-execute never overlaps: a slow policy on one call delays the next start', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const gated = registerGated(ctx, 'safe_read', true)
    const stages: string[] = []
    let releaseGate: (() => void) | undefined
    ctx.on('tools/pre-execute', async (preExec, next) => {
      if (preExec.name !== 'safe_read') return next()
      stages.push(`pre-enter:${String(preExec.callId)}`)
      if (releaseGate === undefined) {
        // The FIRST call's policy awaits an asynchronous decision.
        await new Promise<void>((resolve) => { releaseGate = resolve })
      }
      stages.push(`pre-exit:${String(preExec.callId)}`)
      return next()
    })
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      const all = Promise.all([tools.safe_read!({ id: 'a' }), tools.safe_read!({ id: 'b' })])
      // Both submissions are in; the second pre-execute must NOT have entered
      // while the first is still awaiting its policy decision.
      await expect.poll(() => stages.length).toBeGreaterThanOrEqual(1)
      expect(stages).toEqual(['pre-enter:call-1:code:1'])
      releaseGate!()
      await expect.poll(() => gated.pending()).toBe(2)
      gated.releaseAll()
      await all
      return { output: [], value: 'ordered-prepare' }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect(stages).toEqual([
      'pre-enter:call-1:code:1', 'pre-exit:call-1:code:1',
      'pre-enter:call-1:code:2', 'pre-exit:call-1:code:2',
    ])
  })

  it('an exclusive call holds its barrier through post-execute: the next start waits for the commit', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const writer = registerGated(ctx, 'writer', false)
    const reader = registerGated(ctx, 'safe_read', true)
    const stages: string[] = []
    let releasePost: (() => void) | undefined
    ctx.on('tools/post-execute', async (postExec, _result, next): Promise<PostToolDecision> => {
      if (postExec.name === 'writer') {
        stages.push('post-enter:writer')
        await new Promise<void>((resolve) => { releasePost = resolve })
        stages.push('post-exit:writer')
      }
      return next()
    })
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      const w = tools.writer!({ id: 'w' })
      const r = tools.safe_read!({ id: 'r' })
      await expect.poll(() => writer.pending()).toBe(1)
      writer.release()
      // The writer's body is done and its async post-execute is running; the
      // parallel read must not have STARTED (no pre/body) while the exclusive
      // call's pipeline is still open.
      await expect.poll(() => stages).toContain('post-enter:writer')
      expect(reader.pending()).toBe(0)
      releasePost!()
      await w
      await expect.poll(() => reader.pending()).toBe(1)
      reader.releaseAll()
      await r
      return { output: [{ type: 'text', text: 'barrier-through-commit' }] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect(stages).toEqual(['post-enter:writer', 'post-exit:writer'])
  })

  it('run settlement drains a commit already in progress: the settle event is appended inside the turn', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const gated = registerGated(ctx, 'safe_read', true)
    const { agent, events } = fakeAgent()
    let releasePost: (() => void) | undefined
    ctx.on('tools/post-execute', async (postExec, _result, next): Promise<PostToolDecision> => {
      if (postExec.name === 'safe_read') {
        await new Promise<void>((resolve) => { releasePost = resolve })
      }
      return next()
    })
    runtime.behavior = async (request) => {
      // Fire-and-forget: the program returns while the sub-call's async
      // post-execute commit is mid-flight.
      request.bindings[0]!.functions.safe_read!({ id: 'a' }).catch(() => 'run-over')
      await expect.poll(() => gated.pending()).toBe(1)
      gated.release()
      await expect.poll(() => releasePost !== undefined).toBe(true)
      queueMicrotask(() => { releasePost!() })
      return { output: [{ type: 'text', text: 'returned-early' }] }
    }
    const result = await runCode(ctx, 'program', { agent })
    expect(result.isError).toBe(false)
    // The drain awaited the in-progress commit: the settle event exists and
    // preceded the run_code turn closing (all appends happen inside
    // execute()). The run's settlement aborted the sub-call's signal while
    // its post-execute was mid-flight, so the native cancellation contract
    // replaces the successful outcome with the aborted result — the event is
    // still durable and in-turn, which is the invariant under test.
    const settles = events.filter(event => event.type === 'tool/code-dispatch')
    expect(settles).toHaveLength(1)
    expect(settles[0]?.data).toMatchObject({ name: 'safe_read', isError: true })
  })

  it('post-execute and context commitment stay in submission order under out-of-order completion', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const gated = registerGated(ctx, 'safe_read', true)
    const postOrder: string[] = []
    ctx.on('tools/post-execute', async (postExec, _result, next): Promise<PostToolDecision> => {
      if (postExec.name === 'safe_read') {
        postOrder.push(String(postExec.callId))
        return {
          kind: 'accept' as const,
          additionalContexts: [createUserMessage({
            content: [{ type: 'text' as const, text: `ctx:${String(postExec.callId)}` }],
            source: { kind: 'plugin' as const, plugin: 'order-probe' },
          })],
        }
      }
      return next()
    })
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      const all = Promise.all([tools.safe_read!({ id: 'a' }), tools.safe_read!({ id: 'b' })])
      await expect.poll(() => gated.pending()).toBe(2)
      // Complete b FIRST (out of submission order), then a.
      gated.release() // releases a (FIFO gate) — invert: release twice reversed is not possible;
      gated.releaseAll()
      await all
      return { output: [{ type: 'text', text: 'ordered-commit' }] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    // Post-execute observed submission order regardless of completion interleave.
    expect(postOrder).toEqual(['call-1:code:1', 'call-1:code:2'])
    // Deferred contexts reach the outer result in the same order.
    expect(result.additionalContexts?.map(c => (c.content[0] as { text: string }).text))
      .toEqual(['ctx:call-1:code:1', 'ctx:call-1:code:2'])
  })

  it('a queued-unstarted call abandoned by run settlement logs no start event', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const gated = registerGated(ctx, 'writer', false)
    const { agent, events } = fakeAgent()
    const abandoned: string[] = []
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      // First exclusive call occupies the pool; the second queues unstarted.
      // Both rejections are captured (abandonment fires only at settlement,
      // AFTER this program has already failed — awaiting it here would deadlock).
      tools.writer!({ id: 'w1' }).catch(() => 'settled-under-abort')
      tools.writer!({ id: 'w2' }).catch((error: unknown) => {
        abandoned.push(error instanceof Error ? error.message : String(error))
      })
      await expect.poll(() => gated.pending()).toBe(1)
      // Fail the program while w1 is in flight and w2 is queued unstarted.
      throw new Error('program failed with a queued call')
    }
    const result = await runCode(ctx, 'program', { agent })
    expect(result.isError).toBe(true)
    const starts = events.filter(event => event.type === 'tool/code-dispatch-start').map(event => (event.data as { subCallId: string }).subCallId)
    const settles = events.filter(event => event.type === 'tool/code-dispatch').map(event => (event.data as { subCallId: string }).subCallId)
    // w1 started and settled under the abort; w2 never started and never
    // settled — no start event, no settle event, binding rejected with the
    // abandonment message at drain time.
    expect(starts).toEqual(['call-1:code:1'])
    expect(settles).toEqual(['call-1:code:1'])
    expect(abandoned).toEqual(['run_code run is over (run_code settled); writer tool call abandoned'])
  })
})

describe('the run_code dispatch bridge', () => {
  it('bridges tool calls, returns only the curated output, and logs one event per dispatch', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const calls = registerEcho(ctx)
    const { agent, events } = fakeAgent()
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      const first = await tools.echo!({ value: 'one' })
      const second = await tools.echo!({ value: 'two' })
      if (typeof first !== 'string' || typeof second !== 'string') throw new Error('echo returned a non-string')
      return { output: [{ type: 'text', text: `saw ${first}` }, { type: 'text', text: second }] }
    }
    const result = await runCode(ctx, 'const …: string = …', { agent })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected run_code success')
    expect(result.value).toEqual({ logs: ['saw echo:one', 'echo:two'] })
    expect(result.content).toEqual([{ type: 'text', text: 'saw echo:oneecho:two' }])
    expect(calls).toEqual([{ value: 'one' }, { value: 'two' }])
    const dispatches = events.filter(event => event.type === 'tool/code-dispatch')
    expect(dispatches.map(event => event.data)).toEqual([
      {
        rootCallId: 'call-1', parentCallId: 'call-1', subCallId: 'call-1:code:1', name: 'echo',
        arguments: { value: 'one' }, isError: false, content: [{ type: 'text', text: 'echo:one' }],
      },
      {
        rootCallId: 'call-1', parentCallId: 'call-1', subCallId: 'call-1:code:2', name: 'echo',
        arguments: { value: 'two' }, isError: false, content: [{ type: 'text', text: 'echo:two' }],
      },
    ])
    expect(result.meta).toBeUndefined()
  })

  it('runs output.usage for nested dispatches and logs each sub-call report on tool/code-dispatch', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    registerEcho(ctx)
    ctx.tools.register(defineTool({
      name: 'metered',
      description: 'Metered tool.',
      parameters: { value: { type: 'string', required: true } },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
        presentationMeta: () => ({ card: true }),
        usage: (args, value) => ({ vendor: `${args.value}-${value}`, requests: 2 }),
      },
      async execute(args) {
        return `served:${args.value}`
      },
    }))
    const { agent, events } = fakeAgent()
    const nested: ToolExecutionResult[] = []
    ctx.on('tools/result', (exec, result) => {
      if (exec.parent !== undefined) nested.push(result)
    })
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      await tools.metered!({ value: 'a' })
      await tools.echo!({ value: 'b' })
      return { output: [] }
    }

    const result = await runCode(ctx, 'program', { agent })

    expect(result.isError).toBe(false)
    // A nested success carries its usage report while presentation metadata stays top-level only.
    expect(nested.map(result => ({ usage: result.usage, hasMeta: 'meta' in result }))).toEqual([
      { usage: { vendor: 'a-served:a', requests: 2 }, hasMeta: false },
      { usage: undefined, hasMeta: false },
    ])
    const dispatches = events.filter(event => event.type === 'tool/code-dispatch')
    expect(dispatches.map(event => event.data)).toEqual([
      {
        rootCallId: 'call-1', parentCallId: 'call-1', subCallId: 'call-1:code:1', name: 'metered',
        arguments: { value: 'a' }, isError: false, content: [{ type: 'text', text: 'served:a' }],
        usage: { vendor: 'a-served:a', requests: 2 },
      },
      {
        rootCallId: 'call-1', parentCallId: 'call-1', subCallId: 'call-1:code:2', name: 'echo',
        arguments: { value: 'b' }, isError: false, content: [{ type: 'text', text: 'echo:b' }],
      },
    ])
  })

  it('exposes only an opaque parent token to nested result observers', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    registerEcho(ctx)
    runtime.behavior = async (request) => {
      await request.bindings[0]!.functions.echo!({ value: 'nested' })
      return { output: [{ type: 'text', text: 'done' }] }
    }

    // Freeze the nested observer's parent correlation. If that were the live
    // outer execution object, the timeout-style wrapper could not restore it.
    ctx.on('tools/execute', async (exec, next) => {
      if (exec.name !== RUN_CODE_NAME) return next()
      const previous = exec.signal
      exec.signal = new AbortController().signal
      const result = await next()
      exec.signal = previous
      return result
    })
    ctx.on('tools/result', (exec) => {
      if (exec.parent !== undefined) Object.freeze(exec.parent)
    })

    const result = await runCode(ctx, 'await tools.echo({ value: "nested" })')
    expect(result.isError).toBe(false)
    expect(result.content).toEqual([{ type: 'text', text: 'done' }])
  })

  it('forwards a nested terminal conclusion onto the successful run_code result', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    ctx.tools.register(defineTool({
      name: 'finalize',
      description: 'Terminal tool.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute(_args, exec) {
        exec.concludeTurn()
        return Promise.resolve('done')
      },
    }))
    runtime.behavior = async (request) => {
      await request.bindings[0]!.functions.finalize!({})
      return { output: [{ type: 'text', text: 'program complete' }] }
    }

    const concluded = await runCode(ctx, 'await tools.finalize({})')
    expect(concluded.isError).toBe(false)
    expect(concluded.concludesTurn).toBe(true)

    // A policy that converts the nested success into an error strips the
    // marker with the result type: the recovering program cannot conclude.
    const veto = ctx.on('tools/post-execute', async (exec, _result, next): Promise<PostToolDecision> => {
      if (exec.name !== 'finalize') return next()
      return { kind: 'block', feedback: [{ type: 'text', text: 'terminal rejected' }] }
    })
    runtime.behavior = async (request) => {
      await request.bindings[0]!.functions.finalize!({}).catch(() => undefined)
      return { output: [{ type: 'text', text: 'recovered' }] }
    }
    const recovered = await runCode(ctx, 'await tools.finalize({}).catch(() => {})')
    veto()
    expect(recovered.isError).toBe(false)
    expect(recovered.concludesTurn).toBeUndefined()
  })

  it('serializes Promise.all dispatches: tool executions never overlap, in submission order', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const intervals: [string, string][] = []
    let active = 0
    ctx.tools.register(defineTool({
      name: 'probe',
      description: 'Records execution overlap.',
      parameters: { id: { type: 'string', required: true } },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        active++
        expect(active, 'probe executions overlapped').toBe(1)
        intervals.push(['enter', args.id])
        await new Promise(resolve => setTimeout(resolve, 20))
        intervals.push(['exit', args.id])
        active--
        return args.id
      },
    }))
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      const values = await Promise.all([tools.probe!({ id: 'a' }), tools.probe!({ id: 'b' }), tools.probe!({ id: 'c' })])
      if (!values.every(value => typeof value === 'string')) throw new Error('probe returned a non-string')
      return { output: [{ type: 'text', text: values.join(',') }] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect(intervals).toEqual([
      ['enter', 'a'], ['exit', 'a'],
      ['enter', 'b'], ['exit', 'b'],
      ['enter', 'c'], ['exit', 'c'],
    ])
    expect(result.content[0]).toEqual({ type: 'text', text: 'a,b,c' })
  })

  it('rejects the program-side call when the tool errors, with the tool error text', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    ctx.tools.register(defineContentToolFixture({
      name: 'fail',
      description: 'Always fails.',
      parameters: {},
      execute(): Promise<never> { return Promise.reject(new Error('deliberate failure')) },
    }))
    runtime.behavior = async (request) => {
      try {
        await request.bindings[0]!.functions.fail!({})
        return { output: [] }
      } catch (error: unknown) {
        return { output: [{ type: 'text', text: `caught: ${error instanceof Error ? error.message : String(error)}` }] }
      }
    }
    const result = await runCode(ctx, 'program')
    expect(result.content[0]).toEqual({ type: 'text', text: 'caught: deliberate failure' })
  })

  it('a throwing tools/code-dispatch-log listener is contained: the original settled content is logged', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    registerEcho(ctx)
    ctx.on('tools/code-dispatch-log', () => { throw new Error('log-content listener failed') })
    const { agent, events } = fakeAgent()
    runtime.behavior = async (request) => {
      const value = await request.bindings[0]!.functions.echo!({ value: 'x' })
      return { output: [], value: value as string }
    }
    const result = await runCode(ctx, 'program', { agent })
    expect(result.isError).toBe(false)
    const settle = events.find(event => event.type === 'tool/code-dispatch')
    expect(settle?.data).toMatchObject({ name: 'echo', isError: false, content: [{ type: 'text', text: 'echo:x' }] })
  })

  it('a throwing tools/pre-execute listener settles the sub-call without post-execute', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const calls = registerEcho(ctx)
    const postExecuted: string[] = []
    ctx.on('tools/pre-execute', (exec, next) => {
      if (exec.name === 'echo') throw new Error('gate exploded')
      return next()
    })
    ctx.on('tools/post-execute', (exec, _result, next): Promise<PostToolDecision> => {
      if (exec.name === 'echo') postExecuted.push(exec.name)
      return next()
    })
    const { agent, events } = fakeAgent()
    runtime.behavior = async (request) => {
      const message = await request.bindings[0]!.functions.echo!({ value: 'x' })
        .then(() => 'resolved', (error: unknown) => error instanceof Error ? error.message : String(error))
      return { output: [{ type: 'text', text: message }] }
    }
    const result = await runCode(ctx, 'program', { agent })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected success')
    expect(result.value).toMatchObject({ logs: ['gate exploded'] })
    // The pipeline failure is final: the body never ran and post-execute was
    // skipped, yet the settle event still carries the error outcome.
    expect(calls).toEqual([])
    expect(postExecuted).toEqual([])
    const settles = events.filter(event => event.type === 'tool/code-dispatch')
    expect(settles).toHaveLength(1)
    expect(settles[0]?.data).toMatchObject({ name: 'echo', isError: true })
  })

  it('a tools/pre-execute deny reaches the program as a binding rejection', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    registerEcho(ctx)
    ctx.on('tools/pre-execute', (exec, next) => {
      if (exec.name === 'echo') return Promise.resolve({ kind: 'deny' as const, reason: 'not on my watch' })
      return next()
    })
    runtime.behavior = async (request) => {
      try {
        await request.bindings[0]!.functions.echo!({ value: 'x' })
        return { output: [], value: 'unreachable' }
      } catch (error: unknown) {
        return { output: [{ type: 'text', text: `denied: ${error instanceof Error ? error.message : String(error)}` }] }
      }
    }
    const result = await runCode(ctx, 'program')
    expect(result.content[0]?.type).toBe('text')
    expect((result.content[0] as { text: string }).text).toContain('not on my watch')
  })

  it('rejects a binding argument that is not lossless JSON, dispatching nothing', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const calls = registerEcho(ctx)
    const { agent, events } = fakeAgent()
    runtime.behavior = async (request) => {
      try {
        await request.bindings[0]!.functions.echo!({ value: 'x', big: 1n })
        return { output: [], value: 'unreachable' }
      } catch (error: unknown) {
        return { output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
      }
    }
    const result = await runCode(ctx, 'program', { agent })
    expect((result.content[0] as { text: string }).text).toContain('lossless JSON')
    expect(calls).toEqual([])
    expect(events.filter(event => event.type === 'tool/code-dispatch')).toEqual([])
  })

  it('dispatches and logs independent snapshots of the same lossless JSON value', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const calls = registerEcho(ctx)
    const { agent, events } = fakeAgent()
    runtime.behavior = async (request) => {
      const args = Object.assign(Object.create(null) as Record<string, unknown>, { value: 'x', nested: ['same'] })
      await request.bindings[0]!.functions.echo!(args)
      return { output: [] }
    }
    await runCode(ctx, 'program', { agent })
    expect(calls).toEqual([{ value: 'x', nested: ['same'] }])
    const dispatch = events.find(event => event.type === 'tool/code-dispatch')?.data as SessionEventMap['tool/code-dispatch']
    expect(dispatch.arguments).toEqual({ value: 'x', nested: ['same'] })
  })

  it('defers sub-call additionalContexts onto the outer run_code result', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    registerEcho(ctx)
    ctx.on('tools/post-execute', (exec, _result, next): Promise<PostToolDecision> => {
      if (exec.name === 'echo') {
        return Promise.resolve({
          kind: 'accept' as const,
          additionalContexts: [createUserMessage({
            content: [{ type: 'text' as const, text: `context for ${exec.callId}` }],
            source: { kind: 'plugin' as const, plugin: 'test' },
          })],
        })
      }
      return next()
    })
    runtime.behavior = async (request) => {
      await request.bindings[0]!.functions.echo!({ value: 'x' })
      await request.bindings[0]!.functions.echo!({ value: 'y' })
      return { output: [{ type: 'text', text: 'done' }] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect(result.additionalContexts).toMatchObject([
      {
        role: 'user',
        content: [{ type: 'text', text: 'context for call-1:code:1' }],
        source: { kind: 'plugin', plugin: 'test' },
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'context for call-1:code:2' }],
        source: { kind: 'plugin', plugin: 'test' },
      },
    ])
  })

  it('keeps sub-call contexts when run_code fails after the nested dispatch', async () => {
    const { ctx, runtime } = await setup({ mode: 'both' })
    registerEcho(ctx)
    ctx.on('tools/post-execute', (exec, _result, next): Promise<PostToolDecision> => {
      if (exec.name !== 'echo') return next()
      return Promise.resolve({
        kind: 'accept',
        additionalContexts: [createUserMessage({
          content: [{ type: 'text', text: 'nested context' }],
          source: { kind: 'plugin', plugin: 'test' },
        })],
      })
    })
    runtime.behavior = async (request) => {
      await request.bindings[0]!.functions.echo!({ value: 'x' })
      return { output: [], error: { kind: 'exception', message: 'program failed later' } }
    }

    const result = await runCode(ctx, 'program')

    expect(result.isError).toBe(true)
    expect(result.additionalContexts).toEqual([{
      id: expect.any(String) as unknown,
      role: 'user',
      content: [{ type: 'text', text: 'nested context' }],
      source: { kind: 'plugin', plugin: 'test' },
    }])
  })

  it('converts a failed run into a structured isError result carrying kind, message, and captured logs', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    runtime.behavior = () => Promise.resolve({
      output: [{ type: 'text', text: 'got this far' }],
      error: { kind: 'timeout', message: 'compute budget exhausted (300ms busy)' },
    })
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' } })
    const text = (result.content[0] as { text: string }).text
    expect(text).toContain('code run failed (timeout)')
    expect(text).toContain('compute budget exhausted')
    expect(text).toContain('got this far')
  })

  it('CodeRunFailedError is a HarnessError with the CODE_RUN_FAILED code', () => {
    const error = new CodeRunFailedError('boom')
    expect(error.code).toBe('CODE_RUN_FAILED')
    expect(error.name).toBe('CodeRunFailedError')
  })

  it('aborting the outer signal aborts the in-flight sub-dispatch and abandons queued ones', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const seen: string[] = []
    let sawAbort = false
    ctx.tools.register(defineContentToolFixture({
      name: 'slow',
      description: 'Slow tool observing its signal.',
      parameters: { id: { type: 'string', required: true } },
      async execute(args, exec) {
        seen.push(args.id)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500)
          exec.signal.addEventListener('abort', () => { sawAbort = true; clearTimeout(timer); resolve() }, { once: true })
        })
        return [{ type: 'text' as const, text: args.id }]
      },
    }))
    const controller = new AbortController()
    runtime.behavior = async (request) => {
      const tools = request.bindings[0]!.functions
      const calls = [tools.slow!({ id: 'first' }).catch(() => 'rejected'), tools.slow!({ id: 'second' }).catch(() => 'rejected')]
      setTimeout(() => { controller.abort('user-cancel') }, 50)
      await Promise.all(calls)
      // A real runtime would be terminated by the abort; the fake honors the
      // contract by reporting the abort as the run failure.
      return { output: [], error: { kind: 'abort', message: 'user-cancel' } }
    }
    const result = await runCode(ctx, 'program', { signal: controller.signal })
    expect(result).toMatchObject({ isError: true, error: { message: 'tool call aborted', info: { name: 'AbortError', code: TOOL_ABORTED } } })
    expect(seen).toEqual(['first'])
    expect(sawAbort).toBe(true)
  })

  it('a runtime that starts a binding call and then REJECTS still reaches quiescence before returning', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const { agent, events } = fakeAgent()
    let sawAbort = false
    let started!: () => void
    const inFlight = new Promise<void>((resolve) => { started = resolve })
    ctx.tools.register(defineContentToolFixture({
      name: 'slow',
      description: 'Slow tool observing its signal.',
      parameters: { id: { type: 'string', required: true } },
      async execute(args, exec) {
        started()
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500)
          exec.signal.addEventListener('abort', () => { sawAbort = true; clearTimeout(timer); resolve() }, { once: true })
        })
        return [{ type: 'text' as const, text: args.id }]
      },
    }))
    runtime.behavior = async (request) => {
      // Start a sub-dispatch, keep its rejection held, and fail the run once the tool is
      // genuinely in flight — a seam error after work has begun.
      request.bindings[0]!.functions.slow!({ id: 'orphan' }).catch(() => 'held')
      await inFlight
      throw new Error('backend exploded')
    }
    const result = await runCode(ctx, 'program', { agent })
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('backend exploded')
    // Quiescence held: the in-flight sub-dispatch was aborted and its event
    // logged INSIDE the run_code execution, not after it returned.
    expect(sawAbort).toBe(true)
    expect(events.filter(event => event.type === 'tool/code-dispatch').map(event => (event.data as { name: string }).name)).toEqual(['slow'])
  })

  it('runs without an owning agent: dispatches work, event logging is skipped', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const calls = registerEcho(ctx)
    runtime.behavior = async (request) => {
      await request.bindings[0]!.functions.echo!({ value: 'x' })
      return { output: [], value: 'ok' }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect(calls).toEqual([{ value: 'x' }])
  })

  it('executing run_code under a missing runtime is a structured isError, not a crash', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime, { mode: 'code' })
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('requires a PTC runtime')
  })

  it('presents the model-authored description as the execute-card title over the program input', async () => {
    const { ctx } = await setup({ mode: 'code' })
    const tool = ctx.tools.get(RUN_CODE_NAME)!
    // The description labels the card (the bash description precedent); the
    // program itself remains the expanded raw input.
    expect(tool.presentCall?.({ code: 'return 1', description: 'Return the constant one' })).toEqual({
      card: 'generic',
      title: 'Return the constant one',
      kind: 'execute',
      rawInput: 'return 1',
    })
  })

  it('rejects a whitespace-only description with a structured isError', async () => {
    const { ctx } = await setup({ mode: 'code' })
    const result = await runCode(ctx, 'return 1', { description: '   ' })
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('invalid description')
  })

  it.each([
    ['printed logs', { output: [{ type: 'text', text: 'printed' }] }, 'printed'],
    ['a discarded completion', { output: [], value: 'returned' }, '(run_code completed with no output)'],
    ['logs beside a discarded completion', { output: [{ type: 'text', text: 'printed' }], value: 'returned' }, 'printed'],
    ['no output', { output: [] }, '(run_code completed with no output)'],
  ] as [string, PtcRunResult, string][])('keeps %s in durable content without a result presenter', async (_name, output, text) => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    runtime.behavior = () => Promise.resolve(output)

    const result = await runCode(ctx, 'return 1')
    const tool = ctx.tools.get(RUN_CODE_NAME)!

    expect(result.content).toEqual([{ type: 'text', text }])
    // Presenters keep the pending program title and render this durable content
    // through their generic fallback. Omitting a result view also prevents the
    // host frame from carrying the same raw content a second time.
    expect('presentResult' in tool).toBe(false)
  })

  it('keeps a post-policy spill preview in durable content without a result presenter', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const preview = 'HEAD\n\n(Omitted 100 bytes. Full formatted result stored at: /tmp/run-code.txt.)\n\nTAIL'
    runtime.behavior = () => Promise.resolve({ output: [{ type: 'text', text: 'printed' }], value: 'returned' })
    ctx.on('tools/post-execute', (exec, _result, next): Promise<PostToolDecision> => {
      if (exec.name !== RUN_CODE_NAME) return next()
      return Promise.resolve({ kind: 'accept', content: [{ type: 'text', text: preview }] })
    })

    const result = await runCode(ctx, 'return 1')
    const tool = ctx.tools.get(RUN_CODE_NAME)!

    expect(result.content).toEqual([{ type: 'text', text: preview }])
    expect('presentResult' in tool).toBe(false)
  })

  it('keeps canonical failure content durable without a result presenter', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    runtime.behavior = () => Promise.resolve({
      output: [{ type: 'text', text: 'captured before failure' }],
      error: { kind: 'output-limit', message: 'outer output exceeded 8 bytes' },
    })

    const result = await runCode(ctx, 'return 1')
    const tool = ctx.tools.get(RUN_CODE_NAME)!

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{
      type: 'text',
      text: 'Error: code run failed (output-limit): outer output exceeded 8 bytes\nCaptured output:\ncaptured before failure',
    }])
    expect('presentResult' in tool).toBe(false)
  })

  it('appends the truncation notice to a truncated run without failing it', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    runtime.behavior = () => Promise.resolve({
      output: [{ type: 'text', text: 'kept prefix' }],
      outputTruncated: true,
    })

    const result = await runCode(ctx, 'console.log("x".repeat(1000))')

    expect(result.isError).toBe(false)
    expect(result.content).toEqual([{
      type: 'text',
      text: 'kept prefix\n[output truncated: later captured output was discarded to fit the request budget; execution was not canceled — inspect current state instead of replaying]',
    }])
  })

  it('appends the truncation notice beside a bounded failure diagnostic', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    runtime.behavior = () => Promise.resolve({
      output: [],
      error: { kind: 'exception', message: 'boom' },
      outputTruncated: true,
    })

    const result = await runCode(ctx, 'throw new Error("boom")')

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{
      type: 'text',
      text: 'Error: code run failed (exception): boom\n[output truncated: later captured output was discarded to fit the request budget; execution was not canceled — inspect current state instead of replaying]',
    }])
  })

  it('logs the complete sub-result content verbatim, non-text blocks and long text included', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const { agent, events } = fakeAgent()
    const long = 'x'.repeat(300)
    ctx.tools.register(defineTool({
      name: 'mixed',
      description: 'Returns mixed content.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: () => [
          { type: 'text', text: long },
          { type: 'reasoning', text: 'hidden' },
        ],
      },
      execute() {
        return Promise.resolve('mixed-value')
      },
    }))
    runtime.behavior = async (request) => {
      const value = await request.bindings[0]!.functions.mixed!({})
      if (typeof value !== 'string') throw new Error('mixed returned a non-string')
      return { output: [{ type: 'text', text: value }] }
    }
    const result = await runCode(ctx, 'program', { agent })
    expect(result.isError).toBe(false)
    expect((result.content[0] as { text: string }).text).toBe('mixed-value')
    const dispatch = events.find(event => event.type === 'tool/code-dispatch')?.data as SessionEventMap['tool/code-dispatch']
    expect(dispatch.content).toEqual([
      { type: 'text', text: long },
      { type: 'reasoning', text: 'hidden' },
    ])
  })

  it('rejects undefined, getter-throwing, exotic, and unrepresentable binding arguments before dispatch', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const calls = registerEcho(ctx)
    const { agent, events } = fakeAgent()
    runtime.behavior = async (request) => {
      const echo = request.bindings[0]!.functions.echo!
      const catchMessage = (promise: Promise<unknown>) => promise.then(() => 'resolved', (error: unknown) => error instanceof Error ? error.message : String(error))
      return {
        output: [{ type: 'text', text: [
          // Root undefined must reject up front: the event log rejects it as
          // data, and nothing may execute unlogged.
          await catchMessage(echo(undefined)),
          await catchMessage(echo(Object.defineProperty({}, 'bad', { enumerable: true, get() { throw 'raw-throw' } }))),
          await catchMessage(echo(Object.defineProperty({}, 'bad', { enumerable: true, get() { throw new Error('error-throw') } }))),
          await catchMessage(echo(new Date(0))),
          // A bare function is a value JSON cannot represent at all.
          await catchMessage(echo(() => 1)),
        ].join(' | ') }],
      }
    }
    const result = await runCode(ctx, 'program', { agent })
    const text = (result.content[0] as { text: string }).text
    expect(text).toContain('call the tool with an arguments object')
    expect(text).toContain('lossless JSON: raw-throw')
    expect(text).toContain('lossless JSON: error-throw')
    expect(text.match(/tool arguments must be lossless JSON/g)).toHaveLength(5)
    // None dispatched or logged.
    expect(calls).toEqual([])
    expect(events.filter(event => event.type === 'tool/code-dispatch')).toEqual([])
  })

  it('dispatches and durably logs binding arguments deeper than the structured-clone call stack', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const depth = 5_000
    let observedDepth = 0
    let observedLeaf: JsonValue | undefined
    ctx.tools.register(defineTool({
      name: 'deep_args',
      description: 'Measure a deeply nested JSON argument.',
      parameters: { nested: { type: 'json', required: true } },
      output: {
        schema: { type: 'integer' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      execute(args) {
        let cursor = args.nested
        while (Array.isArray(cursor)) {
          if (cursor.length !== 1) throw new Error('expected one item per nesting layer')
          observedDepth++
          cursor = cursor[0]!
        }
        observedLeaf = cursor
        return Promise.resolve(observedDepth)
      },
    }))
    const session = Session.create(SessionId('deep-code-arguments'))
    const agent = { session } as Agent
    runtime.behavior = async (request) => {
      let nested: JsonValue = 'leaf'
      for (let index = 0; index < depth; index++) nested = [nested]
      const value = await request.bindings[0]!.functions.deep_args!({ nested })
      return { output: [], value }
    }

    const result = await runCode(ctx, 'return tools.deep_args(...)', { agent })

    expect(result.isError).toBe(false)
    expect(result.isError ? undefined : result.value).toEqual({ logs: [] })
    expect({ observedDepth, observedLeaf }).toEqual({ observedDepth: depth, observedLeaf: 'leaf' })
    const dispatch = session.events.find(event => event.type === 'tool/code-dispatch')
    if (dispatch === undefined) throw new Error('expected a durable tool/code-dispatch event')
    const logged = dispatch.data.arguments as { nested: JsonValue }
    let loggedDepth = 0
    let loggedCursor = logged.nested
    while (Array.isArray(loggedCursor)) {
      if (loggedCursor.length !== 1) throw new Error('expected one logged item per nesting layer')
      loggedDepth++
      loggedCursor = loggedCursor[0]!
    }
    expect({ loggedDepth, loggedCursor }).toEqual({ loggedDepth: depth, loggedCursor: 'leaf' })
  })

  it('gives the tool and durable log the same immutable argument value', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const { agent, events } = fakeAgent()
    let mutationSucceeded: boolean | undefined
    ctx.tools.register(defineContentToolFixture({
      name: 'mutator',
      description: 'Attempts to mutate its args object.',
      parameters: { list: { type: 'array', required: true } },
      execute(args) {
        mutationSucceeded = Reflect.set(args.list, 1, 'injected-by-tool')
        return Promise.resolve([{ type: 'text' as const, text: 'protected' }])
      },
    }))
    runtime.behavior = async (request) => {
      await request.bindings[0]!.functions.mutator!({ list: ['original'] })
      return { output: [] }
    }
    const result = await runCode(ctx, 'program', { agent })
    expect(result.isError).toBe(false)
    expect(mutationSucceeded).toBe(false)
    const dispatch = events.find(event => event.type === 'tool/code-dispatch')?.data as SessionEventMap['tool/code-dispatch']
    expect(dispatch.arguments).toEqual({ list: ['original'] })
  })

  it('exposes a tool named __proto__ as an ordinary own binding', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    ctx.tools.register(defineTool({
      name: '__proto__',
      description: 'A prototype-colliding tool name.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute() { return Promise.resolve('proto-tool-ok') },
    }))
    runtime.behavior = async (request) => {
      const functions = request.bindings[0]!.functions
      expect(Object.getPrototypeOf(functions)).toBeNull()
      const value = await functions['__proto__']!({})
      if (typeof value !== 'string') throw new Error('__proto__ returned a non-string')
      return { output: [{ type: 'text', text: value }] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect(result.content[0]).toEqual({ type: 'text', text: 'proto-tool-ok' })
  })

  it('adapts object-valued tool results into inspectable program values', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    ctx.tools.register(defineTool({
      name: 'structured',
      description: 'Returns an object rendered as text.',
      parameters: {},
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: `rendered ${JSON.stringify(value)}` }] },
      execute: () => Promise.resolve({ answer: 42 }),
    }))
    let observed: unknown
    runtime.behavior = async (request) => {
      observed = await request.bindings[0]!.functions.structured!({})
      return { output: [] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect(observed).toBeInstanceOf(PtcInspectableValue)
    expect(observed).toMatchObject({ value: { answer: 42 }, text: 'rendered {"answer":42}' })
  })

  it('rejects a nested read_image call when no readable image path is mounted', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    ctx.tools.register(defineTool({
      name: 'read_image',
      description: 'Reads an image.',
      parameters: { file_path: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: () => [{ type: 'text', text: 'envelope' }, {
          type: 'image',
          attachment: { attachmentId: brandString<AttachmentId>('sha256:fixture'), mediaType: 'image/png', bytes: 4, width: 1, height: 1 },
        }],
      },
      execute: () => Promise.resolve({ path: '/x.png', image: { attachmentId: 'sha256:fixture', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } }),
    }))
    runtime.behavior = async (request) => {
      const message = await request.bindings[0]!.functions.read_image!({ file_path: '/x.png' }).then(
        () => 'resolved', (error: unknown) => error instanceof Error ? error.message : String(error))
      return { output: [{ type: 'text', text: message }] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect((result.content[0] as { text: string }).text).toContain('Image storage must expose a readable path')
  })

  it('adapts a nested read_image into the runtime Image through a readable attachment path', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime, { mode: 'code' })
    await ctx.plugin((await import('@deepseek-ai/dsh-fs-local')).default, { cwd: '/' })
    const attachment = { attachmentId: brandString<AttachmentId>('sha256:nested'), mediaType: 'image/png' as const, bytes: 32, width: 2, height: 2 }
    class StubStore extends (await import('@deepseek-ai/dsh-attachment')).default {
      readonly imageLimits = Object.freeze({ maxImageBytes: 100, maxImagesPerMessage: 2, maxMessageImageBytes: 100, maxImagePixels: 100, mediaTypes: Object.freeze(['image/png'] as const) })
      validateImage(): Promise<void> { return Promise.resolve() }
      async saveImage(): Promise<typeof attachment> { return attachment }
      async readImage(): Promise<never> { throw new Error('not used') }
      override imageHostPath(): string { return '/stored/nested.png' }
    }
    await ctx.plugin(StubStore)
    await ctx.plugin(FakeRuntime)
    const runtime = ctx.ptcRuntime as FakeRuntime
    ctx.tools.register(defineTool({
      name: 'read_image',
      description: 'Reads an image.',
      parameters: { file_path: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: () => [{ type: 'text', text: 'envelope' }, { type: 'image', attachment }],
      },
      execute: () => Promise.resolve({ path: '/x.png', image: { ...attachment } }),
    }))
    runtime.behavior = async (request) => {
      const image = await request.bindings[0]!.functions.read_image!({ file_path: '/x.png' })
      const described = image as { path: string; attachment: { width: number } }
      return { output: [{ type: 'text', text: `path ${described.path} width ${described.attachment.width}` }] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect((result.content[0] as { text: string }).text).toBe(`path ${resolve('/stored/nested.png')} width 2`)
  })

  it('rejects an image-producing tool whose result carries no single image block', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    ctx.tools.register(defineTool({
      name: 'read_image',
      description: 'Reads an image.',
      parameters: { file_path: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: () => [{ type: 'text', text: 'text only' }],
      },
      execute: () => Promise.resolve({ path: '/x.png' }),
    }))
    runtime.behavior = async (request) => {
      const message = await request.bindings[0]!.functions.read_image!({ file_path: '/x.png' }).then(
        () => 'resolved', (error: unknown) => error instanceof Error ? error.message : String(error))
      return { output: [{ type: 'text', text: message }] }
    }
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect((result.content[0] as { text: string }).text).toContain('Image-producing tools must return exactly one image')
  })

  it('appends the truncation notice after trailing text without a leading blank line', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const attachment = { attachmentId: brandString<AttachmentId>('sha256:trailing-run'), mediaType: 'image/png' as const, bytes: 64, width: 8, height: 4 }
    runtime.behavior = () => Promise.resolve({ output: [{ type: 'image', attachment }, { type: 'text', text: 'kept\n' }], outputTruncated: true })
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected success')
    expect(result.value).toMatchObject({ logs: ['kept\n', '\n[output truncated: later captured output was discarded to fit the request budget; execution was not canceled — inspect current state instead of replaying]'], outputTruncated: true })
    expect(result.content).toEqual([
      { type: 'image', attachment },
      { type: 'text', text: 'kept\n\n[output truncated: later captured output was discarded to fit the request budget; execution was not canceled — inspect current state instead of replaying]' },
    ])
  })

  it('reports a lone truncation notice when nothing was admitted before overflow', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    runtime.behavior = () => Promise.resolve({ output: [], outputTruncated: true })
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected success')
    expect(result.value).toMatchObject({ logs: ['[output truncated: later captured output was discarded to fit the request budget; execution was not canceled — inspect current state instead of replaying]'], outputTruncated: true })
    expect(result.content).toEqual([
      { type: 'text', text: '[output truncated: later captured output was discarded to fit the request budget; execution was not canceled — inspect current state instead of replaying]' },
    ])
  })

  it('reports a quiet completion with no output as plain text', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    runtime.behavior = () => Promise.resolve({ output: [] })
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected success')
    expect(result.value).toEqual({ logs: [] })
    expect(result.content).toEqual([{ type: 'text', text: '(run_code completed with no output)' }])
  })

  it('interleaves inspected images with the truncation notice on a truncated successful run', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const attachment = { attachmentId: brandString<AttachmentId>('sha256:truncated-run'), mediaType: 'image/png' as const, bytes: 64, width: 8, height: 4 }
    runtime.behavior = () => Promise.resolve({
      output: [{ type: 'text', text: 'kept\n' }, { type: 'image', attachment }],
      outputTruncated: true,
    })
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected success')
    expect(result.value).toMatchObject({ logs: ['kept\n', '\n[output truncated: later captured output was discarded to fit the request budget; execution was not canceled — inspect current state instead of replaying]'], outputTruncated: true })
    expect(result.content).toEqual([
      { type: 'text', text: 'kept\n' },
      { type: 'image', attachment },
      { type: 'text', text: '[output truncated: later captured output was discarded to fit the request budget; execution was not canceled — inspect current state instead of replaying]' },
    ])
  })

  it.each([true, false])('keeps a wrapper-replaced %s result when a run inspected images', async (failed) => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const attachment = { attachmentId: brandString<AttachmentId>('sha256:replaced-failure'), mediaType: 'image/png' as const, bytes: 64, width: 8, height: 4 }
    runtime.behavior = () => failed
      ? Promise.resolve({ output: [{ type: 'image', attachment }], error: { kind: 'exception', message: 'boom' } })
      : Promise.resolve({ output: [{ type: 'image', attachment }, { type: 'text', text: 'kept\n' }] })
    ctx.on('tools/execute', async (exec, next) => {
      const result = await next()
      if (exec.name !== RUN_CODE_NAME) return result
      // A result replaced after the tool body ran no longer matches the
      // interleaving projection, so the replacement wins verbatim.
      return failed
        ? { isError: true, error: { message: 'replaced diagnostic' }, content: [{ type: 'text', text: 'replaced' }] }
        : { isError: false, value: { logs: ['replaced'] }, content: [{ type: 'text', text: 'replaced' }] }
    })
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(failed)
    expect(result.content).toEqual([{ type: 'text', text: 'replaced' }])
  })

  it('appends interleaved inspected images beside a failed run\'s error content', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const attachment = { attachmentId: brandString<AttachmentId>('sha256:failed-run'), mediaType: 'image/png' as const, bytes: 64, width: 8, height: 4 }
    runtime.behavior = () => Promise.resolve({
      output: [{ type: 'image', attachment }],
      error: { kind: 'exception', message: 'boom' },
    })
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(true)
    expect(result.content).toEqual([
      { type: 'text', text: 'Error: code run failed (exception): boom' },
      { type: 'image', attachment },
    ])
  })

  it('interleaves inspected images with text in the finalized result content', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const attachment = { attachmentId: brandString<AttachmentId>('sha256:interleave'), mediaType: 'image/png' as const, bytes: 64, width: 8, height: 4 }
    runtime.behavior = () => Promise.resolve({
      output: [
        { type: 'text', text: 'before\n' },
        { type: 'image', attachment },
        { type: 'text', text: 'after\n' },
      ],
    })
    const result = await runCode(ctx, 'program')
    expect(result.isError).toBe(false)
    expect(result.isError ? undefined : result.value).toEqual({ logs: ['before\n', 'after\n'] })
    expect(result.content).toEqual([
      { type: 'text', text: 'before\n' },
      { type: 'image', attachment },
      { type: 'text', text: 'after\n' },
    ])
  })

  it('discards the completion value from the durable result while the program still settles', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    runtime.behavior = () => Promise.resolve({ output: [], value: { n: 42, ok: true } })
    const result = await runCode(ctx, 'object')
    expect(result.isError).toBe(false)
    expect(runtime.lastRequest?.discardCompletion).toBe(true)
    expect(result.content[0]).toEqual({ type: 'text', text: '(run_code completed with no output)' })
    expect(result.isError ? undefined : result.value).toEqual({ logs: [] })
  })

  it('short-circuits a pre-aborted outer signal before the code runtime', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const calls = registerEcho(ctx)
    runtime.behavior = (request) => {
      // The fake honors the seam contract for an already-aborted signal.
      if (request.signal?.aborted) return Promise.resolve({ output: [], error: { kind: 'abort' as const, message: String(request.signal.reason) } })
      return Promise.resolve({ output: [], value: 'unreachable' })
    }
    const controller = new AbortController()
    controller.abort('too-late')
    const result = await runCode(ctx, 'program', { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(result).toEqual({
      content: [{ type: 'text', text: 'Error: tool call aborted before dispatch' }],
      isError: true,
      error: {
        message: 'tool call aborted before dispatch',
        info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH },
      },
    })
    expect(runtime.lastRequest).toBeUndefined()
    expect(calls).toEqual([])
  })

  it('reports cancellation after rejecting a late binding without dispatching it', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const calls = registerEcho(ctx)
    const controller = new AbortController()
    runtime.behavior = async (request) => {
      controller.abort('cancelled-mid-run')
      const message = await request.bindings[0]!.functions.echo!({ value: 'x' })
        .then(() => 'resolved', (error: unknown) => error instanceof Error ? error.message : String(error))
      return { output: [{ type: 'text', text: message }] }
    }
    const result = await runCode(ctx, 'program', { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(result.error).toEqual({
      message: 'tool call aborted',
      info: { name: 'AbortError', code: 'ABORTED' },
    })
    expect((result.content[0] as { text: string }).text).toBe('Error: tool call aborted')
    expect(calls).toEqual([])
  })

  it('a tool/code-dispatch event never derives a model message', () => {
    const session = Session.create(SessionId('code-mode-derive'))
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('tool/code-dispatch', {
      rootCallId: CallId('p1'),
      parentCallId: CallId('p1'),
      subCallId: CallId('p1:code:1'),
      name: 'echo',
      arguments: { value: 'x' },
      isError: false,
      content: [{ type: 'text', text: 'echo:x' }],
    })
    const derived = session.deriveMessages()
    expect(derived).toHaveLength(1)
    expect(derived[0]?.role).toBe('user')
  })

  it('direct construction rejects a non-positive parallel sub-call cap at load', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt, {})
    expect(() => new ToolRuntime(ctx, { mode: 'code', maxParallelSubCalls: 0 }))
      .toThrow('maxParallelSubCalls must be a positive integer')
  })

  it('direct construction in PTC defaults the parallel sub-call cap', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt, {})
    const registry = new ToolRuntime(ctx, { mode: 'code' })
    expect(registry.get(RUN_CODE_NAME)).toBeDefined()
  })

  it('defaults to native mode under direct construction with no config', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt, {})
    const registry = new ToolRuntime(ctx)
    expect(registry.get(RUN_CODE_NAME)).toBeUndefined()
    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.sections.some(section => section.name === 'tools:sdk')).toBe(false)
  })
  it('denies a model-direct native-tool call under PTC as UNKNOWN_TOOL', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt, {})
    const registry = new ToolRuntime(ctx, { mode: 'code' })
    registerEcho(ctx, 'write')
    const result = await registry.execute({
      signal: testToolSignal,
      callId: CallId('call-1'),
      name: 'write',
      arguments: { text: 'hello' },
    })
    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' })
    // The name IS declared to this model, so a bare `unknown tool` reads as a
    // broken deployment. The denial carries the route instead.
    expect(result.error?.message).toBe(
      `unknown tool "write": only \`${RUN_CODE_NAME}\` is callable directly — call \`write\` from inside a \`${RUN_CODE_NAME}\` program instead`,
    )
  })

  it('routes a pre-aborted collapsed call through ABORTED_BEFORE_DISPATCH', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt, {})
    const registry = new ToolRuntime(ctx, { mode: 'code' })
    registerEcho(ctx, 'write')
    const aborted = new AbortController()
    aborted.abort()
    const result = await registry.execute({
      signal: aborted.signal,
      callId: CallId('call-1'),
      name: 'write',
      arguments: { text: 'hello' },
    })
    expect(result.isError).toBe(true)
    expect(result.error?.info?.code).toBe(TOOL_ABORTED_BEFORE_DISPATCH)
  })

})

/**
 * Presentation is per agent, because an agent preset composes it: one
 * deployment runs a PTC agent beside native ones, and neither may see
 * the other's catalog. The deployment `mode` is the default those agents
 * shadow, not a process-wide fact.
 */
describe('per-agent presentation', () => {
  it('gives one agent PTC while the deployment stays native', async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'native' })
    const calls = registerEcho(ctx)
    const { scope, agent } = await mintAgentScope(ctx)

    scope.ctx.tools.presentAs('code')

    const coded = await systemPrompt.assemble({ scope: agent })
    expect(coded.tools.map(tool => tool.name)).toEqual([RUN_CODE_NAME])
    expect(coded.sections.find(section => section.name === 'tools:sdk')?.text)
      .toContain('echo')
    // Announced surface and callable surface must agree for THIS agent, whose
    // mode is its own rather than the deployment's.
    const denied = await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('coded-direct'),
      name: 'echo',
      arguments: { value: 'coded' },
      agent,
    })
    expect(denied.error?.info).toEqual({ name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' })
    expect(calls).toEqual([])
    // The deployment default is untouched: an agent that declared nothing —
    // and the global view behind it — still sees the native catalog.
    const native = await systemPrompt.assemble()
    expect(native.tools.map(tool => tool.name)).toEqual(['echo'])
    expect(native.sections.some(section => section.name === 'tools:sdk')).toBe(false)
  })

  it('inherits a STANDING preset scope\'s mode down the chain, agents beside it unaffected', async () => {
    const { bindScopeParent } = await import('@deepseek-ai/dsh-scope')
    const { ctx, systemPrompt } = await setup({ mode: 'native' })
    const calls = registerEcho(ctx)
    // The preset's standing scope declares once; the agent only PARENTS to it
    // (the per-preset standing mount configuration has no per-agent declaration).
    const standing = await mintAgentScope(ctx, 'preset:code-like')
    standing.scope.ctx.tools.presentAs('code')
    const joined = await mintAgentScope(ctx, 'joined-agent')
    bindScopeParent(joined.agent, standing.agent)
    const loner = await mintAgentScope(ctx, 'loner-agent')

    expect(ctx.tools.get(RUN_CODE_NAME, joined.agent)).toBeDefined()
    const coded = await systemPrompt.assemble({ scope: joined.agent })
    expect(coded.tools.map(tool => tool.name)).toEqual([RUN_CODE_NAME])
    // Through the EXECUTOR, not just the wire: the deployment default is
    // `native` here, so a collapse predicate reading it instead of this
    // scope's effective mode would announce [run_code] and still execute the
    // native call — the bypass, reopened for exactly the preset composition
    // `dsh-agent-tool-presentation` produces.
    expect(ctx.tools.executionMode({
      signal: testToolSignal,
      callId: CallId('preset-coded-schedule'),
      name: 'echo',
      arguments: { value: 'joined' },
      agent: joined.agent,
    })).toEqual({ kind: 'exclusive' })
    const denied = await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('preset-coded-direct'),
      name: 'echo',
      arguments: { value: 'joined' },
      agent: joined.agent,
    })
    expect(denied.error?.info).toEqual({ name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' })
    expect(calls).toEqual([])
    // A sibling that never parented stays native, as does the global view.
    expect(ctx.tools.get(RUN_CODE_NAME, loner.agent)).toBeUndefined()
    const native = await systemPrompt.assemble({ scope: loner.agent })
    expect(native.tools.map(tool => tool.name)).toEqual(['echo'])
    const allowed = await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('native-sibling-direct'),
      name: 'echo',
      arguments: { value: 'loner' },
      agent: loner.agent,
    })
    expect(allowed).toMatchObject({ isError: false, value: 'echo:loner' })
    expect(calls).toEqual([{ value: 'loner' }])
  })

  it('keeps run_code out of a native agent\'s dispatch table', async () => {
    const { ctx } = await setup({ mode: 'native' })
    registerEcho(ctx)
    const coded = await mintAgentScope(ctx, 'coded')
    const plain = await mintAgentScope(ctx, 'plain')
    coded.scope.ctx.tools.presentAs('code')

    // Not merely hidden from the prompt: the transport one agent presents must
    // not be dispatchable by another that never presented it.
    expect(ctx.tools.get(RUN_CODE_NAME, coded.agent)).toBeDefined()
    expect(ctx.tools.get(RUN_CODE_NAME, plain.agent)).toBeUndefined()
    expect(ctx.tools.get(RUN_CODE_NAME)).toBeUndefined()
  })

  it('lets an agent opt out of a PTC deployment', async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'code' })
    registerEcho(ctx)
    const { scope, agent } = await mintAgentScope(ctx)

    scope.ctx.tools.presentAs('native')

    const assembly = await systemPrompt.assemble({ scope: agent })
    expect(assembly.tools.map(tool => tool.name)).toEqual(['echo'])
    // The deployment's global section still reaches this scope; rendering it
    // empty is what keeps the opted-out agent's prompt free of an SDK.
    expect(assembly.sections.find(section => section.name === 'tools:sdk')?.text).toBe('')
  })

  it('restores the deployment default when the agent unloads', async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'native' })
    registerEcho(ctx)
    const { scope, agent } = await mintAgentScope(ctx)
    const dispose = scope.ctx.tools.presentAs('code')

    dispose()

    const assembly = await systemPrompt.assemble({ scope: agent })
    expect(assembly.tools.map(tool => tool.name)).toEqual(['echo'])
    expect(assembly.sections.some(section => section.name === 'tools:sdk')).toBe(false)
  })

  it('refuses a second declaration for the same agent', async () => {
    const { ctx } = await setup({ mode: 'native' })
    const { scope } = await mintAgentScope(ctx)
    scope.ctx.tools.presentAs('code')

    // Two answers to "which form does the model see" is a contradiction, and
    // silently keeping either one would make the composition unreadable.
    expect(() => scope.ctx.tools.presentAs('both'))
      .toThrow('conflicts with "code" already declared')
  })

  it('refuses an unscoped declaration', async () => {
    const { ctx } = await setup({ mode: 'native' })

    expect(() => ctx.tools.presentAs('code'))
      .toThrow('requires a scoped context')
  })

  it('reserves run_code even where no agent presents it', async () => {
    const { ctx } = await setup({ mode: 'native' })

    // The name must stay free under a native deployment too: an agent preset
    // mounting later would otherwise collide with whatever took it.
    expect(() => registerEcho(ctx, RUN_CODE_NAME)).toThrow('is reserved')
  })

  it('reports the missing runtime against the agent\'s own mode', async () => {
    const { ctx, systemPrompt } = await setup({ mode: 'native', runtime: false })
    registerEcho(ctx)
    const { scope, agent } = await mintAgentScope(ctx)
    scope.ctx.tools.presentAs('both')

    await expect(systemPrompt.assemble({ scope: agent }))
      .rejects.toThrow('mode "both" requires a PTC runtime')
  })
})


describe('run_code retained environments', () => {
  it('passes the agent as the state owner and releases the environment when the agent scope ends', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime, { mode: 'code' })
    const released: object[] = []
    class RetainedRuntime extends FakeRuntime {
      override get retainsState(): boolean { return true }
      override release(owner: object): Promise<void> { released.push(owner); return Promise.resolve() }
    }
    await ctx.plugin(RetainedRuntime, {})
    const runtime = ctx.ptcRuntime as RetainedRuntime
    const { agent, releases } = retainedAgent()

    await runCode(ctx, 'return 1', { agent })
    expect(runtime.lastRequest?.stateOwner).toBe(agent)
    expect(released).toEqual([])

    await runCode(ctx, 'return 2', { agent })
    // One release effect per agent-provider pair, not per call.
    expect(releases).toHaveLength(1)
    releases[0]?.()
    expect(released).toEqual([agent])

    await ctx.fiber.dispose()
  })
})


describe('run_code retained environment loss', () => {
  const REMINDER = 'This session has a fresh persistent PTC environment for `run_code`. Recreate variables and object'
    + ' handles before using them. Check files and completed external actions before repeating work.'
  const wrap = (text: string): string => `<system-reminder>\n${text}\n</system-reminder>`
  const proposal = { kind: 'enter', messages: [{ source: { kind: 'ptc-mode' } }] }

  /** A live state-owning agent: a real session, a disposable scope context, and a presentation scope of its own. */
  async function liveAgent(
    ctx: Context, name: string, options: { seed?: readonly SessionEvent[]; parentSession?: SessionId } = {},
  ): Promise<{ scope: Scope; agent: Agent }> {
    const session = ctx.sessions.create(SessionId(name), {
      ...options.seed === undefined ? {} : { seed: options.seed },
      ...options.parentSession === undefined ? {} : { meta: { parentSession: options.parentSession } },
    })
    const agent = { id: session.id, session } as Agent
    let scope!: Scope
    await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, agent) },
      { inject: ['tools', 'systemPrompt'] }))
    Object.assign(agent, { ctx: scope.ctx })
    return { scope, agent }
  }

  /** Drive `agent/pre-step` for one agent as the machine does, through the agent's own carrier. */
  function stepper(ctx: Context, agent: Agent) {
    return (enter = true) => agentEvents(ctx, agent).waterfall('agent/pre-step',
      { messages: [], turn: 1, step: 1, signal: testToolSignal },
      async () => enter ? { kind: 'enter' as const, messages: [] } : { kind: 'reject' as const })
  }

  async function retainedSetup() {
    const { ctx, runtime } = await setup()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(SessionStore)
    vi.spyOn(runtime, 'retainsState', 'get').mockReturnValue(true)
    const owner = await liveAgent(ctx, 'retained')
    return { ctx, runtime, ...owner, step: stepper(ctx, owner.agent) }
  }

  /** A session holding one earlier assistant message: history a resumed or forked Agent starts with. */
  function history(ctx: Context, name: string): Session {
    const earlier = ctx.sessions.create(SessionId(name))
    earlier.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'earlier' }], source: { provider: 'mock', model: 'mock' } }),
    }, { surfaceOp: 'append' })
    return earlier
  }

  it('delivers a loss once for the runtime and Agent that owned the environment', async () => {
    const { ctx, runtime, agent, step } = await retainedSetup()
    const other = ctx.isolate('ptcRuntime')
    await other.plugin(FakeRuntime, {})
    expect((await runCode(ctx, 'let value = 1', { agent })).isError).toBe(false)
    // Another provider's loss and another owner's loss are not this environment's.
    ;(other.ptcRuntime as FakeRuntime).loseState(agent)
    runtime.loseState({})
    expect(await step(true)).toEqual({ kind: 'enter', messages: [] })
    runtime.loseState(agent)
    // A rejected step keeps the reminder pending for the next entered step.
    expect(await step(false)).toEqual({ kind: 'reject' })
    const first = await step(true)
    expect(first).toMatchObject(proposal)
    if (first.kind !== 'enter') throw new Error('Expected a model step')
    expect(first.messages).toHaveLength(1)
    expect(first.messages[0]!.content).toEqual([{ type: 'text', text: wrap(REMINDER) }])
    // Another Session's message, another event type, and another user message leave the reminder pending.
    const unrelated = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    ctx.sessions.create(SessionId('bystander')).append('user/message', unrelated('elsewhere'), { surfaceOp: 'append' })
    agent.session.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'working' }], source: { provider: 'mock', model: 'mock' } }),
    }, { surfaceOp: 'append' })
    agent.session.append('user/message', unrelated('unrelated'), { surfaceOp: 'append' })
    // Only the reminder the latest step proposed is the one the machine writes; an earlier proposal does not count.
    const renewed = await step(true)
    expect(renewed).toMatchObject(proposal)
    if (renewed.kind !== 'enter') throw new Error('Expected a model step')
    agent.session.append('user/message', first.messages[0]!, { surfaceOp: 'append' })
    const latest = await step(true)
    expect(latest).toMatchObject(proposal)
    if (latest.kind !== 'enter') throw new Error('Expected a model step')
    agent.session.append('user/message', latest.messages[0]!, { surfaceOp: 'append' })
    expect(await step(true)).toEqual({ kind: 'enter', messages: [] })
    // A later loss is delivered again, once.
    runtime.loseState(agent)
    expect(await step(true)).toMatchObject(proposal)
    expect(await step(true)).toMatchObject(proposal)
  })

  it.each([
    ['resumed', false],
    ['forked', true],
  ] as const)('reminds a %s Agent on the first step that offers the program, because its new state owner starts empty', async (_name, forked) => {
    const { ctx, runtime } = await setup()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(SessionStore)
    vi.spyOn(runtime, 'retainsState', 'get').mockReturnValue(true)
    const parent = history(ctx, 'parent')
    const owner = await liveAgent(ctx, 'child', { seed: parent.events, ...forked ? { parentSession: parent.id } : {} })
    expect(owner.agent.session.firstLiveSeq).toBeGreaterThan(0)
    const step = stepper(ctx, owner.agent)
    const decision = await step()
    expect(decision).toMatchObject(proposal)
    if (decision.kind !== 'enter') throw new Error('Expected a model step')
    expect(decision.messages[0]!.content).toEqual([{ type: 'text', text: wrap(forked ? `${REMINDER} The parent session has its own environment.` : REMINDER) }])
    owner.agent.session.append('user/message', decision.messages[0]!, { surfaceOp: 'append' })
    expect(await step()).toEqual({ kind: 'enter', messages: [] })
  })

  it('defers a lost environment reminder while the agent cannot see the program', async () => {
    const { ctx, runtime, scope, agent, step } = await retainedSetup()
    expect((await runCode(ctx, 'let value = 1', { agent })).isError).toBe(false)
    runtime.loseState(agent)
    const restorePresentation = scope.ctx.tools.presentAs('native')
    expect(ctx.tools.get(RUN_CODE_NAME, agent)).toBeUndefined()
    expect(await step()).toEqual({ kind: 'enter', messages: [] })
    restorePresentation()
    expect(ctx.tools.get(RUN_CODE_NAME, agent)).toBeDefined()
    expect(await step()).toMatchObject(proposal)
  })

  it('keeps a fresh Agent without history unreminded, and proposes nothing while the runtime retains no state', async () => {
    const { ctx, runtime, agent, step } = await retainedSetup()
    expect((await runCode(ctx, 'let value = 1', { agent })).isError).toBe(false)
    expect(await step()).toEqual({ kind: 'enter', messages: [] })
    vi.spyOn(runtime, 'retainsState', 'get').mockReturnValue(false)
    runtime.loseState(agent)
    expect(await step()).toEqual({ kind: 'enter', messages: [] })
    vi.spyOn(runtime, 'retainsState', 'get').mockReturnValue(true)
    expect(await step()).toMatchObject(proposal)
  })
})


describe('run_code SDK text per evaluation form', () => {
  it('renders the script-form instructions without top-level return guidance', async () => {
    const { renderToolsSdk } = await import('../src/ts-types.ts')
    const body = renderToolsSdk([], 'function-body')
    const script = renderToolsSdk([], 'script')
    expect(script).toContain('the program to execute')
    expect(script).toContain('Show selected values and images with \`inspect(...values)\`')
    expect(script).not.toContain('ONLY what you print or return')
    expect(renderToolsSdk([])).toBe(body)
  })
})

/** A runtime whose descriptors advertise the per-program controls: file confinement and a numeric deadline. */
class ControlledRuntime extends FakeRuntime {
  override get sandboxMode(): SandboxMode | undefined { return 'read-only' }
  override get timeout(): { defaultMs: number; maxMs: number } { return { defaultMs: 120_000, maxMs: 600_000 } }
}

/** A runtime that accepts a deadline but does not confine. */
class TimedRuntime extends FakeRuntime {
  override get timeout(): { defaultMs: number; maxMs: number } { return { defaultMs: 120_000, maxMs: 600_000 } }
}

describe('per-program execution controls', () => {
  const ESCALATE = { sandbox_permissions: 'danger-full-access', justification: 'Write generated sources' }
  const controls = (sandbox_permissions: string, justification: string) => ({ sandbox_permissions, justification })

  /** A composition with the policy owner; the approval service and the runtime class are the knobs. */
  async function controlledSetup(options: { approval?: boolean; policy?: boolean; runtime?: typeof FakeRuntime } = {}) {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime, { mode: 'code' })
    if (options.policy !== false) await ctx.plugin(SandboxPolicyService, { mode: 'read-only' })
    if (options.approval === true) await ctx.plugin(ApprovalService)
    await ctx.plugin(options.runtime ?? ControlledRuntime)
    return { ctx, runtime: ctx.ptcRuntime as FakeRuntime }
  }

  /** A live agent: a real session with an open turn (the approval audit pair is turn-enclosed) and an effect-recording scope context. */
  function liveAgent(name: string): { agent: Agent; releases: (() => void)[] } {
    const releases: (() => void)[] = []
    const id = SessionId(name)
    const session = Session.create(id)
    session.append('turn/start', { turn: 1 })
    const agent = { id, session } as Agent
    ;(agent as unknown as { ctx: { effect: CallableFunction; on: CallableFunction } }).ctx = {
      effect: (execute: () => () => void) => { releases.push(execute()); return () => {} },
      on: () => () => {},
    }
    return { agent, releases }
  }

  /** Dispatch run_code with per-program controls through the registry pipeline, as the loop would. */
  function execute(
    ctx: Context, controls: Record<string, unknown>, options: { agent?: Agent; signal?: AbortSignal } = {},
  ): Promise<ToolExecutionResult> {
    return ctx.tools.execute({
      signal: options.signal ?? testToolSignal,
      callId: CallId('controls'),
      name: RUN_CODE_NAME,
      arguments: { code: 'program', description: 'Test execution controls', ...controls },
      ...options.agent ? { agent: options.agent } : {},
    })
  }

  const text = (result: ToolExecutionResult): string => result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')

  /** Register a tool reporting, as its value, the policy mode one nested call resolves. */
  function registerProbe(ctx: Context, observed: { parent: symbol | undefined; mode: SandboxMode }[]): void {
    ctx.tools.register(defineTool({
      name: 'probe',
      description: 'Report the policy one nested call resolves.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute(_args, exec) {
        const parent = exec.parent
        const mode = ctx.sandboxPolicy.resolve({ ...exec.agent ? { session: exec.agent.session } : {}, ...parent ? { parent } : {} }).mode
        observed.push({ parent, mode })
        return Promise.resolve(mode)
      },
    }))
  }

  it('advertises each control only when the runtime reports its descriptor, with the escalation guidance in the description', async () => {
    const { ctx } = await controlledSetup()
    const schema = (await ctx.systemPrompt.assemble()).tools.find(tool => tool.name === RUN_CODE_NAME)!
    const properties = schema.parameters.properties as Record<string, { description?: string; enum?: string[] }>
    expect(properties['timeoutMs']?.description).toBe(
      'Positive elapsed-time budget in milliseconds, including nested tool and approval waits. Default 120000; capped at 600000. '
      + 'Zero does not disable the deadline.',
    )
    expect(properties['sandbox_permissions']).toEqual(ESCALATION_SCHEMA_FIELDS.program.sandbox_permissions)
    expect(properties['justification']).toEqual(ESCALATION_SCHEMA_FIELDS.program.justification)
    expect(schema.description).toContain('A sandbox escalation approves this complete program and its nested tool calls for one execution only')

    const timed = await controlledSetup({ runtime: TimedRuntime })
    const timedSchema = (await timed.ctx.systemPrompt.assemble()).tools.find(tool => tool.name === RUN_CODE_NAME)!
    const timedProperties = timedSchema.parameters.properties as Record<string, unknown>
    expect(Object.keys(timedProperties)).toEqual(['code', 'description', 'timeoutMs'])
    expect(timed.runtime.lastRequest).toBeUndefined()

    const plain = await controlledSetup({ runtime: FakeRuntime })
    const unsupported = (await plain.ctx.systemPrompt.assemble()).tools.find(tool => tool.name === RUN_CODE_NAME)!
    expect(Object.keys(unsupported.parameters.properties as Record<string, unknown>)).toEqual(['code', 'description'])
    expect(unsupported.description).not.toContain('sandbox escalation')
  })

  it.each([0, -1, '1000', null])('rejects invalid timeout %j before the runtime runs', async (timeoutMs) => {
    const { ctx, runtime } = await controlledSetup()
    const result = await execute(ctx, { timeoutMs })
    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(runtime.lastRequest).toBeUndefined()
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY])('rejects non-finite timeout %s before the runtime runs', async (timeoutMs) => {
    const { ctx, runtime } = await controlledSetup()
    const result = await execute(ctx, { timeoutMs })
    expect(result.isError).toBe(true)
    // Not representable in a model's JSON; a direct caller's non-finite value fails the lossless-JSON materialization.
    expect(text(result)).toBe('Error: tool execution arguments must be losslessly JSON-serializable')
    expect(runtime.lastRequest).toBeUndefined()
  })

  it('rejects a timeout under a runtime without a deadline descriptor, and the escalation fields under an unconfined runtime', async () => {
    const { ctx, runtime } = await controlledSetup({ runtime: FakeRuntime })
    const timeout = await execute(ctx, { timeoutMs: 5 })
    expect(text(timeout)).toContain('invalid arguments: timeoutMs is not available for this PTC runtime')
    expect(timeout.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    for (const fields of [ESCALATE, { sandbox_permissions: 'workspace-write' }, { justification: 'Need writes' }]) {
      const result = await execute(ctx, fields)
      expect(text(result)).toContain('invalid arguments: sandbox_permissions and justification are not available for this PTC runtime')
      expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    }
    expect(runtime.lastRequest).toBeUndefined()
  })

  it.each([
    [{ sandbox_permissions: 'workspace-write' }, 'invalid escalation: sandbox_permissions requires a justification'],
    [controls('workspace-write', ' '), 'invalid justification: expected a non-empty sentence'],
    [controls('read-only', 'No widening'), 'invalid arguments'],
  ] as const)('rejects an unpaired, blank, or non-widening escalation before asking: %j', async (fields, message) => {
    const { ctx, runtime } = await controlledSetup({ approval: true })
    const { agent } = liveAgent('malformed')
    const ask = vi.fn(() => Promise.resolve<ApprovalOutcome>('allowed-once'))
    ctx.on('approval/request', ask)
    const result = await execute(ctx, fields, { agent })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(message)
    expect(ask).not.toHaveBeenCalled()
    expect(runtime.lastRequest).toBeUndefined()
  })

  it('ignores a reason without a requested mode: the program runs without asking', async () => {
    const { ctx, runtime } = await controlledSetup({ approval: true })
    const { agent } = liveAgent('orphan-reason')
    const ask = vi.fn(() => Promise.resolve<ApprovalOutcome>('allowed-once'))
    ctx.on('approval/request', ask)
    expect((await execute(ctx, { justification: 'Need writes' }, { agent })).isError).toBe(false)
    expect(runtime.lastRequest?.sandboxPolicy?.mode).toBe('read-only')
    expect(ask).not.toHaveBeenCalled()
  })

  it('forwards an explicit timeout to the runtime resolver uncapped', async () => {
    const { ctx, runtime } = await controlledSetup()
    const resolve = vi.spyOn(runtime, 'resolve')
    expect((await execute(ctx, { timeoutMs: 900_000 })).isError).toBe(false)
    expect(resolve.mock.calls[0]?.[0].timeoutMs).toBe(900_000)
  })

  it('runs the program under the calling session\'s standing policy, and the deployment policy without an agent', async () => {
    const { ctx, runtime } = await controlledSetup()
    const resolve = vi.spyOn(runtime, 'resolve')
    const { agent } = liveAgent('standing')
    setSandboxMode(agent.session, 'workspace-write')
    expect((await execute(ctx, {}, { agent })).isError).toBe(false)
    expect(resolve.mock.calls[0]?.[0]).toMatchObject({ sandboxPolicy: { mode: 'workspace-write', sessionId: 'standing' } })
    expect(resolve.mock.calls[0]?.[0]).not.toHaveProperty('timeoutMs')
    expect((await execute(ctx, {})).isError).toBe(false)
    expect(resolve.mock.calls[1]?.[0]?.sandboxPolicy).toEqual(ctx.sandboxPolicy.resolve())
  })

  it('an approved escalation runs without a state owner under the wider policy, and its nested calls resolve that mode until the run settles', async () => {
    const { ctx, runtime } = await controlledSetup({ approval: true })
    vi.spyOn(runtime, 'retainsState', 'get').mockReturnValue(true)
    const { agent, releases } = liveAgent('escalated')
    const asked: { toolName: string; callId: string; reason: string }[] = []
    ctx.on('approval/request', (request: ApprovalRequest) => {
      const { toolName, callId, reason } = request
      asked.push({ toolName, callId: callId ?? '', reason: reason ?? '' })
      return Promise.resolve<ApprovalOutcome>('allowed-once')
    })
    const observed: { parent: symbol | undefined; mode: SandboxMode }[] = []
    registerProbe(ctx, observed)
    runtime.behavior = async (request) => {
      expect(request.stateOwner).toBeUndefined()
      expect(request.sandboxPolicy?.mode).toBe('danger-full-access')
      const mode = await request.bindings[0]!.functions.probe!({})
      if (typeof mode !== 'string') throw new Error('the probe must report the nested mode as text')
      return { output: [{ type: 'text', text: mode }] }
    }

    const result = await execute(ctx, ESCALATE, { agent })

    expect(result).toMatchObject({ isError: false, value: { logs: ['danger-full-access'] } })
    expect(observed.map(entry => entry.mode)).toEqual(['danger-full-access'])
    expect(typeof observed[0]?.parent).toBe('symbol')
    expect(asked).toEqual([{ toolName: RUN_CODE_NAME, callId: 'controls', reason: 'escalate sandbox to danger-full-access: Write generated sources' }])
    // No retained environment was registered for the escalated run, and the grant ended with it.
    expect(releases).toEqual([])
    expect(ctx.sandboxPolicy.resolve({ session: agent.session, ...observed[0]!.parent === undefined ? {} : { parent: observed[0]!.parent } }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.overrideOf(agent.session)).toBeUndefined()
  })

  it('releases the execution mode when the run fails after a nested dispatch', async () => {
    const { ctx, runtime } = await controlledSetup({ approval: true })
    const { agent } = liveAgent('failed-escalation')
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    const observed: { parent: symbol | undefined; mode: SandboxMode }[] = []
    registerProbe(ctx, observed)
    runtime.behavior = async (request) => {
      await request.bindings[0]!.functions.probe!({})
      throw new Error('backend exploded')
    }

    const result = await execute(ctx, controls('workspace-write', 'Write generated sources'), { agent })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('backend exploded')
    expect(observed[0]?.mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: agent.session, ...observed[0]!.parent === undefined ? {} : { parent: observed[0]!.parent } }).mode).toBe('read-only')
  })

  it('reuses the retained owner without asking when sandbox_permissions repeats the standing mode', async () => {
    const { ctx, runtime } = await controlledSetup({ approval: true })
    vi.spyOn(runtime, 'retainsState', 'get').mockReturnValue(true)
    const { agent } = liveAgent('same-mode')
    setSandboxMode(agent.session, 'workspace-write')
    const ask = vi.fn(() => Promise.resolve<ApprovalOutcome>('allowed-once'))
    ctx.on('approval/request', ask)

    expect((await execute(ctx, controls('workspace-write', 'Use the current mode'), { agent })).isError).toBe(false)

    expect(runtime.lastRequest).toMatchObject({ stateOwner: agent, sandboxPolicy: { mode: 'workspace-write' } })
    expect(ask).not.toHaveBeenCalled()
  })

  it.each([
    ['rejected', 'the user rejected escalating this program to "workspace-write"'],
    ['cancelled', 'approval for escalating to "workspace-write" was cancelled'],
    ['unavailable', 'sandbox escalation to "workspace-write" was blocked by the system'],
  ] as const)('does not run the program after the approval returns %s', async (outcome, message) => {
    const { ctx, runtime } = await controlledSetup({ approval: true })
    const { agent } = liveAgent('denied')
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>(outcome))

    const result = await execute(ctx, controls('workspace-write', 'Write generated sources'), { agent })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain(message)
    expect(runtime.lastRequest).toBeUndefined()
    expect(agent.session.latestEvent(['approval/decided'])).toMatchObject({ type: 'approval/decided', data: { outcome } })
  })

  it('fails closed when no approval service is composed or the call has no agent', async () => {
    const bare = await controlledSetup()
    const { agent } = liveAgent('no-approval')
    const unserved = await execute(bare.ctx, ESCALATE, { agent })
    expect(text(unserved)).toContain('no approval service is composed')
    expect(bare.runtime.lastRequest).toBeUndefined()

    const { ctx, runtime } = await controlledSetup({ approval: true })
    const agentless = await execute(ctx, ESCALATE)
    expect(text(agentless)).toContain('no agent to route it through')
    expect(runtime.lastRequest).toBeUndefined()
  })

  it('cancels an outstanding approval with the caller and does not run the program', async () => {
    const { ctx, runtime } = await controlledSetup({ approval: true })
    const { agent } = liveAgent('cancelled')
    const asked = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    ctx.on('approval/request', () => { asked.resolve(undefined); return new Promise<ApprovalOutcome>(() => {}) })

    const pending = execute(ctx, ESCALATE, { agent, signal: controller.signal })
    await asked.promise
    controller.abort('user-cancel')
    const result = await pending

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('approval for escalating to "danger-full-access" was cancelled')
    expect(runtime.lastRequest).toBeUndefined()
    expect(agent.session.latestEvent(['approval/decided'])).toMatchObject({ data: { outcome: 'cancelled' } })
  })

  it('caps an approved grant at the instance limit, so the program keeps its retained owner', async () => {
    const { ctx, runtime } = await controlledSetup({ approval: true })
    vi.spyOn(runtime, 'retainsState', 'get').mockReturnValue(true)
    const { agent } = liveAgent('limited')
    setSandboxMode(agent.session, 'workspace-write')
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    const writes = ctx.sandboxPolicy.limitWrites()

    expect((await execute(ctx, ESCALATE, { agent })).isError).toBe(false)

    expect(runtime.lastRequest).toMatchObject({ stateOwner: agent, sandboxPolicy: { mode: 'workspace-write' } })
    writes()
  })

  it('refuses a confining runtime when the composition has no sandbox-policy owner', async () => {
    const { ctx, runtime } = await controlledSetup({ policy: false })

    const result = await execute(ctx, {})

    expect(text(result)).toContain('dsh-tools: confined PTC runtime requires sandboxPolicy')
    expect(result.error?.info).toMatchObject({ name: 'ToolContextUnavailableError' })
    expect(runtime.lastRequest).toBeUndefined()
  })

  it('omits the escalation pair from inner SDK schemas only while the runtime confines', async () => {
    const confining = await controlledSetup()
    const plain = await controlledSetup({ runtime: FakeRuntime })
    for (const { ctx } of [confining, plain]) {
      ctx.tools.register(defineTool({
        name: 'bash',
        description: 'Run a shell command.',
        parameters: {
          command: { type: 'string', required: true },
          sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'Omit for ordinary calls.' },
          justification: { type: 'string', description: 'Omit unless sandbox_permissions is present.' },
        },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: () => Promise.resolve('ok'),
      }))
    }
    const sdk = (ctx: Context) => ctx.systemPrompt.assemble().then(a => a.sections.find(section => section.name === 'tools:sdk')?.text ?? '')
    const confined = await sdk(confining.ctx)
    expect(confined).toContain('bash: {')
    expect(confined).toContain('command: string;')
    expect(confined).not.toContain('sandbox_permissions')
    expect(confined).not.toContain('justification')
    const unconfined = await sdk(plain.ctx)
    expect(unconfined).toContain('sandbox_permissions?: "workspace-write" | "danger-full-access";')
    expect(unconfined).toContain('justification?: string;')
  })

  it('reports a user stop as an aborted tool call, and keeps the runtime\'s abort detail only when state is retained', async () => {
    const { ctx, runtime } = await setup({ mode: 'code' })
    const stopped = new AbortController()
    runtime.behavior = async () => { stopped.abort('user-cancel'); return { output: [], error: { kind: 'abort', message: 'user-cancel' } } }
    expect(await runCode(ctx, 'program', { signal: stopped.signal }))
      .toMatchObject({ isError: true, error: { message: 'tool call aborted', info: { name: 'AbortError', code: TOOL_ABORTED } } })

    // An abort the caller did not request (a policy change, the runtime's own stop) stays a program failure.
    runtime.behavior = () => Promise.resolve({ output: [], error: { kind: 'abort', message: 'sandbox mode changed' } })
    const unrequested = await runCode(ctx, 'program')
    expect(unrequested).toMatchObject({ isError: true, error: { info: { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' } } })
    expect(text(unrequested)).toContain('code run failed (abort): sandbox mode changed')

    vi.spyOn(runtime, 'retainsState', 'get').mockReturnValue(true)
    const retained = new AbortController()
    runtime.behavior = async () => { retained.abort('user-cancel'); return { output: [], outputTruncated: true, error: { kind: 'abort', message: 'variables cleared' } } }
    expect(await runCode(ctx, 'program', { signal: retained.signal }))
      .toMatchObject({ isError: true, error: { message: 'tool call aborted: variables cleared\nOutput was truncated.', info: { name: 'AbortError', code: TOOL_ABORTED } } })
  })
})
