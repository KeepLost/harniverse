/**
 * The latest visible line of a polled output ring, for the collapsed bash
 * row's `最近` hint.
 * @module
 */

/**
 * Everything a terminal paints without advancing a visible column: OSC
 * strings (window title, hyperlinks), CSI sequences (color, cursor movement,
 * erases), and the remaining C0 controls.
 */
const INVISIBLE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g

/**
 * Read the latest line a ring shows, the way a terminal would have painted
 * it: trailing blank lines are not output, a progress redraw counts as its
 * final frame (the part after the last carriage return), and escape
 * sequences carry no text.
 * @param text - the output polled so far, from offset 0.
 * @returns the trimmed visible text of the latest non-empty line, or null while nothing visible was written.
 */
export function latestOutputLine(text: string): string | null {
  for (const line of text.split('\n').reverse()) {
    const frame = line.slice(line.lastIndexOf('\r') + 1).replace(INVISIBLE, '').trim()
    if (frame !== '') return frame
  }
  return null
}
