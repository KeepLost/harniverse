import { describe, expect, it } from 'vitest'
import { RequestId, RpcId, sameAuthenticationPrincipalIdentity, transportError } from '../src/api/rpc.ts'
import {
  clientRequestSchema, clientResponseSchema, rpcErrorSchema, rpcIdSchema, rpcMessageSchema,
  rpcReceiptSchema, rpcResultSchema, serverRequestSchema, serverResponseSchema,
} from '../src/api/rpc.schema.ts'
import { z } from 'zod'
import {
  contentBlockSchema, sessionCancelRequestSchema, sessionCancelValueSchema, sessionCloseRequestSchema,
  sessionCloseValueSchema, sessionCreateRequestSchema, sessionDeleteRequestSchema, sessionDeleteValueSchema,
  sessionCreateValueSchema, sessionEventSchema, sessionHistoryRequestSchema, sessionHistoryValueSchema,
  sessionIdSchema, sessionListRequestSchema, sessionListValueSchema, sessionModelsRequestSchema,
  sessionModelsValueSchema, sessionPromptRequestSchema, sessionPromptValueSchema,
  sessionSearchRequestSchema, sessionSearchValueSchema, sessionSelectModelRequestSchema,
  sessionSelectModelValueSchema, sessionSummarySchema,
  sessionUpdateQueueRequestSchema, sessionUpdateQueueValueSchema,
  sessionWorkStatusRequestSchema, sessionWorkStatusValueSchema,
} from '../src/api/sessions.schema.ts'
import { sessionStatusRequestSchema, sessionStatusValueSchema } from '../src/api/session-status.schema.ts'
import {
  hostCreateDirectoryRequestSchema, hostCreateDirectoryValueSchema,
  hostDescribeRequestSchema, hostDescribeValueSchema,
  hostListDirectoryRequestSchema, hostListDirectoryValueSchema,
} from '../src/api/host.schema.ts'
import {
  workspaceArchiveSessionRequestSchema, workspaceArchiveSessionValueSchema,
  workspaceUnarchiveSessionRequestSchema, workspaceUnarchiveSessionValueSchema,
  workspaceCreateRequestSchema, workspaceCreateValueSchema, workspaceIdSchema,
  workspaceDeleteRequestSchema, workspaceDeleteValueSchema,
  workspaceInsertBeforeRequestSchema, workspaceInsertBeforeValueSchema,
  workspaceInsertSessionBeforeRequestSchema, workspaceInsertSessionBeforeValueSchema,
  workspaceListRequestSchema, workspaceListValueSchema,
  workspacePinSessionRequestSchema, workspacePinSessionValueSchema,
  workspaceRenameRequestSchema, workspaceRenameValueSchema, workspaceViewSchema,
  workspaceUnpinSessionRequestSchema, workspaceUnpinSessionValueSchema,
} from '../src/api/workspace.schema.ts'
import { skillEntrySchema, skillListRequestSchema, skillListValueSchema } from '../src/api/skills.schema.ts'
import { SESSION_SEARCH_CURSOR_MAX_CODE_UNITS } from '../src/api/session-search.ts'
import {
  agentPresetEntrySchema, agentPresetListValueSchema, agentPresetOpenDocumentValueSchema,
} from '../src/api/agent-presets.schema.ts'
import {
  hostFrameSchema, muxFrameSchema, askUserQuestionItemSchema, eventsMuxRequestSchema,
} from '../src/api/events.schema.ts'
import { approvalRequestIdSchema, approvalResponsePayloadSchema } from '../src/api/approvals.schema.ts'
import { askUserQuestionAnswerSchema, questionResponsePayloadSchema } from '../src/api/questions.schema.ts'
import { goalEditRequestSchema } from '../src/api/goals.schema.ts'
import { subagentPromptRequestSchema } from '../src/api/subagents.schema.ts'
import { apiDescribeValueSchema } from '../src/api/contract.schema.ts'
import { operationGetValueSchema } from '../src/api/operations.schema.ts'
import {
  workspaceGitCommitDiffRequestSchema, workspaceGitCommitDiffValueSchema,
  workspaceGitCommitFilesRequestSchema, workspaceGitCommitFilesValueSchema,
  workspaceGitCommitsValueSchema, workspaceGitStatusValueSchema,
} from '../src/api/workspace-git.schema.ts'

describe('RpcId', () => {
  it('brands a raw string at zero runtime cost', () => {
    expect(RpcId('abc')).toBe('abc')
    expect(rpcIdSchema.parse('abc')).toBe('abc')
    // No min-length: the id is an opaque echo token (see rpcIdSchema's contract).
    expect(rpcIdSchema.parse('')).toBe('')
    expect(() => rpcIdSchema.parse(42)).toThrow()
  })
})

describe('transportError', () => {
  it('folds Error and non-Error throws into the internal error branch', () => {
    expect(transportError(new Error('wire down'))).toEqual({ ok: false, error: { code: 'internal', message: 'wire down', details: {} } })
    expect(transportError('raw')).toMatchObject({ ok: false, error: { code: 'internal', message: 'raw' } })
  })
})

describe('sameAuthenticationPrincipalIdentity', () => {
  it('brands request correlation ids', () => {
    expect(RequestId('request-1')).toBe('request-1')
  })

  it('compares bypass and grant identities without crossing identity kinds', () => {
    const bypass = { kind: 'bypass' } as const
    const firstGrant = { kind: 'grant', grantId: 'grant-1', grantRevision: 1 } as never
    const sameGrant = { kind: 'grant', grantId: 'grant-1', grantRevision: 1 } as never
    const newerGrant = { kind: 'grant', grantId: 'grant-1', grantRevision: 2 } as never

    expect(sameAuthenticationPrincipalIdentity(bypass, bypass)).toBe(true)
    expect(sameAuthenticationPrincipalIdentity(bypass, firstGrant)).toBe(false)
    expect(sameAuthenticationPrincipalIdentity(firstGrant, undefined)).toBe(false)
    expect(sameAuthenticationPrincipalIdentity(firstGrant, sameGrant)).toBe(true)
    expect(sameAuthenticationPrincipalIdentity(firstGrant, newerGrant)).toBe(false)
  })
})

describe('rpcErrorSchema', () => {
  it('accepts every code branch with its required details', () => {
    expect(rpcErrorSchema.parse({ code: 'bad-request', message: 'm', details: { issues: [] } }).code).toBe('bad-request')
    expect(rpcErrorSchema.parse({ code: 'cancelled', message: 'm', details: {} }).code).toBe('cancelled')
    expect(rpcErrorSchema.parse({ code: 'session-not-found', message: 'm', details: { sessionId: 's' } }).code).toBe('session-not-found')
    expect(rpcErrorSchema.parse({ code: 'session-conflict', message: 'm', details: { sessionId: 's', requestedCwd: '/a', existingCwd: '/b' } }).code).toBe('session-conflict')
    expect(rpcErrorSchema.parse({ code: 'invalid-time-zone', message: 'm', details: { value: 'CST' } }).code).toBe('invalid-time-zone')
    expect(rpcErrorSchema.parse({ code: 'workspace-attach-failed', message: 'm', details: { sessionId: 's', workspaceId: 'w' } }).code).toBe('workspace-attach-failed')
    expect(rpcErrorSchema.parse({ code: 'workspace-not-found', message: 'm', details: { workspaceId: 'w' } }).code).toBe('workspace-not-found')
    expect(rpcErrorSchema.parse({ code: 'workspace-invalid-path', message: 'm', details: { path: '/x' } }).code).toBe('workspace-invalid-path')
    expect(rpcErrorSchema.parse({ code: 'workspace-name-conflict', message: 'm', details: { name: 'x' } }).code).toBe('workspace-name-conflict')
    expect(rpcErrorSchema.parse({ code: 'workspace-move-invalid', message: 'm', details: { workspaceId: 'w', sessionId: 's' } }).code).toBe('workspace-move-invalid')
    expect(rpcErrorSchema.parse({
      code: 'model-unavailable',
      message: 'm',
      details: { provider: 'p', model: 'm' },
    }).code).toBe('model-unavailable')
    expect(rpcErrorSchema.parse({ code: 'agent-busy', message: 'm', details: { reason: 'r' } }).code).toBe('agent-busy')
    expect(rpcErrorSchema.parse({
      code: 'queue-item-not-found',
      message: 'm',
      details: { itemId: 'i', status: { state: 'unknown' } },
    }).code).toBe('queue-item-not-found')
    expect(rpcErrorSchema.parse({ code: 'queue-item-not-user', message: 'm', details: { itemId: 'i' } }).code)
      .toBe('queue-item-not-user')
    expect(rpcErrorSchema.parse({ code: 'command-error', message: 'm', details: {} }).code).toBe('command-error')
    expect(rpcErrorSchema.parse({ code: 'unknown-command', message: 'm', details: {} }).code).toBe('unknown-command')
    expect(rpcErrorSchema.parse({ code: 'title-invalid', message: 'm', details: { sessionId: 's' } }).code).toBe('title-invalid')
    // The credentials producer still emits this code, so the branch has to stay.
    expect(rpcErrorSchema.parse({ code: 'credential-rejected', message: 'm', details: { ref: 'r' } }).code).toBe('credential-rejected')
    expect(rpcErrorSchema.parse({ code: 'internal', message: 'm', details: {} }).code).toBe('internal')
    expect(rpcErrorSchema.parse({ code: 'idempotency-key-reused', message: 'm', details: { key: 'k' } }).code).toBe('idempotency-key-reused')
  })

  it('carries the chat-bot management failure reason on the closed vocabulary', () => {
    const failure = { code: 'chat-bot-failed', message: '这个机器人已经添加过了', details: { reason: 'duplicate-bot' } }
    expect(rpcErrorSchema.parse(failure)).toEqual(failure)
    expect(serverResponseSchema.parse({
      type: 'server-response', rpcId: 'r1', result: { ok: false, error: failure }, authentication: { kind: 'bypass' },
    }).result).toEqual({ ok: false, error: failure })
    expect(() => rpcErrorSchema.parse({ code: 'chat-bot-failed', message: 'm', details: {} })).toThrow()
  })

  it('carries the prompt-origin refusal and the owner pairing code failures on the closed vocabulary', () => {
    for (const code of ['origin-not-allowed', 'invalid-code', 'expired-code'] as const) {
      expect(rpcErrorSchema.parse({ code, message: 'm', details: {} })).toEqual({ code, message: 'm', details: {} })
    }
  })

  it('carries a refused complete-output page and a refused artifact page on the closed vocabulary', () => {
    for (const code of ['job-output-unavailable', 'artifact-unavailable'] as const) {
      expect(rpcErrorSchema.parse({ code, message: 'm', details: {} })).toEqual({ code, message: 'm', details: {} })
    }
  })

  it('carries a refused session.search continuation reason on the closed vocabulary', () => {
    const refusal = { code: 'session-search-rejected', message: 'session-search cursor is invalid', details: { reason: 'SESSION_QUERY_INVALID_CURSOR' } }
    expect(rpcErrorSchema.parse(refusal)).toEqual(refusal)
    expect(() => rpcErrorSchema.parse({ code: 'session-search-rejected', message: 'm', details: {} })).toThrow()
  })

  it('rejects a known code with missing details', () => {
    expect(() => rpcErrorSchema.parse({ code: 'agent-busy', message: 'm', details: {} })).toThrow()
    expect(() => rpcErrorSchema.parse({ code: 'title-invalid', message: 'm', details: {} })).toThrow()
    expect(() => rpcErrorSchema.parse({ code: 'command-error', message: 'm' })).toThrow()
    expect(() => rpcErrorSchema.parse({ code: 'nope', message: 'm', details: {} })).toThrow()
  })
})

describe('control-plane additions', () => {
  it('validates contract discovery and operation lookup values', () => {
    expect(apiDescribeValueSchema.parse({ version: 1, methods: [{ method: 'goal.edit', requiredCapability: 'harniverse.operate', effect: 'mutate', stability: 'stable' }] })).toMatchObject({ version: 1 })
    expect(operationGetValueSchema.parse({ operationId: 'operation:1', kind: 'session.prompt', status: 'accepted', acceptedAt: 1 })).toMatchObject({ operationId: 'operation:1' })
  })
})

describe('rpcResultSchema', () => {
  it('accepts both result branches and rejects hybrids', () => {
    const schema = rpcResultSchema(z.object({ n: z.number() }))
    expect(schema.parse({ ok: true, value: { n: 1 } })).toEqual({ ok: true, value: { n: 1 } })
    const err = schema.parse({ ok: false, error: { code: 'internal', message: 'x', details: {} } })
    expect(err).toMatchObject({ ok: false })
    expect(() => schema.parse({ ok: true, error: {} })).toThrow()
  })
})

describe('wire full-form schemas', () => {
  it('parses the four quadrants and the union discriminates on type', () => {
    const cq = { type: 'client-request', rpcId: 'r1', method: 'session.list', payload: {} }
    const sr = { type: 'server-response', rpcId: 'r1', result: { ok: true, value: 1 }, authentication: { kind: 'bypass' } }
    const rq = { type: 'server-request', rpcId: 'r2', method: 'session/event', payload: { a: 1 } }
    const cr = { type: 'client-response', rpcId: 'r2', result: { ok: true, value: null } }
    expect(clientRequestSchema.parse(cq).method).toBe('session.list')
    expect(clientRequestSchema.parse({ ...cq, requestId: 'request-1' }).requestId).toBe('request-1')
    expect(serverResponseSchema.parse(sr).rpcId).toBe('r1')
    expect(serverRequestSchema.parse(rq).method).toBe('session/event')
    expect(clientResponseSchema.parse(cr).rpcId).toBe('r2')
    for (const message of [cq, sr, rq, cr]) expect(rpcMessageSchema.parse(message)).toBeTruthy()
    expect(() => rpcMessageSchema.parse({ type: 'other', rpcId: 'x' })).toThrow()
  })

  it('rejects a quadrant missing its members but accepts a valueless success result', () => {
    expect(() => clientRequestSchema.parse({ type: 'client-request', rpcId: 'r1' })).toThrow()
    expect(() => serverResponseSchema.parse({ type: 'server-response', rpcId: 'r1' })).toThrow()
    expect(() => serverResponseSchema.parse({ type: 'server-response', rpcId: 'r1', result: {} })).toThrow()
    // A void business result carries no value field; the endpoint's own second
    // parse is what requires a value for methods that return data.
    expect(serverResponseSchema.parse({
      type: 'server-response', rpcId: 'r1', result: { ok: true }, authentication: { kind: 'bypass' },
    }).rpcId)
      .toBe('r1')
    expect(() => serverResponseSchema.parse({
      type: 'server-response', rpcId: 'r1', result: { ok: true },
    })).toThrow()
  })
})

describe('rpcReceiptSchema', () => {
  it('accepts authenticated receipt branches and rejects missing carrier identity', () => {
    const authentication = { kind: 'bypass' as const }
    expect(rpcReceiptSchema.parse({ accepted: true, authentication })).toEqual({ accepted: true, authentication })
    expect(rpcReceiptSchema.parse({ accepted: false, reason: 'not-pending', authentication })).toEqual({ accepted: false, reason: 'not-pending', authentication })
    expect(rpcReceiptSchema.parse({ accepted: false, reason: 'bad-response', authentication })).toEqual({ accepted: false, reason: 'bad-response', authentication })
    expect(() => rpcReceiptSchema.parse({ accepted: true })).toThrow()
    expect(() => rpcReceiptSchema.parse({ accepted: false, reason: 'other' })).toThrow()
  })
})

describe('sessions domain schemas', () => {
  it('validates ids, summaries, and the event passthrough envelope', () => {
    expect(sessionIdSchema.parse('s1')).toBe('s1')
    expect(() => sessionIdSchema.parse('')).toThrow()
    expect(sessionSummarySchema.parse({ sessionId: 's1', updatedAt: 1, running: false, blank: true })).toMatchObject({ sessionId: 's1', blank: true })
    expect(sessionSummarySchema.parse({ sessionId: 's1', updatedAt: 1, running: true, blank: false, parentSessionId: 'p', cwd: '/x' }).cwd).toBe('/x')
    // blank is mandatory: a summary without it fails the parse.
    expect(() => sessionSummarySchema.parse({ sessionId: 's1', updatedAt: 1, running: false })).toThrow()
    const event = sessionEventSchema.parse({
      type: 'user/message',
      seq: 0,
      time: 1,
      data: { any: true },
    })
    expect(event).toMatchObject({ type: 'user/message' })
    expect(() => sessionEventSchema.parse({
      type: 'user/message',
      seq: -1,
      time: 1,
      data: {},
    })).toThrow()
  })

  it('validates the per-method request/value pairs', () => {
    expect(sessionListRequestSchema.parse({})).toEqual({})
    expect(sessionListRequestSchema.parse({ cursor: 'c' }).cursor).toBe('c')
    expect(sessionListValueSchema.parse({ items: [] }).items).toEqual([])
    expect(sessionSearchRequestSchema.parse({ query: '  exact phrase  ' })).toEqual({ query: 'exact phrase' })
    const scoped = { query: 'needle', scope: 'all', archive: 'active' }
    expect(sessionSearchRequestSchema.parse(scoped)).toEqual(scoped)
    expect(() => sessionSearchRequestSchema.parse({ ...scoped, scope: 'reasoning' })).toThrow()
    expect(() => sessionSearchRequestSchema.parse({ ...scoped, archive: 'unknown' })).toThrow()
    expect(() => sessionSearchRequestSchema.parse({ query: '   ' })).toThrow()
    expect(() => sessionSearchRequestSchema.parse({ query: 'bad\0query' })).toThrow(/NUL/)
    expect(() => sessionSearchRequestSchema.parse({ query: 'x'.repeat(501) })).toThrow()
    expect(sessionSearchRequestSchema.parse({ query: 'needle', cursor: 'c'.repeat(SESSION_SEARCH_CURSOR_MAX_CODE_UNITS) }).cursor)
      .toHaveLength(SESSION_SEARCH_CURSOR_MAX_CODE_UNITS)
    expect(() => sessionSearchRequestSchema.parse({ query: 'needle', cursor: '' })).toThrow()
    expect(() => sessionSearchRequestSchema.parse({ query: 'needle', cursor: 'c'.repeat(SESSION_SEARCH_CURSOR_MAX_CODE_UNITS + 1) })).toThrow()
    expect(() => sessionSearchRequestSchema.parse({ query: 'needle', cursor: 7 })).toThrow()
    const event = { sessionId: 's1', seq: 1, time: 2, type: 'tool/call', surface: 'log-only', snippet: 'matching text' }
    expect(sessionSearchValueSchema.parse({
      items: [event],
      hasMore: true,
      nextCursor: 'next',
    })).toEqual({
      items: [event],
      hasMore: true,
      nextCursor: 'next',
    })
    // A continuation rides exactly the pages that report more results.
    expect(() => sessionSearchValueSchema.parse({ items: [event], hasMore: true })).toThrow(/nextCursor/)
    expect(() => sessionSearchValueSchema.parse({ items: [event], hasMore: false, nextCursor: 'next' })).toThrow(/nextCursor/)
    expect(() => sessionSearchValueSchema.parse({ items: [event], hasMore: true, nextCursor: '' })).toThrow()
    expect(sessionSearchValueSchema.parse({
      items: [{ ...event, snippet: '😀'.repeat(240) }],
      hasMore: false,
    }).items[0]?.snippet).toBe('😀'.repeat(240))
    expect(() => sessionSearchValueSchema.parse({
      items: [{ ...event, snippet: '😀'.repeat(241) }],
      hasMore: false,
    })).toThrow(/240 Unicode code points/)
    expect(() => sessionSearchValueSchema.parse({
      items: [{ ...event, sessionId: '' }],
      hasMore: false,
    })).toThrow()
    expect(() => sessionSearchValueSchema.parse({
      items: Array.from(
        { length: 21 },
        (_, index) => ({ ...event, sessionId: `s${index}` }),
      ),
      hasMore: true,
      nextCursor: 'next',
    })).toThrow()
    expect(sessionCreateRequestSchema.parse({ cwd: '/w' }).cwd).toBe('/w')
    expect(sessionCreateRequestSchema.parse({ workspaceId: 'w1', agentProfile: 'minimal' }))
      .toMatchObject({ agentProfile: 'minimal' })
    expect(sessionCreateRequestSchema.parse({ workspaceId: 'w1', agentPreset: 'minimal' }))
      .not.toHaveProperty('agentPreset')
    // The refine's both-sides branch: workspaceId alone passes, workspaceId+cwd rejects.
    expect(sessionCreateRequestSchema.parse({ workspaceId: 'w1', sessionId: 's1' }).sessionId).toBe('s1')
    expect(() => sessionCreateRequestSchema.parse({ workspaceId: 'w1', cwd: '/w' })).toThrow(/not both/)
    expect(sessionCreateValueSchema.parse({ sessionId: 's1' }).sessionId).toBe('s1')
    expect(sessionHistoryRequestSchema.parse({ sessionId: 's1', beforeSeq: 3, maxMessages: 5 }).beforeSeq).toBe(3)
    expect(sessionHistoryRequestSchema.parse({ sessionId: 's1', projectionMode: 'omit' }))
      .toMatchObject({ projectionMode: 'omit' })
    expect(sessionHistoryRequestSchema.parse({ sessionId: 's1', projectionMode: 'only' }))
      .toMatchObject({ projectionMode: 'only' })
    expect(() => sessionHistoryRequestSchema.parse({ sessionId: 's1', maxMessages: 0 })).toThrow()
    expect(sessionHistoryRequestSchema.parse({ sessionId: 's1', afterSeq: -1, maxEvents: 5 }).afterSeq).toBe(-1)
    for (const invalid of [
      { sessionId: 's1', afterSeq: -2, maxEvents: 5 },
      { sessionId: 's1', afterSeq: 0.5, maxEvents: 5 },
      { sessionId: 's1', afterSeq: 0 },
      { sessionId: 's1', maxEvents: 5 },
      { sessionId: 's1', afterSeq: 0, maxEvents: 0 },
      { sessionId: 's1', afterSeq: 0, maxEvents: 5, beforeSeq: 4 },
      { sessionId: 's1', afterSeq: 0, maxEvents: 5, maxMessages: 2 },
      { sessionId: 's1', projectionMode: 'only', beforeSeq: 4 },
      { sessionId: 's1', projectionMode: 'only', maxMessages: 2 },
      { sessionId: 's1', projectionMode: 'omit', afterSeq: 0, maxEvents: 5 },
    ]) expect(() => sessionHistoryRequestSchema.parse(invalid)).toThrow()
    expect(sessionHistoryValueSchema.parse({
      events: [],
      hasMore: false,
      modelSelection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }).hasMore).toBe(false)
    expect(sessionModelsRequestSchema.parse({ sessionId: 's1' }).sessionId).toBe('s1')
    expect(sessionModelsValueSchema.parse({
      current: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max' },
      routable: true,
      groups: [{
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [{
          id: 'deepseek-v4-flash',
          name: 'DeepSeek V4 Flash',
          description: 'fast',
          reasoning: {
            efforts: [
              { id: 'off', name: 'Off' },
              { id: 'max', name: 'Max', description: 'Largest budget' },
            ],
            defaultEffort: 'off',
          },
        }],
      }],
      failures: [{ id: 'broken', name: 'Broken', message: 'offline' }],
    }).groups[0]?.models[0]?.id).toBe('deepseek-v4-flash')
    expect(sessionSelectModelRequestSchema.parse({
      sessionId: 's1',
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max',
    }).reasoningEffort).toBe('max')
    expect(sessionSelectModelValueSchema.parse({
      selected: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
    }).selected.reasoningEffort).toBe('max')
    expect(() => sessionSelectModelRequestSchema.parse({
      sessionId: 's1',
      provider: '',
      model: 'm',
    })).toThrow()
    expect(() => sessionSelectModelRequestSchema.parse({
      sessionId: 's1',
      provider: 'deepseek-official',
      model: 'm',
      reasoningEffort: '',
    })).toThrow()
    expect(() => sessionModelsValueSchema.parse({
      current: { provider: 'deepseek-official', model: 'm' },
      groups: [{
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [{ id: 'm', name: 'M', reasoning: { efforts: [] } }],
      }],
      failures: [],
    })).toThrow()
    const prompt = sessionPromptRequestSchema.parse({
      sessionId: 's1',
      mode: 'queue',
      content: [{ type: 'text', text: 'hi' }],
      clientTimeZone: 'Asia/Shanghai',
    })
    expect(prompt.mode).toBe('queue')
    expect(prompt.clientTimeZone).toBe('Asia/Shanghai')
    expect(sessionPromptRequestSchema.parse({
      sessionId: 's1', mode: 'queue', content: [],
    }).clientTimeZone).toBeUndefined()
    expect(sessionPromptRequestSchema.parse({
      sessionId: 's1', mode: 'queue', content: [], origin: { channel: 'web' },
    }).origin).toEqual({ channel: 'web' })
    expect(() => sessionPromptRequestSchema.parse({ sessionId: 's1', mode: 'queue', content: [], origin: { channel: 'bot' } })).toThrow()
    expect(() => sessionPromptRequestSchema.parse({ sessionId: 's1', mode: 'inject', content: [] })).toThrow()
    expect(sessionPromptValueSchema.parse({ accepted: true, messageId: 'm1', operationId: 'operation:1' })).toEqual({ accepted: true, messageId: 'm1', operationId: 'operation:1' })
    expect(() => sessionPromptValueSchema.parse({ accepted: true })).toThrow()
    expect(() => sessionPromptValueSchema.parse({
      accepted: true, command: { kind: 'success', text: 'Goal set' },
    })).toThrow()
    expect(sessionWorkStatusRequestSchema.parse({ sessionId: 's1', messageId: 'm1' }))
      .toEqual({ sessionId: 's1', messageId: 'm1' })
    expect(sessionWorkStatusValueSchema.parse({
      messageId: 'm1',
      status: { state: 'settled', turn: 2, delivery: 'queue', reason: { kind: 'completed' } },
    })).toEqual({
      messageId: 'm1',
      status: { state: 'settled', turn: 2, delivery: 'queue', reason: { kind: 'completed' } },
    })
    expect(() => sessionWorkStatusValueSchema.parse({
      messageId: 'm1', status: { state: 'claimed', turn: -1, delivery: 'queue' },
    })).toThrow()
    expect(sessionStatusRequestSchema.parse({ sessionId: 's1' })).toEqual({ sessionId: 's1' })
    const status = sessionStatusValueSchema.parse({
      sessionId: 's1', bootId: 'boot-1', attached: true, running: false,
      closing: true, lastSeq: -1, queue: [], jobs: [],
      interactions: [{
        rpcId: 'question-1',
        payload: {
          type: 'question/requested',
          sessionId: 's1',
          questions: [{ id: 'q1', question: 'Continue?' }],
        },
      }],
    })
    expect(status).toMatchObject({ bootId: 'boot-1', closing: true, lastSeq: -1 })
    expect(() => sessionStatusValueSchema.parse({ ...status, bootId: '' })).toThrow()
    expect(() => sessionStatusValueSchema.parse({ ...status, lastSeq: -2 })).toThrow()
    expect(sessionCancelRequestSchema.parse({ sessionId: 's1' }).sessionId).toBe('s1')
    expect(sessionCloseRequestSchema.parse({ sessionId: 's1' })).toEqual({ sessionId: 's1' })
    expect(sessionCloseValueSchema.parse({ closed: true })).toEqual({ closed: true })
    expect(sessionDeleteRequestSchema.parse({ sessionId: 's1' })).toEqual({ sessionId: 's1' })
    expect(sessionDeleteValueSchema.parse({ deleted: true, attachmentsRetained: true }))
      .toEqual({ deleted: true, attachmentsRetained: true })
    expect(sessionUpdateQueueRequestSchema.parse({
      sessionId: 's1',
      itemId: 'i1',
      action: { kind: 'edit', content: [{ type: 'text', text: 'next' }] },
    }).action.kind).toBe('edit')
    expect(sessionUpdateQueueRequestSchema.parse({
      sessionId: 's1', itemId: 'i1', action: { kind: 'remove' },
    }).action.kind).toBe('remove')
    expect(() => sessionUpdateQueueRequestSchema.parse({
      sessionId: 's1', itemId: 'i1', action: { kind: 'promote' },
    })).toThrow()
    expect(sessionCancelValueSchema.parse({ accepted: true }).accepted).toBe(true)
    expect(sessionUpdateQueueValueSchema.parse({
      accepted: true,
      messageId: 'm1',
      status: { state: 'queued', delivery: 'steer' },
    })).toEqual({
      accepted: true,
      messageId: 'm1',
      status: { state: 'queued', delivery: 'steer' },
    })
    expect(contentBlockSchema.parse({ type: 'text', text: 'x', extra: 1 })).toMatchObject({ extra: 1 })
  })
})

describe('subagent domain schemas', () => {
  it('carries optional request-local browser-zone provenance on prompts', () => {
    expect(subagentPromptRequestSchema.parse({
      parentSessionId: 'parent',
      childSessionId: 'child',
      mode: 'continuable',
      content: [{ type: 'text', text: 'continue' }],
      clientTimeZone: 'Asia/Shanghai',
    }).clientTimeZone).toBe('Asia/Shanghai')
    expect(subagentPromptRequestSchema.parse({
      parentSessionId: 'parent',
      childSessionId: 'child',
      mode: 'continuable',
      content: [],
    }).clientTimeZone).toBeUndefined()
  })
})

describe('host domain schemas', () => {
  it('validates describe request/value', () => {
    expect(hostDescribeRequestSchema.parse({})).toEqual({})
    const value = hostDescribeValueSchema.parse({
      bootId: 'boot-1', version: '1', cwd: '/x', provider: 'p', model: 'm', attachedSessions: 2, canOpenPath: true,
    })
    expect(value).toMatchObject({ bootId: 'boot-1', provider: 'p', model: 'm', attachedSessions: 2, canOpenPath: true })
    expect(hostDescribeValueSchema.parse({
      bootId: 'boot-1', version: '1', cwd: '/x', attachedSessions: 0, canOpenPath: false,
    }).provider).toBeUndefined()
    expect(() => hostDescribeValueSchema.parse({
      version: '1', cwd: '/x', attachedSessions: 0,
    })).toThrow()
  })

  it('validates the browse listing/creation payloads', () => {
    expect(hostListDirectoryRequestSchema.parse({})).toEqual({})
    expect(hostListDirectoryRequestSchema.parse({ path: '/x' })).toEqual({ path: '/x' })
    const listing = hostListDirectoryValueSchema.parse({
      path: '/home/u/p',
      home: '/home/u',
      crumbs: [{ name: '/', path: '/', hidden: false }, { name: 'p', path: '/home/u/p', hidden: false }],
      entries: [{ name: '.dot', path: '/home/u/p/.dot', hidden: true }],
      truncated: false,
    })
    expect(listing.entries[0]?.hidden).toBe(true)
    // The flag is part of the wire value, not an optional decoration.
    expect(() => hostListDirectoryValueSchema.parse({ path: '/x', home: '/x', crumbs: [], entries: [] })).toThrow()
    expect(hostCreateDirectoryRequestSchema.parse({ path: '/x', name: 'new' })).toEqual({ path: '/x', name: 'new' })
    for (const name of ['', ' ', '.', '..', 'a/b', 'a\\b']) {
      expect(() => hostCreateDirectoryRequestSchema.parse({ path: '/x', name })).toThrow()
    }
    expect(hostCreateDirectoryValueSchema.parse({ path: '/x/new' })).toEqual({ path: '/x/new' })
  })
})

describe('workspace domain schemas', () => {
  const view = {
    workspaceId: 'w1', path: '/p', title: 'p', sessionIds: ['s1'],
    createdAt: '2026-07-25T00:00:00.000Z', updatedAt: '2026-07-25T00:00:00.000Z',
  }

  it('validates ids, the view row, and list request/value', () => {
    expect(workspaceIdSchema.parse('w1')).toBe('w1')
    expect(() => workspaceIdSchema.parse('')).toThrow()
    expect(workspaceViewSchema.parse(view).sessionIds).toEqual(['s1'])
    expect(() => workspaceViewSchema.parse({ ...view, sessionIds: 's1' })).toThrow()
    expect(workspaceListRequestSchema.parse({})).toEqual({})
    expect(workspaceListValueSchema.parse({
      items: [view], archivedSessionIds: ['s1'], pinnedSessionIds: ['s2'],
    }).pinnedSessionIds).toEqual(['s2'])
    expect(() => workspaceListValueSchema.parse({ items: [view], archivedSessionIds: ['s1'] })).toThrow()
    expect(() => workspaceListValueSchema.parse({ items: [view] })).toThrow()
  })

  it('archiveSession request/value carry the id, the optional stop flag, and the full updated set', () => {
    expect(workspaceArchiveSessionRequestSchema.parse({ sessionId: 's1' }).sessionId).toBe('s1')
    expect(workspaceArchiveSessionRequestSchema.parse({ sessionId: 's1', stopActivity: true }).stopActivity).toBe(true)
    expect(workspaceArchiveSessionRequestSchema.parse({ sessionId: 's1' }).stopActivity).toBeUndefined()
    expect(() => workspaceArchiveSessionRequestSchema.parse({})).toThrow()
    expect(workspaceArchiveSessionValueSchema.parse({ archivedSessionIds: ['s1', 's2'] }).archivedSessionIds)
      .toEqual(['s1', 's2'])
    expect(() => workspaceArchiveSessionValueSchema.parse({ archivedSessionIds: 's1' })).toThrow()
  })

  it('unarchiveSession request/value carry the id and the full updated set', () => {
    expect(workspaceUnarchiveSessionRequestSchema.parse({ sessionId: 's1' }).sessionId).toBe('s1')
    expect(workspaceUnarchiveSessionValueSchema.parse({ archivedSessionIds: ['s2'] }).archivedSessionIds)
      .toEqual(['s2'])
  })

  it('pinSession/unpinSession request/value carry the id and the full updated set', () => {
    expect(workspacePinSessionRequestSchema.parse({ sessionId: 's1' }).sessionId).toBe('s1')
    expect(() => workspacePinSessionRequestSchema.parse({})).toThrow()
    expect(workspacePinSessionValueSchema.parse({ pinnedSessionIds: ['s1', 's2'] }).pinnedSessionIds)
      .toEqual(['s1', 's2'])
    expect(() => workspacePinSessionValueSchema.parse({ pinnedSessionIds: 's1' })).toThrow()
    expect(workspaceUnpinSessionRequestSchema.parse({ sessionId: 's1' }).sessionId).toBe('s1')
    expect(workspaceUnpinSessionValueSchema.parse({ pinnedSessionIds: [] }).pinnedSessionIds).toEqual([])
    expect(() => workspaceUnpinSessionValueSchema.parse({})).toThrow()
  })

  it('insertSessionBefore accepts an anchored and an anchorless move', () => {
    expect(workspaceInsertSessionBeforeRequestSchema.parse({ workspaceId: 'w1', sessionId: 's1', beforeSessionId: 's2' }).beforeSessionId).toBe('s2')
    expect(workspaceInsertSessionBeforeRequestSchema.parse({ workspaceId: 'w1', sessionId: 's1' }).beforeSessionId).toBeUndefined()
    expect(() => workspaceInsertSessionBeforeRequestSchema.parse({ workspaceId: 'w1' })).toThrow()
    expect(workspaceInsertSessionBeforeValueSchema.parse({ workspace: view }).workspace.workspaceId).toBe('w1')
  })

  it('create requires a path', () => {
    expect(workspaceCreateRequestSchema.parse({ path: '/p' }).path).toBe('/p')
    expect(() => workspaceCreateRequestSchema.parse({})).toThrow()
    // The retired create-by-name spelling stays a clean schema rejection.
    expect(() => workspaceCreateRequestSchema.parse({ name: 'n' })).toThrow()
    expect(workspaceCreateValueSchema.parse({ workspace: view, created: false }).created).toBe(false)
  })

  it('rename requires a non-blank title (both refine arms)', () => {
    expect(workspaceRenameRequestSchema.parse({ workspaceId: 'w1', title: 'new' }).title).toBe('new')
    expect(() => workspaceRenameRequestSchema.parse({ workspaceId: 'w1', title: '  ' })).toThrow(/non-blank/)
    expect(workspaceRenameValueSchema.parse({ workspace: view }).workspace.workspaceId).toBe('w1')
  })

  it('validates workspace deletion payload and receipt', () => {
    expect(workspaceDeleteRequestSchema.parse({ workspaceId: 'w1' }).workspaceId).toBe('w1')
    expect(() => workspaceDeleteRequestSchema.parse({})).toThrow()
    expect(workspaceDeleteValueSchema.parse({ deleted: true })).toEqual({ deleted: true })
    expect(() => workspaceDeleteValueSchema.parse({ deleted: false })).toThrow()
  })

  it('insertBefore accepts an anchored or anchorless Workspace move and returns the complete order', () => {
    expect(workspaceInsertBeforeRequestSchema.parse({
      workspaceId: 'w1', beforeWorkspaceId: 'w2',
    }).beforeWorkspaceId).toBe('w2')
    expect(workspaceInsertBeforeRequestSchema.parse({ workspaceId: 'w1' }).beforeWorkspaceId)
      .toBeUndefined()
    expect(() => workspaceInsertBeforeRequestSchema.parse({ beforeWorkspaceId: 'w2' })).toThrow()
    expect(workspaceInsertBeforeValueSchema.parse({ workspaceIds: ['w2', 'w1'] }).workspaceIds)
      .toEqual(['w2', 'w1'])
  })
})

describe('skills domain schemas', () => {
  it('validates the list request/value pair', () => {
    expect(skillListRequestSchema.parse({ sessionId: 's1' })).toEqual({ sessionId: 's1' })
    // The wire is session-addressed only: a sessionId-less payload fails.
    expect(() => skillListRequestSchema.parse({})).toThrow()
    expect(skillListValueSchema.parse({ skills: [] }).skills).toEqual([])
    const value = skillListValueSchema.parse({ skills: [
      { name: 'commit-helper', description: 'Git commits', whenToUse: 'when committing' },
      { name: 'bare', description: 'No guidance' },
    ] })
    expect(value.skills[0]?.whenToUse).toBe('when committing')
    expect(value.skills[1]?.whenToUse).toBeUndefined()
    expect(() => skillEntrySchema.parse({ name: '', description: 'd' })).toThrow()
  })
})

describe('goals domain schemas', () => {
  it('requires at least one replacement field for goal.edit', () => {
    const ref = { id: 'g1', revision: 1 }
    expect(goalEditRequestSchema.parse({ sessionId: 's1', ref, objective: 'updated' }).objective).toBe('updated')
    expect(goalEditRequestSchema.parse({ sessionId: 's1', ref, maxGoalRounds: 3 }).maxGoalRounds).toBe(3)
    expect(() => goalEditRequestSchema.parse({ sessionId: 's1', ref })).toThrow()
  })
})

describe('events frame schemas', () => {
  it('validates mux resume cursors', () => {
    expect(eventsMuxRequestSchema.parse({ since: { s1: -1, s2: 4 } })).toEqual({ since: { s1: -1, s2: 4 } })
    expect(eventsMuxRequestSchema.parse({})).toEqual({})
    for (const invalid of [
      { since: { s1: -2 } },
      { since: { s1: 0.5 } },
      { since: { '': 0 } },
      { since: [] },
    ]) expect(() => eventsMuxRequestSchema.parse(invalid)).toThrow()
  })

  it('accepts every mux frame branch', () => {
    const frames = [
      { type: 'session/event', sessionId: 's', event: { type: 't', seq: 0, time: 1, data: null } },
      { type: 'session/subscribed', sessionId: 's', lastSeq: -1 },
      { type: 'approval/requested', sessionId: 's', approvalId: 'a', toolName: 'bash', callId: 'c', reason: 'r' },
      { type: 'approval/resolved', sessionId: 's', approvalId: 'a', outcome: 'allowed-once' },
      { type: 'question/requested', sessionId: 's', questions: [{ id: 'q', question: 'Q?', options: [{ label: 'L' }], multiSelect: true }] },
      { type: 'question/resolved', sessionId: 's', questionRpcId: 'r', outcome: 'answered' },
      { type: 'session/queue', sessionId: 's', items: [
        {
          id: 'm1',
          placement: 'queued',
          message: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'queued prompt' }], source: { kind: 'user', rpcId: 'r9' } },
        },
      ] },
      { type: 'session/projection', sessionId: 's', key: 'todos', value: [{ content: 'x', status: 'pending' }], seq: 7 },
      { type: 'session/jobs', sessionId: 's', jobs: [] },
      { type: 'session/jobs', sessionId: 's', jobs: [
        { id: 'bash-1', kind: 'bash', label: 'pnpm run build', status: 'running', startedAt: 5 },
        { id: 'pty-send-2', kind: 'pty-send', label: 'send keys', status: 'failed', detail: 'exit code: 3', startedAt: 5, finishedAt: 9 },
        // A foreground command's record names the tool call that started it; a
        // settled one may carry an exit code or a signal, each also as null.
        {
          id: 'bash-3', kind: 'bash', label: 'pnpm run check', status: 'completed', startedAt: 5, finishedAt: 9,
          foreground: true, toolCall: { callId: 'call-7' }, cwd: '/work', exitCode: 0, signal: null,
        },
        { id: 'bash-4', kind: 'bash', label: 'sleep 60', status: 'killed', startedAt: 5, finishedAt: 9, exitCode: null, signal: 'SIGTERM' },
      ] },
      { type: 'compaction/progress', sessionId: 's', compactionId: 'c1', phase: 'reasoning', text: 'thinking...' },
      { type: 'stream/error', error: { code: 'internal', message: 'm', details: {} } },
    ]
    for (const frame of frames) expect(muxFrameSchema.parse(frame)).toMatchObject({ type: frame.type })
    expect(() => muxFrameSchema.parse({ type: 'unknown/frame' })).toThrow()
    for (const invalid of [
      { type: 'session/projection', sessionId: 's', key: '', value: null, seq: 0 },
      { type: 'session/projection', sessionId: 's', key: 'todos', value: null, seq: -1 },
      { type: 'session/projection', sessionId: 's', key: 'todos', value: null, seq: 0.5 },
      // A producer kind stays an open string, but the closed status set and
      // the identity/label bounds are the carrier's own wire contract.
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: '', kind: 'bash', label: 'l', status: 'running', startedAt: 0 }] },
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: 'bash-1', kind: '', label: 'l', status: 'running', startedAt: 0 }] },
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: 'bash-1', kind: 'bash', label: '', status: 'running', startedAt: 0 }] },
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: 'bash-1', kind: 'bash', label: 'l', status: 'pending', startedAt: 0 }] },
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: 'bash-1', kind: 'bash', label: 'l', status: 'running', startedAt: -1 }] },
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: 'bash-1', kind: 'bash', label: 'l', status: 'completed', startedAt: 0, finishedAt: 0.5 }] },
      // Only a foreground record carries the marker, its tool call needs a call id,
      // its working directory is non-empty, and neither settlement value is a string.
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: 'bash-1', kind: 'bash', label: 'l', status: 'running', startedAt: 0, foreground: false }] },
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: 'bash-1', kind: 'bash', label: 'l', status: 'running', startedAt: 0, toolCall: {} }] },
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: 'bash-1', kind: 'bash', label: 'l', status: 'running', startedAt: 0, cwd: '' }] },
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: 'bash-1', kind: 'bash', label: 'l', status: 'running', startedAt: 0, exitCode: '0' }] },
      { type: 'session/jobs', sessionId: 's', jobs: [{ id: 'bash-1', kind: 'bash', label: 'l', status: 'running', startedAt: 0, signal: 15 }] },
    ]) expect(() => muxFrameSchema.parse(invalid)).toThrow()
    expect(askUserQuestionItemSchema.parse({ id: 'q', question: 'Q?' }).id).toBe('q')
  })

  it('rejects an empty question batch (ask() guarantees at least one, so an empty frame is host breakage)', () => {
    expect(() => muxFrameSchema.parse({ type: 'question/requested', sessionId: 's', questions: [] })).toThrow()
  })

  it('carries a question presentation intent through, and rejects an unknown one', () => {
    const intent = { kind: 'plan-review', approve: 'Approve' }
    expect(askUserQuestionItemSchema.parse({
      id: 'plan-review', question: 'Approve?', detail: '# Plan', options: [{ label: 'Approve' }], intent,
    }).intent).toEqual(intent)
    // An unrecognised tag is a rejected frame, not a silently generic render.
    for (const invalid of [{ kind: 'plan-review' }, { kind: 'poll', approve: 'Approve' }, { approve: 'Approve' }]) {
      expect(() => askUserQuestionItemSchema.parse({ id: 'q', question: 'Q?', intent: invalid })).toThrow()
    }
  })

  it('accepts every queue placement and rejects unknown placements', () => {
    const item = (placement: string) => ({ type: 'session/queue', sessionId: 's', items: [{
      id: 'm', placement,
      message: { id: 'm', role: 'user', content: [], source: { kind: 'user' } },
    }] })
    for (const placement of ['queued', 'steering', 'context']) {
      expect(() => muxFrameSchema.parse(item(placement))).not.toThrow()
    }
    expect(() => muxFrameSchema.parse(item('bogus'))).toThrow()
  })

  it('rejects a queue snapshot with malformed items', () => {
    expect(() => muxFrameSchema.parse({ type: 'session/queue', sessionId: 's', items: 'x' })).toThrow()
    expect(() => muxFrameSchema.parse({ type: 'session/queue', sessionId: 's', items: [{ id: '', role: 'user', content: [], source: { kind: 'user' } }] })).toThrow()
    expect(() => muxFrameSchema.parse({ type: 'session/queue', sessionId: 's', items: [{ id: 'm', role: 'assistant', content: [], source: { kind: 'user' } }] })).toThrow()
  })

  it('accepts every host frame branch', () => {
    const frames = [
      { type: 'host/session-added', sessionId: 's', blank: true, parentSessionId: 'p' },
      { type: 'host/session-added', sessionId: 's', blank: true },
      { type: 'host/session-removed', sessionId: 's' },
      { type: 'host/session-status', sessionId: 's', running: true },
      { type: 'host/agent-error', sessionId: 's', message: 'boom' },
      { type: 'host/workspace-changed', workspace: {
        workspaceId: 'w', path: '/w', title: 'w', sessionIds: [],
        createdAt: '0', updatedAt: '0',
      } },
      { type: 'host/workspace-removed', workspaceId: 'w' },
      { type: 'host/archived-sessions-changed', archivedSessionIds: ['s'] },
      { type: 'host/pinned-sessions-changed', pinnedSessionIds: ['s'] },
      { type: 'host/remote-event', event: 'commands/change', args: [] },
      { type: 'host/remote-event', event: 'settings/document-updated', args: ['ns', 3] },
      { type: 'host/remote-event', event: 'llm/adapters-updated', args: [] },
      { type: 'stream/error', error: { code: 'internal', message: 'm', details: {} } },
    ]
    for (const frame of frames) expect(hostFrameSchema.parse(frame)).toMatchObject({ type: frame.type })
  })
})

describe('respond payload schemas', () => {
  it('validates approval and question answer payloads', () => {
    expect(approvalRequestIdSchema.parse('a1')).toBe('a1')
    const approval = approvalResponsePayloadSchema.parse({ sessionId: 's', approvalId: 'a', outcome: 'rejected' })
    expect(approval.outcome).toBe('rejected')
    expect(() => approvalResponsePayloadSchema.parse({ sessionId: 's', approvalId: 'a', outcome: 'cancelled' })).toThrow()
    const answer = askUserQuestionAnswerSchema.parse({ answers: [{ id: 'q', selected: ['x'], custom: 'c' }] })
    expect(answer.answers[0]?.selected).toEqual(['x'])
    const payload = questionResponsePayloadSchema.parse({ sessionId: 's', answer: { answers: [] } })
    expect(payload.sessionId).toBe('s')
  })
})

describe('agent-preset schemas', () => {
  it('accepts a roster row and rejects an unknown trust', () => {
    expect(agentPresetEntrySchema.parse({ id: 'standard', trust: 'system', isDefault: true }))
      .toEqual({ id: 'standard', trust: 'system', isDefault: true })
    expect(() => agentPresetEntrySchema.parse({ id: 'x', trust: 'root', isDefault: false })).toThrow()
    expect(() => agentPresetEntrySchema.parse({ id: '', trust: 'user', isDefault: false })).toThrow()
  })

  it('accepts an empty roster', () => {
    // A deployment composing no presets still reports its authoring and
    // native-open capabilities, so a surface knows what to offer.
    expect(agentPresetListValueSchema.parse({ presets: [], authorable: false, hasDocument: false }))
      .toEqual({ presets: [], authorable: false, hasDocument: false })
  })

  it('answers the open-document union by its discriminant', () => {
    expect(agentPresetOpenDocumentValueSchema.parse({ opened: true })).toEqual({ opened: true })
    expect(agentPresetOpenDocumentValueSchema.parse({ opened: false, path: '/presets/mine' }))
      .toEqual({ opened: false, path: '/presets/mine' })
    // A closed reply must carry the path the surface shows instead.
    expect(() => agentPresetOpenDocumentValueSchema.parse({ opened: false })).toThrow()
  })
})

describe('workspace git domain schemas', () => {
  const commit = {
    hash: 'a'.repeat(40), shortHash: 'a'.repeat(7),
    authorName: 'n', authorEmail: 'e', authoredAt: 't', subject: 's',
    parents: ['b'.repeat(40)], refs: [{ kind: 'local', name: 'dev', current: true }],
  }

  it('validates the status value with upstream tracking fields', () => {
    expect(workspaceGitStatusValueSchema.parse({
      branch: 'dev', upstream: 'origin/dev', ahead: 1, behind: 2, entries: [], truncated: false,
    })).toMatchObject({ upstream: 'origin/dev', ahead: 1, behind: 2 })
    expect(workspaceGitStatusValueSchema.parse({
      branch: null, upstream: null, ahead: null, behind: null, entries: [], truncated: false,
    }).upstream).toBe(null)
    expect(() => workspaceGitStatusValueSchema.parse({ branch: null, entries: [], truncated: false })).toThrow()
  })

  it('validates commit rows with parents and decorated refs', () => {
    expect(workspaceGitCommitsValueSchema.parse({ commits: [commit], truncated: false }).commits[0]?.parents)
      .toEqual([ 'b'.repeat(40) ])
    expect(() => workspaceGitCommitsValueSchema.parse({
      commits: [{ ...commit, refs: [{ kind: 'branch', name: 'dev', current: true }] }], truncated: false,
    })).toThrow()
    expect(() => workspaceGitCommitsValueSchema.parse({
      commits: [{ ...commit, parents: ['not-hex'] }], truncated: false,
    })).toThrow()
  })

  it('requires full lowercase hex commit hashes on both commit methods', () => {
    expect(workspaceGitCommitFilesRequestSchema.parse({ workspaceId: 'w1', hash: 'a'.repeat(40) }).hash)
      .toBe('a'.repeat(40))
    expect(workspaceGitCommitDiffRequestSchema.parse({
      workspaceId: 'w1', hash: 'a'.repeat(40), path: 'src/a.ts',
    }).path).toBe('src/a.ts')
    expect(() => workspaceGitCommitFilesRequestSchema.parse({ workspaceId: 'w1', hash: 'a'.repeat(39) })).toThrow()
    expect(() => workspaceGitCommitFilesRequestSchema.parse({ workspaceId: 'w1', hash: 'A'.repeat(40) })).toThrow()
    expect(() => workspaceGitCommitFilesRequestSchema.parse({ workspaceId: 'w1', hash: '--something' })).toThrow()
    expect(() => workspaceGitCommitFilesRequestSchema.parse({ workspaceId: 'w1', hash: '' })).toThrow()
    expect(() => workspaceGitCommitDiffRequestSchema.parse({ workspaceId: 'w1', hash: 'a'.repeat(40) })).toThrow()
  })

  it('validates the commit file listing and patch values', () => {
    expect(workspaceGitCommitFilesValueSchema.parse({
      files: [
        { path: 'new.txt', previousPath: 'old.txt', status: 'R' },
        { path: 'added.txt', status: 'A' },
      ], truncated: true,
    }).files[0]).toMatchObject({ previousPath: 'old.txt', status: 'R' })
    expect(() => workspaceGitCommitFilesValueSchema.parse({
      files: [{ path: 'x.txt', status: 'X' }], truncated: false,
    })).toThrow()
    expect(workspaceGitCommitDiffValueSchema.parse({ diff: '', truncated: false }).diff).toBe('')
    expect(() => workspaceGitCommitDiffValueSchema.parse({ diff: '', truncated: 'no' })).toThrow()
  })
})
