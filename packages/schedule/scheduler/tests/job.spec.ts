import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import ModelPolicy, { ModelTargetNotAllowedError } from '@deepseek-ai/dsh-model-policy'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { captureJob, createJob } from '../src/job.ts'

const selected = { provider: 'test', model: 'selected' }
const job = { kind: 'job' } as const
let ctx: Context
let creator: Agent

beforeEach(async () => {
  ctx = new Context()
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId('creator'), { meta: { cwd: process.cwd(), agentProfile: 'writer' } })
  creator = { ctx, session, options: selected } as Agent
  ctx.provide('agents', {
    get: (id: SessionId) => id === creator.session.id ? creator : undefined,
    create: async ({ sessionId, meta = {}, agentOptions, setup }: CreateAgentOptions) => {
      const scoped = new Context()
      ctx.effect(() => () => scoped.fiber.dispose())
      const agent = { ctx: scoped, session: ctx.sessions.create(sessionId, { meta }), options: agentOptions } as Agent
      scoped.provide('agent', agent)
      await setup?.(scoped)
      return { agent }
    },
  } as never)
})

afterEach(async () => { await ctx.fiber.dispose() })

it('captures the live directory, profile and answering model without copying the creator log', async () => {
  const cwd = join(process.cwd(), 'changed')
  ctx.provide('workingDirectory', { get: () => cwd } as never)
  ctx.provide('agentPresets', { resolve: (id: string) => ({ id }) } as never)
  vi.spyOn(creator.session, 'latestEvent').mockReturnValue({
    type: 'assistant/message', data: { message: { source: { ...selected, model: 'answered', extra: true } } },
  } as never)
  expect(await captureJob(ctx, job, creator.session.id)).toEqual({
    ...job, cwd, preset: 'writer', model: { ...selected, model: 'answered' },
  })
  expect(await captureJob(ctx, { ...job, cwd: process.cwd(), preset: 'reader', model: 'default' }, creator.session.id))
    .toEqual({ ...job, cwd: process.cwd(), preset: 'reader', model: 'default' })
})

it('pins the global preset but follows the deployment model on each fresh run, including legacy jobs', async () => {
  let id = 'initial'
  const mounted: string[] = []
  ctx.provide('agentPresets', {
    resolve: (name = id) => ({ id: name }),
    mount: (_scope: Context, name: string) => mounted.push(name),
  } as never)
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ ...selected, model: id }) } as never)
  const target = await captureJob(ctx, job)
  expect(target).toEqual({ ...job, cwd: process.cwd(), preset: 'initial', model: 'default' })
  id = 'later'
  const first = await createJob(ctx, target, SessionId('first'))
  const next = await createJob(ctx, job, SessionId('next'))
  expect(first.session.id).toBe('first')
  expect(next.session.id).toBe('next')
  expect(first.session.header).toMatchObject({ cwd: process.cwd(), agentProfile: 'initial' })
  expect(first.options).toEqual({ ...selected, model: 'later' })
  expect(next.session.header.agentProfile).toBe('later')
  expect(mounted).toEqual(['initial', 'later'])
})

it('creates a project directory and an ordinary blank session without a preset service', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scheduler-job-'))
  try {
    const cwd = join(root, 'project')
    const agent = await createJob(ctx, { ...job, cwd, model: selected }, SessionId('blank'))
    expect(agent.session.header.cwd).toBe(cwd)
    expect(agent.session.header.agentProfile).toBeUndefined()
    expect(agent.session.events).toEqual([])
    expect((await stat(cwd)).isDirectory()).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('captures live options, a later request and a subsequent policy selection in order', async () => {
  ctx.provide('agentPresets', { resolve: (id: string) => ({ id }) } as never)
  await ctx.plugin(ModelPolicy)
  const { session } = creator
  expect((await captureJob(ctx, job, session.id)).model).toEqual(selected)
  const recorded = { ...selected, model: 'recorded' }
  session.append('request/header', { header: { config: recorded }, reason: 'initial' })
  expect((await captureJob(ctx, job, session.id)).model).toEqual(recorded)
  const current = { ...selected, model: 'current' }
  ctx.modelPolicy.setTarget(session, { kind: 'model', selection: current })
  expect((await captureJob(ctx, job, session.id)).model).toEqual(current)
})

it('pins the creator fallback when configured and defers missing deployment defaults to execution', async () => {
  const session = ctx.sessions.create(SessionId('empty'))
  creator = { ctx, session, options: {} } as Agent
  const target = await captureJob(ctx, job, session.id)
  expect(target).toEqual({ ...job, cwd: process.cwd(), model: 'default' })
  await expect(createJob(ctx, target, SessionId('missing'))).rejects.toThrow('deployment default model')
  ctx.provide('agentDefaultModel', { currentSelection: () => selected } as never)
  expect((await captureJob(ctx, job, session.id)).model).toEqual(selected)
})

it('rejects unavailable creators, invalid directories, missing rosters and unknown model routes', async () => {
  await expect(captureJob(ctx, job, SessionId('gone'))).rejects.toThrow('not live')
  await expect(captureJob(ctx, { ...job, cwd: 'relative' })).rejects.toThrow('absolute')
  await expect(captureJob(ctx, { ...job, preset: 'missing' })).rejects.toThrow('preset is unavailable')
  ctx.provide('llm', { resolveCallConfig: () => { throw new Error('unknown provider') } } as never)
  await expect(captureJob(ctx, { ...job, model: selected })).rejects.toThrow('unknown provider')
})

it('applies fresh profile permissions and supervision and fails closed without their services', async () => {
  ctx.provide('agentPresets', {
    resolve: () => ({ id: 'writer', permissionPreset: 'restricted', supervisionMode: 'supervised' }),
    mount: () => {},
  } as never)
  const target = { ...job, model: selected }
  await expect(createJob(ctx, target, SessionId('no-permission'))).rejects.toThrow('requires permission presets')
  const set = vi.fn()
  ctx.provide('permissionPresets', { set } as never)
  await expect(createJob(ctx, target, SessionId('no-supervision'))).rejects.toThrow('requires supervision')
  ctx.provide('supervision', {} as never)
  const agent = await createJob(ctx, target, SessionId('supervised'))
  expect(set).toHaveBeenLastCalledWith(agent.session, 'restricted')
  expect(agent.session.latestEvent(['supervision/mode'])?.data).toEqual({ mode: 'supervised' })
})

it('propagates factory admission failures and rejects setup outside an Agent scope', async () => {
  const create = vi.spyOn(ctx.agents, 'create')
  create.mockRejectedValueOnce(new Error('admission denied'))
  const target = { ...job, model: selected }
  await expect(createJob(ctx, target, SessionId('denied'))).rejects.toThrow('admission denied')
  create.mockImplementationOnce(async ({ setup }) => {
    await setup?.(ctx)
    throw new Error('unexpected publication')
  })
  await expect(createJob(ctx, target, SessionId('unscoped'))).rejects.toThrow('no scoped agent')
})

it('enforces the new session model policy even for previously saved targets', async () => {
  await ctx.plugin(ModelPolicy, {
    defaultProfile: 'limited',
    profiles: { limited: { models: [selected], routes: [], defaultTarget: { kind: 'model', selection: selected } } },
  })
  const denied = { ...job, model: { ...selected, model: 'other' } }
  await expect(captureJob(ctx, denied)).rejects.toThrow(ModelTargetNotAllowedError)
  await expect(createJob(ctx, denied, SessionId('blocked'))).rejects.toThrow(ModelTargetNotAllowedError)
  const agent = await createJob(ctx, { ...job, model: selected }, SessionId('allowed'))
  expect(ctx.modelPolicy.profileOf(agent.session).id).toBe('limited')
  expect(ctx.modelPolicy.targetOf(agent.session)).toEqual({ kind: 'model', selection: selected })
})

it('checks a creator’s restricted model profile even when new sessions are unrestricted', async () => {
  await ctx.plugin(ModelPolicy, {
    profiles: { limited: { models: [selected], routes: [], defaultTarget: { kind: 'model', selection: selected } } },
  })
  ctx.modelPolicy.initialize(creator.session, 'limited')
  ctx.provide('agentPresets', { resolve: (id: string) => ({ id }) } as never)
  await expect(captureJob(ctx, { ...job, model: { ...selected, model: 'other' } }, creator.session.id))
    .rejects.toThrow(ModelTargetNotAllowedError)
})
