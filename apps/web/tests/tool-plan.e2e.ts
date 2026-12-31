// Web e2e scenario: the session tool plan editor. A session that records a
// `tools/plan` event shows the plan beside its preset in the session header;
// the button opens the editor, which reads the plan through the real
// `tools.plan` RPC. A cold session holds no live agent, so the host refuses
// the read by name and the editor says why it cannot change anything yet —
// the honest answer rather than a control that would do nothing.
//
// Zero model calls: no replay fixture mounts, so a stray stream fails loud.
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { launchWebScaffold, seedSession, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

/** The shipped roster, beside the composition that names it. */
const SHIPPED_PRESETS = fileURLToPath(new URL('../../cli/config/agent-presets', import.meta.url))
const SEED_ID = 'tool-plan-web-e2e'
const PLAIN_ID = 'tool-plan-web-e2e-plain'
const TITLE = 'Plan session turn'
const PLAIN_TITLE = 'Planless session turn'

/**
 * A settled one-turn session; `leading` is what the session records before
 * its turn, which is where a tool plan lives.
 * @param title - the seeded title and prompt text.
 * @param leading - events recorded before the turn.
 * @returns a tokenized session log ending on a closed turn.
 */
function seedLog(title: string, leading: Record<string, unknown>[] = [], time = 1784974100000): string {
  const at = (index: number, event: Record<string, unknown>): string =>
    JSON.stringify({ ...event, seq: index, time: time + index })
  const events = [
    ...leading,
    { type: 'turn/start', data: { turn: 1, trigger: { kind: 'message', source: { kind: 'user', rpcId: 'seed' } } } },
    {
      type: 'user/message',
      data: { content: [{ type: 'text', text: `${title}.` }], source: { kind: 'user', rpcId: 'seed' } },
      surfaceOp: 'append',
    },
    { type: 'session/title', data: { title, messageSeqs: [1], source: { kind: 'fallback' } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  return [
    JSON.stringify({ type: 'session', version: 0, id: '{{sessionId}}', createdAt: time, cwd: '{{cwd}}/workspace' }),
    ...events.map((event, index) => at(index, event)),
  ].join('\n')
}

/** What a `future` session records when it copies the development plan. */
const PLAN_EVENT = {
  type: 'tools/plan',
  data: {
    revision: 1, template: 'development', changeId: 'import:development',
    members: [
      { name: 'read', mode: 'resident', native: false },
      { name: 'bash', mode: 'resident', native: false },
      { name: 'web_search', mode: 'demand', native: false },
    ],
  },
}

describe('web e2e: the session tool plan editor', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({
      agentPresets: { roots: [{ path: SHIPPED_PRESETS, trust: 'system' }], default: 'standard' },
    })
    // The plan session is the older seed, so the newest-first list shows it last.
    await seedSession(scaffold, seedLog(TITLE, [PLAN_EVENT], 1784974090000), SEED_ID, 'future')
    await seedSession(scaffold, seedLog(PLAIN_TITLE), PLAIN_ID, 'standard')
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

  /**
   * Open a seeded session by its position under Ungrouped: a seed records no
   * Workspace membership, and the list is newest first, so `index` 0 is the
   * planless seed and 1 the planned one.
   */
  async function openSeed(index: number, title: string): Promise<void> {
    const ungrouped = page.getByRole('treeitem', { name: /^Ungrouped/ })
    // The group toggles on click, so open it only while it is collapsed.
    if (await ungrouped.getAttribute('aria-expanded') !== 'true') await ungrouped.click()
    // Session rows are selectable and draggable; the live workspace session is
    // the "New Session" row; what remains are the two seeds, newest first. Their
    // accessible names change as titles resolve, so position is the handle.
    const rows = page.locator('[role="treeitem"][draggable="true"][aria-selected]').filter({ hasNotText: 'New Session' })
    await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(2)
    const history = page.waitForResponse(response => response.url().includes('/api/session.history'))
    await rows.nth(index).click()
    await history
    await page.getByText(`${title}.`).waitFor({ timeout: 15_000 })
  }

  it('names the plan in the header of the session that records one, and only there', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-tool-plan-header'))
    await openSeed(1, TITLE)
    const trigger = page.locator('[data-tool-plan-template="development"]')
    await expect.poll(() => trigger.innerText(), { timeout: 15_000 }).toBe('Development')
    await openSeed(0, PLAIN_TITLE)
    await page.locator('[data-agent-preset-label="standard"]').waitFor({ timeout: 15_000 })
    expect(await page.locator('[data-tool-plan-template]').count()).toBe(0)
  })

  it('opens the editor on the plan and says why a cold session cannot change it yet', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-tool-plan-editor'))
    await openSeed(1, TITLE)
    const read = page.waitForResponse(response => response.url().includes('/api/tools.plan'))
    await page.locator('[data-tool-plan-template="development"]').click()
    const dialog = page.getByRole('dialog', { name: 'Tool plan' })
    await dialog.waitFor({ timeout: 10_000 })
    // The session is open but not attached: the host holds no agent for it
    // until a message is sent, and the editor reports that rather than a dead form.
    await dialog.locator('[data-tool-plan-block="not-attached"]').waitFor({ timeout: 10_000 })
    expect(await dialog.getByRole('combobox').count()).toBe(0)
    expect(await dialog.getByRole('button', { name: 'Apply' }).isDisabled()).toBe(true)
    // The refusal is the host's own, read over the real wire.
    const refusal = await (await read).json() as { result: { ok: boolean; error?: { code: string } } }
    expect(refusal.result).toMatchObject({ ok: false, error: { code: 'session-not-found' } })
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => page.getByRole('dialog', { name: 'Tool plan' }).count(), { timeout: 10_000 }).toBe(0)
  })

  it('drove every surface without a page error or a stream warning', () => {
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
})
