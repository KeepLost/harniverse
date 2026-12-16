/** The preset-scoped `tool-remote-host` plugin: argument contracts, narration, failure recovery, and disposal. */

import { afterEach, expect, it } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { RemotePeersError } from '../src/errors.ts'
import type { RemotePeersErrorReason } from '../src/errors.ts'
import type { RemotePeerView, RemotePeersProvider } from '../src/types.ts'
import * as toolRemoteHost from '../src/tool.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

const connected: RemotePeerView = {
  id: '84fbdabb-7814-4d13-a19a-5afeb7b1eb50', name: 'Build workstation', platform: 'linux', architecture: 'x64',
  state: 'connected', instanceId: '3f2a8f9e-1111-4222-8333-444455556666',
}

/** The same host without a pairing, as a configured but never-connected host reports it. */
function unpaired(view: RemotePeerView): RemotePeerView {
  const copy = { ...view }
  delete copy.instanceId
  return copy
}

/** A scripted pairing service that records the selectors it receives and answers from queued outcomes. */
function service() {
  const asked: string[] = []
  /** A thrown non-Error value from the scripted service, for failures that are not service failures. */
  let thrown: unknown = undefined
  const listed: Array<RemotePeerView[] | Error> = []
  const single: Array<RemotePeerView | Error> = []
  const next = async <T>(queue: Array<T | Error>): Promise<T> => {
    if (thrown !== undefined) throw thrown
    const outcome = queue.shift()
    if (outcome === undefined) throw new Error('scripted service: no outcome queued')
    if (outcome instanceof Error) throw outcome
    return outcome
  }
  const answer = async (selector: string): Promise<RemotePeerView> => {
    asked.push(selector)
    return await next(single)
  }
  return {
    asked,
    listed,
    single,
    /** Make every service call throw one non-Error value. */
    throwValue(value: unknown): void { thrown = value },
    provider: {
      list: async () => await next(listed),
      connect: answer,
      disconnect: answer,
      adopt: async (alias: string, name?: string) => await answer(name === undefined ? alias : `${alias} as ${name}`),
    } as unknown as RemotePeersProvider,
  }
}

/** Mount the tool plugin over a scripted pairing service. */
async function setup(config: toolRemoteHost.Config = {}, scripted = service()) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  ctx.provide('remotePeers', scripted.provider)
  const fiber = await ctx.plugin(toolRemoteHost, config)
  return {
    ctx,
    scripted,
    fiber,
    execute: async (args: unknown, name = 'remote_host') => {
      const result = await ctx.tools.execute({
        signal: new AbortController().signal, callId: CallId('call-1'), name, arguments: args,
      })
      return {
        isError: result.isError,
        text: result.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join(''),
      }
    },
  }
}

it('lists every configured host with its state and pairing, or says that none is configured', async () => {
  const scripted = service()
  scripted.listed.push([
    connected,
    { ...unpaired(connected), id: '99999999-1111-4222-8333-444455556666', name: 'Lab box', state: 'error',
      error: 'remote-hosts: CONNECT_FAILED' },
    { ...unpaired(connected), id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', name: 'Spare box', state: 'deploying' },
  ], [])
  const rig = await setup({}, scripted)
  const listed = await rig.execute({ action: 'list' })
  expect(listed.isError).toBe(false)
  expect(listed.text).toBe([
    'Remote hosts:',
    `- Build workstation (linux/x64) — connected; paired with ${connected.instanceId}`,
    '- Lab box (linux/x64) — error: remote-hosts: CONNECT_FAILED; not paired',
    '- Spare box (linux/x64) — deploying; not paired',
  ].join('\n'))
  expect((await rig.execute({ action: 'list' })).text).toBe('No remote hosts are configured.')
})

it('narrates a connect, a disconnect, and an adoption from the host each action returns', async () => {
  const scripted = service()
  scripted.single.push(
    connected,
    { ...connected, state: 'offline' },
    { ...connected, name: 'lab', platform: 'darwin', architecture: 'arm64', state: 'offline' },
    { ...connected, name: 'Laboratory' },
  )
  const rig = await setup({}, scripted)
  const connect = await rig.execute({ action: 'connect', host: 'Build workstation' })
  expect(connect.isError).toBe(false)
  expect(connect.text).toBe('Connected Build workstation (linux/x64). '
    + 'This instance is paired with its runtime; the peer tool addresses it as "Build workstation".')
  const disconnect = await rig.execute({ action: 'disconnect', host: '84fbdabb-7814-4d13-a19a-5afeb7b1eb50' })
  expect(disconnect.isError).toBe(false)
  expect(disconnect.text).toBe('Disconnected Build workstation. Its runtime exits once it is idle.')
  const added = await rig.execute({ action: 'add', alias: 'lab' })
  expect(added.isError).toBe(false)
  expect(added.text).toBe('Added lab from the OpenSSH alias lab (darwin/arm64), '
    + 'pinning the host key that connection presented. The host is offline until it is connected.')
  await rig.execute({ action: 'add', alias: 'lab', name: 'Laboratory' })
  expect(scripted.asked).toEqual(['Build workstation', '84fbdabb-7814-4d13-a19a-5afeb7b1eb50', 'lab', 'lab as Laboratory'])
})

it('requires the subject each action needs and lets the schema refuse unknown actions and field types', async () => {
  const rig = await setup()
  for (const action of ['connect', 'disconnect'] as const) {
    const result = await rig.execute({ action })
    expect(result.isError).toBe(true)
    expect(result.text).toContain(`remote_host: ${action} needs host`)
  }
  expect((await rig.execute({ action: 'add' })).text).toContain('remote_host: add needs alias')
  for (const args of [{ action: 'deploy' }, { action: 'list', host: 5 }, { host: 'Build workstation' }]) {
    expect((await rig.execute(args)).isError).toBe(true)
  }
  expect(rig.scripted.asked).toEqual([])
})

it('turns each closed failure of the pairing service into recovery guidance and passes other failures through', async () => {
  const cases: Array<{ reason: RemotePeersErrorReason; args: unknown; text: string }> = [
    { reason: 'HOST_NOT_FOUND', args: { action: 'connect', host: 'nobody' }, text: 'remote_host: no configured remote host matches "nobody"' },
    { reason: 'AMBIGUOUS_HOST', args: { action: 'disconnect', host: 'box' },
      text: 'remote_host: names several remote hosts; pass the exact host id the list action reports for "box"' },
    { reason: 'ALIAS_NOT_FOUND', args: { action: 'add', alias: 'nope' },
      text: 'remote_host: is not an alias of this machine\'s OpenSSH client configuration "nope"' },
    { reason: 'ALIAS_NEEDS_IDENTITY_FILE', args: { action: 'add', alias: 'agentbox' },
      text: 'remote_host: resolves to no identity file; ask the user to add the host in the Remote hosts view: "agentbox"' },
    { reason: 'ADOPTION_DISABLED', args: { action: 'add', alias: 'build' },
      text: 'remote_host: adopting an OpenSSH alias is disabled in this deployment; ask the user to add the host in the Remote hosts view:' },
    { reason: 'COORDINATOR_UNAVAILABLE', args: { action: 'list' },
      text: 'remote_host: this composition serves no remote hosts; tell the user the web app is needed to reach one:' },
  ]
  for (const entry of cases) {
    const scripted = service()
    const args = entry.args as { host?: string; alias?: string }
    const subject = args.host ?? args.alias ?? 'remoteHosts'
    const queue = args.host === undefined && args.alias === undefined ? scripted.listed : scripted.single
    queue.push(new RemotePeersError(entry.reason, subject))
    const result = await (await setup({}, scripted)).execute(entry.args)
    expect(result.isError).toBe(true)
    expect(result.text).toContain(entry.text)
  }
  const scripted = service()
  scripted.single.push(new Error('remote host "Build workstation": remote-hosts: ARTIFACT_NOT_FOUND'))
  const rig = await setup({}, scripted)
  const raw = await rig.execute({ action: 'connect', host: 'Build workstation' })
  expect(raw.isError).toBe(true)
  expect(raw.text).toContain('remote host "Build workstation": remote-hosts: ARTIFACT_NOT_FOUND')
  scripted.listed.push(new Error('list failed'))
  expect((await rig.execute({ action: 'list' })).text).toContain('list failed')
  // A thrown string, a null, and an object carrying no closed reason are not service failures.
  for (const value of ['plain text', null, { reason: 'NOT_A_REASON', subject: 'x' }, { reason: 'HOST_NOT_FOUND' }]) {
    scripted.throwValue(value)
    const rawValue = await rig.execute({ action: 'list' })
    expect(rawValue.isError).toBe(true)
    expect(rawValue.text).not.toContain('remote_host: ')
  }
})

it('presents cards titled by the action and its subject', async () => {
  const rig = await setup()
  const tool = rig.ctx.tools.get('remote_host')
  expect(tool).toBeDefined()
  expect(tool?.presentCall?.({ action: 'connect', host: 'Build workstation' })).toMatchObject({ card: 'generic', title: 'remote host: connect Build workstation' })
  expect(tool?.presentCall?.({ action: 'add', alias: 'lab' })).toMatchObject({ card: 'generic', title: 'remote host: add lab' })
  expect(tool?.presentCall?.({ action: 'list' })).toMatchObject({ card: 'generic', title: 'remote host: list' })
  expect(tool?.presentResult?.({ action: 'list' }, { content: [], isError: false })).toMatchObject({ card: 'generic' })
})

it('ships its usage policy under the configured tool name and unregisters with its fiber', async () => {
  const rig = await setup({ toolName: 'host' })
  expect(rig.ctx.tools.get('host')).toBeDefined()
  expect(rig.ctx.tools.get('remote_host')).toBeUndefined()
  expect((await rig.ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:host')).toBe(true)
  await rig.fiber.dispose()
  expect(rig.ctx.tools.get('host')).toBeUndefined()
  expect((await rig.ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:host')).toBe(false)
})

it('stays pending where no pairing service is composed', async () => {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const fiber = await ctx.plugin(toolRemoteHost)
  expect(fiber.state).toBe(FiberState.PENDING)
  expect(ctx.tools.get('remote_host')).toBeUndefined()
  ctx.provide('remotePeers', service().provider)
  await fiber.await()
  expect(ctx.tools.get('remote_host')).toBeDefined()
})
