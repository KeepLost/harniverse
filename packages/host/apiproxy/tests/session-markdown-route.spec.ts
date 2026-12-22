/**
 * session.markdown host path: the GET/HEAD carrier endpoint renders one
 * Session's complete logical log as inline Markdown through session-query, and
 * the degenerate compositions fail cleanly (missing/blank id → 400, missing
 * service → 500, absent Session → 404, any other read failure → opaque 500).
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId, MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { createApiProxy, toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'

const sid = (id: string): SessionId => id as SessionId
const SESSION_ID = sid('session-markdown-route')

const EVENTS: SessionEvent[] = [
  { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
  {
    type: 'user/message',
    seq: 2,
    time: 2,
    surfaceOp: 'append',
    data: {
      role: 'user',
      id: MessageId('message-1'),
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Route question' }],
    },
  },
  {
    type: 'session/title',
    seq: 3,
    time: 3,
    data: { title: 'Route title from events', messageSeqs: [2], source: { kind: 'fallback' } },
  },
  {
    type: 'assistant/message',
    seq: 4,
    time: 4,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        id: MessageId('message-2'),
        source: { kind: 'model', provider: 'test', model: 'test' },
        content: [{ type: 'text', text: 'Route answer' }],
      },
    },
  },
  {
    type: 'tool/call',
    seq: 5,
    time: 5,
    data: { turn: 1, step: 1, callId: CallId('call-1'), name: 'bash', arguments: '{}' },
  },
  {
    type: 'tool/result',
    seq: 6,
    time: 6,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'user',
        id: MessageId('message-3'),
        source: { kind: 'tool', callId: CallId('call-1') },
        content: [{ type: 'tool-result', toolCallId: CallId('call-1'), content: [{ type: 'text', text: 'tool output' }] }],
      },
    },
  },
  { type: 'turn/end', seq: 7, time: 7, data: { turn: 1, reason: { kind: 'completed' } } },
]

function sessionNotFoundError(): Error {
  return Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

async function buildApi(services: {
  readSession?: (id: SessionId, signal?: AbortSignal) => Promise<{ events: SessionEvent[] }>
} = {}) {
  const ctx = new Context()
  await ctx.plugin(UserQuestionService)
  if (services.readSession !== undefined) {
    ctx.provide('sessionQuery', { readSession: services.readSession } as never)
  }
  return createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
}

describe('session.markdown endpoint', () => {
  it('serves the complete logical log as inline Markdown named after the Session', async () => {
    const readSession = vi.fn(async () => ({ session: { id: SESSION_ID }, events: EVENTS }))
    const api = await buildApi({ readSession })
    const response = await toFetchHandler(api).fetch(
      new Request('http://host/api/session.markdown?sessionId=session-markdown-route'),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(response.headers.get('content-disposition')).toBe('inline; filename="dsh-session-session-markdown-route.md"')
    const markdown = await response.text()
    expect(markdown).toContain('# Route title from events')
    expect(markdown).toContain('> Route question')
    expect(markdown).toContain('Route answer')
    expect(markdown).not.toContain('Session file:')
    expect(markdown.endsWith('\n')).toBe(true)
    expect(readSession).toHaveBeenCalledOnce()
    expect(readSession).toHaveBeenCalledWith(SESSION_ID)
  })

  it('sanitizes the Session id in the inline filename', async () => {
    const api = await buildApi({ readSession: async () => ({ events: [] }) })
    const response = await toFetchHandler(api).fetch(
      new Request('http://host/api/session.markdown?sessionId=a%2Fb%20c'),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toBe('inline; filename="dsh-session-a_b_c.md"')
  })

  it('answers HEAD with the GET status and headers but no body', async () => {
    const readSession = vi.fn(async () => ({ events: EVENTS }))
    const api = await buildApi({ readSession })
    const response = await toFetchHandler(api).fetch(
      new Request('http://host/api/session.markdown?sessionId=session-markdown-route', { method: 'HEAD' }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(response.headers.get('content-disposition')).toBe('inline; filename="dsh-session-session-markdown-route.md"')
    expect(response.body).toBeNull()
    expect(readSession).toHaveBeenCalledOnce()
  })

  it('answers a bodyless 404 from HEAD', async () => {
    const api = await buildApi({ readSession: async () => { throw sessionNotFoundError() } })
    const response = await toFetchHandler(api).fetch(
      new Request('http://host/api/session.markdown?sessionId=session-markdown-route', { method: 'HEAD' }),
    )

    expect(response.status).toBe(404)
    expect(response.body).toBeNull()
  })

  it('answers 400 when the sessionId query parameter is absent or blank', async () => {
    const readSession = vi.fn(async () => ({ events: EVENTS }))
    const api = await buildApi({ readSession })
    const handler = toFetchHandler(api)

    expect((await handler.fetch(new Request('http://host/api/session.markdown'))).status).toBe(400)
    expect((await handler.fetch(new Request('http://host/api/session.markdown?sessionId='))).status).toBe(400)
    expect(readSession).not.toHaveBeenCalled()
  })

  it('answers 500 when the deployment mounts no session-query service', async () => {
    const api = await buildApi()
    const response = await toFetchHandler(api).fetch(
      new Request('http://host/api/session.markdown?sessionId=session-markdown-route'),
    )

    expect(response.status).toBe(500)
    expect(await response.text()).toContain('session-query')
  })

  it('maps a missing Session to 404', async () => {
    const api = await buildApi({ readSession: async () => { throw sessionNotFoundError() } })
    const response = await toFetchHandler(api).fetch(
      new Request('http://host/api/session.markdown?sessionId=session-markdown-route'),
    )

    expect(response.status).toBe(404)
    expect(await response.text()).toBe('session not found')
  })

  it('sanitizes every other read failure as an opaque 500', async () => {
    const api = await buildApi({
      readSession: async () => { throw new Error('failed at /private/host/session.jsonl') },
    })
    const response = await toFetchHandler(api).fetch(
      new Request('http://host/api/session.markdown?sessionId=session-markdown-route'),
    )

    expect(response.status).toBe(500)
    const detail = await response.text()
    expect(detail).toBe('session markdown export failed to read the stored log')
    expect(detail).not.toContain('/private/host')
  })

  it('sanitizes a non-Error rejection without claiming the Session is absent', async () => {
    const api = await buildApi({ readSession: async () => { throw { code: 'SESSION_QUERY_SESSION_NOT_FOUND' } } })
    const response = await toFetchHandler(api).fetch(
      new Request('http://host/api/session.markdown?sessionId=session-markdown-route'),
    )

    expect(response.status).toBe(500)
    expect(await response.text()).toBe('session markdown export failed to read the stored log')
  })

  it('preserves request cancellation before and during the read instead of translating it to an HTTP status', async () => {
    const readSession = vi.fn(async () => ({ events: EVENTS }))
    const api = await buildApi({ readSession })
    const cancellation = new Error('request cancelled')
    const before = new AbortController()
    before.abort(cancellation)
    await expect(api.downloads.sessionMarkdown({ sessionId: SESSION_ID }, before.signal)).rejects.toBe(cancellation)
    expect(readSession).not.toHaveBeenCalled()

    const during = new AbortController()
    const failing = await buildApi({
      readSession: async () => { during.abort(cancellation); throw new Error('aborted read') },
    })
    await expect(failing.downloads.sessionMarkdown({ sessionId: SESSION_ID }, during.signal)).rejects.toBe(cancellation)
  })
})
