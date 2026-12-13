/** The activity a program call's sub-calls share; a program row takes its title from it. */
import { describe, expect, it } from 'vitest'
import type { ToolCallBlock } from '@deepseek-ai/dsh-client-runtime/client'
import { sharedSubCallActivity } from '../src/client/tool/models/sub-call-activity.ts'

const settled = (name: string): ToolCallBlock => ({
  kind: 'tool-result', seq: 1, time: 1_000, callId: `call:${name}`,
  call: { name, argsRaw: '{}' },
  callTime: 1_000, content: [], isError: false, callView: null, resultView: null, subCalls: [],
})

const names = (...tools: string[]) => tools.map(settled)

describe('sharedSubCallActivity', () => {
  it('names the one activity every sub-call belongs to', () => {
    expect(sharedSubCallActivity(names('read', 'read_image'))).toBe('read')
    expect(sharedSubCallActivity(names('grep', 'glob', 'lsp'))).toBe('search')
    expect(sharedSubCallActivity(names('write', 'edit', 'apply_patch', 'str_replace_editor'))).toBe('edit')
    expect(sharedSubCallActivity(names('bash', 'pwsh', 'terminal_open', 'run_code'))).toBe('commands')
    expect(sharedSubCallActivity(names('web_search', 'web_fetch'))).toBe('web')
    expect(sharedSubCallActivity(names('subagent', 'subagent_interrupt', 'subagent_message'))).toBe('agents')
    expect(sharedSubCallActivity(names('todo_write', 'exit_plan_mode', 'update_goal'))).toBe('plan')
    expect(sharedSubCallActivity(names('ask_user_question'))).toBe('questions')
    expect(sharedSubCallActivity(names('schedule_create', 'job_kill'))).toBe('tasks')
    expect(sharedSubCallActivity(names('session_create', 'session_message', 'session_search'))).toBe('sessions')
    expect(sharedSubCallActivity(names('skill'))).toBe('skills')
    expect(sharedSubCallActivity(names('present'))).toBe('deliverables')
    expect(sharedSubCallActivity(names('cordis_define', 'cordis_run', 'cordis_undefine'))).toBe('plugins')
    expect(sharedSubCallActivity(names('workflow', 'ralph'))).toBe('workflows')
  })

  it('leaves a program untitled when its sub-calls belong to different activities', () => {
    expect(sharedSubCallActivity(names('read', 'bash'))).toBeUndefined()
    expect(sharedSubCallActivity(names('grep', 'web_fetch', 'glob'))).toBeUndefined()
  })

  it('leaves a program untitled when a sub-call is a tool without an activity, or when there is none', () => {
    // A plugin or MCP server can add a Tool, and the compaction, hook,
    // and artifact Tools carry no activity.
    expect(sharedSubCallActivity(names('read', 'mystery'))).toBeUndefined()
    expect(sharedSubCallActivity(names('read', 'read_mcp_resource'))).toBeUndefined()
    expect(sharedSubCallActivity(names('context_compact'))).toBeUndefined()
    expect(sharedSubCallActivity([])).toBeUndefined()
    // A settled sub-call whose recorded call a history window no longer carries has no name.
    expect(sharedSubCallActivity([{ ...settled('read'), call: null }])).toBeUndefined()
  })

  it('reads a running sub-call by its own name', () => {
    const running: ToolCallBlock = {
      callId: 'call:grep', name: 'grep', argsRaw: '{"pattern":"todo"}',
      turn: 1, step: 0, time: 1_000, callView: null, subCalls: [],
    }
    expect(sharedSubCallActivity([settled('glob'), running])).toBe('search')
  })
})
