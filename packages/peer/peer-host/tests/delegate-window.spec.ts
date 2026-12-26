/** Settlement and cancellation reads over a live agent whose session resumed through a window. */

import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { peerInstanceId } from '@deepseek-ai/dsh-peer-protocol'
import type { PeerCancelRequest, PeerResultRequest, PeerRunResult } from '@deepseek-ai/dsh-peer-protocol'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import { cancelPeerSession, resultPeerSession } from '../src/delegate.ts'
import { writePeerSessions } from '../src/session-registry.ts'

const caller = peerInstanceId('3f2a8f9e-1111-4222-8333-444455556666')
const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

// Every settled turn below is four events: `turn/start`, the claim, the reply, `turn/end`.
const FIRST_TURN = [0, 1, 2, 3]
const SECOND_TURN = [4, 5, 6, 7]
const WINDOW = 8
/** What a settlement read needs of a turn: its events from the claim on. */
const fromClaim = (turn: number[]): number[] => turn.slice(1)
/** The stored claims and replies: surface nodes the Session itself reads once, when the first new turn ends. */
const STORED_SURFACE = [...FIRST_TURN.slice(1, 3), ...SECOND_TURN.slice(1, 3)]

/** Append the claim of `prompt` as turn `turn` of `session` and leave the turn open; the claim's message id is returned. */
function openTurn(session: Session, prompt: string, turn: number): string {
  const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })
  session.append('turn/start', { turn })
  session.append('user/message', message, { surfaceOp: 'append' })
  return message.id
}

/** Complete the open turn `turn` of `session` with its reply and a completed end. */
function completeTurn(session: Session, prompt: string, turn: number): void {
  session.append('assistant/message', {
    turn,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: `done: ${prompt}` }],
      source: { provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/** One peer session resumed through a window: its two settled turns stayed in storage. */
interface Resumed {
  readonly ctx: Context
  readonly home: string
  readonly sessionId: string
  readonly session: Session
  readonly first: string
  readonly second: string
  /** Stored sequences read so far. */
  readonly stored: Set<number>
  setStatus(status: AgentStatus): void
  status(): AgentStatus
}

/** A live agent over the window a resume opens after the second stored turn; `hole` names a stored sequence storage cannot supply. */
async function resumed(hole?: number): Promise<Resumed> {
  const home = await mkdtemp(join(tmpdir(), 'peer-window-'))
  directories.push(home)
  const source = Session.create(SessionId('peer-source'))
  const first = openTurn(source, 'first', 1)
  completeTurn(source, 'first', 1)
  const second = openTurn(source, 'second', 2)
  completeTurn(source, 'second', 2)
  const boundary = source.turnBoundaryState() as SessionTurnBoundary
  const sessionId = `peer-${randomUUID()}`
  const id = SessionId(sessionId)
  const stored = new Set<number>()
  const session = Session.fromRestore(id, [], { ...structuredClone(source.header), id }, {
    firstSeq: boundary.baseSeq,
    eventAt: (seq) => {
      stored.add(seq)
      return seq === hole ? undefined : source.eventAt(seq)
    },
  }, boundary.surface, undefined, boundary)
  let status: AgentStatus = 'idle'
  const agent = {
    get status() { return status },
    whenIdle: () => Promise.resolve(),
    cancel: () => {
      const opened = session.latestEvent(['turn/start'])
      if (opened?.type === 'turn/start') {
        session.append('turn/end', { turn: opened.data.turn, reason: { kind: 'aborted', reason: { kind: 'user' } } })
      }
      status = 'idle'
    },
    session,
  } as unknown as Agent
  const ctx = new Context()
  ctx.provide('agents', { get: (candidate: string) => candidate === sessionId ? agent : undefined } as never)
  const now = '2026-01-01T00:00:00.000Z'
  await writePeerSessions(home, [{ sessionId, peerInstanceId: caller, createdAt: now, lastActivityAt: now, cwd: home, label: 'second' }])
  return {
    ctx,
    home,
    sessionId,
    session,
    first,
    second,
    stored,
    setStatus: (value) => { status = value },
    status: () => status,
  }
}

const result = (peer: Resumed, messageId: string): Promise<PeerRunResult> =>
  resultPeerSession(peer.ctx, peer.home, caller, { sessionId: peer.sessionId, messageId } as PeerResultRequest)

const cancel = (peer: Resumed): Promise<PeerRunResult> =>
  cancelPeerSession(peer.ctx, peer.home, caller, { sessionId: peer.sessionId } as PeerCancelRequest)

const readSoFar = (peer: Resumed): number[] => [...peer.stored].sort((a, b) => a - b)

describe('a live peer session that resumed through a window', () => {
  it('reads a turn delivered after the resume from the resident suffix alone', async () => {
    const peer = await resumed()
    peer.setStatus('running')
    const third = openTurn(peer.session, 'third', 3)

    expect(await result(peer, third)).toEqual({ sessionId: peer.sessionId, messageId: third, state: 'running' })

    peer.setStatus('idle')
    completeTurn(peer.session, 'third', 3)
    expect(await result(peer, third)).toEqual({
      sessionId: peer.sessionId,
      messageId: third,
      state: 'settled',
      reply: 'done: third',
      endReason: 'completed',
    })
    // The Session read the stored surface nodes once when the turn ended; the reads above touched nothing else.
    expect(readSoFar(peer)).toEqual(STORED_SURFACE)
  })

  it('reads a stored turn from its claim on, searching back from the window', async () => {
    const peer = await resumed()

    expect(await result(peer, peer.second)).toEqual({
      sessionId: peer.sessionId,
      messageId: peer.second,
      state: 'settled',
      reply: 'done: second',
      endReason: 'completed',
    })
    expect(readSoFar(peer)).toEqual(fromClaim(SECOND_TURN))

    expect(await result(peer, peer.first)).toEqual({
      sessionId: peer.sessionId,
      messageId: peer.first,
      state: 'settled',
      reply: 'done: first',
      endReason: 'completed',
    })
    // The second search passed everything back to the first claim.
    expect(readSoFar(peer)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it('refuses a claim that neither the window nor its stored prefix holds', async () => {
    const peer = await resumed()

    await expect(result(peer, 'never-accepted')).rejects.toThrowError(/turn is no longer observable live/)
    expect(readSoFar(peer)).toEqual([...FIRST_TURN, ...SECOND_TURN])
  })

  it('fails the read when storage cannot supply an event the search must pass', async () => {
    const [hole] = FIRST_TURN.slice(3)
    const peer = await resumed(hole)

    await expect(result(peer, peer.first)).rejects.toThrowError(`has no event at seq ${String(hole)}`)
  })

  it('cancels an idle session from its stored last claim on', async () => {
    const peer = await resumed()

    expect(await cancel(peer)).toEqual({
      sessionId: peer.sessionId,
      messageId: peer.second,
      state: 'settled',
      reply: 'done: second',
      endReason: 'completed',
    })
    expect(readSoFar(peer)).toEqual(fromClaim(SECOND_TURN))
  })

  it('cancels a running turn delivered after the resume from the resident suffix alone', async () => {
    const peer = await resumed()
    peer.setStatus('running')
    const third = openTurn(peer.session, 'third', 3)

    expect(await cancel(peer)).toEqual({
      sessionId: peer.sessionId,
      messageId: third,
      state: 'settled',
      endReason: 'aborted',
    })
    expect(peer.status()).toBe('idle')
    expect(readSoFar(peer)).toEqual(STORED_SURFACE)
  })

  it('opens its window right after the second stored turn', async () => {
    const peer = await resumed()
    expect(peer.session.firstResidentSeq).toBe(WINDOW)
  })
})
