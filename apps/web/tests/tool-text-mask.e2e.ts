// Web e2e scenario: the conversation page conceals a credential in a Tool
// call's command line and output through the shipped display rule, while the
// trajectory view and the stored log keep the call exactly as it ran.
// Cold-seeds one finished bash call (zero model calls) whose command line
// clones over an address that carries a password; the password is assembled at
// runtime so no secret scanner matches the source.
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { CallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import {
  launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const MODE = webSnapshotMode()
const SEED_ID = 'tool-text-mask-web-e2e'
/** The address password the shipped rule conceals, one mask mark per character. */
const PASSWORD = ['d3pl0y', '-Pa', 'ss'].join('')
const CONCEALED = '*'.repeat(PASSWORD.length)
const ADDRESS = `https://deploy:${PASSWORD}@example.test/repo.git`
const DESCRIPTION = `Clone the ${ADDRESS} repository`
const COMMAND = `git clone ${ADDRESS}`

/** Build one settled turn whose single bash call echoes the token. */
function maskedFixture(): string {
  const session = Session.create(SessionId('tool-text-mask-source'))
  const eventTimeOrigin = new Date().setHours(12, 0, 0, 0)
  session.append('turn/start', { turn: 1 })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Clone the deployment repository.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Clone the deployment repository', messageSeqs: [user.seq], source: { kind: 'fallback' },
  })
  session.append('step/start', { turn: 1, step: 1 })
  const callId = CallId('clone-repository')
  const args = JSON.stringify({ command: COMMAND, description: DESCRIPTION })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: args }],
      source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }),
  }, { surfaceOp: 'append' })
  const source = session.append('tool/call', { turn: 1, step: 1, callId, name: 'bash', arguments: args })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text: `Cloning ${ADDRESS}\n[exit code: 0]` }],
      isError: false,
    }),
  }, { surfaceOp: 'append', sourceEventSeqs: [source.seq] })
  session.append('step/start', { turn: 1, step: 2 })
  session.append('assistant/message', {
    turn: 1,
    step: 2,
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'The repository was cloned.' }],
      source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 2 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  return [
    JSON.stringify({
      type: 'session', version: SESSION_FORMAT_VERSION, id: '{{sessionId}}',
      createdAt: 0, cwd: '{{cwd}}',
    }),
    ...session.events.map(event => JSON.stringify({ ...event, time: eventTimeOrigin + event.seq * 1_000 })),
    '',
  ].join('\n')
}

describe.skipIf(MODE === 'record')('web e2e: a Tool call conceals its credential on the conversation page only', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, maskedFixture(), SEED_ID)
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
    await page.locator('[data-sample="bash"]').first().waitFor({ timeout: 15_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('draws the command line and the output concealed, and the trajectory as written', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-tool-text-mask'))
    // The collapsed row carries the description; the command line sits in the expanded card.
    const row = page.locator('[data-sample="bash"]').first()
    await expect.poll(() => row.textContent()).toContain(`Clone the https://deploy:${CONCEALED}@example.test/repo.git repository`)
    await row.click()
    const call = row.locator('xpath=..')
    const terminal = call.locator('[data-terminal]')
    await terminal.waitFor({ timeout: 15_000 })
    await expect.poll(() => terminal.textContent()).toContain(`git clone https://deploy:${CONCEALED}@example.test/repo.git`)
    await expect.poll(async () => (await call.textContent())?.includes(PASSWORD) ?? false).toBe(false)

    // The trajectory view reads the request as it was logged.
    await page.getByRole('tab', { name: 'Trajectory', exact: true }).click()
    const pane = page.locator('[data-trajectory-scroll]')
    await pane.waitFor({ timeout: 30_000 })
    const toolRow = pane.getByRole('row').filter({ hasText: 'bash' }).first()
    await toolRow.waitFor({ timeout: 30_000 })
    if (!((await pane.textContent()) ?? '').includes(PASSWORD)) await toolRow.click()
    await expect.poll(async () => (await pane.textContent())?.includes(PASSWORD) ?? false, { timeout: 15_000 }).toBe(true)

    expect(tripwire.pageErrors).toEqual([])
  }, 90_000)
})
