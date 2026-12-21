// Web e2e scenario: the instance network management tab — a real owner device
// creates the network on this home, registers and releases a business address,
// issues and revokes a rule, and the tab shows each committed revision; a
// second device without the administer capability is refused. Zero model calls:
// the network Remote and the storage-domain records carry everything.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, BrowserContext, Page } from 'playwright'
import { chromium } from 'playwright'
import { approveEnrollmentRequest, listEnrollmentRequests } from '@deepseek-ai/dsh-authentication-local'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { captureStableAria, compareGoldenWhenSettled, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { ZH_BROWSER_LOCALE, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/network-admin', import.meta.url))
const OVERLAY = fileURLToPath(new URL('./network-admin.overlay.yml', import.meta.url))
const PANEL = '[aria-label="实例网络面板"]'
const ENDPOINT = 'https://api.example'

describe('web e2e: the instance network management tab', () => {
  let scaffold: WebScaffold
  let harnessHome: string
  let browser: Browser
  let owner: BrowserContext
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const mode = webSnapshotMode()

  /** Bring a fresh device through the enrollment card and approve it out of band with the given capabilities. */
  async function enroll(context: BrowserContext, name: string, capabilities: readonly string[]): Promise<Page> {
    const device = await context.newPage()
    await device.goto(scaffold.baseUrl, { waitUntil: 'load' })
    const input = device.getByLabel('设备名称')
    await input.waitFor({ timeout: 30_000 })
    await input.fill(name)
    const enrollment = device.waitForResponse(response => new URL(response.url()).pathname === '/auth/enrollment' && response.request().method() === 'POST')
    await device.getByRole('button', { name: '配对个人设备' }).click()
    expect((await enrollment).status()).toBe(202)
    const requests = await listEnrollmentRequests({ dshHome: harnessHome })
    const request = requests.find(entry => entry.name === name)
    if (request === undefined) throw new Error(`the enrollment of ${name} did not reach the provider`)
    const exchange = device.waitForResponse(response => new URL(response.url()).pathname === '/auth/exchange')
    await approveEnrollmentRequest(request.id, { capabilities: capabilities as never }, { dshHome: harnessHome })
    expect((await exchange).status()).toBe(200)
    await device.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    return device
  }

  /** Open the dashboard and select the instance network tab; the panel is the region it renders. */
  async function openTab(device: Page): Promise<void> {
    await device.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await device.getByRole('button', { name: '打开仪表盘' }).click()
    await device.getByRole('tab', { name: '实例网络' }).click()
    await device.locator(PANEL).waitFor({ timeout: 10_000 })
  }

  beforeAll(async () => {
    harnessHome = await mkdtemp(join(tmpdir(), 'dsh-web-network-admin-home-'))
    scaffold = await launchWebScaffold({ authentication: 'grant', harnessHome, extraOverlayPath: OVERLAY })
    browser = await chromium.launch()
    owner = await browser.newContext({ viewport: { width: 1680, height: 1400 }, locale: ZH_BROWSER_LOCALE })
    // The provider admits the first active Grant only with the capability to approve the devices that follow.
    page = await enroll(owner, '网络管理员', ['harniverse.observe', 'harniverse.operate', 'harniverse.administer', 'harniverse.authorize'])
    tripwire = watchConsole(page)
  }, 180_000)

  afterAll(async () => {
    await owner?.close()
    await browser?.close()
    await scaffold?.close()
    await rm(harnessHome, { recursive: true, force: true })
    expect(tripwire?.warnings).toEqual([])
    expect(tripwire?.pageErrors).toEqual([])
  })

  it('shows an unbound home, then creates the network on it as the owner device', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-network-admin-create'))
    await openTab(page)
    const panel = page.locator(PANEL)
    await panel.getByText('本 home 未加入任何网络。创建网络会把本 home 注册为一个新实例网络的根。').waitFor({ timeout: 10_000 })
    await panel.getByRole('button', { name: '在本 home 上创建网络' }).click()
    await panel.getByRole('button', { name: '确认创建' }).click()
    const status = panel.getByRole('region', { name: '权威状态', exact: true })
    await status.waitFor({ timeout: 10_000 })
    await expect.poll(async () => (await status.textContent()) ?? '').toContain('正常')
    // The one node is the root itself; no queue or transfer service is mounted in this composition.
    const nodes = panel.getByRole('region', { name: '节点', exact: true })
    expect(await nodes.getByRole('row').count()).toBe(2)
    await expect.poll(async () => (await nodes.textContent()) ?? '').toContain('根')
    expect((await panel.getByRole('region', { name: '队列', exact: true }).textContent()) ?? '').toContain('未挂载队列服务。')
  }, 60_000)

  it('registers a business address, issues and revokes a rule, and releases the address, each under a new revision', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-network-admin-relations'))
    const panel = page.locator(PANEL)
    const endpoints = panel.getByRole('region', { name: '端点', exact: true })
    await endpoints.getByLabel('端点地址').fill(ENDPOINT)
    await endpoints.getByRole('button', { name: '注册' }).click()
    await expect.poll(async () => (await endpoints.textContent()) ?? '', { timeout: 10_000 }).toContain(ENDPOINT)

    const rules = panel.getByRole('region', { name: '规则', exact: true })
    await rules.getByLabel('queue.read', { exact: true }).check()
    await rules.getByRole('button', { name: '签发规则' }).click()
    await expect.poll(async () => (await rules.textContent()) ?? '', { timeout: 10_000 }).toContain('queue.read')
    const revoke = rules.getByRole('button', { name: '撤销规则' })
    await revoke.waitFor({ timeout: 10_000 })
    await revoke.click()
    await rules.getByLabel('原因').fill('试点结束')
    await rules.getByRole('button', { name: '确认撤销' }).click()
    await expect.poll(async () => (await rules.textContent()) ?? '', { timeout: 10_000 }).toMatch(/\d{4}-\d{2}-\d{2}T/u)

    await endpoints.getByLabel('要释放的端点').fill(ENDPOINT)
    await endpoints.getByLabel('释放原因').fill('停用')
    await endpoints.getByRole('button', { name: '释放' }).click()
    // Four decisions stand after the seed: the registration, the rule, its revocation, and the release.
    const status = panel.getByRole('region', { name: '权威状态', exact: true })
    await expect.poll(async () => (await status.textContent()) ?? '', { timeout: 10_000 }).toMatch(/已提交修订\s*4/u)
    await expect.poll(async () => panel.getByRole('button', { name: '刷新' }).isEnabled(), { timeout: 10_000 }).toBe(true)
    // The network's own ids and the clock of every record vary between runs.
    const capture = async (): Promise<string> => (await captureStableAria(page, PANEL, scaffold.workspaceCwd))
      .replace(/\b[0-9a-f]{8}\b/gu, '{{id8}}')
      .replace(/\d{4}-\d{2}-\d{2}T\{\{clock\}\}Z/gu, '{{instant}}')
    await compareGoldenWhenSettled(join(SNAPSHOT_DIR, 'ui.expected.md'), capture, mode)
  }, 60_000)

  it('refuses a device that holds no administer capability, as the gateway judges it', async () => {
    const reader = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: ZH_BROWSER_LOCALE })
    try {
      await enroll(reader, '只读同事', ['harniverse.observe', 'harniverse.operate'])
      const overview = (context: BrowserContext): Promise<number> => context.request.post(`${scaffold.baseUrl}/api/network/overview`, {
        data: { type: 'client-request', rpcId: 'network-admin-e2e', method: 'network/overview', payload: { args: {} } },
      }).then(response => response.status())
      expect(await overview(owner)).toBe(200)
      expect(await overview(reader)).toBe(403)
    } finally {
      await reader.close()
    }
  }, 120_000)
})
