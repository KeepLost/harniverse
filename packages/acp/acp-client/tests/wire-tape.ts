/**
 * The replay harness of the recorded captures under fixtures/wire: a capture
 * is split at each prompt the recording client sent, and an in-memory agent
 * replays what the real agent sent after it, request for request, holding
 * every answer this client gives against the one the recording client gave.
 */
import { readFileSync } from 'node:fs'
import { expect } from 'vitest'
import { RequestError, type AgentRequestContext, type PromptRequest, type PromptResponse } from '@agentclientprotocol/sdk'
import { connectAcpAgent, type AcpAgentProfile, type AcpPermissionAnswer, type AcpUpdate } from '../src/index.ts'
import { attachV1, fakeSeam, type FakeProcess, type V1Script } from './fake-agent.ts'

/** One recorded JSON-RPC message, as the capture holds it. */
interface Wire {
  id?: number | string
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

interface TapeRecord {
  readonly direction: 'in' | 'out'
  readonly message: Wire
}

/** Read one capture; the agent's side is `in`. */
export function tape(name: string): TapeRecord[] {
  const text = readFileSync(new URL(`./fixtures/wire/${name}`, import.meta.url), 'utf8')
  if (!name.endsWith('.jsonl')) return [{ direction: 'in', message: JSON.parse(text) as Wire }]
  return text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as TapeRecord)
}

/** One recorded prompt: the request the client sent and what followed it up to its answer. */
interface Exchange {
  readonly tail: TapeRecord[]
}

/** Split a capture at each recorded `session/prompt`; what precedes the first one is not replayed. */
function exchanges(records: readonly TapeRecord[]): Exchange[] {
  const found: Exchange[] = []
  for (const [index, record] of records.entries()) {
    if (record.direction !== 'out' || record.message.method !== 'session/prompt') continue
    const end = records.findIndex((candidate, at) => at > index && candidate.direction === 'in' && candidate.message.id === record.message.id && candidate.message.method === undefined)
    found.push({ tail: end === -1 ? records.slice(index + 1) : records.slice(index + 1, end + 1) })
  }
  return found
}

/** The standard requests this client answers; an agent's extension method is refused. */
const SERVED = /^session\/request_permission$/

/** A script that reports `agent` at the handshake and replays the capture's prompts in order. */
function replay(records: readonly TapeRecord[], agent: string): {
  readonly script: (process: FakeProcess) => V1Script
  readonly answered: unknown[]
  readonly refused: string[]
} {
  const prompts = exchanges(records)
  const sessionId: string = (records.find(record => record.direction === 'in' && typeof record.message.params?.sessionId === 'string')?.message.params?.sessionId as string | undefined) ?? 'session-1'
  const answered: unknown[] = []
  const refused: string[] = []
  /** Send one recorded agent request to the client and hold it against what the recording client answered. */
  const serve = async (process: FakeProcess, agent: AgentRequestContext<PromptRequest>['client'], message: Wire): Promise<void> => {
    const recorded = records.find(record => record.direction === 'out' && record.message.id === message.id && record.message.method === undefined)?.message
    if (SERVED.test(message.method ?? '')) {
      const response = await agent.request(message.method as never, message.params)
      expect(response).toEqual(recorded?.result)
      answered.push(response)
      return
    }
    // The SDK's own agent would refuse an unserved method before sending it, so the request goes on the wire by hand.
    // An id of its own: the SDK numbers the requests it sends, and this one is not theirs.
    const rawId = `recorded-${message.id}`
    const reply = Promise.withResolvers<Wire>()
    let rest = ''
    const listen = (chunk: Buffer): void => {
      rest += chunk.toString('utf8')
      for (const line of rest.split('\n').slice(0, -1)) {
        const parsed = JSON.parse(line) as Wire
        if (parsed.id === rawId) reply.resolve(parsed)
      }
      rest = rest.slice(rest.lastIndexOf('\n') + 1)
    }
    process.stdin.on('data', listen)
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rawId, method: message.method, params: message.params })}\n`)
    const answer = await reply.promise
    process.stdin.off('data', listen)
    expect(answer.error?.code).toBe(recorded?.error?.code ?? -32601)
    refused.push(message.method ?? '')
  }
  return {
    answered,
    refused,
    script: (process: FakeProcess): V1Script => ({
      initialize: () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: false },
          sessionCapabilities: { list: {}, resume: {}, close: {} },
        },
        authMethods: [],
        agentInfo: { name: agent, version: 'recorded' },
      }),
      newSession: () => ({ sessionId }),
      prompt: async (_params, agent) => {
        const exchange = prompts.shift()
        if (exchange === undefined) throw new Error('the capture holds no further prompt')
        for (const record of exchange.tail) {
          const message = record.message
          if (record.direction === 'out') continue
          if (message.method === undefined) {
            if (message.error !== undefined) throw new RequestError(message.error.code ?? -32603, message.error.message ?? '', message.error.data)
            return (message.result ?? { stopReason: 'end_turn' }) as PromptResponse
          }
          if (message.id === undefined) await agent.notify(message.method as never, message.params)
          else await serve(process, agent, message)
        }
        // A capture cut before the agent's answer: the turn ends as the last notice left it.
        return { stopReason: 'end_turn' }
      },
    }),
  }
}

export interface Run {
  readonly updates: AcpUpdate[]
  readonly end: unknown
  readonly answered: unknown[]
  readonly refused: string[]
}

/** The id the capture gave the permission request that names the same tool call. */
function recordedRequest(records: readonly TapeRecord[], toolCallId: string | undefined): Wire | undefined {
  return records.find(record => record.direction === 'in' && record.message.method === 'session/request_permission'
    && (record.message.params?.toolCall as { toolCallId?: string } | undefined)?.toolCallId === toolCallId)?.message
}

/** Replay one capture through a connection, answering every permission request as the recording client did. */
export async function run(name: string, options: { agent?: string; profiles?: readonly AcpAgentProfile[] } = {}): Promise<Run> {
  const records = tape(name)
  const { script, answered, refused } = replay(records, options.agent ?? 'recorded-agent')
  const seam = fakeSeam((process) => { attachV1(process, script(process)) })
  const connection = await connectAcpAgent({
    definition: { command: 'recorded' },
    cwd: '/work',
    spawn: seam.spawn,
    ...options.profiles === undefined ? {} : { profiles: options.profiles },
    permission: (request) => {
      const recorded = records.find(record => record.direction === 'out' && record.message.id === recordedRequest(records, request.toolCallId)?.id && record.message.method === undefined)?.message
      return (recorded?.result as AcpPermissionAnswer | undefined) ?? { outcome: { outcome: 'cancelled' } }
    },
  })
  const session = await connection.newSession()
  const updates: AcpUpdate[] = []
  let end: unknown
  for (let index = 0; index < exchanges(records).length; index++) {
    const turn = session.prompt([])
    for await (const update of turn.updates) updates.push(update)
    end = await turn.end.catch((error: unknown) => error)
  }
  await connection.dispose()
  return { updates, end, answered, refused }
}
