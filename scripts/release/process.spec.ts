import { describe, expect, it } from 'vitest'
import { attempt, capture } from './process.ts'

const hanging: [string, string[]] = [process.execPath, ['-e', 'setTimeout(() => {}, 10_000)']]

describe('release process helpers', () => {
  it('fails a command that runs past its timeout instead of waiting for it', () => {
    expect(() => attempt(...hanging, { timeout: 100 })).toThrow(expect.objectContaining({ code: 'ETIMEDOUT' }))
    expect(() => capture(...hanging, { timeout: 100 })).toThrow(expect.objectContaining({ code: 'ETIMEDOUT' }))
  })
})
