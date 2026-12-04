/**
 * What a person reads when an agent dies, and what becomes of a report the
 * agent sends after its turn ended: the agent's last diagnostics travel with
 * the failure, and a late report reaches the consumer instead of vanishing.
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { methods } from '@agentclientprotocol/sdk'
import { AcpError, connectAcpAgent, DIAGNOSTIC_TAIL_LIMIT, type AcpUpdate } from '../src/index.ts'
import { attachV1, fakeSeam, rawNotification, type FakeProcess } from './fake-agent.ts'

const never = (): Promise<never> => new Promise<never>(() => {})

/** A seam whose process exposes its stderr to the client and keeps it for the test to write. */
interface Printed {
  readonly seam: ReturnType<typeof fakeSeam>
  readonly prints: PassThrough[]
}
function printed(script: (stderr: PassThrough, process: FakeProcess) => void): Printed {
  const prints: PassThrough[] = []
  const seam = fakeSeam((process) => {
    const stderr = process.captureStderr()
    prints.push(stderr)
    attachV1(process, { prompt: never })
    script(stderr, process)
  })
  return { seam, prints }
}


describe("the agent's last diagnostics", () => {
  it('travel with the failure of a turn whose agent exited', async () => {
    const { seam, prints } = printed(() => {})
    const connection = await connectAcpAgent({ definition: { command: 'agent' }, cwd: '/work', spawn: seam.spawn })
    const turn = (await connection.newSession()).prompt([])
    prints[0]?.write('first line kept\nInvalid API key. Run `agy acp --login`.\n')
    seam.processes[0]?.exit(1, null)
    await expect(turn.end).rejects.toMatchObject({
      kind: 'transport',
      message: 'the agent closed the connection\nfirst line kept\nInvalid API key. Run `agy acp --login`.',
    })
    await connection.dispose()
  })

  it('keep only their newest part', async () => {
    const { seam, prints } = printed(() => {})
    const connection = await connectAcpAgent({ definition: { command: 'agent' }, cwd: '/work', spawn: seam.spawn })
    const turn = (await connection.newSession()).prompt([])
    prints[0]?.write(`${'   a'.padEnd(DIAGNOSTIC_TAIL_LIMIT, 'b')}\nTHE END`)
    seam.processes[0]?.exit(1, null)
    const failure = (await turn.end.catch((error: unknown) => error)) as AcpError
    expect(failure.message.endsWith('THE END')).toBe(true)
    expect(failure.message.includes('   a')).toBe(false)
    await connection.dispose()
  })

  it('are reported without the last line when the stream never ends', async () => {
    const { seam, prints } = printed(() => {})
    const connection = await connectAcpAgent({ definition: { command: 'agent' }, cwd: '/work', spawn: seam.spawn })
    const turn = (await connection.newSession()).prompt([])
    prints[0]?.write('why it stopped')
    // The protocol stream ends; stderr stays open, so nothing more can arrive.
    seam.processes[0]?.stdout.end()
    await expect(turn.end).rejects.toMatchObject({ kind: 'transport', message: 'the agent closed the connection\nwhy it stopped' })
    await connection.dispose()
  })

  it('travel with a failed start', async () => {
    const seam = fakeSeam((process) => {
      process.captureStderr().write('npm ERR! code ENOENT\n')
      process.failSpawn(new Error('spawn failed'))
    })
    await expect(connectAcpAgent({ definition: { command: 'agent' }, cwd: '/work', spawn: seam.spawn })).rejects.toMatchObject({
      kind: 'spawn',
      message: 'the agent process failed to start: spawn failed\nnpm ERR! code ENOENT',
    })
  })

  it('add nothing when the agent printed none', async () => {
    const seam = fakeSeam((process) => { process.failSpawn(new Error('boom')) })
    await expect(connectAcpAgent({ definition: { command: 'agent' }, cwd: '/work', spawn: seam.spawn })).rejects.toMatchObject({
      kind: 'spawn',
      message: 'the agent process failed to start: boom',
    })
  })
})

describe('a report the agent sends after its turn ended', () => {
  it('reaches the consumer once no turn is open, and not while one is', async () => {
    const seam = fakeSeam((process) => {
      attachV1(process, {
        prompt: async (params, agent) => {
          await agent.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Background job' } })
          return { stopReason: 'end_turn' }
        },
      })
    })
    const late: AcpUpdate[] = []
    const connection = await connectAcpAgent({
      definition: { command: 'agent' },
      cwd: '/work',
      spawn: seam.spawn,
      onLateUpdate: (_sessionId, update) => { late.push(update) },
    })
    const session = await connection.newSession()
    await session.prompt([]).end
    expect(late).toEqual([])
    const arrived = Promise.withResolvers<undefined>()
    void (async () => {
      while (late.length === 0) await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
      arrived.resolve(undefined)
    })()
    rawNotification(seam.processes[0]!, 'session/update', { sessionId: 'session-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' } })
    await arrived.promise
    expect(late).toEqual([{ kind: 'tool-call', patch: { toolCallId: 'c1', status: 'completed' } }])
    await connection.dispose()
  })

  it('is dropped without a consumer', async () => {
    const seam = fakeSeam((process) => { attachV1(process, {}) })
    const connection = await connectAcpAgent({ definition: { command: 'agent' }, cwd: '/work', spawn: seam.spawn })
    await (await connection.newSession()).prompt([]).end
    rawNotification(seam.processes[0]!, 'session/update', { sessionId: 'session-1', update: 'late' })
    await connection.dispose()
  })
})
