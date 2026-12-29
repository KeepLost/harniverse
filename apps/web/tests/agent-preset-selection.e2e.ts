// Web e2e scenario: agent-preset selection. The roster's `roots` is an
// assembly fact the CLI entry resolves and patches in, so every other lane
// boots with an empty roster and no preset surface at all; this is the one
// lane that mounts the SHIPPED presets and puts them in front of a browser.
//
// Two surfaces, one host rule: a session's composition is fixed when the
// session starts. Before that, the new-session chip stages the choice beside
// the workspace picker — the only screen where it still works. After it, the
// session header names what the session runs and offers no control at all,
// because a different Profile is represented by a distinct Session.
//
// Zero model calls: no replay fixture mounts, so a stray stream fails loud.
import { fileURLToPath } from 'node:url'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  SESSION_FORMAT_VERSION, SessionId as sessionId, type SessionEvent, type SessionId,
} from '@deepseek-ai/dsh-session'
import { snapshotSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import {
  captureStableAria, compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole,
  webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/agent-preset-selection', import.meta.url))
const HERO_EXPECTED = join(SNAPSHOT_DIR, 'hero.expected.md')
const MENU_EXPECTED = join(SNAPSHOT_DIR, 'menu.expected.md')
const HEADER_EXPECTED = join(SNAPSHOT_DIR, 'header.expected.md')
/** The shipped roster, beside the composition that names it. */
const SHIPPED_PRESETS = fileURLToPath(new URL('../../cli/config/agent-presets', import.meta.url))
const MODE = webSnapshotMode()
const SEED_ID = 'agent-preset-selection-web-e2e'
const ACP_SEED_ID = 'agent-preset-selection-web-e2e-acp'
const ACP_TITLE = 'ACP seeded turn'
/** The shipped ACP preset's agent names, by the label the picker shows. */
const AGENT_NAMES: Record<string, string> = {
  'Claude Code': 'claude',
  Codex: 'codex',
  'Gemini CLI': 'gemini',
  'Google Antigravity': 'antigravity',
}
/** A project skill only a preset that mounts `skill-filesystem` can discover. */
const SKILL_NAME = 'preset-catalog-demo'

/**
 * Seed one project skill under the connected workspace.
 *
 * Local skill discovery is a PRESET row, so this file is visible through
 * `standard` and invisible through `minimal` — which makes the '/' menu's
 * skill group a statement about the session's composition.
 * @param workspaceCwd - the scaffold's temp project parent.
 */
async function seedWorkspaceSkill(workspaceCwd: string): Promise<void> {
  const directory = join(workspaceCwd, 'workspace', '.agents', 'skills', SKILL_NAME)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'SKILL.md'), [
    '---',
    `name: ${SKILL_NAME}`,
    'description: Prove the slash catalog follows the session composition',
    '---',
    '',
    'Body.',
    '',
  ].join('\n'))
}

/**
 * A settled one-turn session with no model content: this lane asserts chrome
 * around a conversation, not a conversation, and a recorded turn would tie
 * the golden to a provider's wording for no gain.
 * @returns a tokenized session log ending on a closed turn.
 */
function seedLog(title = 'Seeded turn', leading: Record<string, unknown>[] = []): string {
  const time = 1784974100000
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

/**
 * Persist one child so the assembled header snapshot covers a session that
 * has a subagent: the catalog lists in the background-task surface, not in
 * the header, so the title row must stay free of any catalog entry.
 * @param scaffold - the booted Web scaffold.
 * @param parentId - the seeded session whose header the browser opens.
 */
async function seedSubagent(scaffold: WebScaffold, parentId: SessionId): Promise<void> {
  const childId = sessionId('agent-preset-selection-child')
  const createdAt = 1784974100100
  await scaffold.ctx.sessionPersistence.create({
    version: SESSION_FORMAT_VERSION,
    id: childId,
    createdAt,
    cwd: scaffold.workspaceCwd,
    parentSession: parentId,
    origin: 'subagent',
    delegationDepth: 1,
    agentProfile: 'minimal',
  })
  await scaffold.ctx.sessionPersistence.append(childId, [
    {
      type: 'turn/start',
      seq: 0,
      time: createdAt,
      data: { turn: 1, trigger: { kind: 'message', source: { kind: 'user' } } },
    },
    {
      type: 'user/message',
      seq: 1,
      time: createdAt + 1,
      data: {
        content: [{ type: 'text', text: 'Check the session-header action row.' }],
        source: { kind: 'user' },
      },
      surfaceOp: 'append',
    },
    {
      type: 'subagent/descriptor',
      seq: 2,
      time: createdAt + 2,
      data: snapshotSubagentDescriptor({
        mode: 'one-shot', provider: 'spawn', label: 'header order probe',
      }),
    },
    {
      type: 'turn/end',
      seq: 3,
      time: createdAt + 3,
      data: { turn: 1, reason: { kind: 'completed' } },
    },
  ] as SessionEvent[])
  await scaffold.ctx.sessionProjectionCache.coldSnapshot(childId)
}

/**
 * The sessions the host reports. The list has no current-session field, so
 * callers identify a newly created session by comparing its id with a
 * pre-switch baseline rather than relying on summary order.
 * @param baseUrl - the scaffold's origin.
 * @returns visible session summaries.
 */
async function sessionItems(baseUrl: string): Promise<{ sessionId: string; agentProfile?: string }[]> {
  const response = await fetch(`${baseUrl}/api/session.list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request', rpcId: 'agent-preset-live', method: 'session.list', payload: {},
    }),
  })
  const body = await response.json() as {
    result: { value?: { items: { sessionId: string; agentProfile?: string }[] } }
  }
  return body.result.value?.items ?? []
}

/** Every option label the trigger menu currently lists. */
async function menuOptions(page: Page): Promise<string[]> {
  const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })
  await menu.waitFor({ timeout: 10_000 })
  return await menu.getByRole('option').allTextContents()
}

describe('web e2e: agent-preset selection', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({
      agentPresets: { roots: [{ path: SHIPPED_PRESETS, trust: 'system' }], default: 'standard' },
    })
    // A resumed session runs what it was created with; seeding one that
    // records `minimal` is what makes the header label a claim about the
    // session rather than an echo of the current default.
    const seededId = await seedSession(scaffold, seedLog(), SEED_ID, 'minimal')
    await seedSubagent(scaffold, seededId)
    // A session that records which external agent it runs, the way one created
    // from the chip's question does, is what makes the header's qualifier a
    // claim read from the log rather than a label typed by the UI.
    await seedSession(scaffold, seedLog(ACP_TITLE, [{ type: 'acp/agent', data: { agent: 'claude' } }]), ACP_SEED_ID, 'acp')
    await seedWorkspaceSkill(scaffold.workspaceCwd)
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('offers the chip on the new-session screen, beside the workspace picker', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-agent-preset-hero'))
    await connectFreshWorkspace(page, scaffold.workspaceCwd)

    const snapshot = await captureStableAria(page, '[class*="heroWorkspaceRow"]', scaffold.workspaceCwd)

    await compareOrRefreshGolden(HERO_EXPECTED, snapshot, MODE)
    // The chip opens on the deployment default, by the name that preset
    // publishes rather than its directory name.
    expect(snapshot).toContain('Standard mode')
  })

  it('names every preset and what it is for', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-agent-preset-menu'))
    await page.getByRole('button', { name: 'Standard mode' }).click()
    const menu = page.getByRole('menu')
    await menu.waitFor({ timeout: 10_000 })

    const snapshot = await captureStableAria(page, '[role="menu"]', scaffold.workspaceCwd)

    await compareOrRefreshGolden(MENU_EXPECTED, snapshot, MODE)
    // Every shipped preset, each with the sentence saying what it composes —
    // the id alone never said what a preset does.
    expect(snapshot).toContain('Minimal mode')
    expect(snapshot).toContain('Creator mode')
    await page.keyboard.press('Escape')
  })

  it('applies the staged pick to the blank session, and the host honors it', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-agent-preset-stage'))
    await page.getByRole('button', { name: 'Standard mode' }).click()
    await page.getByRole('menuitem', { name: /Minimal mode/ }).click()

    // The chip stages; the blank session the workspace connect produced is
    // what the stage lands on. The host's own answer is what comes back.
    await expect.poll(async () => (await sessionItems(scaffold.baseUrl))
      .some(item => item.sessionId !== SEED_ID && item.agentProfile === 'minimal'), { timeout: 15_000 })
      .toBe(true)
  })

  it('re-reads the slash catalog through the composition the switch installed', async () => {
    // Continues the previous case: the chip has already applied `minimal` to
    // the blank session, and this one reads the menu that switch left behind.
    onTestFailed(() => saveFailureShot(page, 'web-e2e-agent-preset-slash-catalog'))
    const composer = page.locator('textarea:enabled').last()

    // `minimal` mounts internal compaction but no direct compaction tool, plan
    // mode, or local skill discovery. The root-owned human command remains in
    // the catalog while Profile-owned entries follow the selected composition.
    await composer.fill('/')
    await expect.poll(() => menuOptions(page), { timeout: 15_000 })
      .not.toEqual(expect.arrayContaining([expect.stringContaining(SKILL_NAME)]))
    // The command catalog rebuild trails the composition switch itself, so
    // wait for the arriving `compact` entry instead of sampling once.
    await expect.poll(async () => (await menuOptions(page))
      .some(option => option.startsWith('compact')), { timeout: 15_000 })
      .toBe(true)
    const onMinimal = await menuOptions(page)
    expect(onMinimal.some(option => option.startsWith('compact'))).toBe(true)
    expect(onMinimal.some(option => option.startsWith('plan'))).toBe(false)
    // The host-plane commands and the client's own contribution are the
    // floor: they belong to no preset and never move.
    expect(onMinimal.some(option => option.startsWith('goal'))).toBe(true)
    expect(onMinimal.some(option => option.startsWith('model'))).toBe(true)
    await composer.fill('')

    // Switching back restores the catalog instead of leaving the session
    // reading the narrower composition. A blank Standard session may already
    // exist, so this assertion follows the resulting composition rather than
    // assuming that the host must create another session row.
    await page.getByRole('button', { name: 'Minimal mode' }).click()
    await page.getByRole('menuitem', { name: /^Standard mode/ }).first().click()
    // The switch lands when the session becomes current; typing before that
    // would address the composer of the session being left.
    await expect.poll(async () => page.getByRole('button', { name: 'Standard mode' }).isEnabled(), { timeout: 15_000 })
      .toBe(true)

    await composer.fill('/')
    await expect.poll(() => menuOptions(page), { timeout: 15_000 })
      .toEqual(expect.arrayContaining([expect.stringContaining(SKILL_NAME)]))
    const onStandard = await menuOptions(page)
    expect(onStandard.some(option => option.startsWith('compact'))).toBe(true)
    expect(onStandard.some(option => option.startsWith('plan'))).toBe(true)
    await composer.fill('')
  }, 90_000)

  it('asks which agent a session on ACP mode runs, and starts it with the pick', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-agent-preset-acp'))
    await page.getByRole('button', { name: 'Standard mode' }).click()
    await page.getByRole('menuitem', { name: /ACP mode/ }).click()

    // The pick opens the preset's question over the chip in place of a session.
    const question = page.getByRole('menu')
    await question.waitFor({ timeout: 10_000 })
    await expect.poll(() => question.innerText(), { timeout: 15_000 }).toContain('Choose External agent')
    // Every agent the shipped preset drives is offered, each saying what it
    // takes to work or why this host cannot start it; the golden files are
    // not used here because which launchers exist is a fact about the host.
    const agents = Object.keys(AGENT_NAMES)
    const rows = await question.getByRole('menuitem').all()
    const offered: { text: string; enabled: boolean }[] = []
    for (const row of rows) {
      const text = await row.innerText()
      if (!agents.some(agent => text.includes(agent))) continue
      offered.push({ text, enabled: await row.isEnabled() })
    }
    expect(offered.map(value => agents.find(agent => value.text.includes(agent)))).toEqual(agents)
    for (const value of offered) {
      expect(/Started through npx|Needs Google Antigravity/.test(value.text) || value.text.includes('Unavailable: '), value.text).toBe(true)
      // A value this host cannot launch says so and cannot be picked.
      expect(value.text.includes('Unavailable: ')).toBe(!value.enabled)
    }
    const pick = offered.find(value => value.enabled)
    if (pick === undefined) throw new Error('this host can start none of the shipped agents')

    const picked = agents.find(agent => pick.text.includes(agent)) ?? ''
    await question.getByRole('menuitem', { name: new RegExp(picked) }).click()

    // The session starts on the preset with the pick recorded before anything ran: the record is the log's first event.
    await expect.poll(async () => (await sessionItems(scaffold.baseUrl))
      .some(item => item.agentProfile === 'acp' && item.sessionId !== ACP_SEED_ID), { timeout: 15_000 })
      .toBe(true)
    const acpSession = (await sessionItems(scaffold.baseUrl)).find(item => item.agentProfile === 'acp' && item.sessionId !== ACP_SEED_ID)
    if (acpSession === undefined) throw new Error('the ACP session was not created')
    const events = scaffold.ctx.sessions.get(sessionId(acpSession.sessionId))?.events ?? []
    // The record is written at creation, ahead of anything a turn would write.
    const record = events.findIndex(event => event.type === 'acp/agent')
    expect(record).toBeGreaterThanOrEqual(0)
    expect(events[record]).toMatchObject({ data: { agent: AGENT_NAMES[picked] } })
    expect(events.slice(record + 1).some(event => event.type === 'turn/start')).toBe(false)
    // The question closed with the pick, and the chip names the preset the session runs.
    expect(await page.getByText('Check again').count()).toBe(0)
    expect(await page.getByRole('button', { name: 'ACP mode' }).isVisible()).toBe(true)
  })

  it('labels a resumed session with the preset it was created under', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-agent-preset-header'))
    // The seeded session has no Workspace membership, so it lists under
    // Ungrouped even though its cwd matches the connected project.
    const ungrouped = page.getByRole('treeitem', { name: /^Ungrouped/ })
    await ungrouped.click()
    await ungrouped.locator('..').getByRole('treeitem').last().click()
    await page.getByText('Seeded turn.').waitFor({ timeout: 15_000 })
    await expect.poll(async () => (await page.locator('[class*="titleRow"]').ariaSnapshot())
      .includes('Seeded turn'), { timeout: 15_000 }).toBe(true)

    const snapshot = await captureStableAria(page, '[class*="titleRow"]', scaffold.workspaceCwd)

    await compareOrRefreshGolden(HEADER_EXPECTED, snapshot, MODE)
    expect(snapshot).toContain('Minimal mode')
    // The subagent catalog is a group of the background-task surface; the
    // header beside the title carries no entry for it, even with a child present.
    expect(snapshot).not.toContain('subagent')
    expect(snapshot.indexOf('Minimal mode')).toBeLessThan(snapshot.indexOf('button "Background jobs"'))
    expect(snapshot.indexOf('button "Background jobs"')).toBeLessThan(snapshot.indexOf('button "More actions"'))
    // Static chrome, not a control: the header can only report a composition
    // the host would refuse to change.
    expect(snapshot).not.toContain('button "Minimal mode"')

    // The other ungrouped seed records which external agent it runs, the way
    // one created from the chip's question does. The qualifier after the
    // preset's name is the projection the ACP row keeps from that record.
    const rows = ungrouped.locator('..').getByRole('treeitem')
    await rows.nth((await rows.count()) - 2).click()
    await page.getByText(`${ACP_TITLE}.`).waitFor({ timeout: 15_000 })
    await expect.poll(async () => page.locator('[data-agent-preset-label="acp"]').innerText(), { timeout: 15_000 })
      .toBe('ACP mode · Claude Code')
  })

  it('drove every surface without a page error or a stream warning', () => {
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
})
