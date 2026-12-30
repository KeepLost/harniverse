/**
 * Session resume browser half on a real cordis Context with fake command /
 * sessions faces: the plugin hangs the /resume popup decoration on the host
 * command (options over the session's resume projection, the current mode
 * active) and the restart question card in the conversation.input.dock strip;
 * both submit /resume lines through the commands Remote and fold admission
 * outcomes into thrown errors or a user-visible failure line; fiber disposal
 * removes both contributions (HMR safety).
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { SlotRegistry, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { CommandDecoration } from '@deepseek-ai/dsh-client-ui-commands/client'
import { ResumeAskCard } from '../src/client/ResumeAskCard.tsx'
import type { ResumeAskCardInjected } from '../src/client/index.ts'
import type { ResumeView } from '@deepseek-ai/dsh-session-resume/types'
import { apply, inject } from '../src/client/index.ts'
import { en } from '../src/client/locales.ts'
import { apply as nodeApply } from '../src/index.ts'

const SID = 's-resume' as SessionId

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: { 'conversation.input.dock': { kind: 'list', scope: 'session' } },
  } as never, () => null)
  const execute = vi.fn((_sessionId: SessionId, _line: string) =>
    Promise.resolve({ ok: true as const, value: { commandId: 'c1', result: { kind: 'success' as const } } }))
  const commandsRemote = { execute }
  ctx.provide('remote', { commands: commandsRemote })
  ctx.provide('remote.commands', commandsRemote)
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('en')
  ctx.provide('locale', locale)
  let decoration: CommandDecoration | undefined
  ctx.provide('commandUi', {
    decorate(c: CommandDecoration) {
      decoration = c
      return () => { decoration = undefined }
    },
  })
  const values = new Map<SessionId, ResumeView>()
  ctx.provide('sessions', {
    binding: (id: SessionId) => (id === SID ? { sessionId: id, session: { projections: { faceOf: (key: string) => ({
      getSnapshot: () => (key === 'resume' ? values.get(id) : undefined),
      subscribe: () => () => {},
    }) } } } : undefined),
  })
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return {
    ctx, fiber, values, execute, locale,
    decoration: () => decoration,
    card: () => ctx.slots.entries('conversation.input.dock').find(entry => entry.component === ResumeAskCard),
  }
}

describe('ui-session-resume browser plugin', () => {
  it('node-half apply is an intentional no-op', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })

  it('declares every service it binds', () => {
    expect(inject).toEqual(['commandUi', 'sessions', 'slots', 'locale', 'remote', 'remote.commands'])
  })

  it('hangs the /resume popup decoration on the host command over the resume projection', async () => {
    const b = await bench()
    const c = b.decoration()!
    expect(c.name).toBe('resume')
    expect(c.ui.kind).toBe('popupSelect')
    const session = { sessionId: SID }
    // The host /resume row alone gates the picker; every session it resolves for may open it.
    expect(c.available(session)).toBe(true)
    // A session the client holds no resume row for is the product default, never a missing capability.
    expect(await c.ui.options(session, new AbortController().signal).then(o => o.map(option => option.active === true)))
      .toEqual([true, false, false])
    b.values.set(SID, { mode: 'ask', pending: false })
    const options = await c.ui.options(session, new AbortController().signal)
    expect(options.map(option => [option.id, option.label, option.detail, option.active === true])).toEqual([
      ['off', en['mode.off'], en['mode.off.detail'], false],
      ['ask', en['mode.ask'], en['mode.ask.detail'], true],
      ['on', en['mode.on'], en['mode.on.detail'], false],
    ])
    // A session without a binding reads the default too; the host answers the submitted line.
    expect(await c.ui.options({ sessionId: 'ghost' as SessionId }, new AbortController().signal).then(o => o.map(option => option.active === true)))
      .toEqual([true, false, false])
  })

  it('a pick submits the /resume mode line; rejection and unmatched throw', async () => {
    const b = await bench()
    const c = b.decoration()!
    const session = { sessionId: SID }
    b.values.set(SID, { mode: 'off', pending: false })
    await c.ui.onSelect({ id: 'on', label: 'Resume automatically' }, session)
    expect(b.execute).toHaveBeenLastCalledWith(SID, '/resume on', [])
    b.execute.mockResolvedValueOnce({ ok: false, error: { code: 'internal', message: 'boom', details: {} } } as never)
    await expect(c.ui.onSelect({ id: 'ask', label: 'Ask' }, session)).rejects.toThrow(/boom \(internal\)/)
    b.execute.mockResolvedValueOnce({ ok: true, value: undefined } as never)
    await expect(c.ui.onSelect({ id: 'ask', label: 'Ask' }, session)).rejects.toThrow(/unknown command: \/resume ask/)
  })

  it('registers the restart question card and answers through the /resume command', async () => {
    const b = await bench()
    const entry = b.card()!
    expect(entry.options).toEqual({ id: 'resume', order: 5 })
    const injected = (entry.inject as unknown as (id: SessionId) => ResumeAskCardInjected)(SID)
    await expect(injected.decide('continue')).resolves.toBeNull()
    expect(b.execute).toHaveBeenLastCalledWith(SID, '/resume continue', [])
    b.execute.mockResolvedValueOnce({
      ok: false,
      error: { code: 'session-not-found', message: 'gone', details: {} },
    } as never)
    await expect(injected.decide('dismiss')).resolves.toBe('gone (session-not-found)')
    b.execute.mockResolvedValueOnce({ ok: true, value: undefined } as never)
    await expect(injected.decide('dismiss')).resolves.toBe('unknown command: /resume dismiss')
  })

  it('waits until the conversation declares the dock strip, and disposal removes both contributions', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    ctx.provide('remote', { commands: {} })
    ctx.provide('remote.commands', {})
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('sessions', {})
    let decoration: CommandDecoration | undefined
    ctx.provide('commandUi', { decorate: (c: CommandDecoration) => { decoration = c; return () => { decoration = undefined } } })
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    expect(ctx.slots.entries('conversation.input.dock')).toHaveLength(0)
    ctx.slots.register({
      name: 'root', children: { 'conversation.input.dock': { kind: 'list', scope: 'session' } },
    } as never, () => null)
    await Promise.resolve()
    expect(ctx.slots.entries('conversation.input.dock')).toHaveLength(1)
    await fiber.dispose()
    expect(decoration).toBeUndefined()
    expect(ctx.slots.entries('conversation.input.dock')).toHaveLength(0)
  })
})
