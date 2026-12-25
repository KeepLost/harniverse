import { describe, expect, it } from 'vitest'
import { TerminalReplayNormalizer } from '@deepseek-ai/dsh-jobs-local/src/normalize.ts'

const ESC = '\x1b'

/** One normalizer case: the stream's text and what a terminal would have shown for it. */
const CASES: readonly [name: string, input: string, output: string][] = [
  ['plain text', 'plain text\n', 'plain text\n'],
  ['the final frame of a carriage-return progress line', '0%\r25%\r50%\r100%\n', '100%\n'],
  ['the text after the last carriage return, however short the frame', 'abcdef\rXY\n', 'XY\n'],
  ['a carriage return that ends the stream as an empty frame', '10%\r20%\r', ''],
  ['backspaces', 'abc\b\bXY\n', 'aXY\n'],
  ['a backspace that cannot cross a line start', '\bx\nab\bc\n', 'x\nac\n'],
  ['a backspace inside the last frame only', 'a\rb\bX\n', 'X\n'],
  ['one whole astral character per backspace', 'a😀\bb\n', 'ab\n'],
  ['the bell', 'done\x07\n', 'done\n'],
  ['CSI sequences', `${ESC}[31mred${ESC}[0m plain\n`, 'red plain\n'],
  ['the erase-line sequence a progress bar writes', `100%\r${ESC}[2KOK\n`, 'OK\n'],
  ['OSC sequences ended by BEL and by ESC \\', `${ESC}]0;title\x07a${ESC}]8;;http://x${ESC}\\b\n`, 'ab\n'],
  ['two-character ESC sequences', `a${ESC}7b${ESC}8c${ESC}Md\n`, 'abcd\n'],
  ['ESC sequences with intermediate bytes', `a${ESC}(Bb${ESC})0c\n`, 'abc\n'],
  ['a CSI sequence the line ends inside', `a${ESC}[31\n`, 'a\n'],
  ['an OSC sequence the line ends inside', `b${ESC}]0;title\n`, 'b\n'],
  ['an ESC sequence cut before its final byte', `c${ESC}(\n`, 'c\n'],
  ['a dangling escape', `d${ESC}\n`, 'd\n'],
  ['other control characters and multibyte text', '中文\ttab é 😀\n', '中文\ttab é 😀\n'],
  ['empty lines', 'a\n\n\nb\n', 'a\n\n\nb\n'],
  ['a line made only of escapes', `${ESC}[2K\n`, '\n'],
  ['CRLF line breaks', 'a\r\nb\r\n', 'a\nb\n'],
  ['an unterminated final line', 'a\n10%\r20%\nb\x07', 'a\n20%\nb'],
]

/** Everything one normalizer emits for a list of chunks. */
function normalize(chunks: readonly string[]): string {
  const normalizer = new TerminalReplayNormalizer()
  return chunks.map(chunk => normalizer.push(chunk)).join('') + normalizer.finish()
}

describe('TerminalReplayNormalizer', () => {
  it.each(CASES)('shows %s', (_name, input, output) => {
    expect(normalize([input])).toBe(output)
  })

  it.each(CASES)('shows %s identically wherever the chunks split', (_name, input, output) => {
    for (let split = 0; split <= input.length; split += 1) {
      expect(normalize([input.slice(0, split), input.slice(split)])).toBe(output)
    }
    // Code point by code point: the worst case for a carry.
    expect(normalize(Array.from(input))).toBe(output)
  })

  it('emits only completed lines and carries the rest until finish', () => {
    const normalizer = new TerminalReplayNormalizer()
    expect(normalizer.push('he')).toBe('')
    expect(normalizer.push('llo wo')).toBe('')
    expect(normalizer.push('rld\nsec')).toBe('hello world\n')
    expect(normalizer.finish()).toBe('sec')
    expect(normalizer.finish()).toBe('')
    expect(normalizer.push('again\n')).toBe('again\n')
  })
})
