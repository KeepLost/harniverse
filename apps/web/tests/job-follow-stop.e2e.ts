// Web e2e scenario: the expanded background-task output viewer and the
// two-step human stop over the real host. One replayed turn materializes the
// session header, then a genuine `run_in_background` bash call emits a rising
// line stream; the assertion chain is the whole delivery path: registry ring
// (pumped by the process's non-consuming tap) → api-proxy `jobs.follow` RPC
// → the browser poll → the terminal card in the row, and the armed stop
// button → `jobs.kill` RPC → the `stopping`/`killed` row view.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import {
  assertFixtureInventory, captureStableAria, compareGoldenWhenSettled,
  fixtureUserPrompts, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('./snapshots/fresh-round-trip/session.jsonl', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/job-follow-stop', import.meta.url))
const EXPANDED_EXPECTED = join(SNAPSHOT_DIR, 'expanded.expected.md')
const STOPPED_EXPECTED = join(SNAPSHOT_DIR, 'stopped.expected.md')
const MODE = webSnapshotMode()
// A rising one-line-per-second stream: long enough that the running
// assertions never race the loop finishing on its own, and the expanded pane
// observably grows between polls.
const COMMAND = 'for i in $(seq 1 120); do echo "job-follow-stop tick $i"; sleep 1; done'
// The expanded card's text grows every second and how much of it a run
// captured depends on when the stop landed, so both goldens drop every tick
// line and keep the surrounding chrome, whose stability the capture's
// two-equal-frames rule enforces.
const STRIP_OUTPUT_LOG = [/job-follow-stop tick \d+/]

describe.skipIf(MODE === 'record')('web e2e: job follow and stop', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let agent: Agent

  async function startBackgroundJob(): Promise<void> {
    const started = await scaffold.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('job-follow-stop-e2e'),
      name: 'bash',
      arguments: { command: COMMAND, description: 'Stream rising output lines', run_in_background: true },
      agent,
    })
    const reported = started.content.map(block => block.type === 'text' ? block.text : '').join('')
    if (!/started background job bash-\d+/.test(reported)) {
      throw new Error(`background bash reported no job id: ${reported}`)
    }
  }

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const prompts = fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))
    if (prompts.length !== 1) throw new Error('job follow/stop fixture must carry one prompt')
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

  it('streams the output ring into the expanded row viewer', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-job-follow-expanded'))
    const entry = page.getByRole('button', { name: 'Background jobs' })
    await entry.waitFor({ timeout: 15_000 })
    expect(await page.locator('[data-ring]').count()).toBe(0)

    await startBackgroundJob()
    await page.locator('[data-ring]').waitFor({ timeout: 15_000 })
    await entry.click()
    const popover = page.getByRole('dialog', { name: 'Background jobs' })
    const row = popover.getByRole('list', { name: 'Background job list' }).getByRole('listitem').first()
    await row.waitFor({ timeout: 10_000 })

    // The whole row header is the expand toggle; its accessible name is the
    // command, so the control is addressed by its title.
    await row.locator('button[title="Show output"]').click()
    const terminal = row.locator('[data-terminal]')
    // The card polls from offset 0, so the first line lands once the first
    // follow round-trips; a later tick proves the poll keeps appending.
    await expect.poll(() => terminal.textContent()).toContain('job-follow-stop tick 1')
    await expect.poll(() => terminal.textContent(), { timeout: 15_000 }).toContain('job-follow-stop tick 3')

    await compareGoldenWhenSettled(
      EXPANDED_EXPECTED,
      () => captureStableAria(page, '[class*="popover"]', scaffold.workspaceCwd, STRIP_OUTPUT_LOG),
      MODE,
    )
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it('stops through the armed confirm step and settles the row to the stopped view', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-job-follow-stopped'))
    const popover = page.getByRole('dialog', { name: 'Background jobs' })
    const row = popover.getByRole('list', { name: 'Background job list' }).getByRole('listitem').first()
    const stop = row.getByRole('button', { name: 'Stop', exact: true })
    await stop.click()
    const confirm = row.getByRole('button', { name: 'Confirm stop' })
    await confirm.waitFor({ timeout: 5_000 })

    await confirm.click()
    // The human stop flips the registry record; the mux push carries the
    // stopping transition and then the producer's terminal outcome, and the
    // ring leaving the entry icon proves the settlement reached the browser
    // unprompted.
    await expect.poll(() => row.textContent()).toMatch(/Stopping|Stopped|signal: SIGTERM/)
    await expect.poll(() => row.textContent()).toContain('Stopped')
    await expect.poll(() => page.locator('[data-ring]').count()).toBe(0)

    await compareGoldenWhenSettled(
      STOPPED_EXPECTED,
      () => captureStableAria(page, '[class*="popover"]', scaffold.workspaceCwd, STRIP_OUTPUT_LOG),
      MODE,
    )
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['expanded.expected.md', 'stopped.expected.md'])
  })
})
