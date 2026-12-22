/**
 * Workbench preview edit + save through the real assembly: an editable family
 * opens on its rendered preview, the Edit mode mounts the composed
 * ui-workspace-editor occupant, a manual save reaches the workspace-file-write
 * Remote, the committed bytes re-encode faithfully (CRLF restore), and the
 * Preview mode shows the saved text. The read-only golden composition lives in
 * the sibling workbench suite; this one composes the default bundle with the
 * editor row enabled.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, beforeAll, afterAll, it } from 'vitest'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { approveEnrollmentRequest, listEnrollmentRequests } from '@deepseek-ai/dsh-authentication-local'
import { fixtureUserPrompts, launchWebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage } from './support.ts'

const execFileAsync = promisify(execFile)
const FIXTURE = fileURLToPath(new URL('./snapshots/lifecycle-chrome/session.jsonl', import.meta.url))
const PROMPT = 'Reply with the single word LIGHTHOUSE and stop.'

let scaffold: Awaited<ReturnType<typeof launchWebScaffold>>
let browser: Browser
let page: Page
let workspaceDir: string

beforeAll(async () => {
  const fixture = await readFile(FIXTURE, 'utf8')
  expect(fixtureUserPrompts(fixture)).toEqual([PROMPT])
  scaffold = await launchWebScaffold({ authentication: 'grant', replayFixture: FIXTURE, paceMs: 5 })
  workspaceDir = join(scaffold.workspaceCwd, 'workspace')
  await mkdir(workspaceDir, { recursive: true })
  // CRLF on disk: the save must restore the original line-ending style.
  await writeFile(join(workspaceDir, 'notes.md'), '# Notes\r\n\r\nDraft body.\r\n', 'utf8')
  await execFileAsync('git', ['init', '-b', 'main', workspaceDir])
  await execFileAsync('git', ['-C', workspaceDir, 'config', 'user.name', 'Edit E2E'])
  await execFileAsync('git', ['-C', workspaceDir, 'config', 'user.email', 'edit@example.invalid'])
  await execFileAsync('git', ['-C', workspaceDir, 'add', '--', 'notes.md'])
  await execFileAsync('git', ['-C', workspaceDir, 'commit', '-m', 'initial'])

  browser = await chromium.launch()
  page = await newEnglishPage(browser, 900)
  await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
  const deviceName = page.getByLabel('设备名称')
  await deviceName.waitFor({ timeout: 30_000 })
  await deviceName.fill('Edit E2E')
  const enrollmentResponse = page.waitForResponse(response => response.url().includes('enroll'))
  await page.getByRole('button', { name: '配对个人设备' }).click()
  await enrollmentResponse.catch(() => {})
  const requests = await listEnrollmentRequests({ dshHome: scaffold.harnessHome })
  expect(requests.length).toBeGreaterThan(0)
  await approveEnrollmentRequest(requests[0]!.id, {
    capabilities: ['harniverse.observe', 'harniverse.operate', 'harniverse.administer', 'harniverse.authorize'],
  }, { dshHome: scaffold.harnessHome })
  await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  await connectFreshWorkspace(page, scaffold.workspaceCwd)
  const settled = scaffold.whenTurnSettled()
  await page.locator('textarea').first().fill(PROMPT)
  await page.locator('textarea').first().press('Enter')
  await settled
  await page.getByText('LIGHTHOUSE', { exact: true }).waitFor({ timeout: 15_000 })
}, 180_000)

afterAll(async () => {
  await browser?.close()
  await scaffold?.close()
})

/** The directory card of the workbench's Files section; the tab row above it carries its own per-document buttons. */
const tree = () => page.getByRole('complementary', { name: 'Workspace workbench' }).locator('[class*="filesTree"]')

it('previews by default, edits through the Edit mode, saves through the workspace-file-write Remote, and previews the saved text', async () => {
  // A wide desktop docks the workbench beside the directory card and the document.
  await page.setViewportSize({ width: 1680, height: 900 })
  await page.getByRole('button', { name: 'Open workspace workbench' }).click()
  const workbench = page.getByRole('complementary', { name: 'Workspace workbench' })
  await workbench.waitFor({ timeout: 15_000 })
  await tree().getByRole('button', { name: /notes\.md$/ }).click()

  // Preview is the default: the rendered Markdown heading, no editor seat.
  const preview = page.getByRole('region', { name: 'Workspace file preview' })
  await preview.getByRole('heading', { name: 'Notes', exact: true }).waitFor({ timeout: 15_000 })
  expect(await page.locator('[data-workspace-editor]').count()).toBe(0)
  const modes = preview.getByRole('group', { name: 'Preview and edit mode' })
  expect(await modes.getByRole('button', { name: 'Preview', exact: true }).getAttribute('aria-pressed')).toBe('true')

  await modes.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.locator('[data-workspace-editor]')
  await editor.waitFor({ timeout: 15_000 })
  await editor.getByText('No changes').waitFor({ timeout: 15_000 })
  const content = editor.locator('.cm-content')
  await content.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.type('# Edited notes\n')
  await editor.getByText('Unsaved changes').waitFor({ timeout: 15_000 })

  // Unsaved edits survive a toggle to Preview, which says it shows the saved version.
  await modes.getByRole('button', { name: 'Preview', exact: true }).click()
  await preview.getByText('Preview shows the saved version; there are unsaved changes').waitFor({ timeout: 15_000 })
  await preview.getByRole('heading', { name: 'Notes', exact: true }).waitFor({ timeout: 15_000 })
  expect(await page.locator('[data-workspace-editor]').count()).toBe(0)
  await modes.getByRole('button', { name: 'Edit', exact: true }).click()
  await editor.getByText('Unsaved changes').waitFor({ timeout: 15_000 })

  await page.getByRole('button', { name: 'Save changes to notes.md' }).click()
  await editor.getByText('No changes').waitFor({ timeout: 15_000 })

  // The save restores the file's original CRLF style byte-for-byte.
  const disk = await readFile(join(workspaceDir, 'notes.md'), 'utf8')
  expect(disk).toBe('# Edited notes\r\n')

  // Preview shows the saved text without reopening the file.
  await modes.getByRole('button', { name: 'Preview', exact: true }).click()
  await preview.getByRole('heading', { name: 'Edited notes', exact: true }).waitFor({ timeout: 15_000 })
  expect(await page.locator('[data-workspace-editor]').count()).toBe(0)
  expect(await preview.getByText('Preview shows the saved version').count()).toBe(0)
}, 120_000)

it('creates files and folders inline from the tree through the workspace-file-write Remote', async () => {
  const workbench = page.getByRole('complementary', { name: 'Workspace workbench' })
  const navigation = workbench.getByRole('tabpanel')
  const preview = page.getByRole('region', { name: 'Workspace file preview' })
  await preview.getByRole('button', { name: 'Close this file' }).click()

  await workbench.getByRole('tab', { name: 'Files', exact: true }).click()
  await workbench.getByRole('button', { name: 'New file' }).click()
  const fileInput = navigation.getByRole('textbox', { name: 'New file name' })
  await fileInput.fill('docs/created.md')
  await fileInput.press('Enter')
  // The created file opens as a tab and the tree reveals it under its new
  // intermediate directory.
  await preview.waitFor({ timeout: 15_000 })
  await workbench.getByRole('tab', { name: 'created.md' }).waitFor({ timeout: 15_000 })
  await tree().getByRole('button', { name: /created\.md$/ }).waitFor({ timeout: 15_000 })

  await workbench.getByRole('button', { name: 'New folder' }).click()
  const folderInput = navigation.getByRole('textbox', { name: 'New folder name' })
  await folderInput.fill('assets')
  await folderInput.press('Enter')
  await tree().getByRole('button', { name: 'assets', exact: true }).waitFor({ timeout: 15_000 })

  // Disk truth: the file is empty, the directory exists.
  expect(await readFile(join(workspaceDir, 'docs/created.md'), 'utf8')).toBe('')
  const { stat } = await import('node:fs/promises')
  expect((await stat(join(workspaceDir, 'assets'))).isDirectory()).toBe(true)

  // An existing name refuses inline with the localized message; Escape leaves.
  await workbench.getByRole('button', { name: 'New folder' }).click()
  const failing = navigation.getByRole('textbox', { name: 'New folder name' })
  await failing.fill('assets')
  await failing.press('Enter')
  await navigation.getByText('An entry with this name already exists', { exact: true }).waitFor({ timeout: 15_000 })
  await failing.press('Escape')
  await expect.poll(() => navigation.getByRole('textbox', { name: 'New folder name' }).count(), { timeout: 10_000 }).toBe(0)
}, 120_000)
