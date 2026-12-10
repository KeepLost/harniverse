// Web e2e scenario: a recommended option answers through the resident
// question composer. ask_user_question tells the model to mark the option it
// recommends by appending "(Recommended)" to that label. The card shows the
// marker as a badge and submits the label without it, so this round trip only
// completes when the host admits that form; the question-composer recording
// carries no marked option and cannot see the gap. The fixture derives from
// that recording: the same two-step turn, with the marker on the first option.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  assertFixtureInventory, captureStableAria, waitForAgentPresetLabel, compareGoldenWhenSettled, fixtureUserPrompts,
  launchWebScaffold, recordFixture, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/question-recommended-option', import.meta.url))
const FIXTURE = join(SNAPSHOT_DIR, 'session.jsonl')
// Golden of the open card: the marker as a badge beside the label it belongs to.
const QUESTION_EXPECTED = join(SNAPSHOT_DIR, 'question.expected.md')
// Final golden: the answered transcript, the state the open card cannot see.
const ANSWERED_EXPECTED = join(SNAPSHOT_DIR, 'answered.expected.md')
const MODE = webSnapshotMode()

const PROMPT = 'Use the ask_user_question tool to ask me exactly one multi-select question with id "color", question "Which color do you prefer?", header "Pick one", and two options: label "Blue (Recommended)" with description "A cool recessive hue that reads as calm and trustworthy in long reading sessions and dense dashboards.", and label "Green" with description "A restful mid-spectrum hue with the highest perceived brightness, easiest on the eye over long sessions." Set multi_select to true. After I answer, reply with the single word DONE and stop.'

describe('web e2e: a recommended option answers through the resident question composer', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const sessionEvents: SessionEvent[] = []

  beforeAll(async () => {
    scaffold = await launchWebScaffold(MODE === 'record' ? {} : { replayFixture: FIXTURE, paceMs: 15 })
    scaffold.ctx.on('session/event', (_session, event: SessionEvent) => { sessionEvents.push(event) })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    // Fresh world: connect a Workspace so the composer scenarios start live.
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('submits the option without its marker and completes the turn with that answer logged', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-question-recommended'))
    if (MODE !== 'record') {
      expect(fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))).toEqual([PROMPT])
    }
    const input = page.locator('textarea').first()
    await input.waitFor({ timeout: 10_000 })
    const settled = scaffold.whenTurnSettled(MODE === 'record' ? 180_000 : 30_000)
    await input.fill(PROMPT)
    await input.press('Enter')

    // The composer takes over the input area while the tool blocks, and stays
    // until answered: a stable waiting state, so a plain waitFor is race-free.
    const composer = page.locator('[data-question-key]')
    await composer.waitFor({ timeout: MODE === 'record' ? 120_000 : 30_000 })
    await expect.poll(() => composer.getByText('Which color do you prefer?').count(), { timeout: 10_000 }).toBeGreaterThan(0)

    // The marker is a badge: the option keeps its accessible name without it.
    const blue = composer.getByRole('checkbox', { name: 'Blue', exact: true })
    await expect.poll(() => blue.count(), { timeout: 10_000 }).toBe(1)
    await expect.poll(() => composer.getByText('Recommended', { exact: true }).count(), { timeout: 10_000 }).toBe(1)
    if (MODE !== 'record') {
      await compareGoldenWhenSettled(
        QUESTION_EXPECTED,
        () => captureStableAria(page, '[data-question-key]', scaffold.workspaceCwd),
        MODE,
      )
    }

    await blue.click()
    await composer.getByRole('button', { name: 'Submit', exact: true }).click()

    const sessionId = await settled
    if (MODE === 'record') {
      await recordFixture(scaffold, sessionId, FIXTURE)
      return
    }
    // World state: the host admitted the answer and the tool result names the
    // option without its marker; DONE lands and the regular input returns.
    const results = sessionEvents.filter(e => e.type === 'tool/result')
    const answerText = results.flatMap(event => event.data.message.content.flatMap(block =>
      block.type === 'tool-result'
        ? block.content.filter(item => item.type === 'text').map(item => item.text)
        : [],
    )).at(-1)
    expect(JSON.parse(answerText ?? '')).toEqual({
      answers: [{ id: 'color', selected: ['Blue'] }],
    })
    await expect.poll(() => page.getByText('DONE', { exact: true }).count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    expect(await page.locator('[data-question-key]').count()).toBe(0)
    expect(await page.getByText('question response rejected', { exact: false }).count()).toBe(0)
    await waitForAgentPresetLabel(page)
    await compareGoldenWhenSettled(
      ANSWERED_EXPECTED,
      () => captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd),
      MODE,
    )
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 200_000)

  it.skipIf(MODE === 'record')('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, [
      'session.jsonl',
      'question.expected.md',
      'answered.expected.md',
    ])
  })
})
