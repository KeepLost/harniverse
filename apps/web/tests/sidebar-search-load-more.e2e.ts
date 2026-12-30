// Web e2e scenario: sidebar search batches — Load more over 101 seeded
// persisted sessions matched through the SQLite content index. The first batch
// arrives alone, each click appends one batch, nothing loads before a click,
// and the list stops offering more at five batches with the capped note.
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, launchWebScaffold, seedSession,
  watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/sidebar-search-load-more', import.meta.url))
const OFFERED_EXPECTED = join(SNAPSHOT_DIR, 'load-more.expected.md')
const CAPPED_EXPECTED = join(SNAPSHOT_DIR, 'capped.expected.md')
const MODE = webSnapshotMode()
const SESSION_PREFIX = 'sidebar-search-load-more-web-e2e'
/** One query term no seeded title contains, so every row comes from the content index. */
const NEEDLE = 'LOADMORENEEDLE'
/** One batch is 20 sessions; five batches fill the list. */
const BATCH = 20
const CAP = 100
const SEEDED = CAP + 1

/** One closed turn whose user message carries the needle; the fixed-width index keeps every document the same length. */
function seedLog(index: number): string {
  const time = 1784974100000
  const at = (seq: number, event: Record<string, unknown>): string => JSON.stringify({ ...event, seq, time: time + seq })
  const marker = String(index).padStart(3, '0')
  const title = `Load more ${marker}`
  const events = [
    { type: 'turn/start', data: { turn: 1, trigger: { kind: 'message', source: { kind: 'user', rpcId: 'seed' } } } },
    {
      type: 'user/message',
      data: { content: [{ type: 'text', text: `${title}: the ${NEEDLE} record for sidebar paging.` }], source: { kind: 'user', rpcId: 'seed' } },
      surfaceOp: 'append',
    },
    { type: 'session/title', data: { title, messageSeqs: [1], source: { kind: 'fallback' } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  return [
    JSON.stringify({ type: 'session', version: 0, id: '{{sessionId}}', createdAt: time, cwd: '{{cwd}}/workspace' }),
    ...events.map((event, seq) => at(seq, event)),
  ].join('\n')
}

describe('web e2e: sidebar search Load more', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  /** Every `session.search` request the page sent, in order. */
  const searchRequests: string[] = []

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    for (let index = 0; index < SEEDED; index++) await seedSession(scaffold, seedLog(index), `${SESSION_PREFIX}-${index}`)
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/session.search') searchRequests.push(request.url())
    })
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 600_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('appends one batch per Load more click and stops at the cap', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-sidebar-search-load-more'))
    const searchButton = page.getByRole('button', { name: 'Search sessions' })
    if (await searchButton.getAttribute('aria-expanded') !== 'true') await searchButton.click()
    const search = page.getByPlaceholder('Search sessions', { exact: false })
    const rows = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
    // The seeded sessions were never opened; only the persisted logs satisfy
    // the query, and the first search lazily reconciles the SQLite index.
    await search.fill(NEEDLE)
    await expect.poll(() => rows.count(), { timeout: 60_000 }).toBe(BATCH)
    const loadMore = page.getByRole('button', { name: 'Load more' })
    await loadMore.waitFor({ state: 'visible', timeout: 30_000 })
    expect(searchRequests).toHaveLength(1)
    const footer = '[class*="listArea"] [class*="searchStatus"]'
    await compareOrRefreshGolden(OFFERED_EXPECTED, await captureStableAria(page, footer, scaffold.workspaceCwd), MODE)

    for (const expected of [2 * BATCH, 3 * BATCH, 4 * BATCH, CAP]) {
      await loadMore.click()
      await expect.poll(() => rows.count(), { timeout: 60_000 }).toBe(expected)
    }
    expect(searchRequests).toHaveLength(CAP / BATCH)

    await loadMore.waitFor({ state: 'detached', timeout: 30_000 })
    await compareOrRefreshGolden(CAPPED_EXPECTED, await captureStableAria(page, footer, scaffold.workspaceCwd), MODE)
    const titles = await rows.allTextContents()
    expect(new Set(titles).size).toBe(CAP)
    await expect.poll(() => search.inputValue()).toBe(NEEDLE)
    await assertFixtureInventory(SNAPSHOT_DIR, ['load-more.expected.md', 'capped.expected.md'])
    expect(tripwire.pageErrors).toEqual([])
  }, 300_000)
})
