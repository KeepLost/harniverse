// Web e2e scenario: the scheduled-task management surface — the sidebar
// footer trigger (pressed affordance), the center view covering the
// conversation (empty state, create through the drawer with a named rule,
// row verbs pause/resume, prompt edit, delete back to empty), and the exit
// back to the conversation. Zero model calls: the scheduler Remote and the
// storage-domain table carry everything, so a stray stream would fail loud
// on the open llm seam.
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { join } from 'node:path'
import {
  captureStableAria, compareOrRefreshGolden, launchWebScaffold, seedBlankSession, watchConsole, webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { ZH_BROWSER_LOCALE, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/schedule-management', import.meta.url))
const TABLE_EXPECTED = join(SNAPSHOT_DIR, 'table.expected.md')
const SESSION_ID = 'schedule-management-web-e2e'
const MODE = webSnapshotMode()

describe('web e2e: scheduled-task management view', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let harnessHome: string

  beforeAll(async () => {
    harnessHome = await mkdtemp(join(tmpdir(), 'dsh-web-schedule-home-'))
    scaffold = await launchWebScaffold({ harnessHome })
    // Keep a conversation available behind the dashboard.
    const cwd = join(scaffold.workspaceCwd, 'schedule-management')
    await mkdir(cwd, { recursive: true })
    await seedBlankSession(scaffold, SESSION_ID, cwd)
    browser = await chromium.launch()
    const timezoneId = Intl.DateTimeFormat().resolvedOptions().timeZone === 'Asia/Shanghai' ? 'America/New_York' : 'Asia/Shanghai'
    page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE, timezoneId })
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    await rm(harnessHome, { recursive: true, force: true })
    expect(tripwire.warnings).toEqual([])
    expect(tripwire.pageErrors).toEqual([])
  })

  it('opens the dashboard from the sidebar footer above Settings and back', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-open'))
    const trigger = page.getByRole('button', { name: '打开仪表盘' })
    await trigger.waitFor({ timeout: 10_000 })
    // The footer stacks the trigger above the Settings entry.
    const settings = page.getByRole('button', { name: '设置', exact: true })
    expect((await trigger.boundingBox())!.y).toBeLessThan((await settings.boundingBox())!.y)
    expect(await trigger.getAttribute('aria-pressed')).toBe('false')

    await trigger.click()
    const dashboard = page.getByRole('region', { name: '仪表盘' })
    await dashboard.waitFor({ timeout: 10_000 })
    expect(await trigger.getAttribute('aria-pressed')).toBe('true')
    // The schedules tab leads the ring; blank boot: every schedule table is empty.
    expect(await dashboard.getByRole('tab', { name: '定时任务' }).getAttribute('aria-selected')).toBe('true')
    await dashboard.getByText('还没有任何定时任务。').waitFor({ timeout: 10_000 })

    // The exit returns to the conversation and releases the trigger.
    await dashboard.getByRole('button', { name: '返回会话' }).click()
    await page.getByRole('region', { name: '仪表盘' }).waitFor({ state: 'hidden', timeout: 10_000 })
    expect(await trigger.getAttribute('aria-pressed')).toBe('false')
  })

  it('creates a schedule through the drawer and exercises the row verbs', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-crud'))
    const trigger = page.getByRole('button', { name: '打开仪表盘' })
    await trigger.click()
    const dashboard = page.getByRole('region', { name: '仪表盘' })
    await dashboard.waitFor({ timeout: 10_000 })
    const view = dashboard
    await view.getByText('还没有任何定时任务。').waitFor({ timeout: 10_000 })

    // The delayed job exposes the manual action without dispatching during replay.
    await view.getByRole('button', { name: '新建任务' }).click()
    const drawer = page.getByRole('dialog', { name: '新建定时任务' })
    await drawer.waitFor({ timeout: 10_000 })
    await drawer.getByLabel('名称（可选）').fill('未读摘要')
    await drawer.getByLabel('绑定会话').selectOption('job')
    await drawer.getByLabel('指令').fill('整理收件箱并汇总未读')
    await drawer.getByLabel('执行规则').selectOption('after')
    await drawer.getByLabel('延迟（分钟）').fill('30')
    await drawer.getByRole('button', { name: '保存' }).click()
    await drawer.waitFor({ state: 'hidden', timeout: 10_000 })

    const row = view.locator('[data-schedule-row]').first()
    await row.waitFor({ timeout: 10_000 })
    expect(await row.getByText('整理收件箱并汇总未读').isVisible()).toBe(true)
    expect(await row.getByText('每次新建会话').isVisible()).toBe(true)
    expect(scaffold.ctx.scheduler.list()[0]?.target).toEqual({
      kind: 'job', cwd: scaffold.workspaceCwd, preset: 'standard', model: 'default',
    })
    expect(await row.getByText('30 分钟后').isVisible()).toBe(true)
    expect(await row.getByText('运行中').isVisible()).toBe(true)

    // Normalize the per-run schedule id and calendar date before comparing:
    // both vary between record and replay runs.
    const scheduleId = ((await row.locator('td').first().textContent()) ?? '').trim()
    const snapshot = (await captureStableAria(page, '[aria-label="定时任务"]', scaffold.workspaceCwd))
      .split(scheduleId).join('{{scheduleId}}')
      .replace(/\d{4}\/\d{1,2}\/\d{1,2}/g, '{{date}}')
    await compareOrRefreshGolden(TABLE_EXPECTED, snapshot, MODE)

    const search = view.getByRole('searchbox', { name: '搜索名称、指令或 ID' })
    await search.fill('其他任务')
    await view.getByText('没有匹配的任务。').waitFor({ timeout: 10_000 })
    await search.fill('摘要')
    await row.getByText('未读摘要').waitFor({ timeout: 10_000 })
    await search.clear()

    await row.getByRole('button', { name: '复制' }).click()
    expect(await drawer.getByLabel('指令').inputValue()).toBe('整理收件箱并汇总未读')
    await drawer.getByLabel('名称（可选）').fill('摘要副本')
    await drawer.getByRole('button', { name: '保存' }).click()
    const copy = view.locator('[data-schedule-row]').filter({ hasText: '摘要副本' })
    await copy.waitFor({ timeout: 10_000 })
    expect(scaffold.ctx.scheduler.list()).toHaveLength(2)
    await copy.getByRole('button', { name: '删除' }).click()
    await copy.waitFor({ state: 'hidden', timeout: 10_000 })
    await row.getByText('未读摘要').waitFor({ timeout: 10_000 })
    expect(scaffold.ctx.scheduler.list().map(record => record.name)).toEqual(['未读摘要'])

    // Pause and resume flip the status vocabulary in place.
    await row.getByRole('button', { name: '暂停' }).click()
    await expect.poll(async () => row.getByText('已暂停').isVisible(), { timeout: 10_000 }).toBe(true)
    expect(await row.getByText('恢复时重算').isVisible()).toBe(true)
    await row.getByRole('button', { name: '恢复' }).click()
    await expect.poll(async () => row.getByText('运行中').isVisible(), { timeout: 10_000 }).toBe(true)

    // Edit the prompt through the drawer; the row shows the new text.
    await row.getByRole('button', { name: '编辑' }).click()
    const editDrawer = page.getByRole('dialog', { name: '编辑定时任务' })
    await editDrawer.waitFor({ timeout: 10_000 })
    await editDrawer.getByRole('button', { name: '投递历史' }).click()
    await editDrawer.getByText('暂无执行').waitFor({ timeout: 10_000 })
    await editDrawer.getByLabel('指令').fill('整理收件箱并汇总未读（修订）')
    await editDrawer.getByRole('button', { name: '保存' }).click()
    await editDrawer.waitFor({ state: 'hidden', timeout: 10_000 })
    await expect.poll(async () => row.getByText('整理收件箱并汇总未读（修订）').isVisible(), { timeout: 10_000 }).toBe(true)

    // Delete returns the view to the empty state.
    await row.getByRole('button', { name: '删除' }).click()
    await view.getByText('还没有任何定时任务。').waitFor({ timeout: 10_000 })
    await view.getByRole('button', { name: '返回会话' }).click()
    await page.getByRole('region', { name: '仪表盘' }).waitFor({ state: 'hidden', timeout: 10_000 })
  })

  it('defaults to the Host clock, then saves selected weekdays in the explicitly chosen browser zone', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-schedule-calendar'))
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone
    const browserZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
    expect(browserZone).not.toBe(host)
    await page.getByRole('button', { name: '打开仪表盘' }).click()
    await page.getByRole('button', { name: '新建任务' }).click()
    const drawer = page.getByRole('dialog', { name: '新建定时任务' })
    await drawer.getByLabel('指令').fill('检查上游更新')
    await drawer.getByLabel('执行规则').selectOption('daily')
    const zone = drawer.getByRole('combobox', { name: '时区', exact: true })
    expect(await zone.inputValue()).toBe('system')
    expect(await zone.locator('option:checked').textContent()).toContain(host)
    await drawer.getByLabel('当地时间').fill('09:30')
    await drawer.getByRole('button', { name: '预览未来三次' }).click()
    const preview = drawer.locator('ol > li')
    await expect.poll(() => preview.count(), { timeout: 10_000 }).toBe(3)
    for (const slot of await preview.allTextContents()) {
      expect(slot).toContain(`09:30:00 · ${host}`)
      expect(slot).toContain(`浏览器时区 · ${browserZone}`)
    }
    expect(scaffold.ctx.scheduler.list()).toHaveLength(0)
    await drawer.getByLabel('执行规则').selectOption('weekly')
    await drawer.getByRole('button', { name: '周末', exact: true }).click()
    await drawer.getByRole('button', { name: '周一', exact: true }).click()
    const selectedDays = await captureStableAria(page, '[role="dialog"] fieldset', scaffold.workspaceCwd)
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'weekdays.expected.md'), selectedDays, MODE)
    await zone.selectOption('browser')
    // Keep this real calendar delivery safely in the future in every runner zone.
    const time = new Date(Date.now() + 3_600_000).toLocaleTimeString('en-GB', { timeZone: browserZone, hour: '2-digit', minute: '2-digit' })
    await drawer.getByLabel('当地时间').fill(time)
    await drawer.getByRole('button', { name: '保存' }).click()
    const row = page.locator('[data-schedule-row]').first()
    await row.getByText(`周一 周六 周日 ${time} · ${browserZone}`).waitFor({ timeout: 10_000 })
    const saved = scaffold.ctx.scheduler.list()[0]!
    expect(saved.rule).toEqual({ kind: 'weekly', weekdays: [1, 6, 7], time, timeZone: browserZone })
    await row.getByRole('button', { name: '编辑' }).click()
    const edit = page.getByRole('dialog', { name: '编辑定时任务' })
    const editedZone = edit.getByRole('combobox', { name: '时区', exact: true })
    expect(await editedZone.inputValue()).toBe(browserZone)
    await edit.getByLabel('执行规则').selectOption('daily')
    await editedZone.selectOption('system')
    const hostTime = new Date(Date.now() + 3_600_000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    await edit.getByLabel('当地时间').fill(hostTime)
    await edit.getByRole('button', { name: '保存' }).click()
    await row.getByText(`每日 ${hostTime} · ${host}`).waitFor({ timeout: 10_000 })
    expect(scaffold.ctx.scheduler.list()[0]?.rule).toEqual({ kind: 'weekly', weekdays: [1, 2, 3, 4, 5, 6, 7], time: hostTime, timeZone: host })
    await row.getByRole('button', { name: '删除' }).click()
    await page.getByText('还没有任何定时任务。').waitFor({ timeout: 10_000 })
    await page.getByRole('button', { name: '返回会话' }).click()
  })

  it('keeps the UTC instant of a zoned one-shot when saving only a prompt change', async () => {
    await page.getByRole('button', { name: '打开仪表盘' }).click()
    await page.getByRole('button', { name: '新建任务' }).click()
    const drawer = page.getByRole('dialog', { name: '新建定时任务' })
    await drawer.getByLabel('指令').fill('检查日程')
    await drawer.getByLabel('执行规则').selectOption('at')
    await drawer.getByRole('combobox', { name: '时区', exact: true }).selectOption('Asia/Tokyo')
    await drawer.getByLabel('执行时间').fill('2099-01-04T09:30')
    await drawer.getByRole('button', { name: '保存' }).click()
    const row = page.locator('[data-schedule-row]').first()
    await row.getByRole('button', { name: '编辑' }).click()
    const edit = page.getByRole('dialog', { name: '编辑定时任务' })
    expect(await edit.getByLabel('执行时间').inputValue()).toBe('2099-01-04T09:30')
    await edit.getByLabel('指令').fill('修订后的日程')
    await edit.getByRole('button', { name: '保存' }).click()
    await row.getByText('修订后的日程').waitFor({ timeout: 10_000 })
    expect(scaffold.ctx.scheduler.list()[0]).toMatchObject({
      rule: { kind: 'at', at: '2099-01-04T00:30:00.000Z', timeZone: 'Asia/Tokyo' },
      nextDue: Date.parse('2099-01-04T00:30Z'),
    })
    await row.getByRole('button', { name: '删除' }).click()
    await page.getByText('还没有任何定时任务。').waitFor({ timeout: 10_000 })
  })
})
