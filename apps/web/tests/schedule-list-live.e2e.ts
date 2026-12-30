// Web e2e scenario: both schedule surfaces follow Host-side changes without
// a reload. One replayed turn materializes the real session header; then
// Host-side scheduler writes stand in for the model tools and other pages.
// The assertion chain is the whole delivery path: scheduler write →
// `scheduler/change` → api-proxy `host/remote-event` frame → the client's
// shared tick → the surface re-reads through the scheduler Remote. The
// session-scoped surface is the 定时任务 group of the background-task popover:
// the session header carries no schedule trigger, and the group lists by
// delivery target — a plan another session or the dashboard aims at this one
// shows here, while a `job` plan this session created shows nowhere.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ScheduleRecord } from '@deepseek-ai/dsh-scheduler/types'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  fixtureUserPrompts, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('./snapshots/fresh-round-trip/session.jsonl', import.meta.url))
const MODE = webSnapshotMode()
// Long enough that nothing dispatches during the scenario.
const DELAY_MS = 30 * 60_000
const PROMPT = 'Archive last week build artifacts'
const INCOMING_PROMPT = 'Summarize this session for the coordinator'
const ELSEWHERE_PROMPT = 'Water the plants in another session'
const JOB_PROMPT = 'Nightly dependency audit in a fresh session'
const LIST_NAME = 'Scheduled tasks'
const GROUP_NAME = 'Scheduled tasks'
const ENTRY_NAME = 'Background jobs'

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
  let elsewhere: ScheduleRecord
  let job: ScheduleRecord
  let incoming: ScheduleRecord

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

  it('shows a schedule the Host stores in the background-task group, without a refresh and with no header trigger', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-live-create'))
    // Point assertion, not a poll: `expect.poll` retries until a predicate
    // holds, so polling for zero passes at t=0 and proves nothing. The
    // "renders nothing without a schedule" branch is owned by the component suite.
    const list = page.getByRole('list', { name: LIST_NAME, exact: true })
    expect(await list.count()).toBe(0)

    created = await storeSchedule(scaffold, agent)

    // The header keeps session navigation, the mode label and the utilities only:
    // no schedule trigger grew beside the title.
    expect(await page.locator('[class*="headerActions"] button', { hasText: /scheduled|paused|finished/ }).count()).toBe(0)
    const entry = page.getByRole('button', { name: ENTRY_NAME, exact: true })
    await entry.click()
    const popover = page.getByRole('dialog', { name: ENTRY_NAME, exact: true })
    await popover.waitFor({ timeout: 10_000 })
    // The surface is grouped: the schedule follows the built-in jobs group once
    // the group's first read of the scheduler Remote lands.
    await popover.getByRole('heading', { name: GROUP_NAME, exact: true }).waitFor({ timeout: 15_000 })
    expect(await popover.getByRole('heading').evaluateAll(nodes => Promise.resolve(nodes.map(node => node.textContent))))
      .toEqual(['Jobs', GROUP_NAME])
    await list.waitFor({ timeout: 10_000 })
    await expect.poll(() => list.textContent()).toContain(PROMPT)

    // The group lists by delivery target, not by creator. Point assertions:
    // each plan below is stored after the group is already showing one row.
    const rule = { kind: 'after', delayMs: DELAY_MS } as const
    elsewhere = await scaffold.ctx.scheduler.create({
      prompt: ELSEWHERE_PROMPT, rule, target: { kind: 'session', sessionId: SessionId('schedule-live-elsewhere') },
      contextMode: 'continue', createdBy: { kind: 'model', sessionId: agent.id },
    })
    job = await scaffold.ctx.scheduler.create({
      prompt: JOB_PROMPT, rule, target: { kind: 'job' },
      contextMode: 'fresh', createdBy: { kind: 'model', sessionId: agent.id },
    })
    // A `job` plan has no target session before its first run and lists under no
    // session; a plan this session aims at another session lists in that one.
    await expect.poll(() => list.getByRole('listitem').count()).toBe(1)
    incoming = await scaffold.ctx.scheduler.create({
      prompt: INCOMING_PROMPT, rule, target: { kind: 'session', sessionId: agent.id },
      contextMode: 'continue', createdBy: { kind: 'user', sessionId: SessionId('schedule-live-other-creator') },
    })
    // Another session's plan aimed here shows up unaided, beside this session's own.
    await expect.poll(() => list.getByRole('listitem').count()).toBe(2)
    await expect.poll(() => list.textContent()).toContain(INCOMING_PROMPT)
    expect(await list.textContent()).not.toContain(ELSEWHERE_PROMPT)
    expect(await list.textContent()).not.toContain(JOB_PROMPT)
  }, 60_000)

  it('follows a pause, a resume, and a finish while the group stays shown', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-live-status'))
    const list = page.getByRole('list', { name: LIST_NAME, exact: true })

    await scaffold.ctx.scheduler.update(created.id, { status: 'paused' })
    await list.getByRole('button', { name: 'Resume', exact: true }).waitFor({ timeout: 15_000 })

    await scaffold.ctx.scheduler.update(created.id, { status: 'active' })
    await list.getByRole('button', { name: 'Pause', exact: true }).waitFor({ timeout: 15_000 })

    await scaffold.ctx.scheduler.update(created.id, { status: 'done' })
    // A finished schedule offers no verbs and names itself finished in the row;
    // the incoming plan from the other session keeps its own verbs.
    const row = list.getByRole('listitem').filter({ hasText: PROMPT })
    await expect.poll(() => row.textContent()).toContain('finished')
    await expect.poll(() => row.getByRole('button').count()).toBe(0)
    expect(await list.getByRole('listitem').filter({ hasText: INCOMING_PROMPT }).getByRole('button', { name: 'Pause', exact: true }).count()).toBe(1)
  }, 60_000)

  it('withdraws the group once the Host removes the schedule, leaving the popover on its jobs group', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-live-remove'))
    const list = page.getByRole('list', { name: LIST_NAME, exact: true })
    const popover = page.getByRole('dialog', { name: ENTRY_NAME, exact: true })
    const group = popover.getByRole('heading', { name: GROUP_NAME, exact: true })
    // Point assertion: the finished group of the previous step is on screen.
    expect(await group.count()).toBe(1)
    await scaffold.ctx.scheduler.remove(created.id)
    // The incoming plan keeps the group shown until the Host removes it too.
    await expect.poll(() => list.getByRole('listitem').count()).toBe(1)
    await scaffold.ctx.scheduler.remove(incoming.id)
    await group.waitFor({ state: 'detached', timeout: 15_000 })
    // The plans that list under no session here still fill the global table.
    await scaffold.ctx.scheduler.remove(elsewhere.id)
    await scaffold.ctx.scheduler.remove(job.id)
    await page.getByRole('list', { name: LIST_NAME, exact: true }).waitFor({ state: 'hidden', timeout: 10_000 })
    expect(await popover.getByRole('heading').evaluateAll(nodes => Promise.resolve(nodes.map(node => node.textContent))))
      .toEqual(['Jobs'])
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it('re-reads the dashboard table while it stays open', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-live-tab'))
    // The popover yields to a pointer press outside it, as the dashboard button is.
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
