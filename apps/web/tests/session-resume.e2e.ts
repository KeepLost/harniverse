// Web e2e scenario: per-session resume after a Host restart over the shipped
// Web bundles and the real host wire. Zero model calls until the final step:
// the /resume popupSelect (bare invocation) and the argued /resume line write
// the durable resume/mode event through the commands Remote; then a restart of
// the session-resume plugin row over a stored running marker replays the Host
// boot scan, which records the restart question for the interrupted session,
// the dock card asks, and Continue sends the logged continuation request that
// drives one replayed turn.
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/session-resume', import.meta.url))
const FIXTURE = join(SNAPSHOT_DIR, 'session.jsonl')
const CARD_EXPECTED = join(SNAPSHOT_DIR, 'card.expected.md')
const MODE = webSnapshotMode()
const RESUME_ROW = '@deepseek-ai/dsh-session-resume'

describe('web e2e: per-session resume after a Host restart', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let session: Session

  /** The one ordinary session the browser opened in the scaffold's workspace. */
  function openedSession(): Session {
    const sessions = scaffold.ctx.sessions.list().filter(candidate => candidate.header.cwd?.startsWith(scaffold.workspaceCwd))
    const [first] = sessions
    if (sessions.length !== 1 || first === undefined) throw new Error(`expected one workspace session, found ${sessions.length}`)
    return first
  }

  /** Restart the session-resume plugin row as a Host restart does, so its startup scan runs again. */
  async function restartResumeRow(): Promise<void> {
    const entry = [...scaffold.ctx.loader.entries()].find(candidate => candidate.options.name === RESUME_ROW)
    if (entry === undefined) throw new Error('the shipped Web composition does not mount the session-resume row')
    const group = entry.parent
    const options = { ...entry.options }
    group.remove(options.id)
    await group.create(options)
    await scaffold.ctx.loader.await()
  }

  beforeAll(async () => {
    // The continuation turn's single model call replays the committed fixture in keyless modes.
    scaffold = await launchWebScaffold({ ...(MODE === 'record' ? {} : { replayFixture: FIXTURE }) })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    session = openedSession()
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('offers the three modes on a bare /resume and records the picked mode', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-resume-picker'))
    const input = page.locator('textarea').first()
    await input.fill('/resume')
    await input.press('Enter')
    const picker = page.getByRole('listbox', { name: /resume/i })
    await picker.waitFor({ timeout: 10_000 })
    await expect.poll(() => picker.getByRole('option').count(), { timeout: 10_000 }).toBe(3)
    const ask = picker.getByRole('option', { name: /Ask before resuming/ })
    await ask.click()
    await expect.poll(() => session.latestEvent(['resume/mode'])?.type, { timeout: 10_000 }).toBe('resume/mode')
    expect(session.latestEvent(['resume/mode'])?.data).toEqual({ mode: 'ask' })
    expect(scaffold.ctx.sessionProjections.snapshot(session).values.resume).toEqual({ mode: 'ask', pending: false })
  }, 60_000)

  it('switches the mode through the argued line and rejects an unknown mode locally', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-resume-argued'))
    const input = page.locator('textarea').first()
    // A blank session renders no command row yet, so the local replies are read off the log.
    await input.fill('/resume on')
    await input.press('Enter')
    await expect.poll(() => session.latestEvent(['command/done'])?.data, { timeout: 10_000 }).toMatchObject({ kind: 'success', text: 'resume on' })
    expect(session.latestEvent(['resume/mode'])?.data).toEqual({ mode: 'on' })
    await input.fill('/resume sometimes')
    await input.press('Enter')
    const latestReply = (): unknown => {
      const done = session.latestEvent(['command/done'])
      return done?.type === 'command/done' ? done.data : undefined
    }
    await expect.poll(latestReply, { timeout: 10_000 }).toMatchObject({ kind: 'error', text: /unknown resume mode "sometimes"/ })
    expect(session.latestEvent(['resume/mode'])?.data).toEqual({ mode: 'on' })
    // Back to ask for the restart question below.
    await input.fill('/resume ask')
    await input.press('Enter')
    await expect.poll(() => session.latestEvent(['resume/mode'])?.data, { timeout: 10_000 }).toEqual({ mode: 'ask' })
  }, 60_000)

  it('asks in the conversation after a restart and continues on request', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-resume-card'))
    // The previous Host process left this session mid-Turn with a stored running marker.
    session.append('turn/start', { turn: 1 })
    const domain = scaffold.ctx.storageDomain.get('session_resume')
    if (domain === undefined) throw new Error('the Host has no open session resume domain')
    await domain.table('running').put(session.id, { marked: true })
    const previous = domain
    await restartResumeRow()
    await expect.poll(() => session.latestEvent(['resume/asked'])?.type, { timeout: 15_000 }).toBe('resume/asked')
    const card = page.getByRole('status').filter({ hasText: 'The Harness was restarted while this session was working. Continue?' })
    await card.waitFor({ timeout: 15_000 })
    const snapshot = await captureStableAria(page, '[role="status"]:has-text("Harness was restarted")', scaffold.workspaceCwd)
    await compareOrRefreshGolden(CARD_EXPECTED, snapshot, MODE)
    // The question is durable in the log; the restarted plugin dropped the marker.
    const restarted = scaffold.ctx.storageDomain.get('session_resume')
    expect(restarted).toBeDefined()
    expect(restarted !== previous).toBe(true)
    expect(restarted?.table('running').get(session.id)).toBeUndefined()

    const settled = scaffold.whenTurnSettled()
    await card.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByText('LIGHTHOUSE', { exact: true }).waitFor({ timeout: 30_000 })
    await settled
    expect(session.latestEvent(['resume/decided'])?.data).toEqual({ decision: 'continue' })
    const continuation = session.events.find(event => event.type === 'user/message' && event.data.source.kind === 'session-resume')
    const delivered = continuation?.type === 'user/message' ? continuation.data.content : undefined
    const text = delivered?.[0]?.type === 'text' ? delivered[0].text : ''
    expect(delivered).toHaveLength(1)
    expect(text).toMatch(/^The Harness was restarted while you were working in this session\./u)
    expect(scaffold.ctx.sessionProjections.snapshot(session).values.resume).toEqual({ mode: 'ask', pending: false })
    await expect.poll(() => card.count(), { timeout: 10_000 }).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
  }, 90_000)

  it('keeps its snapshot inventory closed', async () => {
    expect(tripwire.warnings).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, ['session.jsonl', 'card.expected.md'])
  })
})
