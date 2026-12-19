/** Admission: private chats only, default deny without a pairing hint, pairing, owner bindings, duplicates, the closed command table. */

import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HarniverseError } from '@deepseek-ai/dsh-chat-harniverse-client'
import { OWNER_TTL_MS } from '../src/owners.ts'
import { issueCode } from '../src/pairing.ts'
import { boot, cleanup, member, message } from './helpers.ts'

afterEach(cleanup)

const INVALID_CODE = 'That pairing code is not valid or has expired.'
const OWNER_ONLY = 'Only an owner can use that command.'

describe('private chats only', () => {
  it('drops every group message, addressed or not, before anything else', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('100', 'hello', { kind: 'group' })
    await h.say('100', '/pair-group', { kind: 'group' })
    await h.say('200', 'hello', { kind: 'group', addressed: false })
    await h.send({ type: 'interaction', interactionId: 'i', actionId: 'approve:x', route: { kind: 'group', chatId: 'g' }, sender: { userId: '100', isBot: false } })
    expect(h.adapter.transcript).toHaveLength(0)
    expect(h.client.calls).toHaveLength(0)
    expect(h.state().table('seen').size).toBe(0)
  })
})

describe('default deny', () => {
  it('stays silent for a sender nobody knows, and never hints at pairing', async () => {
    const h = await boot({ owners: [] })
    await h.say('999', 'hello')
    await h.say('999', 'hello again')
    expect(h.adapter.transcript).toHaveLength(0)
    expect(h.client.of('session.prompt')).toHaveLength(0)
  })

  it('answers an unpaired sender only for /id, /help, /whoami, /status, and /pair', async () => {
    const h = await boot({ owners: [], config: { members: [member()] } })
    h.client.mux().options.onState?.('open')
    await h.say('999', '/id')
    await h.say('999', '/help')
    await h.say('999', '/whoami')
    await h.say('999', '/status')
    await h.say('999', '/pair AAAAA-AAAAA')
    for (const text of ['/new', 'please help', '/members', '/invite alice', '/stop', '/etc/passwd', '/pair-group']) await h.say('999', text)
    expect(h.sent()).toEqual([
      'Platform: fake\nUser ID: 999',
      [
        'Commands you can use:',
        '/id - show your platform and platform user id',
        '/help - list the commands you can use',
        '/whoami - show your role; an owner also sees the workspace and session of this chat',
        '/status - show the connection state of the bridge',
        '/pair <code> - pair as owner with a one-time pairing code',
        'Anything else you send is ignored until you are paired.',
      ].join('\n'),
      'fake:999 - not paired',
      'Harniverse events: open\nHarniverse host: connected',
      INVALID_CODE,
    ])
    expect(h.client.of('session.prompt')).toHaveLength(0)
  })

  it('answers /id from anyone with the values its prompts carry as origin, and makes no Host call', async () => {
    const h = await boot()
    await h.say('100', '/id', { displayName: 'The Owner' })
    await h.say('200', '/id')
    await h.say('999', '/id')
    expect(h.sent()).toEqual(['Platform: fake\nUser ID: 100', 'Platform: fake\nUser ID: 200', 'Platform: fake\nUser ID: 999'])
    expect(h.client.calls).toHaveLength(0)
    expect(h.state().table('sessions').size).toBe(0)
  })

  it('answer /id from a paired sender as readily, without another Host call', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('100', '/whoami')
    await h.say('200', '/whoami')
    const calls = h.client.calls.length
    await h.say('100', '/id')
    await h.say('200', '/id')
    expect(h.sent().slice(2)).toEqual(['Platform: fake\nUser ID: 100', 'Platform: fake\nUser ID: 200'])
    expect(h.client.calls).toHaveLength(calls)
  })

  it('ignores bot senders and edited or deleted messages', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('200', 'hi', { isBot: true })
    await h.say('200', '/id', { isBot: true })
    await h.send({ type: 'message-edited', messageId: 'm', route: { kind: 'direct', chatId: '200' }, sender: { userId: '200', isBot: false }, text: '/whoami', controlText: '/whoami', platformTime: 1 })
    await h.send({ type: 'message-deleted', messageId: 'm', route: { kind: 'direct', chatId: '200' }, platformTime: 1 })
    expect(h.adapter.transcript).toHaveLength(0)
  })
})

describe('pairing', () => {
  it('pairs an owner through the Host with a one-time code, refreshes the bindings, and refuses reuse', async () => {
    const h = await boot({ owners: [] })
    h.client.acceptOwnerCode('ABCDE-FGHJK')
    await h.say('500', '/pair ABCDE-FGHJK', { displayName: 'Dana' })
    expect(h.sent()[0]).toBe('Paired as owner. Send /help for the commands.')
    expect(h.client.calls.map(call => call.method)).toEqual(['chatBots/snapshot', 'chatBots/redeemOwnerCode', 'chatBots/snapshot'])
    expect(h.client.of('chatBots/redeemOwnerCode')[0]?.payload).toEqual({ input: { code: 'ABCDE-FGHJK', platform: 'fake', userId: '500', displayName: 'Dana' } })
    expect(h.client.of('chatBots/snapshot').map(call => call.payload)).toEqual([{}, {}])
    await h.say('500', '/help')
    expect(h.sent()[1]).toContain('/invite <member>')
    expect(h.client.calls).toHaveLength(3)
    await h.say('501', '/pair ABCDE-FGHJK')
    expect(h.sent()[2]).toBe(INVALID_CODE)
    await h.say('500', '/pair ABCDE-FGHJK')
    expect(h.sent().at(-1)).toBe('You are already paired.')
    expect(h.state().table('members').size).toBe(0)
  })

  it('pairs an owner without a display name and leaves that field out of the request', async () => {
    const h = await boot({ owners: [] })
    h.client.acceptOwnerCode('ABCDE-FGHJK')
    await h.say('500', '/pair abcde-fghjk'.toUpperCase())
    expect(h.client.of('chatBots/redeemOwnerCode')[0]?.payload).toEqual({ input: { code: 'ABCDE-FGHJK', platform: 'fake', userId: '500' } })
    expect(h.sent()).toEqual(['Paired as owner. Send /help for the commands.'])
  })

  it('sends a display name the Host can record: one line, at most 256 characters, none for a blank name', async () => {
    const h = await boot({ owners: [] })
    h.client.acceptOwnerCode('ABCDE-FGHJK')
    await h.say('501', '/pair ABCDE-FGHJK', { displayName: '  \n Dana\u0001King  ' })
    await h.say('502', '/pair ABCDE-FGHJK', { displayName: `x${'y'.repeat(400)}` })
    await h.say('503', '/pair ABCDE-FGHJK', { displayName: ' \n\t ' })
    expect(h.client.of('chatBots/redeemOwnerCode').map(call => (call.payload.input as { displayName?: string } | undefined)?.displayName)).toEqual(['Dana King', `x${'y'.repeat(255)}`, undefined])
  })

  it('answers an unknown, an expired, and an empty code with the reply an invalid code gets', async () => {
    const h = await boot({ owners: [] })
    h.client.on('chatBots/redeemOwnerCode', () => { throw new HarniverseError('rpc-rejected', 'x', { rpcCode: 'expired-code' }) })
    await h.say('500', '/pair ABCDE-FGHJK')
    h.client.on('chatBots/redeemOwnerCode', () => { throw new HarniverseError('rpc-rejected', 'x', { rpcCode: 'invalid-code' }) })
    await h.say('500', '/pair ABCDE-FGHJK')
    await h.say('500', '/pair')
    expect(h.sent()).toEqual([INVALID_CODE, INVALID_CODE, INVALID_CODE])
    expect(h.client.of('chatBots/redeemOwnerCode')).toHaveLength(2)
  })

  it('reports a Host that cannot redeem the code as unavailable', async () => {
    const h = await boot({ owners: [] })
    h.client.on('chatBots/redeemOwnerCode', () => { throw new HarniverseError('transport-failed', 'down') })
    await h.say('500', '/pair ABCDE-FGHJK')
    expect(h.sent()).toEqual(['The assistant service is unavailable right now.'])
  })

  it('pairs a member through an owner invite, once, and revokes them', async () => {
    const h = await boot({ config: { members: [member({ userId: undefined })] } })
    await h.say('100', '/invite alice')
    const code = /: ([0-9A-Z]{5}-[0-9A-Z]{5})\./.exec(h.sent()[0]!)![1]!
    expect(h.sent()[0]).toContain('expires in 24 hours')
    await h.say('201', `/pair ${code}`)
    expect(h.sent()[1]).toBe('Paired as alice. Send /help for the commands.')
    await h.say('202', `/pair ${code}`)
    expect(h.sent()[2]).toBe(INVALID_CODE)
    await h.say('201', '/whoami')
    expect(h.sent()[3]).toBe('fake:201 - member alice')
    await h.say('100', '/invite alice')
    expect(h.sent()[4]).toBe('alice is already paired. Use /revoke first to issue a new code.')
    await h.say('100', '/members')
    expect(h.sent()[5]).toContain('alice (fake): paired;')
    await h.say('100', '/revoke alice')
    expect(h.sent()[6]).toBe('alice was unbound.')
    await h.say('201', 'anything')
    await h.say('201', '/whoami')
    expect(h.sent().slice(7)).toEqual(['fake:201 - not paired'])
    await h.say('100', '/revoke alice')
    expect(h.sent().at(-1)).toBe('alice is not paired.')
  })

  it('refuses a member code redeemed on another platform or for an unknown or already bound member', async () => {
    const h = await boot({ config: { members: [member({ userId: undefined, platform: 'other' }), member({ id: 'bob', userId: '300' })] } })
    const codes = h.state().table('codes')
    const wrongPlatform = await issueCode(codes, { kind: 'member', memberId: 'alice', expiresAt: Date.now() + 60_000 })
    const unknown = await issueCode(codes, { kind: 'member', memberId: 'ghost', expiresAt: Date.now() + 60_000 })
    const staticMember = await issueCode(codes, { kind: 'member', memberId: 'bob', expiresAt: Date.now() + 60_000 })
    for (const code of [wrongPlatform, unknown, staticMember]) await h.say('999', `/pair ${code}`)
    expect(h.sent()).toEqual(Array(3).fill('That pairing code cannot be used here.'))
    expect(h.state().table('members').size).toBe(0)
  })

  it('tells the owner about invalid invite, revoke, and static members', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('100', '/invite nobody')
    await h.say('100', '/invite alice')
    await h.say('100', '/revoke nobody')
    await h.say('100', '/revoke alice')
    await h.say('100', '/members')
    expect(h.sent()).toEqual([
      'Send /invite <member> with a configured member id.',
      'alice is already paired. Use /revoke first to issue a new code.',
      'Send /revoke <member> with a configured member id.',
      'alice is bound in the configuration; edit the configuration to remove them.',
      expect.stringContaining('alice (fake): static identity;'),
    ])
  })

  it('lists no members when none are configured', async () => {
    const h = await boot()
    await h.say('100', '/members')
    expect(h.sent()).toEqual(['No members are configured.'])
  })
})

describe('owner bindings', () => {
  it('serve a sender the Host binds as owner without any pairing in the bridge', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('200', '/whoami')
    await h.say('100', '/whoami')
    expect(h.sent()).toEqual(['fake:200 - member alice', 'fake:100 - owner\nWorkspace: (default)\nSession: none'])
    await h.say('100', '/help')
    expect(h.sent().at(-1)).toContain('/reset - ')
  })

  it('are read once and serve every later lookup until the TTL has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const h = await boot({ config: { members: [member()] } })
    await h.say('100', '/whoami')
    await h.say('100', '/whoami')
    await h.say('200', '/whoami')
    expect(h.client.of('chatBots/snapshot')).toHaveLength(1)
    vi.setSystemTime(Date.now() + OWNER_TTL_MS)
    await h.say('100', '/whoami')
    expect(h.client.of('chatBots/snapshot')).toHaveLength(2)
  })

  it('admit an owner bound on the Host after the bridge first read nobody', async () => {
    const h = await boot({ owners: [] })
    await h.say('500', 'hello')
    expect(h.adapter.transcript).toHaveLength(0)
    h.client.owners.push({ key: 'fake:500', platform: 'fake', userId: '500', pairedAt: 5 })
    await h.say('500', 'hello')
    expect(h.client.of('session.prompt')).toHaveLength(1)
    expect(h.client.of('chatBots/snapshot')).toHaveLength(2)
  })

  it('stop admitting a revoked owner once the cache is older than the TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const h = await boot()
    await h.say('100', '/whoami')
    h.client.owners = []
    await h.say('100', '/whoami')
    expect(h.sent().at(-1)).toContain('fake:100 - owner')
    vi.setSystemTime(Date.now() + OWNER_TTL_MS)
    await h.say('100', 'hello')
    expect(h.adapter.transcript).toHaveLength(2)
    expect(h.client.of('session.prompt')).toHaveLength(0)
  })

  it('keep the owners already read when the Host cannot answer a stale read, and report it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const h = await boot()
    const warn = vi.spyOn(h.ctx.logger, 'warn')
    await h.say('100', '/whoami')
    h.client.on('chatBots/snapshot', () => { throw new HarniverseError('transport-failed', 'down') })
    vi.setSystemTime(Date.now() + OWNER_TTL_MS)
    await h.say('100', '/whoami')
    expect(h.sent().at(-1)).toContain('fake:100 - owner')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('reading the owner bindings from Harniverse failed'))
  })

  it('admit nobody until the Host can list the owners', async () => {
    const h = await boot()
    h.client.on('chatBots/snapshot', () => { throw new HarniverseError('transport-failed', 'down') })
    await h.say('100', 'hello')
    await h.say('100', '/whoami')
    expect(h.sent()).toEqual(['fake:100 - not paired'])
    expect(h.client.of('session.prompt')).toHaveLength(0)
  })

  it('match the platform and the user id, never a display name or a binding on another platform', async () => {
    const h = await boot({ owners: [] })
    h.client.owners.push({ key: 'other:100', platform: 'other', userId: '100', displayName: 'The Owner', pairedAt: 1 })
    await h.say('100', '/whoami', { displayName: 'The Owner' })
    expect(h.sent()).toEqual(['fake:100 - not paired'])
    h.client.owners.push({ key: 'fake:100', platform: 'fake', userId: '100', pairedAt: 1 })
    await h.say('100', '/whoami', { displayName: 'Whoever' })
    expect(h.sent().at(-1)).toBe('fake:100 - owner\nWorkspace: (default)\nSession: none')
  })
})

describe('closed command table', () => {
  it('refuses unknown and path-like commands without calling the API or the model', async () => {
    const h = await boot({ config: { members: [member()] } })
    for (const text of ['/permission danger-full-access', '/etc/passwd', '/', '/export', '/context', '/pair-group']) await h.say('200', text)
    expect(h.sent()).toEqual(Array(6).fill('Unknown command. Send /help for the list.'))
    expect(h.client.of('session.prompt')).toHaveLength(0)
  })

  it('refuses a command the member was not granted and every owner-only command', async () => {
    const h = await boot({ config: { members: [member({ commands: ['ask'] })] } })
    await h.say('200', '/new')
    for (const text of ['/invite alice', '/sessions', '/session 1', '/ws', '/reset', '/members', '/revoke alice']) await h.say('200', text)
    await h.say('200', '/stop')
    expect(h.sent()).toEqual(['That command is not enabled for you.', ...Array<string>(7).fill(OWNER_ONLY), 'That command is not enabled for you.'])
  })

  it('reports usage for an empty /ask and /steer', async () => {
    const h = await boot()
    await h.say('100', '/ask')
    await h.say('100', '/steer')
    expect(h.sent()).toEqual(['Send /ask <text>.', 'Send /steer <text>.'])
  })

  it('refuses a plain prompt from a member without the ask command', async () => {
    const h = await boot({ config: { members: [member({ commands: ['stop'] })] } })
    await h.say('200', 'please help')
    expect(h.sent()).toEqual(['You cannot send prompts here.'])
    expect(h.client.of('session.prompt')).toHaveLength(0)
  })

  it('lists exactly the commands a sender may use', async () => {
    const h = await boot({ config: { members: [member({ commands: ['ask', 'stop'] })] } })
    await h.say('200', '/help')
    const text = h.sent()[0]!
    expect(text).toContain('/id - ')
    expect(text).toContain('/ask <text>')
    expect(text).toContain('/stop')
    for (const absent of ['/new', '/invite', '/pair ', '/sessions', '/ws ', '/reset', '/pair-group']) expect(text).not.toContain(absent)
  })
})

describe('duplicates', () => {
  it('handles a redelivered message id once and sends the prompt with a stable Idempotency-Key', async () => {
    const h = await boot()
    const event = message('100', 'hello', { id: 'dup-1' })
    await Promise.all([h.send(event), h.send(event)])
    await h.send(event)
    expect(h.client.of('session.prompt')).toHaveLength(1)
    const expected = createHash('sha256').update('fake:fake-bot:dup-1').digest('hex')
    expect(h.client.of('session.prompt')[0]?.options.idempotencyKey).toBe(expected)
    expect(h.client.of('session.create')[0]?.options.idempotencyKey).toBe(expected)
  })

  it('bounds the retained ids', async () => {
    const h = await boot({ config: { seenLimit: 10 } })
    for (let index = 0; index < 15; index += 1) await h.say('100', '/whoami', { id: `m-${String(index)}` })
    expect(h.state().table('seen').size).toBeLessThanOrEqual(10)
    expect(h.state().table('seen').size).toBeGreaterThan(5)
  })
})

describe('more admission paths', () => {
  it('refuses a member code when another code already bound that member', async () => {
    const h = await boot({ config: { members: [member({ userId: undefined })] } })
    const codes = h.state().table('codes')
    const first = await issueCode(codes, { kind: 'member', memberId: 'alice', expiresAt: Date.now() + 60_000 })
    const second = await issueCode(codes, { kind: 'member', memberId: 'alice', expiresAt: Date.now() + 60_000 })
    await h.say('201', `/pair ${first}`)
    await h.say('202', `/pair ${second}`)
    expect(h.sent()).toEqual(['Paired as alice. Send /help for the commands.', 'That pairing code cannot be used here.'])
  })

  it('sends /ask text as a normal prompt that carries the origin', async () => {
    const h = await boot({ config: { members: [member()] } })
    await h.say('200', '/ask what is 2+2?', { displayName: 'Alice' })
    const created = String(h.client.of('session.create')[0]?.payload.sessionId)
    expect(h.client.of('session.prompt')[0]?.payload).toEqual({
      sessionId: created, mode: 'queue', content: [{ type: 'text', text: 'what is 2+2?' }],
      origin: { channel: 'bot', platform: 'fake', platformUserId: '200' },
    })
  })

  it('shows every member kind in /members and nothing of other senders in /whoami', async () => {
    const h = await boot({
      config: {
        members: [
          member({ id: 'paired', userId: undefined, commands: [] }),
          member({ id: 'waiting', userId: undefined, commands: [] }),
          member({ id: 'remote', userId: '300', dshRemoteHost: '3f2a8c6e-1b4d-4e7a-9c05-8d2e6f1a7b39' }),
        ],
      },
    })
    await h.state().table('members').put('fake:501', { role: 'member', memberId: 'paired', pairedAt: 1 })
    await h.say('100', '/members')
    const lines = h.sent()[0]!.split('\n')
    expect(lines[0]).toBe('paired (fake): paired; no commands')
    expect(lines[1]).toBe('waiting (fake): not paired; no commands')
    expect(lines[2]).toContain('remote (fake): static identity;')
    await h.say('300', '/whoami')
    expect(h.sent().at(-1)).toBe('fake:300 - member remote')
    await h.say('100', '/whoami')
    expect(h.sent().at(-1)).not.toContain('remote')
  })
})
