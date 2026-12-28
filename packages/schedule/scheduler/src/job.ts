/** Environment capture and ordinary root Agent creation for scheduled jobs. */
import { mkdir } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { resolveSessionProfile } from '@deepseek-ai/dsh-agent-presets'
import { ModelTargetNotAllowedError } from '@deepseek-ai/dsh-model-policy'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { setSupervisionMode } from '@deepseek-ai/dsh-supervision'
import { effectiveCwd } from '@deepseek-ai/dsh-working-directory'
import type { ScheduleTarget } from './types.ts'

type Job = Extract<ScheduleTarget, { kind: 'job' }>

function creatorModel(ctx: Context, agent: Agent): NonNullable<Job['model']> {
  const { session, options } = agent
  const latest = session.latestEvent(['assistant/message', 'model/target', 'request/header'])
  if (latest?.type === 'assistant/message') {
    const { provider, model } = latest.data.message.source
    return { provider, model }
  }
  const active = latest?.type === 'model/target' ? ctx.get('modelPolicy')?.concreteTarget(session, latest.data) : undefined
  const selection = active ?? session.requestHeader()?.config ?? options
  if (selection.provider !== undefined && selection.model !== undefined) {
    return { provider: selection.provider, model: selection.model }
  }
  const fallback = ctx.get('agentDefaultModel')?.currentSelection()
  return fallback === undefined ? 'default' : { provider: fallback.provider, model: fallback.model }
}

async function profileFor(ctx: Context, preset?: string) {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    if (preset !== undefined) throw new Error('job preset is unavailable')
    return undefined
  }
  const profile = await presets.resolve(preset)
  return { profile, presets }
}

function directory(cwd: string): string {
  if (!isAbsolute(cwd)) throw new Error('job cwd must be absolute')
  return cwd
}

async function validateModel(ctx: Context, selection: ModelSelection): Promise<void> {
  const policy = ctx.get('modelPolicy')
  if (policy !== undefined) {
    const profile = policy.snapshotFor(policy.defaultProfileId())
    if (!policy.allowsTarget(profile, { kind: 'model', selection })) throw new ModelTargetNotAllowedError(profile.id)
  }
  await ctx.get('llm')?.resolveCallConfig(selection)
}

/**
 * Resolve the environment once, when the job is defined.
 * @param ctx - Scheduler Host.
 * @param target - Explicit job settings, which take precedence over defaults.
 * @param creator - Live creating session, omitted for global creation.
 * @param hostDirectory - Default captured when the Host started.
 * @returns Durable job settings with only the deployment model left dynamic when requested.
 */
export async function captureJob(ctx: Context, target: Job, creator?: SessionId, hostDirectory = process.cwd()): Promise<Job> {
  const agent = creator === undefined ? undefined : ctx.agents.get(creator)
  if (creator !== undefined && agent === undefined) throw new Error('job creator session is not live')
  const cwd = directory(target.cwd ?? effectiveCwd(agent) ?? hostDirectory)
  const preset = target.preset ?? (agent === undefined ? undefined : resolveSessionProfile(agent.session))
  const model = target.model ?? (agent === undefined ? 'default' : creatorModel(ctx, agent))
  const policy = ctx.get('modelPolicy')
  if (agent !== undefined && policy !== undefined && model !== 'default') {
    const profile = policy.profileOf(agent.session)
    if (!policy.allowsConcrete(profile, model)) throw new ModelTargetNotAllowedError(profile.id)
  }
  const composition = await profileFor(ctx, preset)
  if (model !== 'default') await validateModel(ctx, model)
  return { kind: 'job', cwd, ...composition === undefined ? {} : { preset: composition.profile.id }, model }
}

/**
 * Start one ordinary session with the job's saved environment.
 * @param ctx - Scheduler Host.
 * @param target - Captured job or legacy job without environment fields.
 * @param sessionId - Fresh destination allocated by the dispatch attempt.
 * @param hostDirectory - Default for jobs saved without a directory.
 * @returns The new root Agent after Host admission and scoped setup.
 */
export async function createJob(ctx: Context, target: Job, sessionId: SessionId, hostDirectory = process.cwd()): Promise<Agent> {
  const cwd = directory(target.cwd ?? hostDirectory)
  const composition = await profileFor(ctx, target.preset)
  const selection = target.model === undefined || target.model === 'default'
    ? ctx.get('agentDefaultModel')?.currentSelection()
    : target.model
  if (selection === undefined) throw new Error('job sessions require a deployment default model')
  await validateModel(ctx, selection)
  await mkdir(cwd, { recursive: true })
  const handle = await ctx.agents.create({
    sessionId,
    agentOptions: selection,
    meta: { cwd, ...composition === undefined ? {} : { agentProfile: composition.profile.id } },
    setup: async (scope) => {
      const agent = scope.agent
      if (agent === undefined) throw new Error('job setup has no scoped agent')
      installModelSelection(scope, { current: selection, assembled: undefined })
      const policy = ctx.get('modelPolicy')
      policy?.initialize(agent.session)
      policy?.setTarget(agent.session, { kind: 'model', selection })
      if (composition === undefined) return
      const { profile, presets } = composition
      await presets.mount(scope, profile.id)
      if (profile.permissionPreset !== undefined) {
        const permissions = ctx.get('permissionPresets')
        if (permissions === undefined) throw new Error('job profile requires permission presets')
        permissions.set(agent.session, profile.permissionPreset)
      }
      if (profile.supervisionMode !== undefined) {
        if (ctx.get('supervision') === undefined) throw new Error('job profile requires supervision')
        setSupervisionMode(agent.session, profile.supervisionMode)
      }
    },
  })
  return handle.agent
}
