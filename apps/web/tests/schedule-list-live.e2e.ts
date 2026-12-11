// Web e2e scenario: both schedule surfaces follow Host-side changes without
// a reload. One replayed turn materializes the real session header; then
// Host-side scheduler writes stand in for the model tools and other pages.
// The assertion chain is the whole delivery path: scheduler write →
// `scheduler/change` → api-proxy `host/remote-event` frame → the client's
// shared tick → the surface re-reads through the scheduler Remote.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ScheduleRecord } from '@deepseek-ai/dsh-scheduler/types'
import {
  fixtureUserPrompts, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('./snapshots/fresh-round-trip/session.jsonl', import.meta.url))
const MODE = webSnapshotMode()
// Long enough that nothing dispatches during the scenario.
const DELAY_MS = 30 * 60_000
const PROMPT = 'Archive last week build artifacts'
const LIST_NAME = 'Scheduled tasks'

/** Store one schedule attributed to the live session, as the model tools do.
 * @param scaffold - the running host.
 * @param agent - the live root Agent whose session owns the schedule.
 * @returns the stored record. */
async function storeSchedule(scaffold: WebScaffold, agent: Agent): Promise<ScheduleRecord> {
  return await scaffold.ctx.scheduler.create({
    prompt: PROMPT,
    rule: { kind: 'after', delayMs: DELAY_MS },
    target: { kind: 'current' },
    contextMode: 'continue',
    createdBy: { kind: 'model', sessionId: agent.id },
  })
}

describe.skipIf(MODE === 'record')('web e2e: schedule surfaces follow Host changes', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let agent: Agent
  let created: ScheduleRecord

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const prompts = fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))
    if (prompts.length !== 1) throw new Error('schedule list fixture must carry one prompt')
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

  it('shows a schedule the Host stores while the conversation is open, without a refresh', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-live-create'))
    // Point assertion, not a poll: `expect.poll` retries until a predicate
    // holds, so polling for zero passes at t=0 and proves nothing. The
    // "renders nothing without a schedule" branch is owned by the component suite.
    const trigger = page.getByRole('button', { name: '1 scheduled task', exact: true })
    expect(await trigger.count()).toBe(0)

    created = await storeSchedule(scaffold, agent)

    await trigger.waitFor({ timeout: 15_000 })
    await trigger.click()
    const list = page.getByRole('list', { name: LIST_NAME, exact: true })
    await list.waitFor({ timeout: 10_000 })
    await expect.poll(() => list.textContent()).toContain(PROMPT)
  }, 60_000)

  it('follows a pause, a resume, and a finish while the list stays open', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-live-status'))
    const list = page.getByRole('list', { name: LIST_NAME, exact: true })

    await scaffold.ctx.scheduler.update(created.id, { status: 'paused' })
    await page.getByRole('button', { name: '1 paused task', exact: true }).waitFor({ timeout: 15_000 })

    await scaffold.ctx.scheduler.update(created.id, { status: 'active' })
    await page.getByRole('button', { name: '1 scheduled task', exact: true }).waitFor({ timeout: 15_000 })

    await scaffold.ctx.scheduler.update(created.id, { status: 'done' })
    await page.getByRole('button', { name: '1 finished task', exact: true }).waitFor({ timeout: 15_000 })
    // A finished schedule offers no verbs and names itself finished in the row.
    await expect.poll(() => list.textContent()).toContain('finished')
    await expect.poll(() => list.getByRole('button').count()).toBe(0)
  }, 60_000)

  it('drops the entry once the Host removes the schedule', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-live-remove'))
    const finished = page.getByRole('button', { name: '1 finished task', exact: true })
    // Point assertion: the finished entry of the previous step is on screen.
    expect(await finished.count()).toBe(1)
    await scaffold.ctx.scheduler.remove(created.id)
    await finished.waitFor({ state: 'hidden', timeout: 15_000 })
    await page.getByRole('list', { name: LIST_NAME, exact: true }).waitFor({ state: 'hidden', timeout: 10_000 })
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it('re-reads the dashboard table while it stays open', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-live-tab'))
    await page.getByRole('button', { name: 'Open the dashboard' }).click()
    const dashboard = page.getByRole('region', { name: 'Dashboard' })
    // The mount read settled on the empty state before the Host writes.
    await dashboard.getByText('No scheduled tasks yet.').waitFor({ timeout: 15_000 })

    const added = await storeSchedule(scaffold, agent)
    const row = dashboard.locator('[data-schedule-row]').first()
    await row.waitFor({ timeout: 15_000 })
    await expect.poll(() => row.textContent()).toContain(PROMPT)

    await scaffold.ctx.scheduler.update(added.id, { status: 'paused' })
    await expect.poll(() => row.getByText('Paused', { exact: true }).isVisible(), { timeout: 15_000 }).toBe(true)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)
})
