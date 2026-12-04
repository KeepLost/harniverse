/**
 * Agent profiles on a live connection: a question the agent sends as a
 * permission request, a reply that is really a failure notice, a retry notice,
 * a withheld command, and a value the agent cannot serve — plus the Antigravity
 * profile these were recorded from.
 */
import { describe, expect, it } from 'vitest'
import { methods, type RequestPermissionResponse } from '@agentclientprotocol/sdk'
import {
  ANTIGRAVITY_PROFILE,
  KNOWN_AGENT_PROFILES,
  policyAnswerer,
  connectAcpAgent,
  type AcpAgentProfile,
  type AcpConnectOptions,
  type AcpQuestionRequest,
} from '../src/index.ts'
import { attachV1, fakeSeam, type Received, type V1Script } from './fake-agent.ts'

const OPTIONS = [
  { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  { optionId: 'maybe', name: 'Ask again later', kind: 'other' },
]

/** One prompt in which the agent asks the person something before it ends. */
function asking(toolCallId: string, answer: (decision: RequestPermissionResponse) => void): V1Script {
  return {
    prompt: async (params, agent) => {
      const decision = await agent.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId, title: 'Which branch?' },
        options: OPTIONS,
      })
      answer(decision as RequestPermissionResponse)
      return { stopReason: 'end_turn' }
    },
  }
}

/** The profile of an agent that asks through permission requests and reports failures as text. */
const PROFILE: AcpAgentProfile = {
  id: 'recorded',
  agents: ['fake-agent'],
  question: request => request.toolCallId?.startsWith('interaction_') === true
    ? {
      message: request.title ?? 'Question',
      fields: [{ type: 'choice', name: 'answer', label: 'Which branch?', required: true, multi: false, options: OPTIONS.map(option => ({ value: option.optionId, label: option.name })) }],
      signal: request.signal,
    }
    : undefined,
}

function harness(script: V1Script) {
  const received: Received[] = []
  const seam = fakeSeam((process) => {
    attachV1(process, script, received)
  })
  const connect = (options: Partial<AcpConnectOptions> = {}) => connectAcpAgent({
    definition: { command: 'fake-agent', args: [], env: {} },
    cwd: '/work',
    spawn: seam.spawn,
    profiles: [PROFILE],
    ...options,
  })
  return { seam, connect, received }
}

describe('a question the agent sends as a permission request', () => {
  it('reaches the person as that question, and the option picked is the answer', async () => {
    const decided = Promise.withResolvers<RequestPermissionResponse>()
    const asked = Promise.withResolvers<AcpQuestionRequest>()
    const { connect } = harness(asking('interaction_1', decided.resolve))
    const connection = await connect({
      // A policy that would have allowed the request never sees it.
      permission: policyAnswerer('allow'),
      questions: (question) => {
        asked.resolve(question)
        return { action: 'accept', content: { answer: 'maybe' } }
      },
    })
    await (await connection.newSession()).prompt([]).end
    const question = await asked.promise
    expect(question.message).toBe('Which branch?')
    expect(question.fields[0]).toMatchObject({ type: 'choice', multi: false })
    expect(question.fields[0]).toMatchObject({ options: [{ value: 'yes', label: 'Allow' }, { value: 'no', label: 'Reject' }, { value: 'maybe', label: 'Ask again later' }] })
    expect((await decided.promise).outcome).toEqual({ outcome: 'selected', optionId: 'maybe' })
    await connection.dispose()
  })

  it('withholds consent when the person declines, or picks nothing the agent offered', async () => {
    for (const answer of [{ action: 'decline' as const }, { action: 'accept' as const, content: { answer: 'elsewhere' } }]) {
      const decided = Promise.withResolvers<RequestPermissionResponse>()
      const { connect } = harness(asking('interaction_1', decided.resolve))
      const connection = await connect({ questions: () => answer })
      await (await connection.newSession()).prompt([]).end
      expect((await decided.promise).outcome).toEqual({ outcome: 'cancelled' })
      await connection.dispose()
    }
  })

  it('withholds consent when nobody can answer it, and takes the first of a multi-choice answer', async () => {
    const decided = Promise.withResolvers<RequestPermissionResponse>()
    const throwing = harness(asking('interaction_1', decided.resolve))
    const connection = await throwing.connect({ questions: () => { throw new Error('nobody to ask') } })
    await (await connection.newSession()).prompt([]).end
    expect((await decided.promise).outcome).toEqual({ outcome: 'cancelled' })
    await connection.dispose()

    const picked = Promise.withResolvers<RequestPermissionResponse>()
    const several = harness(asking('interaction_2', picked.resolve))
    const multi = await several.connect({ questions: () => ({ action: 'accept', content: { answer: ['no', 'maybe'] } }) })
    await (await multi.newSession()).prompt([]).end
    expect((await picked.promise).outcome).toEqual({ outcome: 'selected', optionId: 'no' })
    await multi.dispose()

    // An answer that is no text names no option.
    const counted = Promise.withResolvers<RequestPermissionResponse>()
    const numeric = harness(asking('interaction_3', counted.resolve))
    const digits = await numeric.connect({ questions: () => ({ action: 'accept', content: { answer: 2 } }) })
    await (await digits.newSession()).prompt([]).end
    expect((await counted.promise).outcome).toEqual({ outcome: 'cancelled' })
    await digits.dispose()
  })

  it('leaves a request about a tool to the permission answerer', async () => {
    const decided = Promise.withResolvers<RequestPermissionResponse>()
    const { connect } = harness(asking('call_7', decided.resolve))
    const connection = await connect({ permission: policyAnswerer('allow'), questions: () => ({ action: 'accept', content: { answer: 'maybe' } }) })
    await (await connection.newSession()).prompt([]).end
    expect((await decided.promise).outcome).toEqual({ outcome: 'selected', optionId: 'yes' })
    await connection.dispose()
  })
})

describe('what the agent reports in its reply', () => {
  it('ends the turn as a failure when the whole reply is its own failure notice', async () => {
    const profile: AcpAgentProfile = { id: 'f', agents: ['fake-agent'], failureNotice: reply => reply.startsWith('⚠ sign-in') ? `the agent could not run the turn: ${reply}` : undefined }
    const { connect } = harness({
      prompt: async (params, agent) => {
        await agent.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ sign-in expired' } } })
        return { stopReason: 'end_turn' }
      },
    })
    const connection = await connect({ profiles: [profile] })
    const turn = (await connection.newSession()).prompt([])
    expect(await turn.end).toEqual({ stopReason: 'error', error: 'the agent could not run the turn: ⚠ sign-in expired' })
    await connection.dispose()
  })

  it('keeps a retry notice out of the reply and reports why the agent asked again', async () => {
    const profile: AcpAgentProfile = { id: 'r', agents: ['fake-agent'], retryNotice: text => text.includes('again') ? 'the model gave no output' : undefined }
    const { connect } = harness({
      prompt: async (params, agent) => {
        const send = (text: string) => agent.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
        await send('asking again')
        await send('Done')
        return { stopReason: 'end_turn' }
      },
    })
    const connection = await connect({ profiles: [profile] })
    const turn = (await connection.newSession()).prompt([])
    const streamed: string[] = []
    for await (const update of turn.updates) if (update.kind === 'message-chunk' && update.content.type === 'text') streamed.push(String(update.content.text))
    expect(streamed).toEqual(['Done'])
    expect(await turn.end).toEqual({ stopReason: 'end_turn', retries: ['the model gave no output'] })
    await connection.dispose()
  })

  it('withholds the commands the profile names and refuses a value the agent cannot serve', async () => {
    const { connect, received } = harness({
      prompt: async (params, agent) => {
        await agent.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'logout', description: 'Sign out' }, { name: 'compact', description: 'Compact' }] },
        })
        return { stopReason: 'end_turn' }
      },
    })
    const profile: AcpAgentProfile = { ...PROFILE, withheldCommands: ['logout'], invalidOptionValue: (id, value) => id === 'model' && value === 'MODEL_PLACEHOLDER_X' ? 'an internal placeholder' : undefined }
    const connection = await connect({ profiles: [profile] })
    const session = await connection.newSession()
    await session.prompt([]).end
    expect(session.commands?.map(command => command.name)).toEqual(['compact'])
    await expect(session.setConfigOption('model', 'MODEL_PLACEHOLDER_X')).rejects.toMatchObject({ kind: 'unsupported', message: 'an internal placeholder' })
    expect(received.some(entry => entry.method === 'session/set_config_option')).toBe(false)
    await connection.dispose()
  })
})

describe('the Antigravity profile', () => {
  it('applies to the name the server reports, and asks its questions as a choice', () => {
    expect(KNOWN_AGENT_PROFILES).toEqual([ANTIGRAVITY_PROFILE])
    expect(ANTIGRAVITY_PROFILE.agents).toEqual(['antigravity-acp'])
    const question = ANTIGRAVITY_PROFILE.question?.({ sessionId: 's', toolCallId: 'interaction_2', title: 'Which account?', options: OPTIONS, signal: new AbortController().signal })
    expect(question?.fields[0]).toMatchObject({
      type: 'choice',
      options: [{ value: 'yes', label: 'Allow' }, { value: 'no', label: 'Reject' }, { value: 'maybe', label: 'Ask again later' }],
    })
    expect(ANTIGRAVITY_PROFILE.question?.({ sessionId: 's', toolCallId: 'call_1', options: OPTIONS, signal: new AbortController().signal })).toBeUndefined()
    expect(ANTIGRAVITY_PROFILE.question?.({ sessionId: 's', title: 'Which?', options: OPTIONS, signal: new AbortController().signal })).toBeUndefined()
    // A question it sent without a title of its own is still asked, as a question.
    expect(ANTIGRAVITY_PROFILE.question?.({ sessionId: 's', toolCallId: 'interaction_3', title: '', options: OPTIONS, signal: new AbortController().signal })?.message).toBe('Question')
  })

  it('reads its failure and quota notices, and no answer of the model', () => {
    const notice = ANTIGRAVITY_PROFILE.failureNotice
    expect(notice?.('⚠ UNAUTHENTICATED (code 401): credentials expired.\n')).toMatch(/^the agent could not run the turn: ⚠ UNAUTHENTICATED/)
    expect(notice?.('API key not valid. Please pass a valid API key.')).toMatch(/^the agent could not run the turn: API key not valid/)
    expect(notice?.('⚠ agent executor error: generating and executing: Error 400, Message: bad request, Status: INVALID_ARGUMENT')).toBeDefined()
    expect(notice?.('Agent connection was lost and could not be re-established: Failed to rebuild agent: first\nsecond')).toBeDefined()
    expect(notice?.('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m0s.')).toMatch(/^the agent ran out of quota: ⚠ Individual quota/)
    expect(notice?.('⚠ You have exhausted your capacity on this model. Resets in 1h0m0s.')).toMatch(/^the agent ran out of quota/)
    expect(notice?.('I edited the file and ran the tests.')).toBeUndefined()
    expect(notice?.('A long answer.')).toBeUndefined()
    expect(notice?.('⚠ UNAUTHENTICATED (code 401): a line the model wrote\nand another')).toBeUndefined()
    expect(notice?.('x'.repeat(2_049))).toBeUndefined()
  })

  it('reads its retry notice, its placeholder models, and withholds its logout', () => {
    expect(ANTIGRAVITY_PROFILE.retryNotice?.('\n⚠ Model produced invalid output.\n')).toBe('the model produced invalid output')
    expect(ANTIGRAVITY_PROFILE.retryNotice?.('Here is the change.')).toBeUndefined()
    expect(ANTIGRAVITY_PROFILE.invalidOptionValue?.('model', ' MODEL_PLACEHOLDER_GEMINI_3_PRO ')).toMatch(/placeholder/)
    expect(ANTIGRAVITY_PROFILE.invalidOptionValue?.('model', 'gemini-3.1-pro')).toBeUndefined()
    expect(ANTIGRAVITY_PROFILE.invalidOptionValue?.('effort', 'MODEL_PLACEHOLDER_X')).toBeUndefined()
    expect(ANTIGRAVITY_PROFILE.invalidOptionValue?.('model', true)).toBeUndefined()
    expect(ANTIGRAVITY_PROFILE.withheldCommands).toEqual(['logout'])
  })
})
