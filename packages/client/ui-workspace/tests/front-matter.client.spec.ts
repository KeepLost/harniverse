import { describe, expect, it } from 'vitest'
import { splitFrontMatter } from '../src/client/front-matter.ts'

const skill = [
  '---',
  'name: skill-creator',
  'description: >-',
  '  Create new skills, and improve',
  '  existing ones.',
  'metadata:',
  '  version: 2.1.0',
  'allowed-tools:',
  '  - Read',
  '  - Grep',
  '---',
  '# Skill Creator',
  '',
  'A skill for creating new skills.',
  '',
].join('\n')

describe('splitFrontMatter', () => {
  it('returns the mapping and the Markdown after the closing delimiter', () => {
    expect(splitFrontMatter(skill)).toEqual({
      data: {
        name: 'skill-creator',
        description: 'Create new skills, and improve existing ones.',
        metadata: { version: '2.1.0' },
        'allowed-tools': ['Read', 'Grep'],
      },
      body: '# Skill Creator\n\nA skill for creating new skills.\n',
    })
  })

  it('reads CRLF documents and leaves the line endings to the body', () => {
    expect(splitFrontMatter('---\r\nname: x\r\ndescription: >-\r\n  a\r\n  b\r\n---\r\n# T\r\n')).toEqual({
      data: { name: 'x', description: 'a b' },
      body: '# T\r\n',
    })
  })

  it('closes on the first bare --- line and keeps indented dashes inside a literal block', () => {
    const text = '---\ndescription: |\n  Usage:\n  ---\n  more\nname: x\n---\nbody'
    expect(splitFrontMatter(text)).toEqual({ data: { description: 'Usage:\n---\nmore\n', name: 'x' }, body: 'body' })
  })

  it('returns undefined when the first line is not exactly ---', () => {
    for (const text of [
      '',
      'Intro\n\n---\nname: x\n---\n',
      '\n---\nname: x\n---\n',
      ' ----\nname: x\n---\n',
      '----\nname: x\n---\n',
      '--- \nname: x\n---\n',
      '***\nname: x\n***\n',
    ]) {
      expect(splitFrontMatter(text)).toBeUndefined()
    }
  })

  it('returns undefined when no bare --- line closes the block', () => {
    for (const text of ['---', '---\nname: x\n\n# No closing delimiter', '---\nname: x\n ---']) {
      expect(splitFrontMatter(text)).toBeUndefined()
    }
  })

  it('returns undefined when the block is not a YAML mapping', () => {
    for (const text of ['---\n---\n', '---\nJust text\n---\n', '---\n# only a comment\n---\n', '---\n- one\n- two\n---\n']) {
      expect(splitFrontMatter(text)).toBeUndefined()
    }
  })

  it('returns undefined when the block is not valid YAML', () => {
    for (const text of ['---\nname: one\nname: two\n---\n', '---\nmetadata:\n\tversion: 1\n---\n', '---\nname: *missing\n---\n']) {
      expect(splitFrontMatter(text)).toBeUndefined()
    }
  })
})
