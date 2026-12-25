/** Pure presentation model of the background-task surfaces: listing, order, outcome, duration, and copy. */
import { describe, expect, it } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import {
  durationOf, firstLine, formatDuration, isLive, listedJobs, noticeTitle, ordered, settledOutcome,
  terminalLabels, toastText, viewerLabels, type JobTranslate,
} from '../src/client/jobs-model.ts'
import { zh } from '../src/client/locales.ts'

const START = 1_700_000_000_000
const t: JobTranslate = makeTranslate(zh)

function job(over: Partial<JobView> = {}): JobView {
  return {
    id: 'bash-1' as JobView['id'],
    kind: 'bash',
    label: 'pnpm run build',
    status: 'running',
    startedAt: START,
    ...over,
  }
}

describe('listing', () => {
  it('lists every job except a foreground command record, which its transcript card follows', () => {
    const background = job()
    const foreground = job({ id: 'bash-2' as JobView['id'], foreground: true })
    expect(listedJobs([background, foreground])).toEqual([background])
    expect(listedJobs([])).toEqual([])
  })

  it('counts running and stopping as live, and nothing settled', () => {
    expect(isLive(job())).toBe(true)
    expect(isLive(job({ status: 'stopping' }))).toBe(true)
    expect(isLive(job({ status: 'completed', finishedAt: START }))).toBe(false)
    expect(isLive(job({ status: 'killed', finishedAt: START }))).toBe(false)
    expect(isLive(job({ status: 'failed', finishedAt: START }))).toBe(false)
  })

  it('orders live jobs by start, then settled jobs newest-first', () => {
    const rows = ordered([
      job({ id: 'bash-3' as JobView['id'], label: 'old done', status: 'completed', startedAt: START, finishedAt: START + 1_000 }),
      job({ id: 'bash-4' as JobView['id'], label: 'new done', status: 'failed', startedAt: START, finishedAt: START + 9_000 }),
      job({ id: 'bash-2' as JobView['id'], label: 'later live', startedAt: START + 5_000 }),
      job({ id: 'bash-1' as JobView['id'], label: 'earlier live', startedAt: START }),
    ])
    expect(rows.map(row => row.label)).toEqual(['earlier live', 'later live', 'new done', 'old done'])
  })

  it('breaks a settled tie on start order so map iteration never decides it', () => {
    const rows = ordered([
      job({ id: 'bash-2' as JobView['id'], label: 'second', status: 'completed', startedAt: START + 10, finishedAt: START + 100 }),
      job({ id: 'bash-1' as JobView['id'], label: 'first', status: 'completed', startedAt: START, finishedAt: START + 100 }),
    ])
    expect(rows.map(row => row.label)).toEqual(['first', 'second'])
  })

  it('sorts a settled job without a finish time by its start, as zero duration', () => {
    const rows = ordered([
      job({ id: 'bash-1' as JobView['id'], label: 'no finish', status: 'completed' }),
      job({ id: 'bash-2' as JobView['id'], label: 'finished', status: 'completed', startedAt: START - 1_000, finishedAt: START + 2_000 }),
      job({ id: 'bash-3' as JobView['id'], label: 'later unfinished', status: 'failed', startedAt: START + 1_000 }),
      job({ id: 'bash-4' as JobView['id'], label: 'earlier unfinished', status: 'failed', startedAt: START - 500 }),
    ])
    expect(rows.map(row => row.label)).toEqual(['finished', 'later unfinished', 'no finish', 'earlier unfinished'])
  })
})

describe('outcome', () => {
  it('has no outcome while the job is live', () => {
    expect(settledOutcome(job(), t)).toBeUndefined()
    expect(settledOutcome(job({ status: 'stopping' }), t)).toBeUndefined()
  })

  it('reads a zero exit, and a job that never exited, as a clean settle with no outcome word', () => {
    expect(settledOutcome(job({ status: 'completed', exitCode: 0, finishedAt: START }), t)).toEqual({ tone: 'success' })
    expect(settledOutcome(job({ status: 'completed', exitCode: null, finishedAt: START }), t)).toEqual({ tone: 'success' })
  })

  it('reads a non-zero exit as a failure naming the exit code', () => {
    expect(settledOutcome(job({ status: 'completed', exitCode: 3, finishedAt: START }), t))
      .toEqual({ tone: 'failure', label: '退出码 3' })
  })

  it('reads a stopped job and a failed job by their own words', () => {
    expect(settledOutcome(job({ status: 'killed', finishedAt: START }), t)).toEqual({ tone: 'stopped', label: '已停止' })
    expect(settledOutcome(job({ status: 'failed', finishedAt: START }), t)).toEqual({ tone: 'failure', label: '已失败' })
  })
})

describe('duration', () => {
  it('reads in at most two adjacent units and never shows a negative figure', () => {
    expect(formatDuration(0, t)).toBe('0秒')
    expect(formatDuration(59_999, t)).toBe('59秒')
    expect(formatDuration(125_000, t)).toBe('2分5秒')
    expect(formatDuration(7_380_000, t)).toBe('2小时3分')
    expect(formatDuration(-5_000, t)).toBe('0秒')
  })

  it('ticks a live row from the clock sample and freezes a settled row at its finish', () => {
    expect(durationOf(job(), START + 3_000, t)).toBe('3秒')
    expect(durationOf(job({ status: 'completed', finishedAt: START + 125_000 }), START + 9_999_999, t)).toBe('2分5秒')
    // `finishedAt` is optional on the wire; a settled row without it reads as zero.
    expect(durationOf(job({ status: 'completed' }), START + 9_999_999, t)).toBe('0秒')
  })
})

describe('copy', () => {
  it('takes the first line of a command and keeps a single-line command whole', () => {
    expect(firstLine('pnpm install && pnpm build')).toBe('pnpm install && pnpm build')
    expect(firstLine('cd packages/client\npnpm run build\n')).toBe('cd packages/client')
    expect(firstLine('')).toBe('')
  })

  it('words the toast after the row vocabulary, saying 已完成 where a clean row shows only its duration', () => {
    expect(toastText('sleep 5\n&& echo done', { tone: 'success' }, t)).toBe('sleep 5 已结束 · 已完成')
    expect(toastText('pnpm test', { tone: 'failure', label: '退出码 1' }, t)).toBe('pnpm test 已结束 · 退出码 1')
    expect(toastText('pnpm test', { tone: 'stopped', label: '已停止' }, t)).toBe('pnpm test 已结束 · 已停止')
  })

  it('titles a transcript notice by how the job ended', () => {
    expect(noticeTitle('completed', 'bash-7', t)).toBe('后台任务完成 · bash-7')
    expect(noticeTitle('killed', 'bash-7', t)).toBe('后台任务已停止 · bash-7')
    expect(noticeTitle('failed', 'bash-7', t)).toBe('后台任务已失败 · bash-7')
    // A mirror that still shows the job live cannot state an outcome.
    expect(noticeTitle('running', 'bash-7', t)).toBe('后台任务已结束 · bash-7')
    expect(noticeTitle('stopping', 'bash-7', t)).toBe('后台任务已结束 · bash-7')
  })
})

describe('viewer copy', () => {
  it('gives the terminal card its opt-in controls and the shared status words', () => {
    const labels = terminalLabels(job({ status: 'completed', exitCode: 2 }), t)
    expect(labels.copyCommand).toBe('复制命令')
    expect(labels.commandCopied).toBe('命令已复制')
    expect(labels.wrap).toBe('自动换行')
    expect(labels.unwrap).toBe('不换行')
    expect(labels.searchAria).toBe('搜索输出')
    expect(labels.searchCount?.(3)).toBe('3 行匹配')
    expect(labels.searchEmpty).toBe('无匹配行')
    expect(labels.noOutput).toBe('无输出')
    expect(labels.exitCode(2)).toBe('退出码 2')
    expect(labels.signal('SIGTERM')).toBe('信号 SIGTERM')
    expect(labels.done).toBe('已完成')
    expect(labels.failed).toBe('已失败')
    expect(labels.running).toBe('运行中')
    expect(labels.collapseAria).toBe('收起输出')
    expect(labels.collapse).toBe('收起')
    expect(labels.expandAria(4)).toBe('展开其余 4 行输出')
    expect(labels.expand(4)).toBe('… 其余 4 行')
    expect(labels.copy).toBe('复制')
    expect(labels.copied).toBe('复制成功')
  })

  it('lets a stopped job read 已停止 in place of the clean-settle and failure words', () => {
    const labels = terminalLabels(job({ status: 'killed', finishedAt: START }), t)
    expect(labels.done).toBe('已停止')
    expect(labels.failed).toBe('已停止')
  })

  it('labels the paged viewer', () => {
    const labels = viewerLabels(t)
    expect(labels.close).toBe('关闭')
    expect(labels.copy).toBe('复制')
    expect(labels.copied).toBe('复制成功')
    expect(labels.wrap).toBe('自动换行')
    expect(labels.unwrap).toBe('不换行')
    expect(labels.loadMore).toBe('加载更多')
    expect(labels.loading).toBe('加载中…')
    expect(labels.error('wire down')).toBe('加载失败：wire down')
  })
})
