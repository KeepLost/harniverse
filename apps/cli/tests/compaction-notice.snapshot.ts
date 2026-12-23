import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const binScript = fileURLToPath(new URL('./fixtures/compaction-notice/snapshot.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/compaction-notice/cordis.yml', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const PROCESS_TIMEOUT_MS = 60_000

describe('compaction-notice assembled snapshot', () => {
  it('records the notice after every way a compaction starts, ahead of the context the system re-adds', async () => {
    const run = await runLoaderSmoke({
      label: 'compaction notice snapshot',
      tempDirPrefix: 'headless-snapshot-compaction-notice-',
      binScript,
      libBinScript: binScript,
      configPath,
      tsconfigPath,
      processTimeoutMs: PROCESS_TIMEOUT_MS,
    })

    expect(run.stderr).toBe('')
    expect(JSON.parse(run.stdout)).toMatchInlineSnapshot(`
      {
        "manual": {
          "afterCompaction": [
            "notice",
            "snapshot",
          ],
          "command": "success",
          "compactions": [
            "compaction/start",
            "compaction/summary",
            "compaction/end",
          ],
          "notices": [
            {
              "belowWindow": true,
              "statedShare": true,
              "text": "System notice, not a user message, injected automatically by the system: this conversation was just compacted. Context after compaction: ~# tokens, excluding what the system injects after this message. Context window limit: # tokens, #.#% used.",
            },
          ],
          "requests": [
            [
              "snapshot",
              "user",
            ],
            [
              "snapshot",
              "user",
              "assistant",
              "user",
            ],
          ],
          "status": "idle",
        },
        "overflow": {
          "afterCompaction": [
            "notice",
            "snapshot",
            "assistant/message",
          ],
          "compactions": [
            "compaction/start",
            "compaction/summary",
            "compaction/end",
          ],
          "notices": [
            {
              "belowWindow": true,
              "statedShare": true,
              "text": "System notice, not a user message, injected automatically by the system: this conversation was just compacted. Context after compaction: ~# tokens, excluding what the system injects after this message. Context window limit: # tokens, #.#% used.",
            },
          ],
          "requests": [
            [
              "snapshot",
              "user",
            ],
            [
              "snapshot",
              "user",
              "assistant",
              "user",
            ],
            [
              "snapshot",
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
            ],
            [
              "plugin:compact",
              "user",
              "notice",
              "snapshot",
            ],
          ],
        },
        "pressure": {
          "afterCompaction": [
            "notice",
            "snapshot",
            "assistant/message",
          ],
          "compactions": [
            "compaction/start",
            "compaction/summary",
            "compaction/end",
          ],
          "notices": [
            {
              "belowWindow": true,
              "statedShare": true,
              "text": "System notice, not a user message, injected automatically by the system: this conversation was just compacted. Context after compaction: ~# tokens, excluding what the system injects after this message. Context window limit: # tokens, #.#% used.",
            },
          ],
          "requests": [
            [
              "snapshot",
              "user",
            ],
            [
              "snapshot",
              "user",
              "assistant",
              "user",
            ],
            [
              "snapshot",
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
            ],
            [
              "plugin:compact",
              "assistant",
              "user",
              "notice",
              "snapshot",
            ],
          ],
        },
        "step": {
          "afterCompaction": [
            "notice",
            "snapshot",
            "assistant/message",
          ],
          "compactions": [
            "compaction/start",
            "compaction/summary",
            "compaction/end",
          ],
          "notices": [
            {
              "belowWindow": true,
              "statedShare": true,
              "text": "System notice, not a user message, injected automatically by the system: this conversation was just compacted. Context after compaction: ~# tokens, excluding what the system injects after this message. Context window limit: # tokens, #.#% used.",
            },
          ],
          "requests": [
            [
              "snapshot",
              "user",
            ],
            [
              "snapshot",
              "user",
              "assistant",
              "user",
            ],
            [
              "snapshot",
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
            ],
            [
              "plugin:compact",
              "assistant",
              "tool",
              "notice",
              "snapshot",
            ],
          ],
        },
        "tool": {
          "afterCompaction": [
            "tool",
            "notice",
            "snapshot",
            "assistant/message",
          ],
          "compactions": [
            "compaction/start",
            "compaction/summary",
            "compaction/end",
          ],
          "notices": [
            {
              "belowWindow": true,
              "statedShare": true,
              "text": "System notice, not a user message, injected automatically by the system: this conversation was just compacted. Context after compaction: ~# tokens, excluding what the system injects after this message. Context window limit: # tokens, #.#% used.",
            },
          ],
          "requests": [
            [
              "snapshot",
              "user",
            ],
            [
              "snapshot",
              "user",
              "assistant",
              "user",
            ],
            [
              "snapshot",
              "user",
              "assistant",
              "user",
              "assistant",
              "user",
            ],
            [
              "plugin:compact",
              "user",
              "assistant",
              "tool",
              "notice",
              "snapshot",
            ],
          ],
        },
      }
    `)
  })
})
