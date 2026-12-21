import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Built-artifact smoke for the first generated Remote: plain Node boots the
 * Host and Browser bundle handoffs, then crosses the shared `/api` HTTP route.
 */

const packageDir = fileURLToPath(new URL('..', import.meta.url))
const root = resolve(packageDir, '../../..')
const artifact = (path: string): string => join(root, path)
const artifactUrl = (path: string): string => pathToFileURL(artifact(path)).href

const requiredArtifacts = [
  'packages/client/authentication/lib/index.js',
  'packages/client/connection/lib/client.js',
  'packages/client/connection/lib/index.js',
  'packages/auth/authentication/lib/index.js',
  'packages/api/remotes/lib/client.js',
  'packages/core/agent/lib/index.js',
  'packages/core/session/lib/index.js',
  'packages/goal/goal/lib/index.js',
  'packages/goal/goal/lib/typert.host.js',
  'packages/api/gateway/lib/client.js',
  'packages/api/gateway/lib/index.js',
  'packages/typert/registry/lib/client.js',
  'packages/typert/registry/lib/index.js',
].every(path => existsSync(artifact(path)))

describe.skipIf(!requiredArtifacts)('Goal Remote built LIB chain', () => {
  it('runs root and Agent-scoped calls through generated bundles and real HTTP', async () => {
    const urls = Object.fromEntries(Object.entries({
      agent: 'packages/core/agent/lib/index.js',
      authentication: 'packages/auth/authentication/lib/index.js',
      clientAuthentication: 'packages/client/authentication/lib/index.js',
      apiGatewayClient: 'packages/api/gateway/lib/client.js',
      apiGatewayHost: 'packages/api/gateway/lib/index.js',
      connectionClient: 'packages/client/connection/lib/client.js',
      connectionHost: 'packages/client/connection/lib/index.js',
      goal: 'packages/goal/goal/lib/index.js',
      goalTypert: 'packages/goal/goal/lib/typert.host.js',
      registryClient: 'packages/typert/registry/lib/client.js',
      registryHost: 'packages/typert/registry/lib/index.js',
      remotesClient: 'packages/api/remotes/lib/client.js',
      session: 'packages/core/session/lib/index.js',
    }).map(([key, path]) => [key, artifactUrl(path)]))
    const script = `
      import { createServer } from 'node:http'
      import * as cordis from '@deepseek-ai/cordis'

      const urls = ${JSON.stringify(urls)}
      const { Context } = cordis
      const { default: AgentRegistry } = await import(urls.agent)
      const { ALL_AUTHENTICATION_CAPABILITIES } = await import(urls.authentication)
      const { default: BrowserAuthenticationService, BrowserAuthentication } = await import(urls.clientAuthentication)
      const connectionHost = await import(urls.connectionHost)
      const { default: TypertRemoteService } = await import(urls.apiGatewayHost)
      const { default: GoalService } = await import(urls.goal)
      const { TYPERT } = await import(urls.goalTypert)
      const { default: TypertRegistry } = await import(urls.registryHost)
      const { Session, SessionId } = await import(urls.session)

      const routes = []
      const upgrades = []
      const host = new Context()
      host.provide('webServer', {
        register(route) {
          routes.push(route)
          return () => { routes.splice(routes.indexOf(route), 1) }
        },
        registerUpgrade(route) {
          upgrades.push(route)
          return () => { upgrades.splice(upgrades.indexOf(route), 1) }
        },
        tapIndex() { return () => {} },
        port: 0,
        host: '127.0.0.1',
        protocol: 'http:',
      })
      host.provide('authentication', {
        mode: 'bypass',
        authenticate() {
          return Promise.resolve({
            kind: 'accepted',
            principal: { kind: 'bypass', capabilities: ALL_AUTHENTICATION_CAPABILITIES },
          })
        },
        status() { return Promise.resolve({ mode: 'bypass', sealed: false }) },
        createBrowserSession() { return Promise.resolve({ kind: 'rejected', reason: 'invalid-credential' }) },
        requestEnrollment() { return Promise.reject(new Error('not implemented')) },
        enrollmentStatus() { return Promise.resolve(undefined) },
        listPendingEnrollments() { return Promise.resolve([]) },
        approveEnrollment() { return Promise.reject(new Error('not implemented')) },
        listGrants() { return Promise.resolve([]) },
        revokeGrant() { return Promise.resolve() },
        createChallenge() { return Promise.resolve({ kind: 'rejected', reason: 'invalid-grant' }) },
        exchangeAccessToken() { return Promise.resolve({ kind: 'rejected', reason: 'invalid-grant' }) },
        issueEmergencyAccessToken() { return Promise.resolve({ kind: 'rejected', reason: 'invalid-grant' }) },
        revokeBrowserSession() {},
      })
      await host.plugin({ inject: connectionHost.inject, apply: connectionHost.apply })
      await host.plugin(TypertRegistry)
      await host.plugin(AgentRegistry)
      await host.plugin(TypertRemoteService)
      await host.plugin(GoalService)
      host.typert.register(TYPERT)

      const makeAgent = rawId => {
        const session = new Session(SessionId(rawId))
        return {
          id: session.id,
          options: {},
          session,
          ctx: host.extend(),
          status: 'idle',
          acceptsNextStep: false,
          send() {},
          updateInbox() { return 'not-found' },
          followup() {},
          steer() { return { outcome: Promise.resolve({ status: 'rejected' }) } },
          inject(input) { session.append('user/message', input, { surfaceOp: 'append' }) },
          reserveTurnAdmission() {},
          cancel() {},
          whenIdle() { return Promise.resolve() },
        }
      }
      const rootAgent = makeAgent('built-root-agent')
      const scopedAgent = makeAgent('built-scoped-agent')
      host.agents.register(rootAgent)
      host.agents.register(scopedAgent)

      const apiRoutes = routes.filter(route => route.kind === 'prefix' && route.path === '/api')
      if (apiRoutes.length !== 1) {
        throw new Error('Connection did not register exactly one /api route')
      }
      const apiRoute = apiRoutes[0]
      const server = createServer((request, response) => { void apiRoute.handler(request, response) })
      await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('HTTP server has no TCP address')
      const origin = 'http://127.0.0.1:' + String(address.port)

      const handoffs = new Map()
      globalThis.window = Object.assign(new EventTarget(), {
        location: { origin },
        __ModuleLoader__: {
          load(handoff) { handoffs.set(handoff.id, handoff) },
        },
      })
      globalThis.document = new EventTarget()
      globalThis.location = { hostname: '127.0.0.1', origin, search: '' }
      await import(urls.registryClient)
      await import(urls.connectionClient)
      await import(urls.apiGatewayClient)
      await import(urls.remotesClient)

      const instantiate = id => {
        const handoff = handoffs.get(id)
        if (handoff === undefined) throw new Error('missing Client bundle handoff ' + id)
        return handoff.factory(specifier => {
          if (specifier === '@deepseek-ai/cordis') return cordis
          throw new Error('unexpected Client external ' + specifier)
        })
      }
      const client = new Context()
      await client.plugin(BrowserAuthenticationService, new BrowserAuthentication({ mode: 'bypass' })).await()
      for (const id of [
        '@deepseek-ai/dsh-typert-registry',
        '@deepseek-ai/dsh-client-connection',
        '@deepseek-ai/dsh-api-gateway',
        '@deepseek-ai/dsh-api-remotes',
      ]) {
        const plugin = instantiate(id)
        await client.plugin({ inject: plugin.inject, apply: plugin.apply })
      }
      client.typert.contexts.registerClient('agent', {
        identity: candidate => 'builtAgentId' in candidate ? candidate.builtAgentId : undefined,
      })

      let invalidRejected = false
      try {
        await client.remote.goals.create(rootAgent.id, { objective: 1 })
      } catch {
        invalidRejected = true
      }
      // Every generated method resolves to the RemoteResult envelope; the
      // business values below are what the assertions pin.
      const rootResult = await client.remote.goals.create(rootAgent.id, { objective: 'root goal' })
      const rootEdit = await client.remote.goals.edit(
        rootAgent.id,
        rootResult.value.ref,
        { objective: 'edited root goal' },
      )
      const agentContext = client.extend({ builtAgentId: scopedAgent.id })
      const scopedResult = await agentContext.remote.goals.create({ objective: 'scoped goal', maxGoalRounds: 3 })
      const result = {
        invalidRejected,
        rootResult: rootResult.value,
        rootEdit: rootEdit.value,
        scopedResult: scopedResult.value,
        rootGoal: host.goals.get(rootAgent)?.objective,
        scopedGoal: host.goals.get(scopedAgent)?.objective,
        rootEvents: rootAgent.session.events.length,
        scopedEvents: scopedAgent.session.events.length,
      }

      await client.fiber.dispose()
      await new Promise((resolveClose, rejectClose) => server.close(error => {
        if (error === undefined) resolveClose()
        else rejectClose(error)
      }))
      await host.fiber.dispose()
      console.log(JSON.stringify(result))
    `

    const result = await runPlainNode(script)
    expect(result.exitCode, `stderr:\n${result.stderr}`).toBe(0)
    const output = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as {
      invalidRejected: boolean
      rootResult: { ref: { id: string; revision: number } }
      rootEdit: { objective: string; revision: number }
      scopedResult: { ref: { id: string; revision: number } }
      rootGoal: string
      scopedGoal: string
      rootEvents: number
      scopedEvents: number
    }
    expect(output).toMatchObject({
      invalidRejected: true,
      rootResult: { ref: { revision: 1 } },
      rootEdit: { objective: 'edited root goal', revision: 2 },
      scopedResult: { ref: { revision: 1 } },
      rootGoal: 'edited root goal',
      scopedGoal: 'scoped goal',
      rootEvents: 2,
      scopedEvents: 1,
    })
    expect(output.rootResult.ref.id).toMatch(/^goal-/)
    expect(output.scopedResult.ref.id).toMatch(/^goal-/)
  }, 60_000)

  it('mounts the full client Remote roster without a method/namespace collision', async () => {
    // The assembly mounts every generated Remote behind one hand-maintained
    // `$mount` roster. Two regressions live here and nowhere else:
    //   - a namespace missing from the roster leaves its client plugin pending
    //     on `remote.<namespace>` forever (the UI just never appears);
    //   - a Remote method whose name equals the namespace Service it projects
    //     onto aborts the whole assembly at load time.
    // Both are descriptor-validation outcomes, so they only surface by mounting
    // the real bundles.
    const urls = Object.fromEntries(Object.entries({
      apiGatewayClient: 'packages/api/gateway/lib/client.js',
      apiGatewayHost: 'packages/api/gateway/lib/index.js',
      connectionClient: 'packages/client/connection/lib/client.js',
      connectionHost: 'packages/client/connection/lib/index.js',
      registryClient: 'packages/typert/registry/lib/client.js',
      registryHost: 'packages/typert/registry/lib/index.js',
      remotesClient: 'packages/api/remotes/lib/client.js',
      authentication: 'packages/auth/authentication/lib/index.js',
      clientAuthentication: 'packages/client/authentication/lib/index.js',
      remoteHostsClient: 'packages/ssh/remote-hosts/lib/typert.remote-client.js',
    }).map(([key, path]) => [key, artifactUrl(path)]))
    const script = `
      import * as cordis from '@deepseek-ai/cordis'

      const urls = ${JSON.stringify(urls)}
      const { Context } = cordis
      const { ALL_AUTHENTICATION_CAPABILITIES } = await import(urls.authentication)
      const { default: BrowserAuthenticationService, BrowserAuthentication } = await import(urls.clientAuthentication)

      // The built Client bundles are browser bundles: they expect these globals
      // and hand their module factories back through __ModuleLoader__.
      const handoffs = new Map()
      globalThis.window = Object.assign(new EventTarget(), {
        location: { origin: 'http://127.0.0.1' },
        __ModuleLoader__: { load(handoff) { handoffs.set(handoff.id, handoff) } },
      })
      globalThis.document = new EventTarget()
      globalThis.location = { hostname: '127.0.0.1', origin: 'http://127.0.0.1', search: '' }
      await import(urls.registryClient)
      await import(urls.connectionClient)
      await import(urls.apiGatewayClient)
      await import(urls.remotesClient)
      await import(urls.remoteHostsClient)

      const instantiate = id => {
        const handoff = handoffs.get(id)
        if (handoff === undefined) throw new Error('missing Client bundle handoff ' + id)
        return handoff.factory(specifier => {
          if (specifier === '@deepseek-ai/cordis') return cordis
          throw new Error('unexpected Client external ' + specifier)
        })
      }

      const client = new Context()
      await client.plugin(BrowserAuthenticationService, new BrowserAuthentication({ mode: 'bypass' })).await()
      const mounted = []
      for (const id of [
        '@deepseek-ai/dsh-typert-registry',
        '@deepseek-ai/dsh-client-connection',
        '@deepseek-ai/dsh-api-gateway',
        '@deepseek-ai/dsh-api-remotes',
      ]) {
        const plugin = instantiate(id)
        await client.plugin({ inject: plugin.inject, apply: plugin.apply })
        mounted.push(id)
      }

      const namespaces = [
        'commands', 'goals', 'dynamicCordisRunner', 'fileReferences', 'pluginInventory',
        'capabilityManagement', 'messageFeedback', 'sessionReferenceResolver', 'scheduler',
        'governor', 'queue', 'remoteHosts', 'officialSessionImport', 'skinLibrary', 'network',
      ]
      // The proxy also carries service metadata (ctx/name/namespace/methods) and
      // inherits the cordis Service unload path named remove -- that inherited
      // name is precisely what a Remote method called remove collides with. So
      // assert on the generated endpoints, and separately pin where remove
      // actually comes from: the base class, not the Host descriptor.
      const endpoints = ['list', 'upsert', 'verify', 'pickKeyFile', 'connect', 'disconnect', 'removeHost']
      const proxy = client.remote.remoteHosts
      const result = {
        mounted,
        missing: namespaces.filter(name => client.get('remote.' + name) === undefined),
        callable: endpoints.filter(name => typeof proxy?.[name] === 'function'),
        removeIsEndpoint: proxy?.methods?.has?.('direct', 'remove') === true
          || proxy?.methods?.has?.('scoped', 'remove') === true,
        metadata: ['ctx', 'name', 'namespace', 'methods']
          .filter(name => proxy?.[name] !== undefined),
      }
      await client.fiber.dispose()
      console.log(JSON.stringify(result))
    `

    const result = await runPlainNode(script)
    expect(result.exitCode, `stderr:\n${result.stderr}`).toBe(0)
    const output = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as {
      mounted: string[]
      missing: string[]
      callable: string[]
      removeIsEndpoint: boolean
      metadata: string[]
    }
    // A namespace absent from the roster is exactly the silent failure mode:
    // assert on the observed missing set so the diff names the offender.
    expect(output.missing).toEqual([])
    expect(output.mounted).toEqual([
      '@deepseek-ai/dsh-typert-registry',
      '@deepseek-ai/dsh-client-connection',
      '@deepseek-ai/dsh-api-gateway',
      '@deepseek-ai/dsh-api-remotes',
    ])
    // `remove` is the namespace Service's own unload path, so the Remote must
    // expose `removeHost` instead; a collision here would have thrown above.
    expect(output.callable).toEqual(['list', 'upsert', 'verify', 'pickKeyFile', 'connect', 'disconnect', 'removeHost'])
    expect(output.removeIsEndpoint).toBe(false)
    expect(output.metadata).toEqual(['ctx', 'name', 'namespace', 'methods'])
  }, 60_000)
})

/** Execute one ESM script without tsx or a TypeScript loader. */
function runPlainNode(script: string): Promise<{
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
}> {
  return new Promise((resolveRun) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], {
      cwd: packageDir,
      encoding: 'utf8',
      timeout: 55_000,
    }, (error, stdout, stderr) => {
      resolveRun({
        exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : null,
        stdout,
        stderr,
      })
    })
  })
}
