/**
 * Tests for the shared escalation vocabulary and choreography: the strictly-
 * wider ladder, the argument-pairing validation, the model-facing markers, and
 * {@link approveEscalation}'s ordered fail-closed sequence. Both enforcing tool
 * families (`dsh-tool-bash`, `dsh-tool-fs`) delegate here, so the ordering and
 * verbatim texts are pinned once, next to the vocabulary that owns them.
 */

import { describe, expect, it } from 'vitest'
import {
  ESCALATION_SCHEMA_FIELDS,
  ESCALATION_TARGETS,
  WIDER_MODES,
  approveEscalation,
  escalationHintMarker,
  normalizeRedundantEscalation,
  sandboxDenialMarker,
  validateEscalationArgs,
} from '@deepseek-ai/dsh-sandbox'
import type { EscalationApprover, EscalationOutcome } from '@deepseek-ai/dsh-sandbox'

describe('ESCALATION_SCHEMA_FIELDS', () => {
  it('pins the program pair: the closed target enum and the one-execution texts, frozen', () => {
    expect(ESCALATION_SCHEMA_FIELDS.program.sandbox_permissions).toEqual({
      type: 'string',
      enum: ['workspace-write', 'danger-full-access'],
      description: 'Wider sandbox mode for this complete program execution; requires justification and approval.',
    })
    expect(ESCALATION_SCHEMA_FIELDS.program.justification).toEqual({
      type: 'string',
      description: 'Reason this complete program needs wider access, shown to the user for approval. Use the language of the user’s current request.',
    })
    expect(Object.isFrozen(ESCALATION_SCHEMA_FIELDS.program.sandbox_permissions.enum)).toBe(true)
  })
})

describe('the strictly-wider ladder', () => {
  it('read-only escalates to either wider mode; workspace-write only to full access', () => {
    expect(WIDER_MODES['read-only']).toEqual(['workspace-write', 'danger-full-access'])
    expect(WIDER_MODES['workspace-write']).toEqual(['danger-full-access'])
    expect(WIDER_MODES['danger-full-access']).toBeUndefined()
  })

  it('the target enum is the closed set every session could escalate TO (read-only is the floor)', () => {
    expect(ESCALATION_TARGETS).toEqual(['workspace-write', 'danger-full-access'])
  })
})

describe('validateEscalationArgs', () => {
  it('accepts neither field, or both with a non-empty justification', () => {
    expect(() => { validateEscalationArgs(undefined, undefined) }).not.toThrow()
    expect(() => { validateEscalationArgs('workspace-write', 'because the workspace needs it') }).not.toThrow()
  })

  it('rejects one field without the other, and a blank justification', () => {
    expect(() => { validateEscalationArgs('workspace-write', undefined) }).toThrow(/requires a justification/)
    expect(() => { validateEscalationArgs(undefined, 'orphan reason') }).not.toThrow()
    expect(() => { validateEscalationArgs(undefined, '   ') }).not.toThrow()
    expect(() => { validateEscalationArgs('workspace-write', '   ') }).toThrow(/non-empty sentence/)
  })
})

describe('normalizeRedundantEscalation', () => {
  it('omits a same-mode declaration and its reason without mutating the recorded call', () => {
    const args = { command: 'date', sandbox_permissions: 'danger-full-access', justification: '' }
    expect(normalizeRedundantEscalation(args, 'danger-full-access')).toEqual({ command: 'date' })
    expect(args).toEqual({ command: 'date', sandbox_permissions: 'danger-full-access', justification: '' })
    expect(normalizeRedundantEscalation({ sandbox_permissions: 'workspace-write' }, 'workspace-write')).toEqual({})
  })

  it('preserves real upgrades and calls without an effective policy for validation', () => {
    const args = { sandbox_permissions: 'workspace-write', justification: '' }
    expect(normalizeRedundantEscalation(args, 'read-only')).toBe(args)
    expect(normalizeRedundantEscalation(args, undefined)).toBe(args)
  })
})

describe('the model-facing markers', () => {
  it('the denial marker names the mode', () => {
    expect(sandboxDenialMarker('read-only')).toBe('[sandbox: file access denied under read-only mode]')
    expect(sandboxDenialMarker('workspace-write')).toBe('[sandbox: file access denied under workspace-write mode]')
  })

  it('the hint marker names the family subject', () => {
    expect(escalationHintMarker('command')).toContain('retry this exact command once with sandbox_permissions')
    expect(escalationHintMarker('operation')).toContain('retry this exact operation once with sandbox_permissions')
  })
})

describe('approveEscalation', () => {
  const req = (over: Partial<Parameters<typeof approveEscalation>[0]> = {}) => ({
    requestedMode: 'workspace-write',
    justification: 'the user asked to write in the workspace',
    effectiveMode: 'read-only' as const,
    subject: 'command',
    ...over,
  })
  /** An approver that records the request and returns a fixed outcome. */
  const approver = (outcome: EscalationOutcome, sink?: (req: unknown) => void): EscalationApprover => ({
    request: async (request) => { sink?.(request); return outcome },
  })
  const ingredients = (over: Partial<Parameters<typeof approveEscalation>[1]> = {}) => ({
    approver: approver('allowed-once'),
    agent: {},
    callId: 'call-1',
    toolName: 'bash',
    ...over,
  })

  it('grants: returns the requested mode, asking through the approver with the audit reason and the caller signal', async () => {
    const seen: { reason?: string; signal?: AbortSignal }[] = []
    const signal = new AbortController().signal
    const granted = await approveEscalation(req(), ingredients({ signal, approver: approver('allowed-once', r => seen.push(r as { reason?: string; signal?: AbortSignal })) }))
    expect(granted).toBe('workspace-write')
    expect(seen[0]?.reason).toBe('escalate sandbox to workspace-write: the user asked to write in the workspace')
    expect(seen[0]?.signal).toBe(signal)
  })

  it.each([
    ['read-only', 'workspace-write'],
    ['read-only', 'danger-full-access'],
    ['workspace-write', 'danger-full-access'],
  ] as const)('a weaker %s target keeps the effective %s mode without asking', async (requestedMode, effectiveMode) => {
    const seen: unknown[] = []
    const request = req({ requestedMode, effectiveMode })
    await expect(approveEscalation(request, ingredients({ approver: approver('rejected', r => seen.push(r)) })))
      .resolves.toBe(effectiveMode)
    await expect(approveEscalation(request, ingredients({ approver: undefined, agent: undefined })))
      .resolves.toBe(effectiveMode)
    expect(seen).toEqual([])
  })

  it('the effective mode itself is a no-op that never asks', async () => {
    const seen: unknown[] = []
    await expect(approveEscalation(req({ requestedMode: 'read-only' }), ingredients({ approver: approver('allowed-once', r => seen.push(r)) })))
      .resolves.toBe('read-only')
    expect(seen).toEqual([])
  })

  it('an unknown target or effective mode fails closed with its own text and never asks', async () => {
    const seen: unknown[] = []
    const spy = ingredients({ approver: approver('allowed-once', r => seen.push(r)) })
    await expect(approveEscalation(req({ requestedMode: 'unknown-mode' }), spy))
      .rejects.toThrow('unsupported sandbox escalation from "read-only" to "unknown-mode"')
    await expect(approveEscalation(req({ requestedMode: 'read-only', effectiveMode: 'unknown-mode' as never }), spy))
      .rejects.toThrow('unsupported sandbox escalation from "unknown-mode" to "read-only"')
    expect(seen).toEqual([])
  })

  it('a missing approval service and an agent-less call each fail closed with distinct text', async () => {
    await expect(approveEscalation(req(), ingredients({ approver: undefined }))).rejects.toThrow(/no approval service is composed/)
    await expect(approveEscalation(req(), ingredients({ agent: undefined }))).rejects.toThrow(/no agent to route it through/)
  })

  it('maps each non-grant outcome to its distinct verbatim text (subject in the rejection)', async () => {
    await expect(approveEscalation(req({ subject: 'operation' }), ingredients({ approver: approver('rejected') })))
      .rejects.toThrow('the user rejected escalating this operation to "workspace-write"')
    await expect(approveEscalation(req(), ingredients({ approver: approver('cancelled') })))
      .rejects.toThrow('approval for escalating to "workspace-write" was cancelled')
    await expect(approveEscalation(req(), ingredients({ approver: approver('unavailable') })))
      .rejects.toThrow('was blocked by the system: no approval could be obtained in this session')
  })

  it('an outcome outside the closed union trips the exhaustiveness guard (defensive)', async () => {
    await expect(approveEscalation(req(), ingredients({ approver: approver('bogus' as never) }))).rejects.toThrow()
  })
})
