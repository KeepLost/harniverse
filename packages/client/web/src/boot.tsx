/**
 * Web shell boot kernel — the face consumed by the apps/web entry. Everything
 * here is machinery that cannot itself be a loader entry, and none of it
 * value-imports a plugin package (shell self-sufficiency rule: the
 * loading page must work while — especially when — plugins fail). The one
 * sanctioned exception is the modules package (bootstrap
 * identity): the module system cannot arrive through itself, so its class
 * and its client-half wrapper are shell-bundled and the kernel adopts its
 * plugin entry once cordis is up.
 *
 * AppWebEntry.run(), module face first, then plugin face: parse
 * `window.__DSH_BOOT__` into the two-view BootManifest (wire boundary)
 * → build the module system over the module-view rows → render the loading
 * page → load the graph's revision-addressed bootstrap script in parallel with mounting the
 * vendored cordis Loader (`internal` contract injection BEFORE any entry exists —
 * the bare-import fallback in tree.import must never run in a browser) →
 * await factory registration, THEN adopt the modules entry and create one
 * loader entry per plugin-view row plus the shell-own app-shell assembly
 * entry → loader.await() + a full fiber sweep (all ACTIVE, else fail
 * listing who/what/which service) → flip the settled signal so AppRoot
 * switches to the real UI in one pass.
 *
 * Entry creation waits for graph factory registration: materialization runs
 * synchronous cross-package require edges (e.g. locale → runtime/client) that
 * fiber inject waiting cannot protect — a bundle's factory must be
 * registered before any dependent entry materializes. If the aggregate is
 * stale or incomplete, the `immediately` rows retain the original per-bundle
 * barrier and entry imports own the remaining fail-loud arrivals.
 *
 * Composition lives in the host graph; the shell makes zero composition
 * decisions (the app-shell assembly is itself a graph entry, the only
 * shell-own module registered with the module system).
 */
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { createRoot, type Root } from 'react-dom/client'
import * as ModulesClient from '@deepseek-ai/dsh-client-modules/client'
import AuthenticationService from '@deepseek-ai/dsh-client-authentication'
import type { ClientAuthentication } from '@deepseek-ai/dsh-client-authentication'
import {
  ClientModuleSystem, parseBootManifest,
  type BootManifest, type ClientModuleSystemOptions, type DshWindow,
} from '@deepseek-ai/dsh-client-modules/client'
import * as AppShell from './app-shell.ts'
import { APP_SHELL_ID } from './app-shell.ts'
import { AppRoot } from './AppRoot.tsx'
import { waitForBrowserAuthentication } from './AuthenticationGate.tsx'
import { getStaticModules } from './seed.ts'
import { STATE_LABELS, createLoaderStatusStore, createSignal } from './loader-status.ts'
import { markStartup, measureStartup } from './startup-timing.ts'
// document.css first: base.css's sheets read its tokens.
import './document.css'
import './base.css'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Runtime signal that startup's core Session/Workspace reads have settled.
     * @mode emit
     */
    'runtime/startup-core-settled'(): void
  }
}

/** Module transport hook the shell passes through (jsdom tests replace the <script> path). */
export type BootSeams = Pick<ClientModuleSystemOptions, 'loadBundle'>

/**
 * The modules package's own graph row id. The kernel adopts that entry
 * itself (its wrapper is statically registered — shell-bundled code, never
 * fetched), so the plugin-row loop must skip it: the vendored Group.create
 * does not deduplicate by name, and a second fiber would provide 'modules'
 * twice.
 */
const MODULES_ID = '@deepseek-ai/dsh-client-modules'
const AUTHENTICATION_ID = '@deepseek-ai/dsh-client-authentication'

/**
 * The web shell kernel: mounts the loading page into a DOM element and runs
 * the two-stage boot over the host graph. Fields hold only what must exist
 * before cordis does — the parsed manifest, the module system, and the
 * loading-page UI handles; everything else lives in plugins.
 */
export class AppWebEntry {
  private readonly el: HTMLElement
  private readonly seams: BootSeams | undefined
  private readonly status = createLoaderStatusStore()
  private readonly settled = createSignal(false)
  private readonly error = createSignal<string | undefined>(undefined)
  // Assigned by run() before any private method or settled-gated closure reads them.
  private ctx!: Context
  private modules!: ClientModuleSystem
  private manifest!: BootManifest
  private root: Root | undefined
  private authenticationRenewal: ClientAuthentication | undefined
  private readonly transferredAuthentication: ClientAuthentication | undefined

  /**
   * Hold the mount point; all work happens in {@link run}.
   * @param el - mount point (the app's #root).
   * @param seams - Optional module transport overrides for test environments.
   */
  constructor(el: HTMLElement, seams?: BootSeams, transferredAuthentication?: ClientAuthentication) {
    this.el = el
    this.seams = seams
    this.transferredAuthentication = transferredAuthentication
  }

  /**
   * Run the boot chain to settlement. Boot-chain failures resolve (not
   * reject): the loading page stays up and renders the failure report (the
   * fail-loud surface the kernel owns). Rejects only when the boot manifest
   * is missing or malformed — there is nothing to boot against.
   * @returns resolves once the UI settled or the failure report rendered.
   */
  async run(): Promise<void> {
    this.root = createRoot(this.el)
    markStartup('boot-start')
    this.authenticationRenewal = this.transferredAuthentication ?? await waitForBrowserAuthentication(this.root)
    markStartup('auth-complete')
    measureStartup('auth-total', 'boot-start', 'auth-complete')
    this.manifest = parseBootManifest((globalThis as DshWindow).__DSH_BOOT__)

    this.modules = new ClientModuleSystem({
      modules: this.manifest.modules,
      bootstrapUrl: this.manifest.bootstrapUrl,
      deferredBootstrapUrl: this.manifest.deferredBootstrapUrl,
      staticModules: getStaticModules(),
      authentication: this.authenticationRenewal,
      ...this.seams,
    })
    // Static entries adopt bootstrap infrastructure and assemble the shell;
    // business factories arrive through the Host-authored plugin graph.
    this.modules.registerStatic(APP_SHELL_ID, AppShell)
    const authentication = this.authenticationRenewal
    this.modules.registerStatic(AUTHENTICATION_ID, {
      apply: (ctx: Context) => { new AuthenticationService(ctx, authentication) },
    })
    // Adoption handoff, supply side: register the modules
    // package's own client half under its bare package name (= graph row id
    // = entry name — a suffixed key would miss the statics branch and
    // trigger a real fetch), and put the instance on the kernel slot the
    // wrapper's apply reads to provide ctx.modules.
    this.modules.registerStatic(MODULES_ID, ModulesClient)
    ;(globalThis as DshWindow).__DSH_MODULES__ = this.modules

    this.root.render(
      <AppRoot
        settled={this.settled}
        status={this.status}
        error={this.error}
        renderApp={() => {
          const shell = this.ctx.get('appShell')
          // Unreachable after a clean settle (the app-shell entry is in every graph).
          if (shell === undefined) throw new Error('web boot: appShell service missing after settled')
          return shell.renderApp()
        }}
      />,
    )

    // The graph aggregate registers all factories in parallel with Loader
    // mounting; runPluginBoot awaits it before creating entries.
    this.ctx = new Context()
    // Deferred entries can issue their own RPCs. Do not start them while the
    // selected session is still fetching its first history page; the runtime
    // emits this after that page has become the interactive session window.
    const startupCoreSettled = new Promise<void>((resolve) => {
      this.ctx.on('runtime/startup-core-settled', resolve)
    })
    const prefetching = this.prefetchGraph()
    try {
      await this.runPluginBoot(prefetching)
      this.settled.set(true)
      void this.runDeferredPluginBoot(startupCoreSettled)
    } catch (reason) {
      // Stay on the loading page; surface the sweep report (fail loud).
      console.error(reason)
      this.error.set(reason instanceof Error ? reason.message : String(reason))
    }
  }

  /** Unmount the shell (loading page or settled UI). */
  dispose(): void {
    void this.authenticationRenewal?.stop()
    this.authenticationRenewal = undefined
    this.root?.unmount()
  }

  /** Register critical graph factories through one bootstrap script. */
  private async prefetchGraph(): Promise<void> {
    try {
      markStartup('bootstrap-start')
      await this.modules.prefetchGraph()
      markStartup('bootstrap-end')
      measureStartup('bootstrap', 'bootstrap-start', 'bootstrap-end')
    } catch {
      await Promise.all(this.manifest.plugins
        .filter(row => row.immediately)
        .map(row => this.modules.prefetch(row.id).catch(() => {
          // Entry import retries this row and owns the loud failure.
        })))
    }
  }

  /** Load non-critical factories and entries without delaying first paint. */
  private async runDeferredPluginBoot(startupCoreSettled: Promise<void>): Promise<void> {
    try {
      await startupCoreSettled
      const deferred = this.manifest.plugins.filter(row => row.startup === 'deferred').map(row => row.id)
      try {
        await this.modules.prefetchDeferredGraph()
      } catch {
        // Preserve the existing per-bundle recovery path if the aggregate
        // deferred artifact is unavailable or incomplete.
        await Promise.all(deferred.map(id => this.modules.prefetch(id).catch(() => {})))
      }
      await Promise.all(deferred.map(async (name) => {
        this.status.set(name, 'loading')
        const id = await this.ctx.loader.create({ name })
        if (this.ctx.loader.resolve(id).fiber === undefined) this.status.set(name, 'failed')
      }))
      await this.ctx.loader.await()
    } catch (reason) {
      // Deferred capabilities must report their own failure without taking down
      // an already interactive shell or weakening the protected route.
      console.warn('web boot: deferred plugin loading failed', reason)
    }
  }

  /** Plugin face: mount the Loader, inject the `internal` contract, adopt modules, create the graph entries, settle, sweep. */
  private async runPluginBoot(prefetching: Promise<void>): Promise<void> {
    const ctx = this.ctx
    await ctx.plugin(Loader)
    const loader = ctx.loader
    // Inject the module system BEFORE any entry exists: tree.import falls back
    // to a bare dynamic import when internal is undefined, which in a browser
    // is a guaranteed loud failure — correct as a tripwire, never as a path.
    loader.internal = this.modules as never

    // Status projection: AppRoot displays fiber truth. Every internal/status
    // transition under an entry re-projects that entry's row from its ROOT
    // fiber (child plugin fibers share the same entry).
    ctx.on('internal/status', (fiber) => {
      const entry = fiber.entry
      if (entry === undefined || entry.fiber === undefined) return
      this.status.set(entry.options.name, STATE_LABELS[entry.fiber.state])
    })

    // Barrier before any entry exists: aggregate registration normally covers
    // every factory; its fallback covers the synchronous infrastructure edges.
    await prefetching
    markStartup('critical-entry-start')

    // Adoption handoff, plugin side: the modules entry is created first —
    // its wrapper apply reads the kernel slot and provides ctx.modules (the
    // provide lives on the plugin face; see MODULES_ID for why the row loop
    // must then skip it).
    const rows = [
      AUTHENTICATION_ID,
      MODULES_ID,
      ...this.manifest.plugins
        .filter(row => row.startup !== 'deferred')
        .map(row => row.id)
        .filter(id => id !== MODULES_ID && id !== AUTHENTICATION_ID),
      APP_SHELL_ID,
    ]
    // Entry creation order carries no semantics (fiber inject waiting owns
    // activation order); creating concurrently lets non-prefetched bundle
    // loads parallelize. The app-shell assembly entry is appended by the
    // kernel: it is shell-own code (host graph rows are all plugin bundles),
    // and mounting the assembly is not a composition decision — it rides the
    // same entry lifecycle so the sweep and status cover it uniformly.
    await Promise.all(rows.map(async (name) => {
      this.status.set(name, 'loading')
      const id = await loader.create({ name })
      // A failed import leaves the entry fiberless (Entry._init logs and
      // returns); project it as failed — no fiber means no status event.
      if (loader.resolve(id).fiber === undefined) {
        this.status.set(name, 'failed')
      }
    }))

    await loader.await()
    this.assertEntriesActive()
    markStartup('critical-entry-end')
    measureStartup('critical-entry', 'critical-entry-start', 'critical-entry-end')
  }

  /**
   * Sweep every loader entry after the tree quiesced: an entry without a
   * fiber failed its import; a fiber not ACTIVE is FAILED (apply threw) or
   * PENDING (a required service never arrived — cordis inject waiting has no
   * timeout, so this sweep is the fail-loud compensation).
   */
  private assertEntriesActive(): void {
    const ctx = this.ctx
    const failures: string[] = []
    for (const entry of ctx.loader.entries()) {
      const name = entry.options.name
      if (entry.fiber === undefined) {
        failures.push(`${name}: import failed (see console for the import error)`)
        continue
      }
      const state = STATE_LABELS[entry.fiber.state]
      if (state === 'active') continue
      if (state === 'pending') {
        const missing = Object.keys(entry.fiber.inject).filter(service => ctx.get(service) === undefined)
        failures.push(`${name}: pending (waiting for service${missing.length === 1 ? '' : 's'}: ${missing.join(', ') || 'unknown'})`)
      } else {
        failures.push(`${name}: ${state}`)
      }
    }
    if (failures.length > 0) {
      throw new Error(`web boot: ${String(failures.length)} entr${failures.length === 1 ? 'y' : 'ies'} did not activate\n${failures.join('\n')}`)
    }
  }
}
