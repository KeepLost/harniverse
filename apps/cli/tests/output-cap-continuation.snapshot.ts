import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const binScript = fileURLToPath(new URL('./fixtures/output-cap-continuation/snapshot.ts', import.meta.url))
const defaultConfigPath = fileURLToPath(new URL('./fixtures/output-cap-continuation/default.cordis.yml', import.meta.url))
const disabledConfigPath = fileURLToPath(new URL('./fixtures/output-cap-continuation/disabled.cordis.yml', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const PROCESS_TIMEOUT_MS = 60_000

describe('output-cap continuation assembled snapshot', () => {
  it('continues a cut-off reply behind a system notice through the shipped app, compacts before the continuation once the notice crosses the pressure threshold, and ends at the cap when disabled', async () => {
    const continued = await runLoaderSmoke({
      label: 'output-cap continuation snapshot',
      tempDirPrefix: 'headless-snapshot-output-cap-',
      binScript,
      libBinScript: binScript,
      configPath: defaultConfigPath,
      tsconfigPath,
      processTimeoutMs: PROCESS_TIMEOUT_MS,
    })
    const disabled = await runLoaderSmoke({
      label: 'disabled output-cap continuation snapshot',
      tempDirPrefix: 'headless-snapshot-output-cap-disabled-',
      binScript,
      libBinScript: binScript,
      configPath: disabledConfigPath,
      tsconfigPath,
      processTimeoutMs: PROCESS_TIMEOUT_MS,
    })

    expect(continued.stderr).toBe('')
    expect(disabled.stderr).toBe('')
    expect(JSON.parse(continued.stdout)).toMatchInlineSnapshot(`
      {
        "plain": {
          "notices": [
            {
              "form": "system-injection",
              "text": "System notice, not a user message: your previous reply was cut off at the output limit of 64 tokens per request; the provider reported 10 output tokens for it, and what was kept is in this conversation as written. Continue that reply from where it stopped without repeating the kept part.",
            },
          ],
          "requests": [
            [
              "user",
              "user",
            ],
            [
              "user",
              "user",
              "assistant",
              "user",
            ],
          ],
          "turnEnd": {
            "kind": "completed",
          },
        },
        "pressured": {
          "compactions": [
            "compaction/start",
            "compaction/summary",
            "compaction/end",
          ],
          "notices": [
            {
              "form": "system-injection",
              "text": "System notice, not a user message: your previous reply was cut off at the output limit of 64 tokens per request; the provider reported 10 output tokens for it, and what was kept is in this conversation as written. Continue that reply from where it stopped without repeating the kept part.",
            },
          ],
          "requests": [
            [
              "user",
              "user",
            ],
            [
              "user",
              "user",
              "assistant",
              "user",
            ],
            [
              "user",
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
            ],
            [
              "user",
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
            ],
            [
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
              "user",
              "user",
            ],
          ],
          "turnEnd": {
            "kind": "completed",
          },
        },
      }
    `)
    expect(JSON.parse(disabled.stdout)).toMatchInlineSnapshot(`
      {
        "plain": {
          "notices": [],
          "requests": [
            [
              "user",
              "user",
            ],
          ],
          "turnEnd": {
            "kind": "max-tokens",
          },
        },
        "pressured": {
          "compactions": [],
          "notices": [],
          "requests": [
            [
              "user",
              "user",
            ],
            [
              "user",
              "user",
              "assistant",
              "user",
            ],
            [
              "user",
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
            ],
            [
              "user",
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
            ],
          ],
          "turnEnd": {
            "kind": "max-tokens",
          },
        },
      }
    `)
  })
})
