/** Sessions, workspaces, isolation options, and the session-scoped commands. */

import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HarniverseError } from '@deepseek-ai/dsh-chat-harniverse-client'
import { boot, cleanup, member, message, REMOTE, seedState, session, workspace, type Harness } from './helpers.ts'

afterEach(cleanup)

const OWNER_LINE = 'Platform fake:fake-bot: running'
const NO_WORKSPACE = 'This chat has no workspace registered with Harniverse. Send /ws to pick one.'

function sessionId(h: Harness, index = -1): string {
  return String(h.client.of('session.create').at(index)?.payload.sessionId)
}

/** Put the bound session into a running turn started by the prompt with `rpcId`. */
async function run(h: Harness, rpcId: string, remote?: string): Promise<void> {
  const mux = h.client.mux(remote)
  const id = sessionId(h)
  await mux.event(id, 1, 'turn/start', { turn: 1 })
  await mux.event(id, 2, 'user/message', { id: 'inbox-x', source: { kind: 'user', rpcId } })
}

function lastRpc(h: Harness): string {
  return String(h.client.of('session.prompt').at(-1)?.options.rpcId)
}

describe('session creation', () => {
  it('persists the session before creating it, then prompts with the origin and reuses it', async () => {
    const h = await boot({ config: { members: [member({ agentProfile: 'chat-code' })] } })
    let persistedFirst: boolean | undefined
    h.client.on('session.create', (payload) => {
      persistedFirst = h.state().table('sessions').get(String(payload.sessionId)) !== undefined
        && h.state().table('bindings').get('fake-bot:direct:200')?.sessionId === payload.sessionId
      return { sessionId: payload.sessionId }
    })
    await h.say('200', 'first question', { displayName: 'Alice' })
    await h.say('200', 'second question')
    expect(persistedFirst).toBe(true)
    expect(h.client.calls.map(call => call.method)).not.toContain('workspace.list')
    expect(h.client.of('session.create')).toHaveLength(1)
    const create = h.client.of('session.create')[0]!
    expect(create.payload).toEqual({ sessionId: sessionId(h), cwd: join(h.root, 'im', 'members', 'alice'), agentProfile: 'chat-code' })
    expect(sessionId(h)).toMatch(/^chat-[0-9a-f-]{36}$/)
    const prompts = h.client.of('session.prompt')
    expect(prompts).toHaveLength(2)
    expect(prompts[0]?.payload).toEqual({
      sessionId: create.payload.sessionId, mode: 'queue', content: [{ type: 'text', text: 'first question' }],
      origin: { channel: 'bot', platform: 'fake', platformUserId: '200' },
    })
    expect(prompts[1]?.payload).toMatchObject({ origin: { channel: 'bot', platform: 'fake', platformUserId: '200' } })
    expect(prompts[0]?.options.rpcId).toEqual(expect.any(String))
    expect(prompts[0]?.options.idempotencyKey).toMatch(/^[0-9a-f]{64}$/)
    expect(h.state().table('sessions').get(sessionId(h))).toMatchObject({ ownerKey: 'fake:200', platform: 'fake' })
  })

  it('creates an owner session under the IM root when no registered workspace has the bot default path', async () => {
    const h = await boot()
    h.client.workspaces = [workspace({ path: '/srv/elsewhere', title: 'elsewhere' })]
    await h.say('100', '/new')
    expect(h.client.of('session.create')[0]?.payload).toEqual({ sessionId: sessionId(h), cwd: join(h.root, 'im', 'owner') })
    expect(h.client.of('workspace.list')[0]?.payload).toEqual({})
    expect(h.sent()[0]).toMatch(/^Started a new session \(\.\.\.[0-9a-f]{8}\)\.$/)
    expect(h.state().table('sessions').get(sessionId(h))).not.toHaveProperty('workspaceId')
  })

  it('creates an owner session inside the registered workspace at the bot default path', async () => {
    const h = await boot()
    h.ctx.chatBridge.useBotSettings(() => ({ workspace: '/srv/bot/', agentProfile: 'bot-profile' }))
    h.client.workspaces = [workspace({ workspaceId: 'ws-bot', path: '/srv/bot', title: 'bot' })]
    await h.say('100', 'hello')
    expect(h.client.of('session.create')[0]?.payload).toEqual({ sessionId: sessionId(h), workspaceId: 'ws-bot', agentProfile: 'bot-profile' })
    expect(h.state().table('sessions').get(sessionId(h))).toMatchObject({ cwd: '/srv/bot', workspaceId: 'ws-bot' })
    expect(h.state().table('bindings').get('fake-bot:direct:100')).toEqual({ sessionId: sessionId(h) })
  })

  it('creates a fresh session on /new, rejecting a foreign profile', async () => {
    const h = await boot({ config: { members: [member({ agentProfile: 'chat-code' })] } })
    await h.say('200', '/new other')
    expect(h.sent()).toEqual(['That profile is not available to you.'])
    await h.say('200', '/new chat-code')
    await h.say('200', '/new')
    expect(h.client.of('session.create')).toHaveLength(2)
    expect(h.state().table('sessions').size).toBe(2)
    expect(h.state().table('bindings').get('fake-bot:direct:200')?.sessionId).toBe(sessionId(h))
  })

  it('rolls the records back when session.create fails', async () => {
    const h = await boot({ config: { members: [member()] } })
    h.client.on('session.create', () => { throw new HarniverseError('transport-failed', 'down') })
    await h.say('200', 'hello')
    expect(h.sent()).toEqual(['The assistant service is unavailable right now.'])
    expect(h.state().table('sessions').size).toBe(0)
    expect(h.state().table('bindings').size).toBe(0)
    h.client.on('session.create', payload => ({ sessionId: payload.sessionId }))
    await h.say('200', '/new')
    await h.state().table('bindings').put('fake-bot:direct:200', { sessionId: 'gone' })
    h.client.on('session.create', () => { throw new HarniverseError('transport-failed', 'down') })
    await h.say('200', '/new')
    expect(h.state().table('bindings').get('fake-bot:direct:200')).toEqual({ sessionId: 'gone' })
    const owner = await boot()
    owner.client.workspaces = [workspace({ workspaceId: 'ws-picked', path: '/srv/picked', title: 'picked' })]
    await owner.say('100', '/ws 1')
    owner.client.on('session.create', () => { throw new HarniverseError('transport-failed', 'down') })
    await owner.say('100', '/new')
    expect(owner.state().table('bindings').get('fake-bot:direct:100')).toEqual({ workspaceId: 'ws-picked', workspacePath: '/srv/picked' })
    expect(owner.state().table('sessions').size).toBe(0)
  })

  it('maps rejected and unexpected failures to short user messages', async () => {
    const h = await boot({ config: { members: [member()] } })
    h.client.on('session.prompt', () => { throw new HarniverseError('rpc-rejected', 'x', { rpcCode: 'session-not-found' }) })
    await h.say('200', 'one')
    h.client.on('session.prompt', () => { throw new HarniverseError('rpc-rejected', 'x', { rpcCode: 'model-unavailable' }) })
    await h.say('200', 'two')
    h.client.on('session.prompt', () => { throw new HarniverseError('protocol-violation', 'x') })
    await h.say('200', 'three')
    h.client.on('session.prompt', () => { throw new HarniverseError('authentication-failed', 'x') })
    await h.say('200', 'four')
    h.client.on('session.prompt', () => { throw new HarniverseError('credential-missing', 'x') })
    await h.say('200', 'five')
    h.client.on('session.prompt', () => { throw new HarniverseError('rpc-rejected', 'x') })
    await h.say('200', 'six')
    h.client.on('session.prompt', () => { throw new Error('socket hang up') })
    await h.say('200', 'seven')
    expect(h.sent()).toEqual([
      'That session no longer exists. Send /new to start another.',
      'The assistant service rejected the request (model-unavailable).',
      'Something went wrong handling that message.',
      'The assistant service is unavailable right now.',
      'The assistant service is unavailable right now.',
      'The assistant service rejected the request (unknown).',
      'Something went wrong handling that message.',
    ])
  })
})

describe('workspaces of an owner', () => {
  it('lists the Host workspaces with the current one marked, and picks one by its number for /new', async () => {
    const h = await boot()
    h.client.workspaces = [
      workspace({ workspaceId: 'ws-1', title: 'proj' }),
      workspace({ workspaceId: 'ws-2', title: 'docs' }),
      workspace({ workspaceId: 'ws-3', title: 'bot', path: join(h.root, 'im', 'owner') }),
    ]
    await h.say('100', '/ws')
    expect(h.sent()[0]).toBe('Workspaces:\n1. proj\n2. docs\n3. bot (current)')
    await h.say('100', '/ws 2')
    expect(h.sent()[1]).toBe('New sessions will use docs. Send /new to start one.')
    expect(h.state().table('bindings').get('fake-bot:direct:100')).toEqual({ workspaceId: 'ws-2', workspacePath: '/srv/untitled' })
    await h.say('100', '/ws')
    expect(h.sent()[2]).toBe('Workspaces:\n1. proj\n2. docs (current)\n3. bot')
    await h.say('100', '/new')
    expect(h.client.of('session.create').at(-1)?.payload).toEqual({ sessionId: sessionId(h), workspaceId: 'ws-2' })
    for (const args of ['9', 'x', '0']) await h.say('100', `/ws ${args}`)
    expect(h.sent().slice(-3)).toEqual(Array(3).fill('Send /ws <n> with a number from /ws.'))
    expect(h.sent().join('\n')).not.toContain(h.root)
  })

  it('says so when the Host registered no workspace', async () => {
    const h = await boot()
    await h.say('100', '/ws')
    expect(h.sent()).toEqual(['Harniverse has no workspace. New sessions use the bot default.'])
    await h.say('100', '/ws 1')
    expect(h.sent().at(-1)).toBe('Send /ws <n> with a number from /ws.')
  })

  it('lists the sessions of the current workspace from Host data, skipping blank and unlisted ones', async () => {
    const h = await boot()
    h.client.workspaces = [workspace({ workspaceId: 'ws-proj', title: 'proj', sessionIds: ['web-aaaa1111', 'web-bbbb2222', 'web-cccc3333', 'web-gone0000'] })]
    h.client.sessions = [
      session({ sessionId: 'web-aaaa1111' }),
      session({ sessionId: 'web-bbbb2222', blank: true }),
      session({ sessionId: 'web-cccc3333', running: true, updatedAt: Date.UTC(2026, 0, 3, 5, 6) }),
    ]
    await h.state().table('bindings').put('fake-bot:direct:100', { workspaceId: 'ws-proj', workspacePath: '/srv/untitled', sessionId: 'web-aaaa1111' })
    await h.say('100', '/sessions')
    expect(h.sent()).toEqual(['1. ...aaaa1111 2026-01-02 03:04 UTC (current)\n2. ...cccc3333 2026-01-03 05:06 UTC (running)'])
    expect(h.client.of('session.list')[0]?.payload).toEqual({})
  })

  it('answers a chat without a listed workspace, and a workspace without sessions', async () => {
    const h = await boot()
    await h.say('100', '/sessions')
    await h.say('100', '/session 1')
    expect(h.sent()).toEqual([NO_WORKSPACE, NO_WORKSPACE])
    await h.say('100', '/ws 1')
    expect(h.sent().at(-1)).toBe('Send /ws <n> with a number from /ws.')
    h.client.workspaces = [workspace({ workspaceId: 'ws-proj', title: 'proj' }), workspace({ workspaceId: 'ws-gone', title: 'gone' })]
    await h.state().table('bindings').put('fake-bot:direct:100', { workspaceId: 'ws-removed', workspacePath: '/srv/removed' })
    await h.say('100', '/sessions')
    await h.say('100', '/session 1')
    expect(h.sent().slice(-2)).toEqual([NO_WORKSPACE, NO_WORKSPACE])
    await h.say('100', '/ws 1')
    await h.say('100', '/sessions')
    await h.say('100', '/session 1')
    await h.say('100', '/session x')
    expect(h.sent().slice(-4)).toEqual(['New sessions will use proj. Send /new to start one.', 'This workspace has no sessions yet.',
      'Send /session <n> with a number from /sessions.', 'Send /session <n> with a number from /sessions.'])
  })

  it('switches to a session the Host holds, registers it, and routes its replies to this chat', async () => {
    const h = await boot()
    h.client.workspaces = [workspace({ workspaceId: 'ws-proj', title: 'proj', path: '/srv/proj', sessionIds: ['web-aaaa1111', 'web-bbbb2222'] })]
    h.client.sessions = [
      session({ sessionId: 'web-aaaa1111', cwd: '/srv/proj/sub', agentProfile: 'web-profile' }),
      session({ sessionId: 'web-bbbb2222' }),
    ]
    await h.say('100', '/ws 1')
    await h.say('100', '/session 1')
    expect(h.sent().at(-1)).toBe('Switched to session ...aaaa1111.')
    const registered = h.state().table('sessions').get('web-aaaa1111')!
    expect(registered).toEqual({
      sessionId: 'web-aaaa1111', ownerKey: 'fake:100', botId: 'fake-bot', platform: 'fake',
      route: { kind: 'direct', chatId: '100' }, cwd: '/srv/proj/sub', workspaceId: 'ws-proj', agentProfile: 'web-profile', createdAt: registered.createdAt,
    })
    expect(registered.createdAt).toBeGreaterThan(0)
    await h.say('100', '/session 2')
    expect(h.sent().at(-1)).toBe('Switched to session ...bbbb2222.')
    expect(h.state().table('bindings').get('fake-bot:direct:100')).toEqual({ sessionId: 'web-bbbb2222', workspaceId: 'ws-proj', workspacePath: '/srv/proj' })
    await h.say('100', 'question')
    expect(h.client.of('session.create')).toHaveLength(0)
    const prompt = h.client.of('session.prompt')[0]!
    expect(prompt.payload.sessionId).toBe('web-bbbb2222')
    await h.client.mux().event('web-bbbb2222', 1, 'turn/start', { turn: 1 })
    await h.client.mux().event('web-bbbb2222', 2, 'user/message', { source: { kind: 'user', rpcId: prompt.options.rpcId } })
    await h.client.mux().event('web-bbbb2222', 3, 'assistant/chunk', { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'from the web session' } })
    await h.client.mux().event('web-bbbb2222', 4, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(h.sent().at(-1)).toBe('from the web session')
    expect(h.state().table('sessions').size).toBe(2)
  })

  it('switches back to a session the bridge created without registering it again', async () => {
    const h = await boot()
    h.client.workspaces = [workspace({ title: 'bot', path: join(h.root, 'im', 'owner') })]
    await h.say('100', 'hello')
    const created = sessionId(h)
    h.client.workspaces[0]!.sessionIds.push(created)
    h.client.sessions.push(session({ sessionId: created }))
    await h.say('100', '/sessions')
    expect(h.sent().at(-1)).toBe(`1. ...${created.slice(-8)} 2026-01-02 03:04 UTC (current)`)
    await h.say('100', '/session 1')
    expect(h.sent().at(-1)).toBe(`Switched to session ...${created.slice(-8)}.`)
    expect(h.state().table('sessions').size).toBe(1)
    expect(h.state().table('bindings').get('fake-bot:direct:100')?.sessionId).toBe(created)
  })

  it('show the current workspace and session in /whoami and /status of an owner', async () => {
    const h = await boot()
    h.client.workspaces = [workspace({ title: 'proj', sessionIds: ['web-aaaa1111'] }), workspace({ title: 'bot', path: join(h.root, 'im', 'owner') })]
    h.client.sessions = [session({ sessionId: 'web-aaaa1111' })]
    h.client.mux().options.onState?.('open')
    await h.say('100', '/ws 1')
    await h.say('100', '/session 1')
    await h.say('100', '/whoami')
    expect(h.sent().at(-1)).toBe('fake:100 - owner\nWorkspace: proj\nSession: ...aaaa1111')
    await h.say('100', '/status')
    expect(h.sent().at(-1)).toBe(`${OWNER_LINE}\nHarniverse events: open\nHarniverse host: connected\nWorkspace: proj\nSession: ...aaaa1111`)
  })

  it('are closed to members', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('200', '/ws')
    await h.say('200', '/sessions')
    await h.say('200', 'whoami')
    await h.say('200', '/whoami')
    expect(h.sent()).toEqual(['Only an owner can use that command.', 'Only an owner can use that command.', 'fake:200 - member alice'])
  })
})

describe('isolation', () => {
  it('forwards every request of a remote-host member to that host and opens a stream for it', async () => {
    const h = await boot({ config: { members: [member({ dshRemoteHost: REMOTE })] } })
    expect(h.client.muxes.map(mux => mux.options.remoteHost)).toEqual([undefined, REMOTE])
    await h.say('200', 'hello')
    await h.say('200', '/title Remote')
    await h.say('200', '/stop')
    await h.say('200', '/status')
    // The owner bindings belong to the Host itself; everything of the member's sessions travels to the remote runtime.
    for (const call of h.client.calls.filter(call => call.method !== 'chatBots/snapshot')) expect(call.options.remoteHost, call.method).toBe(REMOTE)
    expect(h.client.calls.map(call => call.method)).toEqual(expect.arrayContaining(['session.create', 'session.prompt', 'session.rename', 'host.describe']))
    expect(h.sent().at(-1)).toContain('Harniverse host: connected')
  })

  it('refuses a member a session created under an access profile they no longer have', async () => {
    const root = await seedState(async (state) => {
      await state.table('sessions').put('chat-old', {
        sessionId: 'chat-old', ownerKey: 'fake:200', botId: 'fake-bot', platform: 'fake',
        route: { kind: 'direct', chatId: '200' }, cwd: '/x', agentProfile: 'elevated', createdAt: 1,
      })
      await state.table('bindings').put('fake-bot:direct:200', { sessionId: 'chat-old' })
    })
    const h = await boot({ root, config: { members: [member()] } })
    await h.say('200', 'hello')
    expect(h.client.of('session.create')).toHaveLength(1)
    expect(h.client.of('session.prompt')[0]?.payload.sessionId).not.toBe('chat-old')
  })

  it('starts a new session for a member whose bound session lives on another runtime', async () => {
    const root = await seedState(async (state) => {
      const base = { ownerKey: 'fake:200', botId: 'fake-bot', platform: 'fake', route: { kind: 'direct' as const, chatId: '200' }, cwd: '/x', createdAt: 1 }
      await state.table('sessions').put('chat-remote', { ...base, sessionId: 'chat-remote', remoteHost: REMOTE })
      await state.table('bindings').put('fake-bot:direct:200', { sessionId: 'chat-remote' })
    })
    const h = await boot({ root, config: { members: [member()] } })
    await h.say('200', 'hello')
    expect(h.client.of('session.prompt')[0]?.payload.sessionId).toBe(sessionId(h))
    expect(h.client.of('session.create')[0]?.options).not.toHaveProperty('remoteHost')
  })

  it('starts a new session for a member whose bound session belongs to a Host workspace', async () => {
    const root = await seedState(async (state) => {
      const base = { ownerKey: 'fake:200', botId: 'fake-bot', platform: 'fake', route: { kind: 'direct' as const, chatId: '200' }, cwd: '/x', createdAt: 1 }
      await state.table('sessions').put('chat-in-workspace', { ...base, sessionId: 'chat-in-workspace', workspaceId: 'ws-1' })
      await state.table('bindings').put('fake-bot:direct:200', { sessionId: 'chat-in-workspace', workspaceId: 'ws-1', workspacePath: '/x' })
    })
    const h = await boot({ root, config: { members: [member()] } })
    await h.say('200', 'hello')
    expect(h.client.of('session.prompt')[0]?.payload.sessionId).toBe(sessionId(h))
    expect(h.state().table('bindings').get('fake-bot:direct:200')).toMatchObject({ sessionId: sessionId(h), workspaceId: 'ws-1' })
  })

  it('keeps a bound session for an owner whatever Preset it runs under', async () => {
    const root = await seedState(async (state) => {
      await state.table('sessions').put('chat-old', {
        sessionId: 'chat-old', ownerKey: 'fake:100', botId: 'fake-bot', platform: 'fake',
        route: { kind: 'direct', chatId: '100' }, cwd: '/x', createdAt: 1, agentProfile: 'stale',
      })
      await state.table('bindings').put('fake-bot:direct:100', { sessionId: 'chat-old' })
    })
    const h = await boot({ root })
    h.ctx.chatBridge.useBotSettings(() => ({ agentProfile: 'bot-profile' }))
    await h.say('100', 'hello')
    expect(h.client.of('session.create')).toHaveLength(0)
    expect(h.client.of('session.prompt')[0]?.payload.sessionId).toBe('chat-old')
  })
})

describe('session commands', () => {
  it('shows and selects models, and renames the session', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('200', '/model')
    await h.say('200', '/title x')
    expect(h.sent()).toEqual(Array(2).fill('No session yet. Send a message or /new first.'))
    await h.say('200', '/new')
    await h.say('200', '/model')
    await h.say('200', '/model p/m2')
    await h.say('200', '/model nonsense')
    await h.say('200', '/model p/none')
    await h.say('200', '/title')
    await h.say('200', '/title Project notes')
    expect(h.sent().slice(3)).toEqual([
      'Current: p/m1\nAvailable: p/m1, p/m2',
      'Model set to p/m2.',
      'Send /model <provider/model> with one of the available models.',
      'Send /model <provider/model> with one of the available models.',
      'Send /title <text>.',
      'Title set to "Project notes".',
    ])
    expect(h.client.of('session.selectModel')[0]?.payload).toMatchObject({ provider: 'p', model: 'm2' })
  })

  it('runs /compact, /plan, and /reset as Harniverse commands and reports their outcome', async () => {
    const h = await boot()
    await h.say('100', '/compact')
    expect(h.sent()).toEqual(['No session yet. Send a message or /new first.'])
    await h.say('100', '/new')
    await h.say('100', '/compact')
    expect(h.client.of('commands/execute')[0]?.payload).toMatchObject({ line: '/compact', images: [] })
    await h.say('100', '/reset')
    expect(h.client.of('commands/execute')[1]?.payload).toMatchObject({ agentId: sessionId(h), line: '/reset', images: [] })
    h.client.on('commands/execute', () => ({ commandId: 'c', result: { kind: 'success' } }))
    await h.say('100', '/plan off')
    expect(h.client.of('commands/execute')[2]?.payload.line).toBe('/plan off')
    h.client.on('commands/execute', () => ({ commandId: 'c', result: { kind: 'error', text: '' } }))
    await h.say('100', '/plan')
    h.client.on('commands/execute', () => ({ commandId: 'c', result: { kind: 'error' } }))
    await h.say('100', '/plan')
    h.client.on('commands/execute', () => undefined)
    await h.say('100', '/compact')
    // An error result with empty text has nothing to show, so that reply is not sent at all.
    expect(h.sent().slice(2)).toEqual(['Compacted.', 'Compacted.', 'Done.', 'The command failed.', 'Harniverse did not recognize that command.'])
  })
})

describe('turn control', () => {
  it('stops only a running turn, and only its initiator or an owner', async () => {
    const h = await boot({ config: { members: [member(), member({ id: 'bob', userId: '201' })] } })
    await h.say('200', '/stop')
    await h.say('200', 'work')
    await h.say('200', '/stop')
    expect(h.sent().slice(0, 2)).toEqual(['No session yet.', 'Nothing is running.'])
    await run(h, lastRpc(h))
    await h.state().table('bindings').put('fake-bot:direct:201', { sessionId: sessionId(h) })
    await h.say('201', '/stop')
    expect(h.sent().at(-1)).toBe('Only the person who started this turn, or an owner, can stop it.')
    expect(h.client.of('session.cancel')).toHaveLength(0)
    await h.say('200', '/stop')
    expect(h.client.of('session.cancel')).toHaveLength(1)
    expect(h.sent().at(-1)).toBe('Stopping.')
    await h.state().table('bindings').put('fake-bot:direct:100', { sessionId: sessionId(h) })
    await h.say('100', '/stop')
    expect(h.client.of('session.cancel')).toHaveLength(2)
  })

  it('lets anyone stop a turn that was not started from chat', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('200', '/new')
    await h.client.mux().event(sessionId(h), 1, 'turn/start', { turn: 1 })
    await h.say('200', '/stop')
    expect(h.client.of('session.cancel')).toHaveLength(1)
  })

  it('steers only a running turn', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('200', '/steer go left')
    await h.say('200', 'work')
    await h.say('200', '/steer go left')
    expect(h.sent()[0]).toBe('Nothing is running to steer. Send a normal message instead.')
    expect(h.sent()[1]).toBe('Nothing is running to steer. Send a normal message instead.')
    await run(h, lastRpc(h))
    await h.say('200', '/steer go left')
    expect(h.client.of('session.prompt').at(-1)?.payload).toEqual({
      sessionId: sessionId(h), mode: 'steer', content: [{ type: 'text', text: 'go left' }],
      origin: { channel: 'bot', platform: 'fake', platformUserId: '200' },
    })
  })

  it('lists and removes queued prompts of the requester', async () => {
    const h = await boot({ config: { members: [member(), member({ id: 'bob', userId: '201' })] } })
    await h.say('200', '/queue')
    await h.say('200', 'first job')
    await h.say('200', 'second job with a very long description that exceeds the preview width')
    await h.say('200', '/queue')
    expect(h.sent().at(-1)).toBe('1. [queue] first job\n2. [queue] second job with a very long description…')
    await h.say('200', '/unqueue 9')
    await h.say('200', '/unqueue x')
    expect(h.sent().slice(-2)).toEqual(Array(2).fill('Nothing to remove. Send /queue to see your queued prompts.'))
    await h.say('200', '/unqueue 1')
    expect(h.client.of('session.updateQueue')[0]?.payload).toEqual({ sessionId: sessionId(h), itemId: 'inbox-1', action: { kind: 'remove' } })
    await h.say('200', '/unqueue')
    expect(h.client.of('session.updateQueue')[1]?.payload.itemId).toBe('inbox-2')
    await h.say('200', '/queue')
    expect(h.sent().at(-1)).toBe('Nothing is queued.')
    await h.say('201', '/queue')
    await h.say('201', '/unqueue')
    expect(h.sent().at(-1)).toBe('Nothing to remove. Send /queue to see your queued prompts.')
  })

  it('reports an owner status with the workspace, the session, and the latest prompt', async () => {
    const h = await boot()
    h.client.mux().options.onState?.('open')
    await h.say('100', '/status')
    expect(h.sent()[0]).toBe(`${OWNER_LINE}\nHarniverse events: open\nHarniverse host: connected\nWorkspace: (default)\nSession: none`)
    await h.say('100', 'work')
    h.client.mux().markOpen()
    await h.say('100', '/status')
    const status = h.sent().at(-1)!
    expect(status).toContain('Last prompt: queued')
    expect(status).toMatch(/Session: \.\.\.[0-9a-f]{8}\nLast prompt: queued$/)
    await run(h, lastRpc(h))
    await h.say('100', '/status')
    expect(h.sent().at(-1)).toMatch(/\(running\)$/)
    h.client.describeHost = () => Promise.reject(new Error('down'))
    await h.say('100', '/status')
    expect(h.sent().at(-1)).toContain('Harniverse host: unreachable')
    h.client.on('workspace.list', () => { throw new HarniverseError('transport-failed', 'down') })
    await h.say('100', '/status')
    await h.say('100', '/whoami')
    const tail = sessionId(h).slice(-8)
    expect(h.sent().slice(-2)).toEqual([
      `${OWNER_LINE}\nHarniverse events: open\nHarniverse host: unreachable\nWorkspace: (unavailable)\nSession: ...${tail} (running)`,
      `fake:100 - owner\nWorkspace: (unavailable)\nSession: ...${tail} (running)`,
    ])
    await h.say('100', '/ws')
    expect(h.sent().at(-1)).toBe('The assistant service is unavailable right now.')
  })

  it('shows a member and an unpaired sender only their own role and the connection state', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('200', 'work')
    await h.say('200', '/status')
    await h.say('200', '/whoami')
    expect(h.sent()).toEqual(['Harniverse host: connected', 'fake:200 - member alice'])
    await h.say('999', '/status')
    expect(h.sent().at(-1)).toBe('Harniverse host: connected')
  })
})

describe('attachments', () => {
  it('inlines images, uploads other files, and reports what it could not use', async () => {
    const h = await boot({
      config: { members: [member({ dshRemoteHost: undefined })], inbound: { maxFiles: 3, maxFileBytes: 1_000, maxInlineImageBytes: 10 } },
    })
    h.adapter.attachments.set('a1', { bytes: new Uint8Array([1, 2, 3]), mediaType: 'image/png' })
    h.adapter.attachments.set('a2', { bytes: new Uint8Array(20), mediaType: 'image/png' })
    h.adapter.attachments.set('a3', { bytes: new Uint8Array([9]), mediaType: 'text/plain' })
    h.adapter.attachments.set('big', { bytes: new Uint8Array(2_000), mediaType: 'text/plain' })
    await h.send(message('200', 'look', { attachments: [
      { attachmentId: 'a1', name: 'shot.png' }, { attachmentId: 'a2' }, { attachmentId: 'a3', name: 'notes.txt' },
      { attachmentId: 'big' },
    ] }))
    const content = h.client.of('session.prompt')[0]?.payload.content as Array<Record<string, unknown>>
    expect(content[0]).toEqual({ type: 'text', text: 'look' })
    expect(content[1]).toEqual({ type: 'image', mediaType: 'image/png', data: 'AQID', name: 'shot.png' })
    expect(content[2]).toMatchObject({ type: 'file', attachmentId: 'att-1', bytes: 20, mediaType: 'image/png' })
    expect(content[3]).toMatchObject({ type: 'file', attachmentId: 'att-2', bytes: 1, name: 'notes.txt', mediaType: 'text/plain' })
    expect(h.sent()).toEqual(['Only the first 3 attachments were used.'])
  })

  it('skips an attachment that cannot be downloaded and sends attachment-only prompts', async () => {
    const h = await boot({ config: { members: [member({ dshRemoteHost: REMOTE })] } })
    h.adapter.attachments.set('a1', { bytes: new Uint8Array(2_000_000_0), mediaType: 'application/zip' })
    await h.send(message('200', '', { attachments: [{ attachmentId: 'missing', name: 'gone.bin' }, { attachmentId: 'also-missing' }] }))
    expect(h.sent()).toEqual(['Could not use the attachment gone.bin.', 'Could not use the attachment also-missing.'])
    expect(h.client.of('session.prompt')).toHaveLength(0)
    await h.send(message('200', '', { attachments: [{ attachmentId: 'a1' }] }))
    expect(h.client.uploads[0]?.options).toEqual({ remoteHost: REMOTE })
    expect((h.client.of('session.prompt')[0]?.payload.content as unknown[])).toHaveLength(1)
  })

  it('inlines an unnamed image without a name field', async () => {
    const h = await boot({ config: { members: [member()] } })
    h.adapter.attachments.set('a1', { bytes: new Uint8Array([1]), mediaType: 'image/jpeg' })
    await h.send(message('200', '', { attachments: [{ attachmentId: 'a1' }] }))
    expect(h.client.of('session.prompt')[0]?.payload.content).toEqual([{ type: 'image', mediaType: 'image/jpeg', data: 'AQ==' }])
  })

  it('ignores an empty message with no attachments', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('200', '')
    expect(h.adapter.transcript).toHaveLength(0)
    expect(h.client.of('session.prompt')).toHaveLength(0)
  })

  it('aborts an attachment that exceeds the cap mid-stream', async () => {
    const h = await boot({ config: { members: [member()], inbound: { maxFiles: 5, maxFileBytes: 10, maxInlineImageBytes: 10 } } })
    h.adapter.fetchAttachment = () => Promise.resolve({
      mediaType: 'text/plain',
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(6))
          controller.enqueue(new Uint8Array(6))
          controller.close()
        },
      }),
    })
    await h.send(message('200', 'x', { attachments: [{ attachmentId: 'a' }] }))
    expect(h.sent()[0]).toBe('Could not use the attachment a.')
  })
})
