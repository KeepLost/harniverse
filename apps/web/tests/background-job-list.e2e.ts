// Web e2e scenario: the session-header background-task entry, its popover,
// and the pinned column over the real host. One replayed turn materializes
// the real session header, then a genuine `run_in_background` bash call
// registers with `ctx.jobs`; the assertion chain is the whole delivery path:
// registry change feed → api-proxy `session/jobs` frame → the client's
// `jobsBySession` mirror → the header entry, the popover's 后台作业 group, the
// pinned panel, and the running ring. The sibling scenarios cover the other
// two groups: `schedule-list-live` the 定时任务 group, `subagent-conversation`
// the 子代理 group, both reachable only through this entry now that the
// session header carries no catalog or schedule trigger.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import { JobId } from '@deepseek-ai/dsh-jobs'
import {
  assertFixtureInventory, captureStableAria, compareGoldenWhenSettled,
  fixtureUserPrompts, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('./snapshots/fresh-round-trip/session.jsonl', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/background-job-list', import.meta.url))
const RUNNING_EXPECTED = join(SNAPSHOT_DIR, 'running.expected.md')
const SETTLED_EXPECTED = join(SNAPSHOT_DIR, 'settled.expected.md')
const MODE = webSnapshotMode()
// Long enough that the running assertions never race the process exiting on
// their own; the test kills it explicitly to reach the settled state.
const COMMAND = 'sleep 45'

describe.skipIf(MODE === 'record')('web e2e: background job list', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let agent: Agent
  let jobId: JobId

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const prompts = fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))
    if (prompts.length !== 1) throw new Error('background job fixture must carry one prompt')
    const settled = scaffold.whenTurnSettled()
    const input = page.locator('textarea:not([readonly]):not([disabled])').first()
    await input.fill(prompts[0]!)
    await input.press('Enter')
    await settled
    const root = scaffold.ctx.agents.roots()[0]
    if (root === undefined) throw new Error('fresh workspace did not publish its live Agent')
    agent = root
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('always shows the entry, rings only while a task runs, and lists the task in its popover', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-background-job-running'))
    const entry = page.getByRole('button', { name: 'Background jobs' })
    // Point assertions, not polls: `expect.poll` retries until a predicate
    // holds, so polling for zero passes at t=0 and proves nothing.
    await entry.waitFor({ timeout: 15_000 })
    expect(await page.locator('[data-ring]').count()).toBe(0)

    // With no task the popover still opens: title, pin control, and the body
    // grouped — here the jobs group alone over the empty list. The session
    // header itself carries no subagent or schedule entry to open instead.
    await entry.click()
    const popover = page.getByRole('dialog', { name: 'Background jobs' })
    await popover.waitFor({ timeout: 10_000 })
    await expect.poll(() => popover.textContent()).toContain('No background jobs yet')
    expect(await popover.getByRole('button', { name: 'Pin panel' }).count()).toBe(1)
    expect(await popover.getByRole('heading').allTextContents()).toEqual(['Jobs'])
    expect(await page.locator('[class*="headerActions"] button', { hasText: /subagent|schedule/i }).count()).toBe(0)
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'detached', timeout: 10_000 })

    const started = await scaffold.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('background-job-list-e2e'),
      name: 'bash',
      arguments: { command: COMMAND, description: 'Hold a background slot open', run_in_background: true },
      agent,
    })
    const reported = started.content.map(block => block.type === 'text' ? block.text : '').join('')
    const matched = /\bbash-\d+\b/.exec(reported)
    if (matched === null) throw new Error(`background bash reported no job id: ${reported}`)
    jobId = JobId(matched[0])

    // The live task wraps the entry icon in its ring before anything is opened.
    await page.locator('[data-ring]').waitFor({ timeout: 15_000 })
    await entry.click()
    await popover.waitFor({ timeout: 10_000 })
    // The task lists flat under the jobs group's heading: one list, no layering.
    const jobsGroup = popover.getByRole('heading', { name: 'Jobs' }).locator('..')
    const row = jobsGroup.getByRole('list', { name: 'Background job list' }).getByRole('listitem').first()
    await row.waitFor({ timeout: 10_000 })
    await expect.poll(() => row.textContent()).toContain(COMMAND)
    expect(await jobsGroup.getByRole('list').count()).toBe(1)

    await compareGoldenWhenSettled(
      RUNNING_EXPECTED,
      () => captureStableAria(page, '[class*="popover"]', scaffold.workspaceCwd),
      MODE,
    )
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it('flips the open list to the stopped outcome and drops the ring when the registry settles it', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-background-job-settled'))
    expect(scaffold.ctx.jobs.kill(jobId, agent, { reason: 'web e2e cancellation' })).toBe('requested')

    const popover = page.getByRole('dialog', { name: 'Background jobs' })
    const row = popover.getByRole('list', { name: 'Background job list' }).getByRole('listitem').first()
    // The settled row and the ring leaving the entry icon are both pushed by
    // the registry unprompted.
    await expect.poll(() => row.textContent()).toContain('Stopped')
    await expect.poll(() => page.locator('[data-ring]').count()).toBe(0)

    await compareGoldenWhenSettled(
      SETTLED_EXPECTED,
      () => captureStableAria(page, '[class*="popover"]', scaffold.workspaceCwd),
      MODE,
    )
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it('pins the list into its column and unpins it back to the popover', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-background-job-pinned'))
    const popover = page.getByRole('dialog', { name: 'Background jobs' })
    const entry = page.getByRole('button', { name: 'Background jobs' })

    await popover.getByRole('button', { name: 'Pin panel' }).click()
    await popover.waitFor({ state: 'detached', timeout: 10_000 })
    const column = page.locator('[class*="jobsCol"]')
    await expect.poll(() => column.textContent()).toContain(COMMAND)
    // The column shows the same grouped surface as the popover.
    await expect.poll(() => column.getByRole('heading').allTextContents()).toEqual(['Jobs'])
    await expect.poll(() => entry.getAttribute('aria-pressed')).toBe('true')
    // The settled task stays listed in the column, with its pin control pressed.
    await column.getByRole('button', { name: 'Unpin panel' }).click()
    await expect.poll(() => column.textContent()).not.toContain(COMMAND)
    await expect.poll(() => entry.getAttribute('aria-pressed')).toBe('false')

    await entry.click()
    await popover.waitFor({ timeout: 10_000 })
    await expect.poll(() => popover.textContent()).toContain(COMMAND)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['running.expected.md', 'settled.expected.md'])
  })
})
