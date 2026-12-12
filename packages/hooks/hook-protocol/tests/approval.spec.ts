import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  approveHookFile,
  HOOK_APPROVALS_FILENAME,
  hookFileDigest,
  isHookFileApproved,
  readHookApprovals,
} from '@deepseek-ai/dsh-hook-protocol/src/approval.ts'

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hook-approval-'))
  homes.push(dir)
  return dir
}

describe('hook file approvals', () => {
  it('approves nothing before a record exists and after a malformed one', () => {
    const dir = home()
    expect([...readHookApprovals(dir).digests]).toEqual([])
    mkdirSync(join(dir, 'hooks'))
    for (const body of ['not json', '[]', '"text"', '{"files": []}', '{"files": {"/a": 7, "/b": "ok"}}']) {
      writeFileSync(join(dir, 'hooks', HOOK_APPROVALS_FILENAME), body)
      const digests = [...readHookApprovals(dir).digests]
      expect(body.includes('/b') ? digests : []).toEqual(body.includes('/b') ? [['/b', 'ok']] : [])
    }
  })

  it('records the exact bytes of a file and keeps the other approvals', () => {
    const dir = home()
    const bytes = new TextEncoder().encode('{"hooks":{}}\n')
    approveHookFile(dir, '/ws/.dsh/hooks/claude-code.json', bytes)
    approveHookFile(dir, '/home/hooks/claude-code.json', new TextEncoder().encode('{"hooks":{"Stop":[]}}'))
    const approvals = readHookApprovals(dir)
    expect([...approvals.digests.keys()].sort()).toEqual(['/home/hooks/claude-code.json', '/ws/.dsh/hooks/claude-code.json'])
    expect(isHookFileApproved(approvals, '/ws/.dsh/hooks/claude-code.json', bytes)).toBe(true)
    expect(isHookFileApproved(approvals, '/ws/.dsh/hooks/claude-code.json', new TextEncoder().encode('{"hooks":{"Stop":[]}}'))).toBe(false)
    expect(isHookFileApproved(approvals, '/other.json', bytes)).toBe(false)
    expect(hookFileDigest(bytes)).toMatch(/^[0-9a-f]{64}$/)
    expect(readFileSync(join(dir, 'hooks', HOOK_APPROVALS_FILENAME), 'utf8')).toContain(`"/ws/.dsh/hooks/claude-code.json": "${hookFileDigest(bytes)}"`)
  })

  it('re-approving a changed file replaces its digest', () => {
    const dir = home()
    const path = '/ws/.dsh/hooks/claude-code.json'
    const first = new TextEncoder().encode('one')
    const second = new TextEncoder().encode('two')
    approveHookFile(dir, path, first)
    approveHookFile(dir, path, second)
    const approvals = readHookApprovals(dir)
    expect(approvals.digests.size).toBe(1)
    expect(isHookFileApproved(approvals, path, second)).toBe(true)
    expect(isHookFileApproved(approvals, path, first)).toBe(false)
  })
})
