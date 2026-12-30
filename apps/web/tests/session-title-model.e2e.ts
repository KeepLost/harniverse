// Web e2e scenario: the session title generation card in Plugins settings —
// the fixed-model selector over the real wire down to `$DSH_HOME/settings.yaml`
// and back to the composed default. Zero model calls: the title plugin is
// mounted but no message is sent, so there is no fixture and a stray stream
// would fail loud on the open llm seam.
import { readFile } from 'node:fs/promises'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  launchWebScaffold, watchConsole, type WebScaffold,
} from './scaffold.ts'
import { ZH_BROWSER_LOCALE, saveFailureShot } from './support.ts'

describe('web e2e: session title model card', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ sessionTitleLlm: true })
    browser = await chromium.launch()
    page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE })
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  /** The settings document as the Host has written it so far. */
  async function settingsDocument(): Promise<string> {
    return readFile(join(scaffold.harnessHome, 'settings.yaml'), 'utf8').catch(() => '')
  }

  /** The `session-title-llm` mapping of the settings document: its line and the indented block below it. */
  async function titleSection(): Promise<string> {
    const lines = (await settingsDocument()).split('\n')
    const start = lines.findIndex(line => line.startsWith('session-title-llm:'))
    if (start < 0) return ''
    const end = lines.findIndex((line, index) => index > start && line !== '' && !line.startsWith(' '))
    return lines.slice(start, end < 0 ? undefined : end).join('\n')
  }

  async function openTitleCard() {
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '设置' })
    await dialog.waitFor({ timeout: 10_000 })
    await dialog.getByRole('button', { name: '插件', exact: true }).click()
    await expect
      .poll(() => dialog.getByRole('button', { name: '插件', exact: true }).getAttribute('aria-current'), { timeout: 5_000 })
      .toBe('true')
    await expect
      .poll(() => dialog.getByRole('tab', { name: '插件配置', exact: true }).getAttribute('aria-selected'), { timeout: 5_000 })
      .toBe('true')
    await dialog.getByText('会话标题生成', { exact: true }).waitFor({ timeout: 10_000 })
    await dialog.getByText('会话标题生成', { exact: true }).click()
    const select = dialog.getByLabel('标题模型')
    await select.waitFor({ timeout: 10_000 })
    return { dialog, select }
  }

  it('offers following the session model and stores one fixed model as a pair', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-title-model'))
    const { dialog, select } = await openTitleCard()

    // The composed default: no fixed model, so the selector follows the session.
    expect(await select.inputValue()).toBe('')
    expect(await select.locator('option').allTextContents()).toContain('跟随当前会话模型')
    expect(await settingsDocument()).not.toContain('session-title-llm')

    // The keyless deployment still lists its composed routes, so a fixed model
    // can be staged even though no adapter answers.
    const fixed = select.locator('option[value]:not([value=""])')
    expect(await fixed.count()).toBeGreaterThan(0)
    const value = (await fixed.first().getAttribute('value'))!
    await select.selectOption(value)
    await select.blur()

    const save = dialog.getByRole('button', { name: '保存', exact: true })
    await expect.poll(() => save.isEnabled(), { timeout: 5_000 }).toBe(true)
    await save.click()

    const [provider, model] = JSON.parse(value) as [string, string]
    await expect.poll(async () => (await titleSection()).includes('provider:'), { timeout: 10_000 }).toBe(true)
    expect(await titleSection()).toContain(`provider: ${provider}`)
    expect(await titleSection()).toContain(`model: ${model}`)
    await expect.poll(() => dialog.getByText('已覆盖', { exact: true }).count(), { timeout: 5_000 }).toBeGreaterThan(0)

    // Restore the composed default: the pair leaves the document together.
    await dialog.getByRole('button', { name: '恢复默认' }).click()
    await expect.poll(() => select.inputValue(), { timeout: 5_000 }).toBe('')
    await save.click()
    // The section may survive as an empty mapping; the pair must not.
    await expect.poll(async () => /provider:|model:/.test(await titleSection()), { timeout: 10_000 }).toBe(false)
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)
})
