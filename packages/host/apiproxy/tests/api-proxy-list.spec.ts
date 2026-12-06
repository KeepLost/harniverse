/** Host session.list: requests that arrive during one persistence listing share it. */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'

const defaults = { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }

function request(id: string): RpcRequest<Record<string, never>> {
  return { rpcId: RpcId(`list-${id}`), payload: {} }
}

describe('session.list', () => {
  it('shares one persistence listing between the requests that arrive while it is in flight', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const list = vi.fn(async () => {
      await gate
      return []
    })
    ctx.provide('sessionPersistence', { list, locate: () => undefined } as never)
    const api = createApiProxy(ctx, defaults)

    const first = api.sessions.list(request('first'))
    const second = api.sessions.list(request('second'))
    await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(1) })
    release()
    for (const response of await Promise.all([first, second])) {
      if (!response.result.ok) throw new Error('unreachable')
      expect(response.result.value.items).toEqual([])
    }
    // Once the shared listing settles, the next request lists again.
    await api.sessions.list(request('third'))
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('lets an aborted caller stop waiting without failing the caller that shares its listing', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const list = vi.fn(async () => {
      await gate
      return []
    })
    ctx.provide('sessionPersistence', { list, locate: () => undefined } as never)
    const api = createApiProxy(ctx, defaults)

    const controller = new AbortController()
    const cancelled = api.sessions.search({ rpcId: RpcId('search-left'), payload: { query: 'needle' } }, controller.signal)
    const stayed = api.sessions.list(request('stayed'))
    await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(1) })
    controller.abort(new Error('caller left'))
    release()
    const response = await stayed
    if (!response.result.ok) throw new Error('unreachable')
    expect(response.result.value.items).toEqual([])
    await cancelled // the search maps its own cancellation; it never started a second listing
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('fails only the caller whose signal aborts, whatever the abort reason is', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const list = vi.fn(async () => {
      await gate
      return []
    })
    ctx.provide('sessionPersistence', { list, locate: () => undefined } as never)
    ctx.provide('sessionQuery', { search: async () => { throw new Error('an aborted search never reaches its provider') } } as never)
    const api = createApiProxy(ctx, defaults)

    const controller = new AbortController()
    const left = api.sessions.search({ rpcId: RpcId('search-left-reason'), payload: { query: 'needle' } }, controller.signal)
    const stayed = api.sessions.list(request('stayed'))
    await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(1) })
    controller.abort('caller left')
    release()
    const response = await stayed
    if (!response.result.ok) throw new Error('unreachable')
    expect(response.result.value.items).toEqual([])
    const abandoned = await left
    if (abandoned.result.ok) throw new Error('the aborted search must not succeed')
    expect(abandoned.result.error.code).toBe('cancelled')
    expect(list).toHaveBeenCalledTimes(1)
  })
})
