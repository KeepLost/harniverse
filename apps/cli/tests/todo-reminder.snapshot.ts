import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const binScript = fileURLToPath(new URL('./fixtures/todo-reminder/snapshot.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/todo-reminder/cordis.yml', import.meta.url))
const defaultConfigPath = fileURLToPath(new URL('./fixtures/todo-reminder/default.cordis.yml', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const TODO_REMINDER_PROCESS_TIMEOUT_MS = 60_000

describe('todo update-reminder assembled snapshot', () => {
  it('stays inert by default and injects the reminder through the shipped app once opted in', async () => {
    const disabled = await runLoaderSmoke({
      label: 'disabled todo reminder snapshot',
      tempDirPrefix: 'headless-snapshot-todo-reminder-disabled-',
      binScript,
      libBinScript: binScript,
      configPath: defaultConfigPath,
      tsconfigPath,
      processTimeoutMs: TODO_REMINDER_PROCESS_TIMEOUT_MS,
    })
    const enabled = await runLoaderSmoke({
      label: 'todo reminder snapshot',
      tempDirPrefix: 'headless-snapshot-todo-reminder-',
      binScript,
      libBinScript: binScript,
      configPath,
      tsconfigPath,
      processTimeoutMs: TODO_REMINDER_PROCESS_TIMEOUT_MS,
    })

    expect(disabled.stderr).toBe('')
    expect(enabled.stderr).toBe('')
    expect(JSON.parse(disabled.stdout)).toMatchInlineSnapshot(`
      {
        "reminder": null,
      }
    `)
    expect(JSON.parse(enabled.stdout)).toMatchInlineSnapshot(`
      {
        "reminder": {
          "content": [
            {
              "text": "<system-reminder>
      A system reminder, not a user message: an open task list has remained unchanged while the work continued. Reconcile it with actual progress before proceeding when the list is still useful. Invoke \`todo_write\` with \`todos\` set to the entire replacement array: move finished work to \`completed\` as soon as it finishes, mark work currently underway \`in_progress\`, mark work that cannot proceed now \`blocked\`, and leave later work \`pending\`. Rebuild the array when its items no longer match the task. If tracking adds no value, clear the recorded list with \`todos: []\`. Keep this maintenance note out of the response to the user.

      Current todo list:
      1. [completed] "Reconcile the task list"
      2. [in_progress] "Ship the reminder snapshot"
      3. [pending] "Record the Chinese mirror"
      </system-reminder>",
              "type": "text",
            },
          ],
          "source": {
            "form": "snapshot",
            "kind": "todo-reminder",
            "sections": [
              {
                "name": "todo-reminder",
                "text": "<system-reminder>
      A system reminder, not a user message: an open task list has remained unchanged while the work continued. Reconcile it with actual progress before proceeding when the list is still useful. Invoke \`todo_write\` with \`todos\` set to the entire replacement array: move finished work to \`completed\` as soon as it finishes, mark work currently underway \`in_progress\`, mark work that cannot proceed now \`blocked\`, and leave later work \`pending\`. Rebuild the array when its items no longer match the task. If tracking adds no value, clear the recorded list with \`todos: []\`. Keep this maintenance note out of the response to the user.

      Current todo list:
      1. [completed] "Reconcile the task list"
      2. [in_progress] "Ship the reminder snapshot"
      3. [pending] "Record the Chinese mirror"
      </system-reminder>",
              },
            ],
          },
        },
      }
    `)
  })
})
