// Web e2e scenario: application shortcuts and the read-only cheat sheet. Keys
// dispatched through the real window listener drive the shipped composition:
// the cheat sheet opens, filters by action name and by key, and closes on its
// own key; the sidebar collapses and re-expands with its search box focused;
// the terminal section opens on the workbench and closes again; the pending
// question card collapses and expands; and New Session leaves a non-blank
// Session for a fresh blank one. The question turn replays the recorded
// ask_user_question fixture of the question-composer scenario.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Locator, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, fixtureUserPrompts, launchWebScaffold,
  watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/shortcuts', import.meta.url))
// The recorded ask_user_question turn lives with its owning scenario; this
// scenario only replays it, so its own directory holds the one golden below.
const FIXTURE = fileURLToPath(new URL('./snapshots/question-composer/session.jsonl', import.meta.url))
const SHEET_EXPECTED = join(SNAPSHOT_DIR, 'cheat-sheet.expected.md')
const MODE = webSnapshotMode()

// Verbatim the question-composer scenario's prompt: the fixture's user prompt must match it.
const PROMPT = 'Use the ask_user_question tool to ask me exactly one multi-select question with id "color", question "Which color do you prefer?", header "Pick one", and two options: label "Blue" with description "A cool recessive hue that reads as calm and trustworthy in long reading sessions and dense dashboards.", and label "Green" with description "A restful mid-spectrum hue with the highest perceived brightness, easiest on the eye over long sessions." Set multi_select to true. After I answer, reply with the single word DONE and stop.'

/** The cheat sheet's rows, each an action name followed by its keycaps. */
const rows = (page: Page) => page.locator('[role="dialog"] [role="listitem"]')

/** Whether an element currently holds the document focus. */
const focused = (locator: Locator) => locator.evaluate(element => element === document.activeElement)

/** Close the cheat sheet when an earlier scenario left it open; its modal would otherwise gate the keys under test. */
async function dismissSheet(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  if (await dialog.count() > 0) {
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count(), { timeout: 5_000 }).toBe(0)
  }
}

describe('web e2e: application shortcuts', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, paceMs: 15 })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('opens, searches, and closes the cheat sheet with its own key', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-shortcuts-sheet'))
    expect(fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))).toEqual([PROMPT])
    const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
    await expect.poll(() => dialog.count()).toBe(0)
    await page.keyboard.press('Control+/')
    await dialog.waitFor({ timeout: 10_000 })
    const search = dialog.getByRole('searchbox', { name: 'Search by action or key' })
    await expect.poll(() => focused(search), { timeout: 5_000 }).toBe(true)
    await expect.poll(() => rows(page).count(), { timeout: 5_000 }).toBeGreaterThan(20)
    // The roster: registered commands and existing keys list with their Linux keycaps.
    const listed = (await rows(page).allTextContents()).join('\n')
    expect(listed).toContain('New SessionAlt+Shift+N')
    expect(listed).toContain('Toggle terminalCtrl+`')
    expect(listed).toContain('Open shortcut cheat sheetCtrl+/')
    expect(listed).toContain('Stop generatingEscEsc')
    expect(listed).toContain('SaveCtrl+S')
    await compareOrRefreshGolden(SHEET_EXPECTED, await captureStableAria(page, '[data-shortcut-sheet-top]', scaffold.workspaceCwd), MODE)
    // Search by English action name.
    await search.fill('terminal')
    await expect.poll(() => rows(page).count()).toBe(2)
    expect((await rows(page).allTextContents()).join('\n')).toContain('Toggle terminalCtrl+`')
    // Search by key, with and without separators.
    await search.fill('alt+shift+k')
    await expect.poll(() => rows(page).count()).toBe(1)
    expect((await rows(page).allTextContents())[0]).toContain('Search sessions')
    await search.fill('ctrlshift`')
    await expect.poll(() => rows(page).count()).toBe(1)
    expect((await rows(page).allTextContents())[0]).toContain('New terminal tab')
    await search.fill('F13')
    await expect.poll(() => dialog.getByRole('status').textContent()).toBe('No matching action')
    // The same key closes the sheet from inside its own search field.
    await page.keyboard.press('Control+/')
    await expect.poll(() => dialog.count()).toBe(0)
  }, 120_000)

  it('collapses and re-expands the sidebar with its search box focused, and toggles the terminal section', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-shortcuts-sidebar'))
    await dismissSheet(page)
    const searchButton = page.getByRole('button', { name: 'Search sessions' })
    // Wide: the search toggle carries its expansion state; the collapsed rail's does not.
    await expect.poll(() => searchButton.getAttribute('aria-expanded')).not.toBeNull()
    await page.keyboard.press('Alt+Shift+KeyB')
    await expect.poll(() => searchButton.getAttribute('aria-expanded')).toBeNull()
    // Search focus re-expands the sidebar and lands in the search box.
    await page.keyboard.press('Alt+Shift+KeyK')
    const input = page.getByPlaceholder('Search sessions', { exact: false })
    await expect.poll(() => focused(input), { timeout: 10_000 }).toBe(true)
    await expect.poll(() => searchButton.getAttribute('aria-expanded')).not.toBeNull()
    // Ctrl+` opens the workbench on the terminal section; once the mounted
    // panel has reported itself, the second press closes the column.
    const terminalTab = page.getByRole('tab', { name: 'Terminal', exact: true })
    await expect.poll(() => terminalTab.count()).toBe(0)
    await page.keyboard.press('Control+Backquote')
    await terminalTab.waitFor({ timeout: 15_000 })
    await expect.poll(() => terminalTab.getAttribute('aria-selected'), { timeout: 10_000 }).toBe('true')
    await page.keyboard.press('Control+Backquote')
    await expect.poll(() => terminalTab.count()).toBe(0)
  }, 120_000)

  it('collapses and expands the pending question card, then leaves for a New Session', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-shortcuts-pending'))
    await dismissSheet(page)
    const input = page.locator('textarea').first()
    await input.waitFor({ timeout: 10_000 })
    await input.fill(PROMPT)
    await input.press('Enter')
    const card = page.locator('[data-question-key]')
    await card.waitFor({ timeout: 30_000 })
    // Collapsed, the card hides its collapse button and offers the notice's expand button instead.
    const toggle = page.locator('[data-pending-toggle]:visible')
    const notice = page.locator('[data-pending-notice]')
    await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('true')
    expect(await notice.count()).toBe(0)
    await page.keyboard.press('Alt+Shift+KeyE')
    await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('false')
    expect(await notice.count()).toBe(1)
    await page.keyboard.press('Alt+Shift+KeyE')
    await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('true')
    expect(await notice.count()).toBe(0)
    // Answering consumes the fixture's second recorded call; the current
    // Session is then no longer blank, so New Session lands on a fresh one.
    const composer = page.locator('[data-question-key]')
    await composer.getByRole('checkbox', { name: 'Blue' }).click()
    await composer.getByRole('textbox').press('Enter')
    await expect.poll(() => page.getByText('DONE', { exact: true }).count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    await expect.poll(() => card.count()).toBe(0)
    await page.keyboard.press('Alt+Shift+KeyN')
    const selected = page.getByRole('treeitem', { name: 'New Session', exact: true })
    await expect.poll(() => selected.getAttribute('aria-selected'), { timeout: 15_000 }).toBe('true')
    await assertFixtureInventory(SNAPSHOT_DIR, ['cheat-sheet.expected.md'])
    expect(tripwire.pageErrors).toEqual([])
  }, 180_000)
})
