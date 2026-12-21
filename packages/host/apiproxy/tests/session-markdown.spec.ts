/**
 * formatSessionMarkdown host path: one complete committed logical log renders
 * as Markdown built only from append user/assistant/tool events, with the
 * latest session/title heading, a collapsible commentary section per turn, and
 * fenced code kept intact.
 */

import { describe, expect, it } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { CallId, type ContentBlock, MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import { formatSessionMarkdown, sessionMarkdownFilename } from '../src/session-markdown.ts'

function titleEvent(seq: number, title: string): SessionEvent<'session/title'> {
  return {
    type: 'session/title',
    seq,
    time: seq,
    data: { title, messageSeqs: [], source: { kind: 'fallback' } },
  }
}

function start(seq: number, turn: number): SessionEvent<'turn/start'> {
  return { type: 'turn/start', seq, time: seq, data: { turn } }
}

function end(seq: number, turn: number): SessionEvent<'turn/end'> {
  return { type: 'turn/end', seq, time: seq, data: { turn, reason: { kind: 'completed' } } }
}

function user(seq: number, text: string, kind: 'user' | 'injected' = 'user'): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq,
    time: seq,
    surfaceOp: 'append',
    data: {
      role: 'user',
      id: MessageId(`user-${String(seq)}`),
      source: kind === 'user' ? { kind: 'user' } : { kind: 'plugin', plugin: 'test' },
      content: [{ type: 'text', text }],
    },
  }
}

function userBlocks(seq: number, content: ContentBlock[]): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq,
    time: seq,
    surfaceOp: 'append',
    data: { role: 'user', id: MessageId(`user-${String(seq)}`), source: { kind: 'user' }, content },
  }
}

function assistant(seq: number, content: ContentBlock[], turn = 1): SessionEvent<'assistant/message'> {
  return {
    type: 'assistant/message',
    seq,
    time: seq,
    surfaceOp: 'append',
    data: {
      turn,
      step: 1,
      message: {
        role: 'assistant',
        id: MessageId(`assistant-${String(seq)}`),
        source: { kind: 'model', provider: 'test', model: 'test' },
        content,
      },
    },
  }
}

function toolCall(seq: number, id: string, name: string, argumentsText: string): SessionEvent<'tool/call'> {
  return {
    type: 'tool/call',
    seq,
    time: seq,
    data: { turn: 1, step: 1, callId: CallId(id), name, arguments: argumentsText },
  }
}

function toolResult(
  seq: number,
  id: string,
  content: ContentBlock[],
  options: { readonly isError?: boolean } = {},
): SessionEvent<'tool/result'> {
  return {
    type: 'tool/result',
    seq,
    time: seq,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'user',
        id: MessageId(`result-${String(seq)}`),
        source: { kind: 'tool', callId: CallId(id) },
        content: [{
          type: 'tool-result',
          toolCallId: CallId(id),
          content,
          ...options.isError === true ? { isError: true } : {},
        }],
      },
      ...options.isError === true ? { error: { name: 'ToolError', code: 'TOOL_FAILED' } } : {},
    },
  }
}

function text(value: string): ContentBlock {
  return { type: 'text', text: value }
}

function image(attachmentId: string, name?: string): ContentBlock {
  return {
    type: 'image',
    attachment: {
      attachmentId: AttachmentId(attachmentId),
      mediaType: 'image/png',
      bytes: 10,
      width: 1,
      height: 2,
      ...name === undefined ? {} : { name },
    },
  }
}

function renderWithTitle(input: { readonly title: string | undefined; readonly events: readonly SessionEvent[] }): string {
  return formatSessionMarkdown(input.title === undefined
    ? input.events
    : [titleEvent(0, input.title), ...input.events])
}

describe('formatSessionMarkdown', () => {
  it('selects the latest real session/title event and treats missing or blank titles as untitled', () => {
    const events = [
      titleEvent(0, 'Old title'),
      start(1, 1),
      user(2, 'Question'),
      titleEvent(3, 'Latest title'),
      assistant(4, [text('Answer')]),
      end(5, 1),
    ]
    expect(formatSessionMarkdown(events)).toContain('# Latest title')
    expect(formatSessionMarkdown(events)).not.toContain('# Old title')

    const blank = [titleEvent(0, '   '), start(1, 1), user(2, 'Question'), end(3, 1)]
    expect(formatSessionMarkdown(blank)).toBe('# Untitled Session\n\n> Question\n')
    expect(formatSessionMarkdown([])).toBe('# Untitled Session\n')
  })

  it('does not mutate a frozen logical event snapshot', () => {
    const events = Object.freeze([
      Object.freeze(titleEvent(0, 'Frozen')),
      Object.freeze(start(1, 1)),
      Object.freeze(user(2, 'Question')),
      Object.freeze(assistant(3, [text('Answer')])),
      Object.freeze(end(4, 1)),
    ])
    expect(formatSessionMarkdown(events)).toBe('# Frozen\n\n> Question\n\nAnswer\n')
    expect(events).toHaveLength(5)
  })

  it('keeps complete chronology across inherited history and a compaction surface replacement', () => {
    const markdown = renderWithTitle({
      title: 'Chronology',
      events: [
        start(1, 1),
        user(2, 'Original question'),
        assistant(3, [text('Original working note')]),
        toolCall(4, 'call-1', 'read', '{"file_path":"a.md"}'),
        toolResult(5, 'call-1', [text('alpha')]),
        assistant(6, [text('Original answer')]),
        end(7, 1),
        { type: 'session/end-seed', seq: 8, time: 8, data: {} },
        {
          ...user(9, 'COMPACTED SUMMARY TEXT', 'injected'),
          surfaceOp: { op: 'replace', start: 2, end: 6 },
        },
        start(10, 2),
        user(11, 'Follow-up question'),
        assistant(12, [text('Second answer')]),
        end(13, 2),
      ],
    })

    expect(markdown).toContain('> Original question')
    expect(markdown).toContain('Original working note')
    expect(markdown).toContain('Original answer')
    expect(markdown).toContain('> Follow-up question')
    expect(markdown).toContain('Second answer')
    expect(markdown).not.toContain('COMPACTED SUMMARY TEXT')
    expect(markdown.indexOf('Original answer')).toBeLessThan(markdown.indexOf('Second answer'))
    expect(markdown.match(/Original answer/gu)).toHaveLength(1)
    expect(markdown.endsWith('\n')).toBe(true)
    expect(markdown.endsWith('\n\n')).toBe(false)
  })

  it('renders a turn with a collapsible commentary/tool section before the final reply', () => {
    const markdown = renderWithTitle({
      title: 'Turn layout',
      events: [
        start(1, 1),
        user(2, 'Please inspect'),
        assistant(3, [text('I will inspect.')]),
        toolCall(4, 'call-1', 'bash', '{"command":"echo hi"}'),
        toolResult(5, 'call-1', [text('hi\n')]),
        assistant(6, [text('Done.')]),
        end(7, 1),
      ],
    })

    expect(markdown).toBe([
      '# Turn layout',
      '',
      '> Please inspect',
      '',
      '<details><summary>2 previous messages</summary>',
      '',
      '**Assistant**',
      '',
      'I will inspect.',
      '',
      '**Tool: `bash`**',
      '',
      '```json',
      '{',
      '  "command": "echo hi"',
      '}',
      '```',
      '',
      '**Result**',
      '',
      '```',
      'hi',
      '```',
      '',
      '</details>',
      '',
      'Done.',
      '',
    ].join('\n'))
  })

  it('keeps a mid-turn steering message after the activity that preceded it', () => {
    const markdown = renderWithTitle({
      title: 'Steering order',
      events: [
        start(1, 1),
        user(2, 'Start the task'),
        assistant(3, [text('Working before steering')]),
        toolCall(4, 'call-1', 'bash', '{"command":"first"}'),
        toolResult(5, 'call-1', [text('first result')]),
        user(6, 'Steer to the second path'),
        assistant(7, [text('Working after steering')]),
        toolCall(8, 'call-2', 'bash', '{"command":"second"}'),
        toolResult(9, 'call-2', [text('second result')]),
        assistant(10, [text('Final answer')]),
        end(11, 1),
      ],
    })

    const before = markdown.indexOf('Working before steering')
    const firstResult = markdown.indexOf('first result')
    const steering = markdown.indexOf('> Steer to the second path')
    const after = markdown.indexOf('Working after steering')
    const secondResult = markdown.indexOf('second result')
    const final = markdown.indexOf('Final answer')
    expect(before).toBeGreaterThan(-1)
    expect(before).toBeLessThan(firstResult)
    expect(firstResult).toBeLessThan(steering)
    expect(steering).toBeLessThan(after)
    expect(after).toBeLessThan(secondResult)
    expect(secondResult).toBeLessThan(final)
    expect(markdown.match(/<details>/gu)).toHaveLength(2)
    expect(markdown.match(/<details><summary>2 previous messages<\/summary>/gu)).toHaveLength(2)
  })

  it('preserves authored details and code fences in the final reply', () => {
    const authored = [
      'Before',
      '',
      '<details>',
      '<summary>Authored</summary>',
      '',
      '```html',
      '<summary>code</summary>',
      '```',
      '',
      '</details>',
      '',
      'After',
    ].join('\n')
    const markdown = renderWithTitle({
      title: 'Authored final',
      events: [start(1, 1), user(2, 'Show details'), assistant(3, [text(authored)]), end(4, 1)],
    })

    expect(markdown).toContain(authored)
    expect(markdown).not.toContain('&lt;')
    expect(markdown.endsWith(`${authored}\n`)).toBe(true)
  })

  it('ignores replacement surface events and keeps original append chronology', () => {
    const markdown = renderWithTitle({
      title: 'Replacements',
      events: [
        start(1, 1),
        user(2, 'Original prompt'),
        assistant(3, [text('Original commentary')]),
        toolCall(4, 'call-1', 'bash', '{"command":"original"}'),
        toolResult(5, 'call-1', [text('original full output')]),
        assistant(6, [text('Original final')]),
        end(7, 1),
        {
          ...assistant(8, [text('REPLACEMENT ASSISTANT')]),
          surfaceOp: { op: 'replace', start: 3, end: 6 },
        },
        {
          ...toolResult(9, 'call-1', [text('REPLACEMENT TOOL OUTPUT')]),
          surfaceOp: { op: 'replace', start: 5, end: 5 },
        },
        {
          ...user(10, 'REPLACEMENT USER'),
          surfaceOp: { op: 'replace', start: 2, end: 2 },
        },
      ],
    })

    expect(markdown).toContain('> Original prompt')
    expect(markdown).toContain('Original commentary')
    expect(markdown).toContain('original full output')
    expect(markdown.match(/original full output/gu)).toHaveLength(1)
    expect(markdown).toContain('Original final')
    expect(markdown).not.toContain('REPLACEMENT ASSISTANT')
    expect(markdown).not.toContain('REPLACEMENT TOOL OUTPUT')
    expect(markdown).not.toContain('REPLACEMENT USER')
    expect(markdown).not.toContain('**Tool: `unknown`**')
    expect(markdown.match(/<details>/gu)).toHaveLength(1)
  })

  it('emits no empty assistant section and exactly one trailing newline', () => {
    const markdown = renderWithTitle({
      title: 'Whitespace',
      events: [
        start(1, 1),
        user(2, 'Question'),
        assistant(3, [text('   \n\t')]),
        assistant(4, [text('Answer')]),
        end(5, 1),
      ],
    })

    expect(markdown).toBe('# Whitespace\n\n> Question\n\nAnswer\n')
  })

  it('skips a turn that recorded no committed message', () => {
    const markdown = renderWithTitle({
      title: 'Empty turn',
      events: [start(1, 1), end(2, 1), start(3, 2), user(4, 'Only the second turn speaks'), end(5, 2)],
    })

    expect(markdown).toBe('# Empty turn\n\n> Only the second turn speaks\n')
  })

  it('quotes every line of a multi-line prompt, including its blank lines', () => {
    const markdown = renderWithTitle({
      title: 'Multi-line',
      events: [start(1, 1), user(2, 'First line\n\nThird line\r\nFourth\r\n'), end(3, 1)],
    })

    expect(markdown).toBe('# Multi-line\n\n> First line\n>\n> Third line\n> Fourth\n')
  })

  it('preserves four-space and tab indentation in final and commentary prose', () => {
    const markdown = renderWithTitle({
      title: 'Indented code',
      events: [
        start(1, 1),
        user(2, 'Show code'),
        assistant(3, [text('    <details>\n    <summary>literal code</summary>')]),
        assistant(4, [text('\tif (ready) {\n\t  run()\n\t}')]),
        end(5, 1),
      ],
    })

    expect(markdown).toContain('**Assistant**\n\n    <details>\n    <summary>literal code</summary>')
    expect(markdown).toContain('\tif (ready) {\n\t  run()\n\t}')
    expect(markdown).not.toContain('&lt;details>')
    expect(markdown.endsWith('\t}\n')).toBe(true)
  })

  it('closes unfinished commentary fences before the generated details closer', () => {
    const backtick = renderWithTitle({
      title: 'Backtick fence',
      events: [
        start(1, 1),
        user(2, 'Question'),
        assistant(3, [text('Before\n\n```ts\nconst x = 1')]),
        assistant(4, [text('After backtick')]),
        end(5, 1),
      ],
    })
    expect(backtick).toContain('const x = 1\n```\n\n</details>\n\nAfter backtick')

    const tilde = renderWithTitle({
      title: 'Tilde fence',
      events: [
        start(1, 1),
        user(2, 'Question'),
        assistant(3, [text('~~~js\nconst y = 2')]),
        assistant(4, [text('After tilde')]),
        end(5, 1),
      ],
    })
    expect(tilde).toContain('const y = 2\n~~~\n\n</details>\n\nAfter tilde')

    const longer = renderWithTitle({
      title: 'Longer fence',
      events: [
        start(1, 1),
        user(2, 'Question'),
        assistant(3, [text('````md\nlonger fence')]),
        assistant(4, [text('After longer')]),
        end(5, 1),
      ],
    })
    expect(longer).toContain('longer fence\n````\n\n</details>\n\nAfter longer')
  })

  it('does not treat an invalid backtick info string as an open fence', () => {
    const markdown = renderWithTitle({
      title: 'Invalid fence',
      events: [
        start(1, 1),
        user(2, 'Question'),
        assistant(3, [text('```bad`info\nstill prose')]),
        assistant(4, [text('After invalid')]),
        end(5, 1),
      ],
    })

    expect(markdown).toContain('```bad`info\nstill prose')
    expect(markdown.match(/```/gu)).toHaveLength(1)
    expect(markdown).toContain('still prose\n\n</details>\n\nAfter invalid')
  })

  it('closes an unfinished final fence before the next turn', () => {
    const markdown = renderWithTitle({
      title: 'Final fence',
      events: [
        start(1, 1),
        user(2, 'First question'),
        assistant(3, [text('```sh\necho hi')]),
        end(4, 1),
        start(5, 2),
        user(6, 'Second question'),
        end(7, 2),
      ],
    })

    expect(markdown).toContain('echo hi\n```\n\n> Second question')
    expect(markdown.indexOf('echo hi')).toBeLessThan(markdown.indexOf('> Second question'))
  })

  it('strips blank edge lines without removing indented code blank lines', () => {
    const markdown = renderWithTitle({
      title: 'Edge blanks',
      events: [
        start(1, 1),
        user(2, 'Question'),
        assistant(3, [text('\n    first\n\n    second\n\n')]),
        end(4, 1),
      ],
    })

    expect(markdown).toBe('# Edge blanks\n\n> Question\n\n    first\n\n    second\n')
  })

  it('escapes wrapper tags outside fences and grows fences past tool backtick runs', () => {
    const markdown = renderWithTitle({
      title: 'Escaping',
      events: [
        start(1, 1),
        user(2, 'Run it'),
        assistant(3, [text('Before\n\n</details>\n\n```md\n</details>\n```\n\n```bad`info')]),
        toolCall(4, 'call-1', '</summary>', '{"value":"````"}'),
        toolResult(5, 'call-1', [text('`````\n</details>')]),
        assistant(6, [text('Finished')]),
        end(7, 1),
      ],
    })

    expect(markdown).toContain('&lt;/details>')
    expect(markdown).toContain('```md\n</details>\n```')
    expect(markdown).toContain('`````json')
    expect(markdown).toContain('``````')
    expect(markdown).toContain('**Tool: `&lt;/summary>`**')
    expect(markdown.endsWith('</details>\n\nFinished\n')).toBe(true)
  })

  it('labels images and omits reasoning and injected context', () => {
    const markdown = renderWithTitle({
      title: 'Hidden input',
      events: [
        start(1, 1),
        userBlocks(2, [
          text('See the attachments.'),
          image('img-secret-1', 'diagram  one.png'),
        ]),
        user(3, 'SECRET INJECTED', 'injected'),
        assistant(4, [
          { type: 'reasoning', text: 'REASONING ONLY' },
          text('Visible answer'),
        ]),
        end(5, 1),
      ],
    })

    expect(markdown).toContain('> See the attachments.')
    expect(markdown).toContain('> [Image: diagram one.png (1×2, 10 bytes)]')
    expect(markdown).not.toContain('img-secret-1')
    expect(markdown).not.toContain('SECRET INJECTED')
    expect(markdown).not.toContain('REASONING ONLY')
    expect(markdown).toContain('Visible answer')
  })

  it('escapes a closing bracket in an image name and names an unnamed image', () => {
    const markdown = renderWithTitle({
      title: 'Image names',
      events: [userBlocks(1, [image('a', 'a]b.png'), image('b'), image('c', '   ')])],
    })

    expect(markdown).toContain('[Image: a\\]b.png (1×2, 10 bytes)]')
    expect(markdown.match(/\[Image: attachment \(1×2, 10 bytes\)\]/gu)).toHaveLength(2)
  })

  it('exports only the heading for a blank Session and escapes title newlines', () => {
    expect(renderWithTitle({ title: 'One\nTwo', events: [] })).toBe('# One Two\n')
    expect(renderWithTitle({ title: '  ', events: [] })).toBe('# Untitled Session\n')
    expect(renderWithTitle({ title: undefined, events: [] })).toBe('# Untitled Session\n')
  })

  it('renders tool-only and incomplete turns predictably', () => {
    const markdown = renderWithTitle({
      title: 'Incomplete',
      events: [
        start(1, 1),
        user(2, 'Run the tool'),
        assistant(3, [{ type: 'tool-call', id: CallId('call-1'), name: 'bash', arguments: '{}' }]),
        toolCall(4, 'call-1', 'bash', '{}'),
        toolResult(5, 'call-1', [text('done')], { isError: true }),
        start(6, 2),
        user(7, 'Another'),
        toolCall(8, 'call-2', 'read', '{"file_path":"b.md"}'),
        toolResult(9, 'call-2', [image('result-image')]),
        toolCall(10, 'call-3', 'bash', '{}'),
      ],
    })

    expect(markdown).toContain('<details><summary>1 previous message</summary>')
    expect(markdown).toContain('**Result (error)**')
    expect(markdown).toContain('[Image: attachment (1×2, 10 bytes)]')
    expect(markdown).not.toContain('<details><summary>0 previous messages</summary>')
    expect(markdown).toContain('(no result recorded)')
    expect(markdown.endsWith('\n')).toBe(true)
  })

  it('renders assistant-only, user-only, empty, and malformed content predictably', () => {
    const markdown = renderWithTitle({
      title: 'Edge content',
      events: [
        // A committed assistant message before the first turn marker still
        // renders, and forms an assistant-only turn with no user blockquote.
        assistant(1, [text('No turn marker')]),
        start(2, 1),
        user(3, 'Only question'),
        end(4, 1),
        start(5, 2),
        userBlocks(6, [
          text(''),
          { type: 'tool-call', id: CallId('user-tool'), name: 'read', arguments: '{}' },
        ]),
        assistant(7, [
          text(''),
          image('assistant-image'),
        ]),
        end(8, 2),
        start(9, 3),
        user(10, 'Tools'),
        toolCall(11, 'call-1', 'bash', 'not-json'),
        toolResult(12, 'call-1', [text('')]),
        toolCall(13, 'call-2', 'bash', '{}'),
        toolResult(14, 'call-2', [], { isError: true }),
        toolCall(15, 'call-3', 'bash', '{}'),
        toolResult(16, 'call-3', []),
        assistant(17, [text('Final')]),
        end(18, 3),
      ],
    })

    expect(markdown).toContain('No turn marker')
    expect(markdown).toContain('> Only question')
    expect(markdown).toContain('[Image: attachment (1×2, 10 bytes)]')
    expect(markdown).toContain('not-json')
    expect(markdown).toContain('(no output)')
    expect(markdown).toContain('Final')
  })

  it('renders an orphan tool result without inventing a call name', () => {
    const markdown = renderWithTitle({
      title: 'Orphan',
      events: [
        start(1, 1),
        user(2, 'Question'),
        toolResult(3, 'missing-call', [text('orphan output')]),
        assistant(4, [text('Answer')]),
        end(5, 1),
      ],
    })

    expect(markdown).toContain('**Tool: `unknown`**')
    expect(markdown).toContain('(no arguments)')
    expect(markdown).toContain('orphan output')
    expect(markdown).toContain('<details><summary>1 previous message</summary>')
  })
})

describe('sessionMarkdownFilename', () => {
  it('collapses untrusted id characters into the Markdown filename convention', () => {
    expect(sessionMarkdownFilename('a/b' as SessionId)).toBe('dsh-session-a_b.md')
    expect(sessionMarkdownFilename('S_1-x' as SessionId)).toBe('dsh-session-S_1-x.md')
  })
})
