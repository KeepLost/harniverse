import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { execa } from 'execa'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * Published-entry acceptance for the SOURCE launcher: the root `dsh` script's
 * own vector, `node --import tsx/esm apps/cli/src/bin.ts`. `tsx` maps the
 * workspace names `tsconfig.base.json` lists onto `src/` while every other
 * package loads from its built `lib/`, so only a real session through this
 * vector proves that a plugin row and the packages that import it share one
 * module instance. The built-bin suite covers `lib/bin.js` instead.
 */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const rootPackage = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  readonly scripts?: Record<string, string>
}
// The packages outside the tsconfig paths facade load from their built `lib/`.
const builtAppBoot = join(repoRoot, 'packages/boot/app-boot/lib/index.js')
const builtHeadless = join(repoRoot, 'packages/bundle/headless/lib/index.js')
const homes: string[] = []

function launchVector(): string[] {
  const script = rootPackage.scripts?.dsh
  if (script === undefined || !script.startsWith('node ')) throw new Error('the root package.json declares no `dsh` node script')
  return script.slice('node '.length).split(/\s+/)
}

function configureProvider(home: string, baseURL: string): void {
  writeFileSync(join(home, 'settings.yaml'), [
    'agent-default-model:',
    '  provider: deepseek',
    '  model: deepseek-flash',
    'llm-pi-ai:',
    '  providers:',
    '    deepseek:',
    '      apiKeyEnv: DEEPSEEK_API_KEY',
    `      baseURL: ${baseURL}`,
    '',
  ].join('\n'))
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32' || !existsSync(builtAppBoot) || !existsSync(builtHeadless))(
  'dsh SOURCE launcher (the root `dsh` script vector)',
  () => {
    it('runs a tool the model calls and returns the answer built on its result', async () => {
      const apiKey = 'source-launch-headless-key'
      const home = mkdtempSync(join(tmpdir(), 'dsh-source-headless-'))
      homes.push(home)
      const toolOutput = 'SOURCE_LAUNCH_TOOL_RAN'
      const answer = 'the source launcher returned the answer after the tool'
      const server = await startMockLlmServer({
        // The session-title request and every later one answer with plain text.
        sequence: ['tool_call_success', 'success'],
        repeatLast: true,
        apiKey,
        toolName: 'bash',
        toolArguments: JSON.stringify({ command: `printf ${toolOutput}`, description: 'Print the proof line.' }),
        successText: answer,
      })
      configureProvider(home, server.baseURL)
      try {
        const result = await execa(process.execPath, [
          ...launchVector(),
          '--profile', 'headless',
          'Print the proof line with bash, then answer.',
        ], {
          cwd: repoRoot,
          input: '',
          timeout: 110_000,
          killSignal: 'SIGKILL',
          reject: false,
          extendEnv: false,
          env: {
            PATH: process.env.PATH ?? '',
            HOME: process.env.HOME ?? '',
            DSH_HOME: home,
            DEEPSEEK_API_KEY: apiKey,
            DEEPSEEK_BASE_URL: `${server.baseURL}/v1`,
          },
        })
        if (result.timedOut) {
          throw new Error(`dsh source launch did not exit within 110s. stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
        }
        expect(result.exitCode, result.stderr).toBe(0)
        expect(result.stdout, result.stderr).toBe(answer)
        expect(result.stderr).toBe('')
        // A later request carries the executed tool's output back to the model.
        expect(server.requests.length).toBeGreaterThanOrEqual(2)
        expect(JSON.stringify(server.requests.map(request => request.body))).toContain(toolOutput)
      } finally {
        await server.close()
      }
    }, 150_000)
  },
)
