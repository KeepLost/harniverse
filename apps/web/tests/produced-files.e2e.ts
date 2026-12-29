// Web e2e scenario: the single-line produced-files summary a finished turn
// ends with. Cold-seeds ten writes (zero model calls), then verifies the real
// assembled lane keeps a precise +N and a capability-gated folder handoff.
// The folder request is intercepted so one real browser click can exercise
// the full client carrier without launching a native application in CI. A
// chip click opens the workbench's document view through the real Host read.
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest'
import { CallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import {
  launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const MODE = webSnapshotMode()
const OVERLAY = fileURLToPath(new URL('./produced-files.overlay.yml', import.meta.url))
const SEED_ID = 'produced-files-web-e2e'
const DONE = 'PRODUCED_FILES_DONE'

/** Short leading names plus a long third name make the narrow lane deterministically show two. */
const PRODUCED = [
  '关于我.md',
  'index.html',
  'long-generated-experience-specification-for-produced-files-overflow.md',
  'styles.css',
  'app.ts',
  'schema.json',
  'README.md',
  'preview.svg',
  'notes.txt',
  'manifest.yaml',
] as const

/** The one file the turn keeps editing; its calls follow the ten first writes. */
const REEDITED = 'app.ts'

/** Build one settled turn whose successful write calls carry ten locations; `app.ts` is rewritten twice more. */
function producedFixture(): string {
  const session = Session.create(SessionId('produced-files-source'))
  const eventTimeOrigin = new Date().setHours(12, 0, 0, 0)
  session.append('turn/start', { turn: 1 })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Create the site files.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Produced files overflow', messageSeqs: [user.seq], source: { kind: 'fallback' },
  })
  session.append('step/start', { turn: 1, step: 1 })
  const calls = PRODUCED.map((path, index) => ({
    path,
    callId: CallId(`produced-files-${String(index)}`),
    args: JSON.stringify({ file_path: path, content: `content of ${path}\n` }),
  }))
  for (const draft of ['second', 'third']) {
    calls.push({
      path: REEDITED,
      callId: CallId(`produced-files-4-${draft}`),
      args: JSON.stringify({ file_path: REEDITED, content: `${draft} draft of ${REEDITED}\n` }),
    })
  }
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: calls.map(call => ({
        type: 'tool-call' as const,
        id: call.callId,
        name: 'write',
        arguments: call.args,
      })),
      source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }),
  }, { surfaceOp: 'append' })
  for (const call of calls) {
    const source = session.append('tool/call', {
      turn: 1, step: 1, callId: call.callId, name: 'write', arguments: call.args,
    })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: call.callId,
        content: [{ type: 'text', text: `Created ${call.path}` }],
        isError: false,
      }),
    }, { surfaceOp: 'append', sourceEventSeqs: [source.seq] })
  }
  session.append('step/start', { turn: 1, step: 2 })
  session.append('assistant/message', {
    turn: 1,
    step: 2,
    message: createAssistantMessage({
      content: [{ type: 'text', text: `Created the site.\n\n${DONE}` }],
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
    ...session.events.map(event => JSON.stringify({
      ...event, time: eventTimeOrigin + event.seq * 1_000,
    })),
    '',
  ].join('\n')
}

describe('web e2e: a finished turn ends with the files it produced', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ extraOverlayPath: OVERLAY })
    // The seeded writes name files the Session never wrote; they exist on
    // disk and the Session's cwd is a registered Workspace, so the document
    // view can read them back.
    for (const path of PRODUCED) await writeFile(join(scaffold.workspaceCwd, path), `content of ${path}\n`)
    await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    await seedSession(scaffold, producedFixture(), SEED_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    // Keep the responsive sidebar available while selecting the cold seed;
    // the assertion itself narrows the conversation after navigation.
    await page.setViewportSize({ width: 1280, height: 900 })
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it.skipIf(MODE === 'record')('keeps a narrow ten-file summary on one line with +8 and a folder action', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-produced-files'))
    // The registered Workspace groups its own blank Session; the cold seed
    // stays Ungrouped and is that group's only Session.
    const ungrouped = page.getByRole('treeitem', { name: 'Ungrouped', exact: true })
    await ungrouped.waitFor({ timeout: 15_000 })
    if (await ungrouped.getAttribute('aria-expanded') !== 'true') await ungrouped.click()
    const sessionRow = page.locator('[role="treeitem"]').last()
    await sessionRow.waitFor({ timeout: 10_000 })
    await sessionRow.click()

    await expect.poll(() => page.getByText(DONE, { exact: true }).count(), { timeout: 15_000 }).toBe(1)
    await page.setViewportSize({ width: 780, height: 900 })
    const row = page.locator('[data-produced-files-row]')
    await row.waitFor({ timeout: 15_000 })
    // How many chips fit is a font-metric decision; a width that collapses
    // to exactly two chips on one machine can fit three on another's fonts.
    // Converge on the two-chip collapse instead of pinning that width.
    for (let width = 780; width >= 420; width -= 60) {
      await page.setViewportSize({ width, height: 900 })
      const collapsed = await expect.poll(() => row.getByRole('button').count(), { timeout: 3_000 })
        .toBeLessThanOrEqual(2).then(() => true, () => false)
      if (collapsed) break
    }
    const chips = row.getByRole('button')
    await expect.poll(() => chips.count()).toBe(2)
    expect(await chips.nth(0).innerText()).toBe('关于我.md')
    expect(await chips.nth(1).innerText()).toBe('index.html')
    expect(await row.getByText('+ 8 files', { exact: true }).count()).toBe(1)
    const showFolder = page.getByRole('button', { name: 'Show in folder', exact: true })
    expect(await showFolder.count()).toBe(1)
    expect(await page.getByText('Produced', { exact: true }).count()).toBe(1)

    const openPath = vi.spyOn(scaffold.ctx.apiProxy.host, 'openPath')
      .mockImplementation(async (request, _signal) => ({
        rpcId: request.rpcId,
        result: { ok: true, value: { opened: true as const } },
      }))
    try {
      const [response] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api/host.openPath'),
        showFolder.click({ clickCount: 1 }),
      ])
      expect(response.status()).toBe(200)
      expect(openPath).toHaveBeenCalledTimes(1)
      expect(openPath.mock.calls[0]![0].payload).toEqual({ path: `${scaffold.workspaceCwd}/.` })
    } finally {
      openPath.mockRestore()
    }

    const tops = await row.locator(':scope > *').evaluateAll(elements =>
      elements.map(element => element.getBoundingClientRect().top))
    expect(new Set(tops.map(top => Math.round(top))).size).toBe(1)
    const geometry = await row.evaluate(element => ({
      clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
    }))
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth)

    // A produced-file chip opens the workbench's document view — the preview
    // a tree click opens, readable from a remote browser — through the real
    // Host read; the native opener stays out of it.
    const chipOpen = vi.spyOn(scaffold.ctx.apiProxy.host, 'openPath')
    try {
      await chips.nth(0).click({ clickCount: 1 })
      const preview = page.getByRole('region', { name: 'Workspace file preview' })
      await preview.getByText(`content of ${PRODUCED[0]}`).waitFor({ timeout: 15_000 })
      const workbench = page.getByRole('complementary', { name: 'Workspace workbench' })
      expect(await workbench.getByRole('tab', { name: PRODUCED[0] }).count()).toBe(1)
      expect(chipOpen).not.toHaveBeenCalled()
      await preview.getByRole('button', { name: 'Close this file' }).click()
      await expect.poll(() => page.getByRole('region', { name: 'Workspace file preview' }).count()).toBe(0)
      expect(chipOpen).not.toHaveBeenCalled()
    } finally {
      chipOpen.mockRestore()
    }

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 90_000)

  it.skipIf(MODE === 'record')('groups the turn\'s edits by file in batches and reveals the chosen edit in the chat', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-turn-edits'))
    // A short viewport keeps the twelve tool rows well above the floor the
    // session opens at, so a reveal has to scroll.
    await page.setViewportSize({ width: 1280, height: 520 })
    const summary = page.getByRole('button', { name: 'Edits: 12 · Files: 10' })
    await summary.waitFor({ timeout: 15_000 })
    const files = page.locator('[data-turn-edits-file]')
    expect(await files.count()).toBe(0)

    await summary.click()
    expect(await summary.getAttribute('aria-expanded')).toBe('true')
    await expect.poll(() => files.count()).toBe(6)
    await page.getByRole('button', { name: 'More files (4)' }).click()
    await expect.poll(() => files.count()).toBe(10)
    expect(await files.evaluateAll(rows => rows.map(row => row.getAttribute('data-turn-edits-file'))))
      .toEqual([...PRODUCED])
    const app = page.locator(`[data-turn-edits-file="${REEDITED}"]`)
    await expect.poll(() => app.getByRole('button', { name: /^Locate edit \d of app\.ts$/ }).count()).toBe(3)
    // The per-file limit hides nothing here; a file with more edits than one
    // batch would offer the remainder the same way the file list does.
    expect(await app.getByText('× 3', { exact: true }).count()).toBe(1)

    const port = page.locator('[data-conversation-scroll]')
    const row = page.locator('[data-chat-call-id="produced-files-4-second"]')
    await row.waitFor({ timeout: 15_000 })
    const floor = await port.evaluate(element => element.scrollTop)
    await app.getByRole('button', { name: 'Locate edit 2 of app.ts' }).click()
    await expect.poll(() => port.evaluate(element => element.scrollTop), { timeout: 5_000 }).toBeLessThan(floor)
    const [portBox, rowBox] = await Promise.all([port.boundingBox(), row.boundingBox()])
    expect(rowBox).not.toBeNull()
    expect(portBox).not.toBeNull()
    expect(rowBox!.y).toBeGreaterThanOrEqual(portBox!.y)
    expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(portBox!.y + portBox!.height)
    // The revealed row's seat carries the one-shot flash, and the reader — no
    // longer at the floor — gets the way back.
    const seat = row.locator('xpath=ancestor::*[@data-chat-flow-key][1]')
    await expect.poll(() => seat.locator(':scope > [aria-hidden="true"]').count()).toBe(1)
    expect(await page.getByRole('button', { name: 'Back to bottom' }).count()).toBe(1)
    // The row's own disclosure is the reader's to open: the reveal left it closed.
    expect(await row.locator('[data-disclosure-row]').first().getAttribute('aria-expanded')).not.toBe('true')

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 90_000)
})
