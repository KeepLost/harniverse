import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { approveEnrollmentRequest, listEnrollmentRequests } from '@deepseek-ai/dsh-authentication-local'
import {
  assertFixtureInventory, captureStableAria, compareGoldenWhenSettled, fixtureUserPrompts,
  launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const execFileAsync = promisify(execFile)
const FIXTURE = fileURLToPath(new URL('./snapshots/lifecycle-chrome/session.jsonl', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/workspace-workbench', import.meta.url))
const WORKBENCH_EXPECTED = join(SNAPSHOT_DIR, 'workbench.expected.md')
const WORKBENCH_PREVIEW_EXPECTED = join(SNAPSHOT_DIR, 'workbench-preview.expected.md')
const WORKBENCH_DRAWER_PREVIEW_EXPECTED = join(SNAPSHOT_DIR, 'workbench-drawer-preview.expected.md')
const PROMPT = 'Reply with the single word LIGHTHOUSE and stop.'
const MODE = webSnapshotMode()

describe.skipIf(MODE === 'record')('web e2e: read-only Workspace workbench', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let workspace: string

  beforeAll(async () => {
    const fixture = await readFile(FIXTURE, 'utf8')
    expect(fixtureUserPrompts(fixture)).toEqual([PROMPT])
    scaffold = await launchWebScaffold({
      authentication: 'grant',
      replayFixture: FIXTURE,
      paceMs: 5,
      extraOverlayPath: fileURLToPath(new URL('./workspace-workbench.overlay.yml', import.meta.url)),
    })
    workspace = join(scaffold.workspaceCwd, 'workspace')
    await mkdir(workspace, { recursive: true })
    await mkdir(join(workspace, 'docs'), { recursive: true })
    await writeFile(join(workspace, 'README.md'), '# Workbench E2E\n\nAuthenticated preview.\n')
    await writeFile(join(workspace, 'tracked.ts'), 'export const state = 1\n')
    await writeFile(join(workspace, 'docs/guide.md'), '# Guide\n\nNested entry.\n')
    await execFileAsync('git', ['init', '-b', 'main', workspace])
    await execFileAsync('git', ['-C', workspace, 'config', 'user.name', 'Workbench Test'])
    await execFileAsync('git', ['-C', workspace, 'config', 'user.email', 'workbench@example.invalid'])
    await execFileAsync('git', ['-C', workspace, 'add', '--', 'README.md', 'tracked.ts', 'docs/guide.md'])
    await execFileAsync('git', ['-C', workspace, 'commit', '-m', 'initial'])
    // Decorations the history rows must show: a local branch, a tag, and a
    // remote-tracking ref with upstream tracking (main runs one ahead).
    const initial = (await execFileAsync('git', ['-C', workspace, 'rev-parse', 'HEAD'])).stdout.trim()
    await execFileAsync('git', ['-C', workspace, 'branch', 'feature'])
    await execFileAsync('git', ['-C', workspace, 'tag', 'v1.0.0'])
    await execFileAsync('git', ['-C', workspace, 'config', 'remote.origin.url', 'https://example.invalid/ws.git'])
    await execFileAsync('git', ['-C', workspace, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'])
    await execFileAsync('git', ['-C', workspace, 'update-ref', 'refs/remotes/origin/main', initial])
    await execFileAsync('git', ['-C', workspace, 'config', 'branch.main.remote', 'origin'])
    await execFileAsync('git', ['-C', workspace, 'config', 'branch.main.merge', 'refs/heads/main'])
    await writeFile(join(workspace, 'tracked.ts'), 'export const state = 2\n')
    await writeFile(join(workspace, 'added.ts'), 'export const added = true\n')
    await execFileAsync('git', ['-C', workspace, 'add', '--', 'tracked.ts', 'added.ts'])
    await execFileAsync('git', ['-C', workspace, 'commit', '-m', 'second'])
    await writeFile(join(workspace, 'tracked.ts'), 'export const state = 3\n')

    browser = await chromium.launch()
    page = await newEnglishPage(browser, 900)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    const deviceName = page.getByLabel('设备名称')
    await deviceName.waitFor({ timeout: 30_000 })
    await deviceName.fill('Workbench E2E')
    const enrollmentResponse = page.waitForResponse(response => (
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/auth/enrollment'
    ))
    await page.getByRole('button', { name: '配对个人设备' }).click()
    expect((await enrollmentResponse).status()).toBe(202)
    const requests = await listEnrollmentRequests({ dshHome: scaffold.harnessHome })
    expect(requests).toHaveLength(1)
    await approveEnrollmentRequest(requests[0]!.id, {
      capabilities: ['harniverse.observe', 'harniverse.operate', 'harniverse.administer', 'harniverse.authorize'],
    }, { dshHome: scaffold.harnessHome })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const settled = scaffold.whenTurnSettled()
    const input = page.locator('textarea').first()
    await input.fill(PROMPT)
    await input.press('Enter')
    await settled
    await page.getByText('LIGHTHOUSE', { exact: true }).waitFor({ timeout: 15_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('docks on desktop and becomes a navigable mobile drawer', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-workspace-workbench'))
    await page.getByRole('button', { name: 'Open workspace workbench' }).click()
    const workbench = page.getByRole('complementary', { name: 'Workspace workbench' })
    await workbench.waitFor({ timeout: 15_000 })
    const frame = page.locator('[style*="grid-template-columns"]').first()
    await expect.poll(() => frame.getAttribute('data-right-mode'), { timeout: 10_000 }).toBe('workbench')
    expect(await frame.getAttribute('data-right-drawer')).toBeNull()
    expect(await page.getByRole('separator', { name: 'Resize right panel' }).count()).toBe(1)

    const navigation = workbench.locator('#workspace-workbench-navigation')
    await navigation.getByRole('button', { name: /README\.md$/ }).click()
    let preview = page.getByRole('region', { name: 'Workspace file preview' })
    await preview.getByRole('heading', { name: 'Workbench E2E' }).waitFor({ timeout: 10_000 })
    // The document is the workbench's second pane: the navigation keeps its
    // fixed width beside it, the preview fills the rest of the column, and
    // nothing reaches over the conversation column between the sidebar and
    // the workbench.
    const sidebarBox = await frame.locator(':scope > *').first().boundingBox()
    const workbenchBox = await workbench.boundingBox()
    const navigationBox = await navigation.boundingBox()
    const previewBox = await preview.boundingBox()
    if (sidebarBox === null || workbenchBox === null || navigationBox === null || previewBox === null) {
      throw new Error('frame surface has no layout box')
    }
    expect(workbenchBox.x).toBeGreaterThanOrEqual(sidebarBox.x + sidebarBox.width - 1)
    expect(navigationBox.x).toBeGreaterThanOrEqual(workbenchBox.x - 1)
    expect(navigationBox.width).toBeGreaterThanOrEqual(220)
    expect(navigationBox.width).toBeLessThanOrEqual(280)
    expect(previewBox.x).toBeGreaterThanOrEqual(navigationBox.x + navigationBox.width - 1)
    expect(Math.abs(previewBox.x + previewBox.width - workbenchBox.x - workbenchBox.width)).toBeLessThanOrEqual(1)
    expect(await navigation.getByRole('button', { name: /README\.md$/ }).isVisible()).toBe(true)
    await compareGoldenWhenSettled(
      WORKBENCH_PREVIEW_EXPECTED,
      () => captureStableAria(page, '[role="region"][aria-label="Workspace file preview"]', scaffold.workspaceCwd),
      MODE,
    )
    // Widening the workbench widens the document pane; the navigation pane
    // keeps its width, and the pane's right edge stays on the column's.
    const detailsSeparator = page.getByRole('separator', { name: 'Resize right panel' })
    await detailsSeparator.focus()
    await detailsSeparator.press('ArrowLeft')
    await expect.poll(async () => {
      const currentWorkbench = await workbench.boundingBox()
      const currentNavigation = await navigation.boundingBox()
      const currentPreview = await preview.boundingBox()
      if (currentWorkbench === null || currentNavigation === null || currentPreview === null) return Number.POSITIVE_INFINITY
      return Math.max(
        Math.abs(currentNavigation.width - navigationBox.width),
        Math.abs(currentPreview.x + currentPreview.width - currentWorkbench.x - currentWorkbench.width),
        currentPreview.width - previewBox.width > 0 ? 0 : 1,
      )
    }, { timeout: 10_000 }).toBeLessThanOrEqual(1)
    await detailsSeparator.press('ArrowRight')
    await expect.poll(async () => {
      const currentWorkbench = await workbench.boundingBox()
      const currentPreview = await preview.boundingBox()
      if (currentWorkbench === null || currentPreview === null) return Number.POSITIVE_INFINITY
      return Math.abs(currentPreview.x + currentPreview.width - currentWorkbench.x - currentWorkbench.width)
    }, { timeout: 10_000 }).toBeLessThanOrEqual(1)
    // The sidebar drag stops at the widest sidebar that still fits the
    // workbench (1440 - the 480 conversation floor - the 560 workbench floor
    // = 400): the frame never flips into the drawer form on a drag.
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect.poll(async () => frame.getAttribute('data-right-drawer'), { timeout: 10_000 }).toBeNull()
    const sidebarSeparator = page.getByRole('separator', { name: 'Resize sidebar' })
    await expect.poll(async () => sidebarSeparator.getAttribute('aria-valuemax'), { timeout: 10_000 }).toBe('400')
    const sidebarHandleBox = await sidebarSeparator.boundingBox()
    if (sidebarHandleBox === null) throw new Error('sidebar handle has no layout box')
    const handleX = sidebarHandleBox.x + sidebarHandleBox.width / 2
    const handleY = sidebarHandleBox.y + sidebarHandleBox.height / 2
    await page.mouse.move(handleX, handleY)
    await page.mouse.down()
    await page.mouse.move(handleX + 400, handleY, { steps: 8 })
    await page.mouse.up()
    expect(await frame.getAttribute('data-right-drawer')).toBeNull()
    await expect.poll(async () => sidebarSeparator.getAttribute('aria-valuenow'), { timeout: 10_000 }).toBe('400')
    expect(await frame.getAttribute('data-right-drawer')).toBeNull()
    await page.setViewportSize({ width: 1680, height: 900 })
    await sidebarSeparator.focus()
    await sidebarSeparator.press('Home')
    await workbench.getByRole('button', { name: 'Close workspace workbench' }).click()
    await expect.poll(() => preview.count(), { timeout: 10_000 }).toBe(0)
    await page.getByRole('button', { name: 'Open workspace workbench' }).click()
    await workbench.waitFor({ timeout: 10_000 })
    expect(await page.getByRole('region', { name: 'Workspace file preview' }).count()).toBe(0)

    // Nested directories expand on demand and the collapse-all action folds
    // the whole tree back to the root.
    await workbench.getByRole('tab', { name: 'Files', exact: true }).click()
    await navigation.getByRole('button', { name: 'docs', exact: true }).click()
    await navigation.getByRole('button', { name: /guide\.md$/ }).click()
    preview = page.getByRole('region', { name: 'Workspace file preview' })
    await preview.getByRole('heading', { name: 'Guide', exact: true }).waitFor({ timeout: 10_000 })
    await preview.getByRole('button', { name: 'Close file preview' }).click()
    await workbench.getByRole('button', { name: 'Collapse all folders' }).click()
    await expect.poll(async () => (
      await navigation.getByRole('button', { name: 'docs', exact: true }).getAttribute('aria-expanded')
    ), { timeout: 10_000 }).toBe('false')

    await workbench.getByRole('tab', { name: 'Search', exact: true }).click()
    await navigation.getByRole('button', { name: 'Filter scope' }).click()
    await navigation.getByLabel('Files to include').fill('*.ts')
    await navigation.getByLabel('Files to exclude').fill('dist/')
    await navigation.getByRole('searchbox', { name: 'Search workspace files' }).fill('tracked')
    await navigation.getByRole('button', { name: /tracked\.ts/ }).click()
    preview = page.getByRole('region', { name: 'Workspace file preview' })
    await preview.getByText('export const state = 3', { exact: false }).waitFor({ timeout: 10_000 })
    await preview.getByRole('button', { name: 'Close file preview' }).click()

    await workbench.getByRole('tab', { name: 'Changes', exact: true }).click()
    await navigation.getByText('Branch main', { exact: true }).waitFor({ timeout: 10_000 })
    await navigation.getByText('↑1 ↓0', { exact: true }).waitFor({ timeout: 10_000 })
    await navigation.getByRole('button', { name: /M.*tracked\.ts/ }).click()
    preview = page.getByRole('region', { name: 'Workspace file preview' })
    await preview.getByText('diff --git', { exact: false }).waitFor({ timeout: 10_000 })

    // History: ref badges decorate the rows they point at, one commit expands
    // to its changed files, and a file opens its read-only commit diff.
    await navigation.getByText('HEAD', { exact: true }).waitFor({ timeout: 10_000 })
    await navigation.getByText('main', { exact: true }).waitFor({ timeout: 10_000 })
    await navigation.getByText('origin/main', { exact: true }).waitFor({ timeout: 10_000 })
    await navigation.getByText('v1.0.0', { exact: true }).waitFor({ timeout: 10_000 })
    await navigation.getByText('feature', { exact: true }).waitFor({ timeout: 10_000 })
    const headCommit = navigation.getByRole('button', { name: /Expand commit .* details/ }).first()
    await headCommit.click()
    await navigation.getByRole('button', { name: /A.*added\.ts/ }).waitFor({ timeout: 10_000 })
    // The graph reads as one continuous drawing: each commit entry's graph
    // segments (its row, plus the expanded detail's lane gutter) tile the entry
    // top to bottom, entries abut, and node circles render round.
    const graph = await navigation.evaluate(root => [...root.querySelectorAll('button[aria-label^="Expand commit"]')].map((row) => {
      const entry = row.parentElement
      if (entry === null) throw new Error('commit row has no entry')
      const box = entry.getBoundingClientRect()
      return {
        top: box.top,
        bottom: box.bottom,
        segments: [...entry.querySelectorAll('svg')].map((svg) => {
          const rect = svg.getBoundingClientRect()
          return { top: rect.top, bottom: rect.bottom }
        }),
        circles: [...row.querySelectorAll('circle')].map((circle) => {
          const rect = circle.getBoundingClientRect()
          return { width: rect.width, height: rect.height }
        }),
      }
    }))
    expect(graph).toHaveLength(2)
    for (const [index, entry] of graph.entries()) {
      let cursor = entry.top
      for (const segment of entry.segments) {
        expect(Math.abs(segment.top - cursor)).toBeLessThanOrEqual(0.5)
        cursor = segment.bottom
      }
      expect(Math.abs(cursor - entry.bottom)).toBeLessThanOrEqual(0.5)
      if (index > 0) expect(Math.abs(entry.top - graph[index - 1]!.bottom)).toBeLessThanOrEqual(0.5)
      expect(entry.circles.length).toBeGreaterThan(0)
      for (const circle of entry.circles) expect(Math.abs(circle.width - circle.height)).toBeLessThanOrEqual(0.5)
    }
    await navigation.getByRole('button', { name: /A.*added\.ts/ }).click()
    await preview.getByText('diff --git a/added.ts', { exact: false }).waitFor({ timeout: 10_000 })
    // The commit-diff tab title carries the commit's short hash; close it so
    // the goldens below stay byte-stable across fixture runs.
    await preview.getByRole('button', { name: /Close added\.ts/ }).click()

    await page.setViewportSize({ width: 390, height: 844 })
    await expect.poll(() => frame.getAttribute('data-right-drawer'), { timeout: 10_000 }).toBe('true')
    let drawerPreview = workbench.getByRole('region', { name: 'Workspace file preview' })
    await drawerPreview.waitFor({ timeout: 10_000 })
    await compareGoldenWhenSettled(
      WORKBENCH_DRAWER_PREVIEW_EXPECTED,
      () => captureStableAria(page, '[role="region"][aria-label="Workspace file preview"]', scaffold.workspaceCwd),
      MODE,
    )
    await drawerPreview.getByRole('button', { name: 'Close file preview' }).click()
    await workbench.getByRole('tab', { name: 'Files', exact: true }).click()
    await navigation.getByRole('button', { name: /README\.md$/ }).click()
    drawerPreview = workbench.getByRole('region', { name: 'Workspace file preview' })
    await drawerPreview.waitFor({ timeout: 10_000 })
    await drawerPreview.getByRole('button', { name: 'Close file preview' }).click()
    await expect.poll(() => navigation.isVisible(), { timeout: 10_000 }).toBe(true)
    await compareGoldenWhenSettled(
      WORKBENCH_EXPECTED,
      () => captureStableAria(page, '[role="dialog"]', scaffold.workspaceCwd),
      MODE,
    )

    // An outside write to an open file surfaces in the preview: re-clicking
    // the tree row re-reads the tab in place (watch frames or the re-open
    // gesture both land the fresh bytes through the same silent re-read).
    // A phone-width drawer gives the document the whole body, so dismiss it
    // first; the retained tab re-opens with fresh bytes on the next row click.
    await workbench.getByRole('tab', { name: 'Files', exact: true }).click()
    await navigation.getByRole('button', { name: /tracked\.ts$/ }).click()
    drawerPreview = workbench.getByRole('region', { name: 'Workspace file preview' })
    await drawerPreview.getByText('export const state = 3', { exact: false }).waitFor({ timeout: 10_000 })
    expect(await navigation.isVisible()).toBe(false)
    await drawerPreview.getByRole('button', { name: 'Close file preview' }).click()
    await writeFile(join(workspace, 'tracked.ts'), 'export const state = 4\n')
    await navigation.getByRole('button', { name: /tracked\.ts$/ }).click()
    drawerPreview = workbench.getByRole('region', { name: 'Workspace file preview' })
    await drawerPreview.getByText('export const state = 4', { exact: false }).waitFor({ timeout: 10_000 })

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 90_000)

  it('guards the snapshot inventory', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, [
      'workbench.expected.md', 'workbench-preview.expected.md', 'workbench-drawer-preview.expected.md',
    ])
  })
})
