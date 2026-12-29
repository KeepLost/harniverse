/** Electron owns presentation and one local child; all business UI and capabilities belong to the Host. */
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Tray } from 'electron'
import { pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { desktopIconBitmap } from './branding.ts'
import { createDesktopUpdates } from './update-native.ts'
import { createDesktopCommandManager } from './command-native.ts'
import type { DesktopUpdates } from './update.ts'
import type { DesktopCommandManager } from './command-management.ts'
import {
  assertShellSender, DESKTOP_IPC, parseConnectionProfile, quitWarning, validateHostUrl,
  type AuthWebReply, type ConnectionProfile, type DirectorySelection, type RendererAuthority, type ShellActivity, type ShellState,
} from './ipc.ts'
import { installFileActions } from './file-actions.ts'
import { shellCopy } from './locale.ts'
import { DesktopFatalRecovery } from './fatal-recovery.ts'
import { pruneCrashReports, RendererConsoleTail, writeCrashReport, type CrashReportApp, type CrashReportSource } from './crash-report.ts'

/** Ready data stays in the main process; the URL may contain a short-lived browser bootstrap. */
export interface DesktopHostReady { url: string; authWeb?: string }

/** The process adapter owns actual-exit settlement and the authenticated Host control channel. */
export interface OwnedDesktopHost {
  start(): Promise<DesktopHostReady>
  stop(): Promise<void>
  /** Whether the owned process has actually closed, including unclean exits. */
  hasClosed?(): boolean
  activity(): Promise<ShellActivity>
  enroll(publicKey: string): Promise<{ grant: { id: string; name: string } }>
  updateTasks?(action: 'inspect' | 'lock' | 'unlock'): Promise<ShellActivity>
}

/** Native dialogs are callbacks on the owned child, never arbitrary renderer commands. */
export interface OwnedHostCallbacks {
  onFailure(error: Error): void
  pickDirectory(): Promise<DirectorySelection>
  pickFile(request: { title?: string; defaultDirectory?: string }): Promise<DirectorySelection>
}

/** Distribution paths and the owned-process factory are main-process configuration. */
export interface DesktopShellOptions {
  createOwnedHost(callbacks: OwnedHostCallbacks, environment: NodeJS.ProcessEnv): OwnedDesktopHost
  /** Environment for owned Host children; one shared login-shell read, awaited before each spawn. */
  hostEnvironment?: Promise<NodeJS.ProcessEnv>
  rendererPath: string
  preloadPath: string
  updates?: Pick<DesktopUpdates, 'install' | 'recover'>
  /** Native menu dialog for the terminal `dsh` command; defaults to the installed application's registration. */
  commands?: Pick<DesktopCommandManager, 'show'>
}

interface Connection {
  profile: ConnectionProfile
  host?: OwnedDesktopHost
  origin?: string
  webUrl?: string
  failed: boolean
  bootstrap: 'available' | 'enrolling' | 'approved' | 'complete'
  stopping?: boolean
}

/** Facts of this Desktop process recorded in every crash report header. */
function crashReportApp(): CrashReportApp {
  return {
    name: app.name, version: app.getVersion(), platform: process.platform, arch: process.arch,
    electron: process.versions.electron, node: process.versions.node, locale: app.getLocale(),
  }
}

/**
 * Start the sole application instance after Electron is ready.
 * @param options - trusted distribution paths and owned Host adapter.
 * @returns the active shell, or undefined when another process owns the instance lock.
 */
export async function launchDesktopShell(options: DesktopShellOptions): Promise<DesktopShell | undefined> {
  app.setName('dsh-harniverse')
  app.setAppUserModelId('com.keeplost.harniverse')
  // Platform-conventional logs directory (macOS ~/Library/Logs/<name>, otherwise under userData);
  // set before ready so the first fatal report already resolves under it.
  app.setAppLogsPath()
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return undefined
  }
  await app.whenReady()
  const shell = new DesktopShell(options)
  try {
    await shell.start()
  } catch (error) {
    // The entry point exits this process immediately after the rejection; the
    // report is all the fatal record this path keeps.
    await writeCrashReport(app.getPath('logs'), {
      source: 'main', phase: 'startup', error, rendererConsole: [], app: crashReportApp(), time: new Date(),
    })
    throw error
  }
  return shell
}

/** One window, one active Host, and serialized process ownership transitions. */
export class DesktopShell {
  private window: BrowserWindow | undefined
  private tray: Tray | undefined
  private connection: Connection | undefined
  private authority: RendererAuthority | undefined
  private state: ShellState = { phase: 'disconnected', activity: { status: 'unknown' } }
  private operation: Promise<void> = Promise.resolve()
  private quitPending: Promise<void> | undefined
  private quitting = false
  private picking = false
  private updating = false
  private updates: Pick<DesktopUpdates, 'install' | 'recover'> | undefined
  private readonly commands: Pick<DesktopCommandManager, 'show'>
  private partition = 'persist:harniverse-owned'
  private readonly securedSessions = new WeakSet<Electron.Session>()
  /** Error-level console output of the primary window, attached to crash reports. */
  private readonly rendererConsole = new RendererConsoleTail()
  /** Whether the connected Host had reached ready; crash reports phase on it. */
  private backendReady = false
  /** Set while a recovery-chosen exit is tearing the application down. */
  private shuttingDown = false
  private readonly fatal: DesktopFatalRecovery

  constructor(private readonly options: DesktopShellOptions) {
    this.commands = options.commands ?? createDesktopCommandManager({
      messages: () => this.copy,
      show: messageOptions => dialog.showMessageBox(messageOptions),
      isInstalling: () => this.updating,
      isQuitting: () => this.quitting,
    })
    this.fatal = new DesktopFatalRecovery({
      messages: () => this.copy,
      show: messageOptions => dialog.showMessageBox(messageOptions),
      stop: () => {
        this.shuttingDown = true
        return this.stopOwned(true)
      },
      exit: () => { this.quitFromRecovery() },
      restart: () => { app.relaunch(); this.quitFromRecovery() },
      writeReport: (error, source) => this.persistCrashReport(error, source),
    })
  }

  /** Locale-picked copy for dialogs, menus, and surfaced state messages. */
  private get copy(): ReturnType<typeof shellCopy> {
    return shellCopy(app.getLocale())
  }

  /** Create the shell window and retained tray after Electron readiness. */
  async start(): Promise<void> {
    void pruneCrashReports(app.getPath('logs'))
    this.registerIpc()
    this.createTray()
    await this.showLauncher()
    const updates = this.options.updates ?? createDesktopUpdates()
    try { await updates.recover(); this.updates = updates }
    catch { dialog.showErrorBox(this.copy.updateRecoveryTitle, this.copy.updateRecoveryBody) }
    this.refreshMenu()
    app.on('activate', () => { this.show() })
    app.on('second-instance', () => { this.show() })
    app.on('window-all-closed', () => { /* The retained tray owns the application's background lifetime. */ })
    app.on('before-quit', (event) => {
      if (this.quitting) return
      event.preventDefault()
      void this.requestQuit()
    })
  }

  /** Reveal the sole window from the tray or another launch. */
  show(): void {
    const window = this.window
    if (window === undefined || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }

  /**
   * Connect only after any existing owned child has completed teardown.
   * @param input - connection profile from the shell page.
   * @returns completion of loading the shared authenticated Web app.
   */
  connect(input: unknown): Promise<void> {
    const profile = parseConnectionProfile(input)
    return this.serialize(async () => { await this.connectNow(profile) })
  }

  /** Return to the connection page after an activity-aware disconnect. */
  disconnect(): Promise<void> {
    return this.serialize(async () => {
      if (!await this.confirmStop('Disconnect')) return
      await this.stopOwned(true)
      this.connection = undefined
      this.state = { phase: 'disconnected', activity: { status: 'unknown' } }
      await this.showLauncher()
    })
  }

  /** Confirm possible work interruption, settle only the owned child, then quit. */
  requestQuit(): Promise<void> {
    if (this.quitPending !== undefined) return this.quitPending
    this.quitPending = this.serialize(async () => {
      if (!await this.confirmStop('Quit')) return
      await this.stopOwned(true)
      this.quitting = true
      this.tray?.destroy()
      app.quit()
    }).catch(async () => {
      await dialog.showMessageBox({ type: 'error', title: 'Harniverse', message: this.copy.stopFailedMessage, detail: this.copy.stopFailedDetail, buttons: [this.copy.ok] })
    }).finally(() => { this.quitPending = undefined })
    return this.quitPending
  }

  /** Native-menu update selection never accepts a renderer path or executable command. */
  installUpdate(): Promise<void> {
    return this.serialize(async () => {
      const updates = this.updates
      if (updates === undefined || this.quitting) throw new Error('Updates are unavailable in this launch.')
      const connection = this.connection
      const host = connection?.host
      const updateTasks = host?.updateTasks?.bind(host)
      if (host !== undefined && updateTasks === undefined) throw new Error('The local Host does not support safe update admission control.')
      this.updating = true
      this.refreshMenu()
      try {
        await updates.install({
          host: updateTasks === undefined ? undefined : {
            updateTasks,
            stop: () => this.stopOwned(),
          },
          detach: async () => {
            this.connection = undefined
            this.backendReady = false
            this.state = { phase: 'disconnected', activity: { status: 'unknown' } }
            await this.showLauncher()
          },
          restore: async () => {
            // This callback is admitted only after the old owned child's stop promise fulfills.
            if (host === undefined) return
            this.connection = undefined
            this.updating = false
            await this.connectNow({ kind: 'local' })
          },
          finish: () => {
            this.quitting = true
            this.tray?.destroy()
            app.quit()
            return Promise.resolve()
          },
        })
      } finally { this.updating = false; this.refreshMenu() }
    })
  }

  private serialize(action: () => Promise<void>): Promise<void> {
    const next = this.operation.then(action)
    this.operation = next.catch(() => { /* A rejected transition must not block a later explicit retry. */ })
    return next
  }

  private connectionUsable(connection: Connection): boolean {
    return connection === this.connection && !connection.failed && !connection.stopping && !this.quitting && !this.updating
  }

  private connectionFailed(connection: Connection): boolean {
    return connection.failed
  }

  private async connectNow(profile: ConnectionProfile): Promise<void> {
    if (this.quitting) throw new Error('The shell is quitting.')
    if (this.connection !== undefined) throw new Error('Disconnect the current Host before connecting another.')
    const connection: Connection = { profile, failed: false, bootstrap: 'available' }
    this.connection = connection
    this.state = { phase: 'connecting', profile, ownership: profile.kind === 'local' ? 'owned' : 'external', activity: { status: 'unknown' } }
    try {
      let webUrl: string
      if (profile.kind === 'local') {
        const environment = await (this.options.hostEnvironment ?? Promise.resolve(process.env))
        connection.host = this.options.createOwnedHost({
          onFailure: (error: Error) => { this.hostFailed(connection, error) },
          pickDirectory: () => this.showDirectoryPicker(connection),
          pickFile: request => this.showFilePicker(connection, request),
        }, environment)
        const ready = await connection.host.start()
        const origin = new URL(validateHostUrl(ready.url)).origin
        if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)) throw new Error('Owned Host must bind loopback.')
        webUrl = ready.authWeb ?? ready.url
        const authenticated = new URL(webUrl)
        if (authenticated.origin !== origin || authenticated.username !== '' || authenticated.password !== '') throw new Error('Invalid browser bootstrap origin.')
        connection.origin = origin
      } else {
        webUrl = profile.url
        connection.origin = new URL(webUrl).origin
      }
      if (this.connectionFailed(connection)) throw new Error(this.copy.errorStartupStopped)
      connection.webUrl = `${connection.origin}/`
      const partition = profile.kind === 'local' ? 'persist:harniverse-owned'
        : `persist:harniverse-external-${createHash('sha256').update(connection.origin).digest('hex')}`
      this.ensureWindow(partition)
      this.authority = { kind: 'web', origin: connection.origin }
      const window = this.window
      if (window !== undefined) await this.loadWindow(window, webUrl)
      if (this.connectionFailed(connection)) throw new Error(this.copy.errorStartupStopped)
      this.state = { ...this.state, phase: 'ready' }
      this.backendReady = true
      this.refreshMenu()
      this.show()
    } catch (error) {
      connection.failed = true
      this.backendReady = false
      if (profile.kind === 'local') {
        // An owned Host that cannot reach ready is a fatal application failure:
        // the recovery dialog owns the outcome instead of the connection page.
        this.reportFatal(error, 'host')
        throw new Error(this.copy.errorRetryAfterFailure)
      }
      this.state = { ...this.state, phase: 'failed', message: this.copy.stateConnectionFailed, activity: { status: 'unknown' } }
      await this.showLauncher()
      // Ownership remains attached until stop settles, including failed startup.
      throw new Error(this.copy.errorRetryAfterFailure)
    }
  }

  private hostFailed(connection: Connection, error: Error): void {
    if (connection !== this.connection || connection.stopping || this.quitting) return
    connection.failed = true
    this.backendReady = false
    this.state = { ...this.state, phase: 'failed', activity: { status: 'unknown' }, message: this.copy.stateHostStopped }
    this.reportFatal(error, 'host')
  }

  private async stopOwned(allowUncleanExit = false): Promise<void> {
    const connection = this.connection
    if (connection?.host === undefined) return
    connection.stopping = true
    try { await connection.host.stop() }
    catch {
      // Explicit quit/disconnect can release a dead child; updates require acknowledged clean exit.
      if (!allowUncleanExit || connection.host.hasClosed?.() !== true) {
        throw new Error('The local Host did not finish stopping. It remains attached for retry.')
      }
    }
    finally { connection.stopping = false }
  }

  private async confirmStop(action: 'Quit' | 'Disconnect'): Promise<boolean> {
    const connection = this.connection
    if (connection === undefined) return true
    let activity: ShellActivity = { status: 'unknown' }
    if (connection.host !== undefined && !connection.failed) {
      try { activity = await connection.host.activity() } catch { /* Unavailable observation requires a conservative warning. */ }
    }
    this.state = { ...this.state, activity }
    const warning = quitWarning(connection.profile.kind === 'local' ? 'owned' : 'external', activity, this.copy)
    if (warning === undefined) return true
    this.show()
    const actionLabel = action === 'Quit' ? this.copy.actionQuit : this.copy.actionDisconnect
    const result = await dialog.showMessageBox({
      type: 'warning', title: 'Harniverse', message: this.copy.quitMessage.replace('{action}', actionLabel), detail: warning,
      buttons: [this.copy.keepRunning, actionLabel], defaultId: 0, cancelId: 0, noLink: true,
    })
    return result.response === 1
  }

  private async showDirectoryPicker(connection: Connection): Promise<DirectorySelection> {
    if (connection !== this.connection || connection.profile.kind !== 'local' || connection.host === undefined
      || connection.failed || connection.stopping || this.quitting || this.updating || this.picking || this.state.phase !== 'ready') {
      throw new Error('Native directory selection requires the active local Host.')
    }
    const window = this.window
    if (window === undefined || window.isDestroyed()) throw new Error('The desktop window is unavailable.')
    this.picking = true
    try {
      const selection = await dialog.showOpenDialog(window, { title: this.copy.chooseWorkspace, properties: ['openDirectory', 'createDirectory'] })
      if (!this.connectionUsable(connection) || selection.canceled || selection.filePaths[0] === undefined) return { kind: 'cancelled' }
      return { kind: 'selected', path: selection.filePaths[0] }
    } finally { this.picking = false }
  }

  private async showFilePicker(connection: Connection, request: { title?: string; defaultDirectory?: string }):
  Promise<DirectorySelection> {
    if (connection !== this.connection || connection.profile.kind !== 'local' || connection.host === undefined
      || connection.failed || connection.stopping || this.quitting || this.updating || this.picking
      || this.state.phase !== 'ready') {
      throw new Error('Native file selection requires the active local Host.')
    }
    const window = this.window
    if (window === undefined || window.isDestroyed()) throw new Error('The desktop window is unavailable.')
    this.picking = true
    try {
      const selection = await dialog.showOpenDialog(window, {
        title: request.title ?? this.copy.chooseFile,
        properties: ['openFile'],
        ...(request.defaultDirectory === undefined ? {} : { defaultPath: request.defaultDirectory }),
      })
      if (!this.connectionUsable(connection) || selection.canceled || selection.filePaths[0] === undefined) return { kind: 'cancelled' }
      return { kind: 'selected', path: selection.filePaths[0] }
    } finally { this.picking = false }
  }

  private registerIpc(): void {
    // Trusted-window original-file operations for the owned app page; the
    // module owns its will-download chain and validates each event's sender.
    installFileActions(
      (event) => {
        const window = this.window
        const authority = this.authority
        if (window === undefined || authority === undefined || authority.kind !== 'web') throw new Error('Desktop file operations are unavailable in this page.')
        assertShellSender(event, window.webContents, authority)
        return window
      },
      () => this.connection?.origin,
    )
    const handle = (channel: string, audience: 'shell' | 'web', action: (...args: unknown[]) => unknown) => {
      ipcMain.handle(channel, (event, ...args: unknown[]) => {
        const owner = this.window?.webContents
        const authority = this.authority
        if (owner === undefined || authority === undefined || authority.kind !== audience) throw new Error('Desktop operation is unavailable in this page.')
        assertShellSender(event, owner, authority)
        return action(...args)
      })
    }
    handle(DESKTOP_IPC.state, 'shell', () => this.state)
    handle(DESKTOP_IPC.connect, 'shell', (...args) => {
      if (args.length !== 1) throw new Error('Expected one connection profile.')
      return this.connect(args[0])
    })
    handle(DESKTOP_IPC.disconnect, 'shell', () => this.disconnect())
    handle(DESKTOP_IPC.quit, 'shell', () => this.requestQuit())
    handle(DESKTOP_IPC.authWeb, 'web', async (...args): Promise<AuthWebReply> => {
      const input = args[0]
      if (args.length !== 1 || typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('Invalid browser bootstrap request.')
      const request = input as Record<string, unknown>
      const connection = this.connection
      if (connection?.profile.kind !== 'local' || connection.host === undefined || connection.failed || connection.stopping || this.quitting || this.updating) return { kind: 'ordinary' }
      if (request.kind === 'inspect' && Object.keys(request).length === 1) return { kind: connection.bootstrap === 'available' ? 'enroll' : 'ordinary' }
      if (request.kind === 'complete' && Object.keys(request).length === 1 && connection.bootstrap === 'approved') {
        connection.bootstrap = 'complete'
        await this.serialize(async () => {
          const origin = connection.origin
          const window = this.window
          if (!this.connectionUsable(connection) || connection.webUrl === undefined || origin === undefined || window === undefined) return
          this.authority = { kind: 'web', origin }
          await this.loadWindow(window, connection.webUrl)
        })
        return { kind: 'ordinary' }
      }
      if (request.kind !== 'enroll' || Object.keys(request).length !== 2 || typeof request.publicKey !== 'string'
        || request.publicKey.length > 512 || !/^[A-Za-z0-9_-]+$/u.test(request.publicKey) || connection.bootstrap !== 'available') throw new Error('Browser bootstrap is unavailable.')
      connection.bootstrap = 'enrolling'
      let result: { grant: { id: string; name: string } }
      try { result = await connection.host.enroll(request.publicKey) }
      catch { throw new Error('Desktop browser enrollment failed. Use the Host authentication page or reconnect.') }
      if (!this.connectionUsable(connection)) throw new Error('The Host connection changed during enrollment.')
      connection.bootstrap = 'approved'
      return { kind: 'approved', grantId: result.grant.id, name: result.grant.name }
    })
    handle(DESKTOP_IPC.pickDirectory, 'web', async (...args): Promise<DirectorySelection> => {
      if (args.length !== 0) throw new Error('Directory selection does not accept a path.')
      const connection = this.connection
      if (connection?.profile.kind !== 'local' || connection.host === undefined || connection.failed || connection.stopping || this.updating || this.state.phase !== 'ready') {
        throw new Error('Use the connected Host directory picker for this connection.')
      }
      const rpcId = randomUUID()
      const origin = connection.origin
      const window = this.window
      if (origin === undefined || window === undefined || window.isDestroyed()) throw new Error('The desktop window is unavailable.')
      const response = await window.webContents.session.fetch(`${origin}/api/host.pickDirectory`, {
        method: 'POST', credentials: 'include', redirect: 'error',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ type: 'client-request', rpcId, method: 'host.pickDirectory', payload: {} }),
      })
      if (!response.ok) throw new Error('The Host did not authorize directory selection. Refresh authentication and retry.')
      const result: unknown = await response.json()
      if (typeof result !== 'object' || result === null || !('rpcId' in result) || result.rpcId !== rpcId
        || !('result' in result) || typeof result.result !== 'object' || result.result === null
        || !('ok' in result.result) || result.result.ok !== true || !('value' in result.result)
        || typeof result.result.value !== 'object' || result.result.value === null || !('path' in result.result.value)) {
        throw new Error('The Host could not select a directory.')
      }
      const path = result.result.value.path
      if (path !== null && typeof path !== 'string') throw new Error('Invalid Host directory selection.')
      if (!this.connectionUsable(connection)) return { kind: 'cancelled' }
      return path === null ? { kind: 'cancelled' } : { kind: 'selected', path }
    })
  }

  /**
   * Load a URL without trusting loadURL's promise alone: Electron ties that
   * promise to the first navigation's did-finish-load, and a navigation
   * replaced mid-load (the warm-session authentication redirect a reconnect
   * performs) never settles it — observed as a fully-booted yet inert shell
   * until the outer smoke kill. The main frame reaching the target origin
   * settles success; a main-frame load failure or the deadline rejects so the
   * failure and retry paths stay reachable.
   * @param window - the sole shell window whose main frame navigates.
   * @param url - absolute URL to load.
   * @param deadlineMs - load budget; the launcher and loopback Host are local.
   */
  private loadWindow(window: BrowserWindow, url: string, deadlineMs = 60_000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const done = (error: Error | undefined): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        window.webContents.removeListener('did-navigate', navigated)
        window.webContents.removeListener('did-fail-load', failed)
        if (error === undefined) resolve()
        else reject(error)
      }
      const navigated = (_event: Electron.Event, location: string): void => {
        try {
          if (new URL(location).origin === new URL(url).origin) done(undefined)
        } catch { /* An unparseable location cannot prove arrival. */ }
      }
      const failed = (_event: Electron.Event, code: number, description: string, target: string, isMainFrame: boolean): void => {
        if (isMainFrame) done(new Error(`Window failed to load ${target} (${String(code)}: ${description}).`))
      }
      const timer = setTimeout(() => { done(new Error(`Window did not load ${url} within ${String(deadlineMs)}ms.`)) }, deadlineMs)
      window.webContents.on('did-navigate', navigated)
      window.webContents.on('did-fail-load', failed)
      void window.loadURL(url).then(() => { done(undefined) }, (error: unknown) => {
        done(error instanceof Error ? error : new Error(`Window navigation to ${url} failed.`))
      })
    })
  }

  private async showLauncher(): Promise<void> {
    const window = this.ensureWindow()
    const url = pathToFileURL(this.options.rendererPath).href
    this.authority = { kind: 'shell', url }
    await this.loadWindow(window, url)
    this.refreshMenu()
    this.show()
  }

  private ensureWindow(partition = this.partition): BrowserWindow {
    if (partition !== this.partition) {
      this.authority = undefined
      this.window?.destroy()
      this.window = undefined
      this.partition = partition
    }
    if (this.window === undefined || this.window.isDestroyed()) {
      const window = new BrowserWindow({
        width: 1200, height: 840, minWidth: 720, minHeight: 540, show: false, title: 'Harniverse',
        icon: nativeImage.createFromBitmap(desktopIconBitmap(256, 'bgra'), { width: 256, height: 256 }),
        webPreferences: {
          preload: this.options.preloadPath, contextIsolation: true, sandbox: true,
          nodeIntegration: false, webSecurity: true, allowRunningInsecureContent: false,
          webviewTag: false, partition, devTools: true,
        },
      })
      this.window = window
      this.secureWindow(window)
    }
    return this.window
  }

  private secureWindow(window: BrowserWindow): void {
    const contents = window.webContents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const permitNavigation = (event: { preventDefault(): void }, target: string) => {
      const authority = this.authority
      let allowed = false
      if (authority?.kind === 'shell') allowed = target === authority.url
      if (authority?.kind === 'web') {
        try {
          const url = new URL(target)
          allowed = ['https:', 'http:'].includes(url.protocol) && url.origin === authority.origin && url.username === '' && url.password === ''
        } catch { /* Invalid navigation targets are denied. */ }
      }
      if (!allowed) event.preventDefault()
    }
    contents.on('will-navigate', permitNavigation)
    contents.on('will-redirect', permitNavigation)
    contents.on('will-attach-webview', (event) => { event.preventDefault() })
    contents.on('console-message', (details) => {
      if (details.level !== 'error') return
      this.rendererConsole.push(`${details.sourceId}:${String(details.lineNumber)} ${details.message}`)
    })
    contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      // -3 is the aborted navigation of a superseded load or teardown.
      if (isMainFrame && code !== -3 && !this.quitting && !window.isDestroyed()) {
        this.reportFatal(new Error(`Desktop page failed to load: ${url} (${String(code)}: ${description})`), 'renderer')
      }
    })
    if (!this.securedSessions.has(contents.session)) {
      this.securedSessions.add(contents.session)
      // Voice input is the one media consumer: the microphone is granted only
      // while the window shows the connected Host's loopback Web origin, so
      // the renderer shell (file origin) and any future page stay denied.
      contents.session.setPermissionRequestHandler((requesting, permission, callback) => {
        callback(permission === 'media' && this.isLoopbackWebAuthority(requesting.getURL()))
      })
      contents.session.setPermissionCheckHandler((_checking, permission, requestingOrigin) =>
        permission === 'media' && this.isLoopbackWebAuthority(requestingOrigin))
      contents.session.on('will-download', (event) => { event.preventDefault() })
    }
    window.on('close', (event) => {
      if (this.quitting || this.tray === undefined || this.tray.isDestroyed()) return
      event.preventDefault()
      window.hide()
    })
    contents.on('render-process-gone', (_event, details) => {
      if (this.quitting || window !== this.window) return
      this.reportFatal(new Error(`Desktop renderer exited: ${details.reason}`), 'renderer')
    })
    contents.on('unresponsive', () => { this.tray?.setToolTip(this.copy.tooltipUnresponsive) })
    contents.on('responsive', () => { this.tray?.setToolTip('Harniverse') })
  }

  /** Whether a page URL belongs to the connected Host's loopback Web origin. */
  private isLoopbackWebAuthority(pageUrl: string): boolean {
    const authority = this.authority
    if (authority?.kind !== 'web') return false
    let parsed: URL
    try {
      parsed = new URL(pageUrl)
    } catch {
      return false
    }
    if (parsed.origin !== authority.origin) return false
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
  }

  private createTray(): void {
    const image = nativeImage.createFromBitmap(desktopIconBitmap(18, 'bgra'), { width: 18, height: 18 })
    if (image.isEmpty()) throw new Error('The desktop tray icon could not be created.')
    image.setTemplateImage(process.platform === 'darwin')
    this.tray = new Tray(image)
    this.tray.setToolTip('Harniverse')
    this.tray.on('click', () => { this.show() })
    this.refreshMenu()
  }

  private refreshMenu(): void {
    if (this.quitting) return
    const safe = (action: () => Promise<void>) => () => {
      void action().catch(() => { dialog.showErrorBox('Harniverse', this.copy.menuOperationFailed) })
    }
    const items: Electron.MenuItemConstructorOptions[] = [
      { label: this.copy.menuShow, click: () => { this.show() } },
      {
        label: this.copy.menuOpenApp,
        enabled: this.connection?.webUrl !== undefined && !this.connection.failed,
        click: safe(() => this.serialize(async () => {
          const connection = this.connection
          if (connection?.webUrl === undefined || connection.origin === undefined || connection.failed) return
          this.authority = { kind: 'web', origin: connection.origin }
          const window = this.window
          if (window !== undefined) await this.loadWindow(window, connection.webUrl)
          this.state = { ...this.state, phase: 'ready' }
          this.show()
        })),
      },
      { label: this.copy.menuSettings, click: safe(() => this.serialize(() => this.showLauncher())) },
      { label: this.copy.disconnectButton, enabled: this.connection !== undefined, click: safe(() => this.disconnect()) },
      { label: this.copy.menuInstallUpdate, enabled: this.updates !== undefined && !this.updating, click: () => {
        void this.installUpdate().catch((error: unknown) => {
          dialog.showErrorBox(this.copy.updateTitle, error instanceof Error ? error.message : this.copy.updateFailed)
        })
      } },
      { label: this.copy.menuManageCommand, click: safe(() => this.commands.show()) },
      { type: 'separator' },
      { label: this.copy.quitButton, click: () => { void this.requestQuit() } },
    ]
    this.tray?.setContextMenu(Menu.buildFromTemplate(items))
    // Packaged DevTools for the main window: hidden menu roles keep the role's
    // platform accelerator and F12 reachable without a visible entry; win32
    // drops the visible application menu entirely, matching the tray-owned shell.
    const devToolsItems: Electron.MenuItemConstructorOptions[] = [
      { role: 'toggleDevTools', visible: false },
      { role: 'toggleDevTools', visible: false, accelerator: 'F12' },
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(process.platform === 'win32' ? devToolsItems
      : [{ label: 'Harniverse', submenu: [...items, ...devToolsItems] }, { role: 'editMenu' }]))
  }

  private reportFatal(error: unknown, source: CrashReportSource): void {
    console.error(error)
    if (this.shuttingDown) {
      // No dialog during shutdown, but the report still records what failed on the way out.
      void this.persistCrashReport(error, source)
      return
    }
    void this.fatal.report(error, source).catch(() => { app.exit(1) })
  }

  private persistCrashReport(error: unknown, source: CrashReportSource): Promise<string | undefined> {
    return writeCrashReport(app.getPath('logs'), {
      source,
      phase: this.backendReady ? 'running' : 'startup',
      error,
      rendererConsole: this.rendererConsole.snapshot(),
      app: crashReportApp(),
      time: new Date(),
    })
  }

  private quitFromRecovery(): void {
    this.quitting = true
    this.tray?.destroy()
    app.quit()
  }
}
