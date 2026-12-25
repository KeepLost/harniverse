// The one DOM form of a parsed output line, shared by TerminalBlock and
// PagedTextViewer so a colored run renders identically on every surface.

import type { ReactNode } from 'react'
import type { AnsiLine } from './ansi.ts'

/**
 * Render one parsed output line. Runs without SGR state render as bare text,
 * so uncolored output carries no span wrappers.
 * @param line - the line's styled runs.
 * @returns the line's children.
 */
export function renderAnsiLine(line: AnsiLine): ReactNode[] {
  return line.map((span, index) => span.style === undefined
    ? span.text
    : <span key={index} style={span.style}>{span.text}</span>)
}
