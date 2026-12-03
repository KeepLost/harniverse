/**
 * The permission answerer: every mode, with and without an approval seam.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { AcpPermissionRequest } from '@deepseek-ai/dsh-acp-client'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AgentHost } from '@deepseek-ai/dsh-agent'
import { permissionAnswerer } from '../src/driver.ts'

const DECLINED = { outcome: { outcome: 'cancelled' } }
const ALLOWED = { outcome: { outcome: 'selected', optionId: 'yes' } }
const OPTIONS = [
  { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'no', name: 'No', kind: 'reject_once' },
]

function request(overrides: Partial<AcpPermissionRequest> = {}): AcpPermissionRequest {
  return {
    sessionId: 's',
    options: OPTIONS,
    signal: new AbortController().signal,
    ...overrides,
  }
}

/** What the seam settled one request as, and what it was asked with. */
type Asked = { request: Record<string, unknown>; choices: unknown }

/** An agent host whose owner context settles every approval as `decision`, recording what it was asked. */
function host(decision: unknown, ...further: unknown[]): { host: AgentHost; asked: Asked[] } {
  const ctx = new Context()
  const asked: Asked[] = []
  const settle = (req: unknown, choices: unknown): unknown => {
    asked.push({ request: req as Record<string, unknown>, choices })
    return [decision, ...further][asked.length - 1]
  }
  ctx.provide('approval', {
    choose: async (req: unknown, choices: unknown) => settle(req, choices),
    request: async (req: unknown) => settle(req, undefined),
  })
  return { host: { ownerCtx: ctx, agent: { id: SessionId('a') } } as unknown as AgentHost, asked }
}

describe('permissionAnswerer', () => {
  it('declines under reject, takes the first allow option under allow, and fails closed under ask without an answerer', async () => {
    expect(await permissionAnswerer('reject', host(undefined).host)(request())).toEqual(DECLINED)
    expect(await permissionAnswerer('allow', host(undefined).host)(request())).toEqual(ALLOWED)
    const bare = new Context()
    expect(await permissionAnswerer('ask', { ownerCtx: bare, agent: { id: SessionId('a') } } as unknown as AgentHost)(request())).toEqual(DECLINED)
  })

  it('puts the agent’s options to the approval seam as it offered them, and sends back the one the person picked', async () => {
    const picked = host({ outcome: 'allowed-once', choice: 'no' })
    expect(await permissionAnswerer('ask', picked.host)(request({ toolCallId: 'c1', title: 'Deploy', reason: 'ships' })))
      .toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
    expect(picked.asked).toHaveLength(1)
    expect(picked.asked[0]?.request).toMatchObject({ agent: { id: SessionId('a') }, toolName: 'Deploy', callId: 'c1', reason: 'ships' })
    expect(picked.asked[0]?.choices).toEqual([
      { id: 'yes', label: 'Allow', kind: 'allow_once' }, { id: 'always', label: 'Always allow', kind: 'allow_always' }, { id: 'no', label: 'No', kind: 'reject_once' },
    ])
    expect(picked.asked[0]?.request.signal).toBeInstanceOf(AbortSignal)
    const remembered = host({ outcome: 'allowed-once', choice: 'always' })
    expect(await permissionAnswerer('ask', remembered.host)(request())).toEqual({ outcome: { outcome: 'selected', optionId: 'always' } })
  })

  it('turns a bare grant from an answerer that showed no options into the agent’s one-time option, never one it keeps', async () => {
    // A chat bridge's two buttons, or an old client: a grant with no picked choice.
    expect(await permissionAnswerer('ask', host('allowed-once').host)(request())).toEqual(ALLOWED)
    const onlyAlways = request({ options: [OPTIONS[1]!, OPTIONS[2]!] })
    expect(await permissionAnswerer('ask', host('allowed-once').host)(onlyAlways)).toEqual(DECLINED)
  })

  it('declines on every closed outcome, and names an untitled question', async () => {
    for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
      const closed = host(outcome)
      expect(await permissionAnswerer('ask', closed.host)(request({ title: '' }))).toEqual(DECLINED)
      expect(closed.asked[0]?.request).toMatchObject({ toolName: 'an external tool' })
      expect(closed.asked[0]?.request).not.toHaveProperty('callId')
      expect(closed.asked[0]?.request).not.toHaveProperty('reason')
    }
  })
})
