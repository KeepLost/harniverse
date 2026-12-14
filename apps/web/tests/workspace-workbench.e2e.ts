import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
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
const WORKBENCH_PHONE_PREVIEW_EXPECTED = join(SNAPSHOT_DIR, 'workbench-phone-preview.expected.md')
const PROMPT = 'Reply with the single word LIGHTHOUSE and stop.'
const MODE = webSnapshotMode()

describe.skipIf(MODE === 'record')('web e2e: Workspace workbench', () => {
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

  it('docks as a navigation sidebar, shows opened documents in the center view, and renames files and folders from their context menus', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-workspace-workbench'))
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.getByRole('button', { name: 'Open workspace workbench' }).click()
    const workbench = page.getByRole('complementary', { name: 'Workspace workbench' })
    await workbench.waitFor({ timeout: 15_000 })
    const frame = page.locator('[style*="grid-template-columns"]').first()
    await expect.poll(() => frame.getAttribute('data-right-mode'), { timeout: 10_000 }).toBe('workbench')
    expect(await frame.getAttribute('data-right-drawer')).toBeNull()
    expect(await page.getByRole('separator', { name: 'Resize right panel' }).count()).toBe(1)

    const navigation = workbench.locator('#workspace-workbench-navigation')
    const readme = navigation.getByRole('button', { name: /README\.md$/ })
    await readme.click()
    const preview = page.getByRole('region', { name: 'Workspace file preview' })
    await preview.getByRole('heading', { name: 'Workbench E2E' }).waitFor({ timeout: 10_000 })
    // The open document is the center view, to the left of the navigation
    // sidebar: its right edge is the sidebar's left edge, it starts after the
    // session column, and the workbench column never contains it.
    const sidebarBox = await frame.locator(':scope > *').first().boundingBox()
    const workbenchBox = await workbench.boundingBox()
    const previewBox = await preview.boundingBox()
    if (sidebarBox === null || workbenchBox === null || previewBox === null) {
      throw new Error('frame surface has no layout box')
    }
    expect(workbenchBox.width).toBeLessThanOrEqual(400)
    expect(Math.abs(previewBox.x + previewBox.width - workbenchBox.x)).toBeLessThanOrEqual(1)
    expect(previewBox.x).toBeGreaterThanOrEqual(sidebarBox.x + sidebarBox.width - 1)
    expect(await page.evaluate(() => {
      const column = document.querySelector('[aria-label="Workspace workbench"]')
      const region = document.querySelector('[role="region"][aria-label="Workspace file preview"]')
      return column === null || region === null ? true : column.contains(region)
    })).toBe(false)
    await compareGoldenWhenSettled(
      WORKBENCH_PREVIEW_EXPECTED,
      () => captureStableAria(page, '[role="region"][aria-label="Workspace file preview"]', scaffold.workspaceCwd),
      MODE,
    )
    // Widening the navigation sidebar narrows the document: the document's
    // right edge stays on the sidebar's left edge.
    const detailsSeparator = page.getByRole('separator', { name: 'Resize right panel' })
    await detailsSeparator.focus()
    await detailsSeparator.press('ArrowLeft')
    await expect.poll(async () => {
      const currentWorkbench = await workbench.boundingBox()
      const currentPreview = await preview.boundingBox()
      if (currentWorkbench === null || currentPreview === null) return Number.POSITIVE_INFINITY
      return Math.max(
        Math.abs(currentPreview.x + currentPreview.width - currentWorkbench.x),
        currentWorkbench.width - workbenchBox.width > 0 ? 0 : 1,
      )
    }, { timeout: 10_000 }).toBeLessThanOrEqual(1)
    await detailsSeparator.press('ArrowRight')
    await expect.poll(async () => {
      const currentWorkbench = await workbench.boundingBox()
      const currentPreview = await preview.boundingBox()
      if (currentWorkbench === null || currentPreview === null) return Number.POSITIVE_INFINITY
      return Math.abs(currentPreview.x + currentPreview.width - currentWorkbench.x)
    }, { timeout: 10_000 }).toBeLessThanOrEqual(1)

    // While the narrow sidebar is docked, the sidebar drag keeps the contract
    // ceiling (1440 - 480 - 280 = 680 sits above it): the frame never flips
    // into the drawer form on a drag.
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect.poll(async () => frame.getAttribute('data-right-drawer'), { timeout: 10_000 }).toBeNull()
    const sidebarSeparator = page.getByRole('separator', { name: 'Resize sidebar' })
    await expect.poll(async () => sidebarSeparator.getAttribute('aria-valuemax'), { timeout: 10_000 }).toBe('420')
    const sidebarHandleBox = await sidebarSeparator.boundingBox()
    if (sidebarHandleBox === null) throw new Error('sidebar handle has no layout box')
    const handleX = sidebarHandleBox.x + sidebarHandleBox.width / 2
    const handleY = sidebarHandleBox.y + sidebarHandleBox.height / 2
    await page.mouse.move(handleX, handleY)
    await page.mouse.down()
    await page.mouse.move(handleX + 400, handleY, { steps: 8 })
    await page.mouse.up()
    expect(await frame.getAttribute('data-right-drawer')).toBeNull()
    await expect.poll(async () => sidebarSeparator.getAttribute('aria-valuenow'), { timeout: 10_000 }).toBe('420')
    expect(await frame.getAttribute('data-right-drawer')).toBeNull()
    await page.setViewportSize({ width: 1680, height: 900 })
    await sidebarSeparator.focus()
    await sidebarSeparator.press('Home')

    // Closing the workbench leaves the document in the center; the document's
    // own tree toggle (the conversation's entry sits under the view) brings
    // the sidebar back beside it.
    await workbench.getByRole('button', { name: 'Close workspace workbench' }).click()
    await expect.poll(() => workbench.isVisible(), { timeout: 10_000 }).toBe(false)
    expect(await preview.isVisible()).toBe(true)
    const treeToggle = preview.getByRole('button', { name: 'Workspace file tree' })
    await expect.poll(() => treeToggle.getAttribute('aria-pressed'), { timeout: 10_000 }).toBe('false')
    await treeToggle.click()
    await expect.poll(() => workbench.isVisible(), { timeout: 10_000 }).toBe(true)
    await expect.poll(() => treeToggle.getAttribute('aria-pressed'), { timeout: 10_000 }).toBe('true')

    // The file context menu copies the workspace-relative and the absolute
    // path of the addressed file.
    await readme.click({ button: 'right' })
    await page.getByRole('menu').getByRole('menuitem', { name: 'Copy relative path' }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 5_000 }).toBe('README.md')
    await readme.click({ button: 'right' })
    await page.getByRole('menu').getByRole('menuitem', { name: 'Copy path' }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 5_000 }).toBe(join(workspace, 'README.md'))

    // Rename: the inline input selects the name without its extension, Enter
    // commits through the Host, the tree and the open document follow, and
    // focus lands on the renamed row.
    await readme.click({ button: 'right' })
    await page.getByRole('menu').getByRole('menuitem', { name: 'Rename' }).click()
    const renameInput = navigation.getByRole('textbox', { name: 'New name for “README.md”' })
    await renameInput.waitFor({ timeout: 10_000 })
    expect(await renameInput.evaluate((element) => {
      const input = element as HTMLInputElement
      return [input.selectionStart, input.selectionEnd]
    })).toEqual([0, 6])
    await renameInput.fill('HANDBOOK.md')
    await renameInput.press('Enter')
    const handbook = navigation.getByRole('button', { name: /HANDBOOK\.md$/ })
    await handbook.waitFor({ timeout: 10_000 })
    expect(await readFile(join(workspace, 'HANDBOOK.md'), 'utf8')).toContain('Workbench E2E')
    await expect.poll(() => stat(join(workspace, 'README.md')).then(() => true, () => false), { timeout: 10_000 }).toBe(false)
    await preview.getByRole('tab', { name: 'HANDBOOK.md' }).waitFor({ timeout: 10_000 })
    expect(await preview.getByRole('tab', { name: 'README.md' }).count()).toBe(0)
    await expect.poll(() => handbook.evaluate(element => element === document.activeElement), { timeout: 10_000 }).toBe(true)

    // Nested directories expand on demand and the collapse-all action folds
    // the whole tree back to the root.
    const docsRow = navigation.getByRole('button', { name: 'docs', exact: true })
    await docsRow.click()
    await navigation.getByRole('button', { name: /guide\.md$/ }).click()
    await preview.getByRole('heading', { name: 'Guide', exact: true }).waitFor({ timeout: 10_000 })

    // The directory context menu copies the directory's workspace-relative
    // and absolute paths.
    await docsRow.click({ button: 'right' })
    await page.getByRole('menu').getByRole('menuitem', { name: 'Copy relative path' }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 5_000 }).toBe('docs')
    await docsRow.click({ button: 'right' })
    await page.getByRole('menu').getByRole('menuitem', { name: 'Copy path' }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 5_000 }).toBe(join(workspace, 'docs'))

    // Rename through the Host moves the whole directory on disk; the tree,
    // the open document below it, and the listing follow, and focus lands
    // on the renamed row. A folder has no extension to keep, so the whole
    // name is selected.
    await docsRow.click({ button: 'right' })
    await page.getByRole('menu').getByRole('menuitem', { name: 'Rename' }).click()
    const folderInput = navigation.getByRole('textbox', { name: 'New name for “docs”' })
    await folderInput.waitFor({ timeout: 10_000 })
    expect(await folderInput.evaluate((element) => {
      const input = element as HTMLInputElement
      return [input.selectionStart, input.selectionEnd]
    })).toEqual([0, 4])
    await folderInput.fill('manual')
    await folderInput.press('Enter')
    const manualRow = navigation.getByRole('button', { name: 'manual', exact: true })
    await manualRow.waitFor({ timeout: 10_000 })
    expect((await stat(join(workspace, 'manual'))).isDirectory()).toBe(true)
    expect(await readFile(join(workspace, 'manual/guide.md'), 'utf8')).toContain('Nested entry')
    await expect.poll(() => stat(join(workspace, 'docs')).then(() => true, () => false), { timeout: 10_000 }).toBe(false)
    await expect.poll(() => manualRow.getAttribute('aria-expanded'), { timeout: 10_000 }).toBe('true')
    await navigation.getByRole('button', { name: /guide\.md$/ }).waitFor({ timeout: 10_000 })
    expect(await preview.getByRole('tab', { name: 'guide.md' }).count()).toBe(1)
    await expect.poll(() => manualRow.evaluate(element => element === document.activeElement), { timeout: 10_000 }).toBe(true)

    await workbench.getByRole('button', { name: 'Collapse all folders' }).click()
    await expect.poll(async () => (
      await manualRow.getAttribute('aria-expanded')
    ), { timeout: 10_000 }).toBe('false')

    await workbench.getByRole('tab', { name: 'Search', exact: true }).click()
    await navigation.getByRole('button', { name: 'Filter scope' }).click()
    await navigation.getByLabel('Files to include').fill('*.ts')
    await navigation.getByLabel('Files to exclude').fill('dist/')
    await navigation.getByRole('searchbox', { name: 'Search workspace files' }).fill('tracked')
    await navigation.getByRole('button', { name: /tracked\.ts/ }).click()
    await preview.getByText('export const state = 3', { exact: false }).waitFor({ timeout: 10_000 })

    await workbench.getByRole('tab', { name: 'Changes', exact: true }).click()
    await navigation.getByText('Branch main', { exact: true }).waitFor({ timeout: 10_000 })
    await navigation.getByText('↑1 ↓0', { exact: true }).waitFor({ timeout: 10_000 })
    await navigation.getByRole('button', { name: /M.*tracked\.ts/ }).click()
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

    // A phone-width frame shows the workbench as a modal drawer over the
    // document view; opening a file dismisses the drawer and hands the whole
    // frame to the document.
    await workbench.getByRole('tab', { name: 'Files', exact: true }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect.poll(() => frame.getAttribute('data-right-drawer'), { timeout: 10_000 }).toBe('true')
    await compareGoldenWhenSettled(
      WORKBENCH_EXPECTED,
      () => captureStableAria(page, '[role="dialog"]', scaffold.workspaceCwd),
      MODE,
    )
    await navigation.getByRole('button', { name: /HANDBOOK\.md$/ }).click()
    await expect.poll(() => frame.getAttribute('data-right-drawer'), { timeout: 10_000 }).toBeNull()
    await expect.poll(() => workbench.isVisible(), { timeout: 10_000 }).toBe(false)
    await preview.getByRole('heading', { name: 'Workbench E2E' }).waitFor({ timeout: 10_000 })
    // The drawer's dismissal settles before the document owns the whole
    // frame; measure once it has.
    await expect.poll(async () => {
      const phoneBox = await preview.boundingBox()
      if (phoneBox === null) return Number.POSITIVE_INFINITY
      return Math.max(Math.abs(phoneBox.x), Math.abs(phoneBox.width - 390))
    }, { timeout: 10_000 }).toBeLessThanOrEqual(1)
    await compareGoldenWhenSettled(
      WORKBENCH_PHONE_PREVIEW_EXPECTED,
      () => captureStableAria(page, '[role="region"][aria-label="Workspace file preview"]', scaffold.workspaceCwd),
      MODE,
    )
    // Dismissing the document returns to the conversation; the drawer's next
    // file click reopens a document and dismisses the drawer again.
    await preview.getByRole('button', { name: 'Close file preview' }).click()
    await expect.poll(() => preview.count(), { timeout: 10_000 }).toBe(0)
    expect(await page.getByRole('textbox', { name: 'Message the agent' }).isVisible()).toBe(true)
    await page.getByRole('button', { name: 'Open workspace workbench' }).click()
    await expect.poll(() => frame.getAttribute('data-right-drawer'), { timeout: 10_000 }).toBe('true')
    await navigation.getByRole('button', { name: /tracked\.ts$/ }).click()
    await expect.poll(() => workbench.isVisible(), { timeout: 10_000 }).toBe(false)
    await preview.getByText('export const state = 3', { exact: false }).waitFor({ timeout: 10_000 })

    // An outside write to an open file surfaces in the document: re-clicking
    // the tree row re-reads the tab in place (watch frames or the re-open
    // gesture both land the fresh bytes through the same silent re-read).
    await preview.getByRole('button', { name: 'Close file preview' }).click()
    await expect.poll(() => preview.count(), { timeout: 10_000 }).toBe(0)
    await writeFile(join(workspace, 'tracked.ts'), 'export const state = 4\n')
    await page.getByRole('button', { name: 'Open workspace workbench' }).click()
    await expect.poll(() => frame.getAttribute('data-right-drawer'), { timeout: 10_000 }).toBe('true')
    await navigation.getByRole('button', { name: /tracked\.ts$/ }).click()
    await preview.getByText('export const state = 4', { exact: false }).waitFor({ timeout: 10_000 })

    // A Markdown document opens with its YAML front matter as a key/value
    // table above the body — the way GitHub's file view shows a SKILL.md —
    // and nothing of the block reaches the Markdown renderer.
    await writeFile(join(workspace, 'SKILL.md'), [
      '---',
      'name: lighthouse',
      'description: >-',
      '  Finds the light.',
      '  Keeps it lit.',
      'metadata:',
      '  version: 1.0.0',
      '---',
      '# Lighthouse',
      '',
      'A skill for lighthouses.',
      '',
    ].join('\n'))
    await preview.getByRole('button', { name: 'Close file preview' }).click()
    await expect.poll(() => preview.count(), { timeout: 10_000 }).toBe(0)
    await page.getByRole('button', { name: 'Open workspace workbench' }).click()
    await expect.poll(() => frame.getAttribute('data-right-drawer'), { timeout: 10_000 }).toBe('true')
    const skill = navigation.getByRole('button', { name: /SKILL\.md$/ })
    await skill.waitFor({ timeout: 10_000 })
    await skill.click()
    await expect.poll(() => workbench.isVisible(), { timeout: 10_000 }).toBe(false)
    await preview.getByRole('heading', { level: 1, name: 'Lighthouse' }).waitFor({ timeout: 10_000 })
    const frontMatter = preview.getByRole('table').first()
    await expect.poll(() => frontMatter.getByRole('rowheader').allTextContents(), { timeout: 10_000 })
      .toEqual(['name', 'description', 'metadata'])
    const row = (key: string) => frontMatter.getByRole('rowheader', { name: key, exact: true }).locator('..')
    expect(await row('name').textContent()).toBe('namelighthouse')
    expect(await row('description').textContent()).toBe('descriptionFinds the light. Keeps it lit.')
    await row('metadata').getByRole('columnheader', { name: 'version', exact: true }).waitFor({ timeout: 10_000 })
    expect(await frontMatter.evaluate((table) => {
      const heading = table.parentElement?.querySelector('h1')
      return heading instanceof HTMLElement && (table.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    })).toBe(true)
    expect(await preview.getByRole('separator').count()).toBe(0)
    expect(await preview.getByRole('heading', { level: 2 }).count()).toBe(0)

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it('guards the snapshot inventory', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, [
      'workbench.expected.md', 'workbench-preview.expected.md', 'workbench-phone-preview.expected.md',
    ])
  })
})
