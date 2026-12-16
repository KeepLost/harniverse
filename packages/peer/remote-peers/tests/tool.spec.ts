/** The `remote_host` tool the service registers: argument contracts, narration of every action, failure recovery, and disposal. */

import { expect, it } from 'vitest'
import { FiberState } from '@deepseek-ai/cordis'
import type { SshConfigHost } from '@deepseek-ai/dsh-remote-hosts'
import { RemoteHostsError } from '@deepseek-ai/dsh-remote-hosts'
import { HOST, OTHER, THIRD, call, hostView, rig } from './harness.ts'

const alias: SshConfigHost = { alias: 'lab', host: 'lab.example.org', port: 2222, username: 'runner', identityFiles: ['/home/me/.ssh/lab'] }

it('lists every configured host with its state and pairing, or says that none is configured', async () => {
  const { ctx } = await rig({ tools: true, views: [
    hostView({ state: 'connected' }),
    hostView({ id: OTHER, name: 'Lab box', state: 'error', error: 'remote-hosts: CONNECT_FAILED' }),
    hostView({ id: THIRD, name: 'Spare box', state: 'deploying', progress: { phase: 'uploading', current: 1, total: 2 } }),
  ] })
  const listed = await call(ctx, { action: 'list' })
  expect(listed.isError).toBe(false)
  expect(listed.text).toBe([
    'Remote hosts:',
    '- Build workstation (linux/x64) — connected; not paired',
    '- Lab box (linux/x64) — error: remote-hosts: CONNECT_FAILED; not paired',
    '- Spare box (linux/x64) — deploying; not paired',
  ].join('\n'))
  expect((await call(ctx, { action: 'list' })).text).toBe(listed.text)
  const empty = await rig({ tools: true, views: [] })
  expect((await call(empty.ctx, { action: 'list' })).text).toBe('No remote hosts are configured.')
})

it('narrates a connect, a disconnect, and an adoption from the host each action returns', async () => {
  const connected = await rig({ tools: true, views: [hostView({ state: 'connected' })] })
  const connect = await call(connected.ctx, { action: 'connect', host: 'Build workstation' })
  expect(connect.isError).toBe(false)
  expect(connect.text).toBe('Connected Build workstation (linux/x64). '
    + 'This instance is paired with its runtime; the peer tool addresses it as "Build workstation".')
  const disconnect = await call(connected.ctx, { action: 'disconnect', host: HOST })
  expect(disconnect.isError).toBe(false)
  expect(disconnect.text).toBe('Disconnected Build workstation. Its runtime exits once it is idle.')
  const adopting = await rig({
    tools: true, allowAdopt: true, views: [], aliases: [alias, { ...alias, alias: 'lab2' }],
  })
  const added = await call(adopting.ctx, { action: 'add', alias: 'lab' })
  expect(added.isError).toBe(false)
  expect(added.text).toBe('Added lab from the OpenSSH alias lab (darwin/arm64), pinning the host key that connection presented. The host is offline until it is connected.')
  const named = await call(adopting.ctx, { action: 'add', alias: 'lab2', name: 'Laboratory' })
  expect(named.text).toBe('Added Laboratory from the OpenSSH alias lab2 (darwin/arm64), pinning the host key that connection presented. The host is offline until it is connected.')
})

it('requires the subject each action needs and lets the schema refuse unknown actions and fields', async () => {
  const { ctx, scripted } = await rig({ tools: true })
  for (const action of ['connect', 'disconnect'] as const) {
    const result = await call(ctx, { action })
    expect(result.isError).toBe(true)
    expect(result.text).toContain(`remote_host: ${action} needs host`)
  }
  expect((await call(ctx, { action: 'add' })).text).toContain('remote_host: add needs alias')
  for (const args of [{ action: 'deploy' }, { action: 'list', host: 5 }, { host: 'Build workstation' }]) {
    expect((await call(ctx, args)).isError).toBe(true)
  }
  expect(scripted.calls.connects).toEqual([])
  expect(scripted.calls.verifies).toEqual([])
})

it('turns each closed failure of the pairing service into recovery guidance and passes coordinator failures through', async () => {
  const bare = await rig({ tools: true, coordinator: false })
  expect((await call(bare.ctx, { action: 'list' })).text).toContain('remote_host: this composition serves no remote hosts; tell the user the web app is needed to reach one:')
  const missing = await rig({ tools: true })
  expect((await call(missing.ctx, { action: 'connect', host: 'nobody' })).text).toContain('remote_host: no configured remote host matches "nobody"')
  const twin = await rig({ tools: true, views: [hostView({ name: 'Twin' }), hostView({ id: OTHER, name: 'Twin' })] })
  expect((await call(twin.ctx, { action: 'disconnect', host: 'Twin' })).text).toContain('remote_host: names several remote hosts; pass the exact host id the list action reports for "Twin"')
  const disabled = await rig({ tools: true, aliases: [alias] })
  expect((await call(disabled.ctx, { action: 'add', alias: 'lab' })).text).toContain('remote_host: adopting an OpenSSH alias is disabled in this deployment; ask the user to add the host in the Remote hosts view:')
  const adopting = await rig({ tools: true, allowAdopt: true, aliases: [{ ...alias, identityFiles: [] }] })
  expect((await call(adopting.ctx, { action: 'add', alias: 'missing' })).text).toContain('remote_host: is not an alias of this machine\'s OpenSSH client configuration "missing"')
  expect((await call(adopting.ctx, { action: 'add', alias: 'lab' })).text).toContain('remote_host: resolves to no identity file; ask the user to add the host in the Remote hosts view: "lab"')
  // A coordinator failure passes through as the service worded it, naming the host.
  const failing = await rig({ tools: true })
  failing.scripted.state.fail = { op: 'connect', error: new RemoteHostsError('ARTIFACT_NOT_FOUND') }
  const raw = await call(failing.ctx, { action: 'connect', host: 'Build workstation' })
  expect(raw.isError).toBe(true)
  expect(raw.text).toContain('remote host "Build workstation": remote-hosts: ARTIFACT_NOT_FOUND')
})

it('presents cards titled by the action and its subject', async () => {
  const { ctx } = await rig({ tools: true })
  const tool = ctx.tools.get('remote_host')
  expect(tool).toBeDefined()
  expect(tool?.presentCall?.({ action: 'connect', host: 'Build workstation' })).toMatchObject({ card: 'generic', title: 'remote host: connect Build workstation' })
  expect(tool?.presentCall?.({ action: 'add', alias: 'lab' })).toMatchObject({ card: 'generic', title: 'remote host: add lab' })
  expect(tool?.presentCall?.({ action: 'list' })).toMatchObject({ card: 'generic', title: 'remote host: list' })
  expect(tool?.presentResult?.({ action: 'list' }, { content: [], isError: false })).toMatchObject({ card: 'generic' })
})

it('registers under the configured tool name, ships its usage policy, and unregisters with the service', async () => {
  const { ctx, fiber } = await rig({ tools: true, config: { toolName: 'host' } })
  expect(ctx.tools.get('host')).toBeDefined()
  expect(ctx.tools.get('remote_host')).toBeUndefined()
  expect((await ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:host')).toBe(true)
  await fiber.dispose()
  expect(fiber.state).toBe(FiberState.DISPOSED)
  expect(ctx.tools.get('host')).toBeUndefined()
  expect((await ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:host')).toBe(false)
})

it('registers no tool where the composition has no tool registry', async () => {
  const { ctx } = await rig()
  expect(ctx.get('tools')).toBeUndefined()
})
