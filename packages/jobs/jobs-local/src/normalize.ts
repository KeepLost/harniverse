/**
 * Terminal-replay normalization for extracted job output: a streaming,
 * line-oriented transform that reduces what a terminal would have shown to
 * plain text. It is pure — it keeps only the carry of one unterminated line.
 * @module @deepseek-ai/dsh-jobs-local/normalize
 */

/** Bell, the terminator of many OSC sequences. */
const BEL = '\x07'

/** Backspace, which a terminal turns into a one-column leftward move. */
const BACKSPACE = '\b'

/**
 * ANSI escape sequences: CSI (`ESC` `[`, parameter and intermediate bytes,
 * final byte 0x40-0x7E), OSC (`ESC` `]` up to `BEL` or `ESC` `\`), and the
 * other `ESC` sequences (optional intermediates 0x20-0x2F, then a final byte
 * 0x30-0x7E: the two-character form when there are no intermediates). A
 * sequence the line ends inside is consumed up to that end.
 */
const ESCAPE_SEQUENCES = /\x1b(?:\[[\x20-\x3f]*[\x40-\x7e]?|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[\x20-\x2f]*[\x30-\x7e]?)/g

/**
 * Reduce one line to the text a terminal shows: free of escape sequences,
 * the last carriage-return frame only, backspaces and bells resolved.
 * @param line - the line without its newline.
 * @param terminated - whether a newline ends the line.
 * @returns the visible text of the line.
 */
function visibleLine(line: string, terminated: boolean): string {
  const plain = line.replace(ESCAPE_SEQUENCES, '')
  // A carriage return right before the newline is the CR of a CRLF pair, not a redraw.
  const framed = terminated && plain.endsWith('\r') ? plain.slice(0, -1) : plain
  const frame = framed.slice(framed.lastIndexOf('\r') + 1)
  const visible: string[] = []
  for (const character of frame) {
    if (character === BACKSPACE) visible.pop()
    else if (character !== BEL) visible.push(character)
  }
  return visible.join('')
}

/**
 * Streaming terminal-replay normalizer over decoded text chunks: feed each
 * chunk to {@link push} and close the stream with {@link finish}. Newlines
 * are preserved, a line that ends up empty stays empty, and an unterminated
 * line is carried until it ends or the stream closes.
 */
export class TerminalReplayNormalizer {
  /** Text of the current line that no newline has ended yet. */
  private carry = ''

  /**
   * Feed one chunk of output.
   * @param chunk - decoded text produced since the previous feed.
   * @returns every line this chunk ended, normalized, each keeping its newline.
   */
  push(chunk: string): string {
    this.carry += chunk
    let emitted = ''
    let start = 0
    let newline = this.carry.indexOf('\n', start)
    while (newline !== -1) {
      emitted += `${visibleLine(this.carry.slice(start, newline), true)}\n`
      start = newline + 1
      newline = this.carry.indexOf('\n', start)
    }
    this.carry = this.carry.slice(start)
    return emitted
  }

  /**
   * Normalize the unterminated final line and empty the carry.
   * @returns the final line without a newline; empty when nothing is pending.
   */
  finish(): string {
    const last = visibleLine(this.carry, false)
    this.carry = ''
    return last
  }
}
