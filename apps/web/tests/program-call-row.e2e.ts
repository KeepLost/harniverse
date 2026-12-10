// Web e2e scenario: the program call header over a long sub-call list, with
// no model call. A committed seed carries one run_code program with 26 bash
// sub-dispatches; the page must open it as one header row titled by the
// activity with its count, list the first twenty sub-rows behind a "Show more"
// row, double on activation, and list the first rows again after the header
// closes and reopens.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, captureStableAria, compareGoldenWhenSettled, launchWebScaffold, seedSession,
  watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/program-call-row', import.meta.url))
const SEED = join(SNAPSHOT_DIR, 'seed.jsonl')
const UI_EXPECTED = join(SNAPSHOT_DIR, 'ui.expected.md')
const MODE = webSnapshotMode()
const SEED_ID = 'program-call-row-web-e2e'

describe.skipIf(MODE === 'record')('web e2e: program call header over a long sub-call list', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  const header = () => page.locator('[data-program-call="run_code"] [data-disclosure-row]').first()
  const nest = () => page.locator('[data-subcalls]').first()
  const listed = () => nest().locator(':scope > [data-chat-call-id]')
  const omission = () => nest().locator('[data-subcalls-omitted]')

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, await readFile(SEED, 'utf8'), SEED_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })

    const groupRow = page.locator('[role="treeitem"]').first()
    await groupRow.waitFor({ timeout: 15_000 })
    await groupRow.click()
    const sessionRow = page.locator('[role="treeitem"]').nth(1)
    await sessionRow.waitFor({ timeout: 10_000 })
    await sessionRow.click()
    await header().waitFor({ timeout: 15_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('titles the header by the activity with its count, and lists the first twenty sub-calls behind an omission row', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-program-call-header'))
    // Open without any interaction. Every sub-call is a bash command, so the
    // activity is theirs; the count and the description follow the title.
    await expect.poll(() => header().getAttribute('aria-expanded')).toBe('true')
    await expect.poll(() => header().textContent()).toBe('Run command×26Run bash echo and catch missing file read')
    await expect.poll(() => listed().count()).toBe(20)
    await expect.poll(() => omission().getAttribute('data-subcalls-omitted')).toBe('6')
    await expect.poll(() => omission().textContent()).toBe('Show more (6 hidden)')
  }, 60_000)

  it('doubles the listed count on activation until every sub-call is listed', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-program-call-reveal'))
    await omission().click()
    await expect.poll(() => listed().count()).toBe(26)
    await expect.poll(() => omission().count()).toBe(0)
  }, 60_000)

  it('lists the first rows again after the header closes and reopens', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-program-call-reopen'))
    await header().click()
    await expect.poll(() => header().getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => page.locator('[data-subcalls]').count()).toBe(0)
    await header().press('Space')
    await expect.poll(() => header().getAttribute('aria-expanded')).toBe('true')
    await expect.poll(() => listed().count()).toBe(20)
    await expect.poll(() => omission().getAttribute('data-subcalls-omitted')).toBe('6')
  }, 60_000)

  it('matches the conversation aria golden with stable anchors', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-program-call-aria'))
    // Reopening the program row can leave the list short of its bottom, where
    // the conversation offers its jump-to-bottom button: settle at the bottom
    // so the golden records one state.
    const toBottom = page.getByRole('button', { name: 'Back to bottom', exact: true })
    if (await toBottom.count() > 0) {
      await toBottom.click()
      await expect.poll(() => toBottom.count()).toBe(0)
    }
    // The tree row's title and the composer's mode rows and cache figure land
    // on independent reads; a refresh records one frame, so wait for them.
    await page.getByRole('button', { name: /^Using ONE run_code program/ }).first().waitFor({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Access mode, current: Workspace Write' }).waitFor({ timeout: 15_000 })
    await page.getByText('Cache hit', { exact: false }).waitFor({ timeout: 15_000 })
    // The seed was recorded at 16:13 UTC, which is already the next day east
    // of UTC+8: the golden must not depend on the runner timezone.
    const capture = async () => (await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd))
      .replace(/\b\d{1,2}\/\d{1,2}(?= \{\{clock\}\})/g, '{{date}}')
    await compareGoldenWhenSettled(UI_EXPECTED, capture, MODE)
  }, 60_000)

  it('stayed clean: no page errors, no reconnect churn', () => {
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['seed.jsonl', 'ui.expected.md'])
  })
})
