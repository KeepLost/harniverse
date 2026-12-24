// The `tool` dictionaries stay key-identical and placeholder-identical, and
// carry the keys the command-first bash row, the job_output card, the terminal
// card's opt-in controls, the complete-output footers, and the paged viewer draw.

import { describe, expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'

const PLACEHOLDER = /\{(\w+)\}/gu

/** Sorted template placeholder names of one dictionary entry. */
function placeholders(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map(([, name = '']) => name).sort()
}

/** Keys the redesigned transcript surfaces resolve; each must resolve in both dictionaries. */
const DRAWN_KEYS = [
  'terminal.copyCommand', 'terminal.commandCopied', 'terminal.wrap', 'terminal.unwrap',
  'terminal.searchAria', 'terminal.searchPlaceholder', 'terminal.searchCount', 'terminal.searchEmpty',
  'bash.moreLines', 'bash.latest', 'bash.background', 'bash.jobFailed',
  'bash.stop', 'bash.stopConfirm', 'bash.stopFailed', 'bash.outputError',
  'bash.elapsed', 'bash.duration',
  'bash.artifactRetained', 'bash.outputTruncated', 'bash.viewFull', 'bash.viewFullOutput', 'size.bytes',
  'jobOutput.readTitle', 'jobOutput.extractTitle', 'jobOutput.lines', 'jobOutput.copyPath', 'jobOutput.pathCopied',
  'viewer.close', 'viewer.wrap', 'viewer.unwrap', 'viewer.loadMore', 'viewer.loading', 'viewer.error',
] as const

describe('tool dictionaries', () => {
  it('keeps the English dictionary key-identical to the Chinese source of truth', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('gives every entry the same template placeholders in both languages', () => {
    for (const key of Object.keys(zh) as (keyof typeof zh)[]) {
      expect(placeholders(en[key]), key).toEqual(placeholders(zh[key]))
    }
  })

  it('resolves every key the command-first transcript surfaces draw', () => {
    for (const key of DRAWN_KEYS) {
      expect(zh[key], key).toBeTypeOf('string')
      expect(zh[key], key).not.toBe('')
      expect(en[key], key).not.toBe('')
    }
  })

  it('words the stop and output-failure copy like the session job list', () => {
    expect(zh['bash.stop']).toBe('停止')
    expect(zh['bash.stopConfirm']).toBe('确认停止')
    expect(zh['bash.stopFailed']).toBe('停止失败：{message}')
    expect(zh['bash.outputError']).toBe('输出读取失败：{message}')
    expect(zh['bash.background']).toBe('后台')
    expect(zh['bash.jobFailed']).toBe('已失败')
    expect(zh['viewer.loadMore']).toBe('加载更多')
  })
})
