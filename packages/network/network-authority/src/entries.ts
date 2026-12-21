/**
 * The entry log of one authority: what a local entry outside any agent run asked the home to sign, beside the gaps
 * the medium accounts for. Its records load as the medium holds them, so a damaged record is a gap to report and never
 * a reason to refuse the rest of the authority.
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { NetworkId, NetworkOperation, NetworkOpId } from '@deepseek-ai/dsh-network-governance'
import type { EntryGap, EntryLogRecord, EntryRecord, EntryRequest } from './types.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const VISIBLE_ASCII = /^[\x21-\x7e]+$/u
const CONTROL = /[\u0000-\u001f\u007f]/u

/**
 * What one operation asked for, as the entry log records it: the operation's type and every member whose name ends in
 * `Id`, with `parent` and `child`. No proof, key, reason, or snapshot is ever recorded.
 * @param operation - the operation a local entry asked this home to sign.
 * @returns the request the log holds beside the operation id.
 */
export function requestOf(operation: NetworkOperation): EntryRequest {
  const ids: Record<string, string> = {}
  for (const [name, value] of Object.entries(operation)) {
    if (typeof value === 'string' && (name.endsWith('Id') || name === 'parent' || name === 'child')) ids[name] = value
  }
  return { type: operation.type, ids }
}

/**
 * Rebuild one record of the entry log from the medium.
 * A record that fails to parse is damaged and answers `undefined`: the fold reports it as a gap and never as an entry.
 * @param value - the stored record, whatever the medium holds.
 * @returns the validated entry or gap marker, or `undefined` for a damaged record.
 */
export function parseEntryLogRecord(value: unknown): EntryLogRecord | undefined {
  try {
    const record = object(value)
    if (record.kind === 'gap') {
      const marker = exact(value, 'gap marker', ['kind', 'seq', 'at', 'after', 'gap'])
      return {
        kind: 'gap', seq: positive(record.seq, 'gap marker.seq'), at: instant(record.at, 'gap marker.at'),
        after: instant(marker.after, 'gap marker.after'), gap: gap(marker.gap),
      }
    }
    if (record.kind !== 'entry') throw new Error('entry log record.kind must be entry or gap')
    const entry = exact(value, 'entry', ['kind', 'seq', 'at', 'networkId', 'principal', 'auth', 'opId', 'request'])
    return {
      kind: 'entry', seq: positive(record.seq, 'entry.seq'), at: instant(record.at, 'entry.at'),
      networkId: brandString<NetworkId>(uuid(entry.networkId, 'entry.networkId')),
      principal: visible(entry.principal, 'entry.principal', 128),
      auth: visible(entry.auth, 'entry.auth', 64),
      opId: brandString<NetworkOpId>(uuid(entry.opId, 'entry.opId')),
      request: request(entry.request),
    }
  } catch {
    // Swallows the parser's own refusal only: a damaged record is the gap the caller reports.
    return undefined
  }
}

function gap(value: unknown): EntryGap {
  const record = exact(value, 'gap', ['from', 'to', 'cause', 'detail'])
  const { cause } = record
  if (cause !== 'append-failed' && cause !== 'damaged' && cause !== 'unreadable') throw new Error('gap.cause must be a known cause')
  return {
    from: instant(record.from, 'gap.from'), to: instant(record.to, 'gap.to'), cause, detail: line(record.detail, 'gap.detail'),
  }
}

/** What an entry asked for: an operation's name and the ids it named, each a bounded name. */
function request(value: unknown): EntryRequest {
  const record = exact(value, 'entry.request', ['type', 'ids'])
  if (typeof record.ids !== 'object' || record.ids === null || Array.isArray(record.ids)) throw new Error('entry.request.ids must be an object')
  const ids: Record<string, string> = {}
  for (const [key, member] of Object.entries(record.ids)) ids[key] = visible(member, `entry.request.ids.${key}`, 2048)
  return { type: visible(record.type, 'entry.request.type', 64) as EntryRequest['type'], ids }
}

/** The members of one stored object; the parser of each kind then names the members it requires. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('entry log record must be an object')
  return value as Record<string, unknown>
}

function exact(value: unknown, label: string, required: readonly string[]): Record<string, unknown> {
  const record = object(value)
  if (required.some(key => !(key in record)) || Object.keys(record).some(key => !required.includes(key))) {
    throw new Error(`${label} must carry exactly ${required.join(', ')}`)
  }
  return record
}

function positive(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${label} must be a positive safe integer`)
  return value as number
}

function instant(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${label} must be a non-negative safe integer`)
  return value as number
}

function uuid(value: unknown, label: string): string {
  const member = visible(value, label, 36)
  if (!UUID.test(member)) throw new Error(`${label} must be a lowercase UUID`)
  return member
}

function visible(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !VISIBLE_ASCII.test(value)) {
    throw new Error(`${label} must be a string of 1 to ${String(max)} visible ASCII characters`)
  }
  return value
}

/** The medium's message as the log keeps it: one bounded line without a control character. */
function line(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || CONTROL.test(value)) {
    throw new Error(`${label} must be a string of 1 to 512 characters without control characters`)
  }
  return value
}

/** The sequence number one key names; a key that is no positive safe integer is `undefined` and is reported damaged. */
function sequenceOf(key: string): number | undefined {
  const seq = Number(key)
  return Number.isSafeInteger(seq) && seq > 0 ? seq : undefined
}

/** One run of positions, named by its ends. */
function span(from: number, to: number): string {
  return from === to ? String(from) : `${String(from)}-${String(to)}`
}

/**
 * Fold the raw records of the entry log, in sequence order, into the entries that landed and the gaps the medium
 * accounts for: a persisted marker, a run of records that are missing or unreadable, or a damaged tail that reaches to
 * `now`. The positions a marker names after its `after` were appends that failed, so they are never reported as lost.
 * The sequence numbers a damaged record holds are never handed out again.
 * @param records - the raw records as the medium holds them, keyed by sequence number.
 * @param now - the reader's clock in Unix milliseconds, where a damaged reach still running ends.
 * @returns the entries, the gaps, and the next sequence number an append may take.
 */
export function foldEntryLog(
  records: Iterable<readonly [key: string, value: unknown]>, now: number,
): { readonly entries: readonly EntryRecord[]; readonly gaps: readonly EntryGap[]; readonly next: number } {
  const entries: EntryRecord[] = []
  const gaps: EntryGap[] = []
  const unnumbered = Number.MAX_SAFE_INTEGER
  const sorted = [...records].sort(([left], [right]) => (sequenceOf(left) ?? unnumbered) - (sequenceOf(right) ?? unnumbered))
  let expected = 1
  let last = 0
  let lastAt = 0
  /** Unreadable keys and lost positions, up to the record at hand. */
  let damage: string[] | undefined
  /** The positions missing right before the record at hand, until a marker explains them. */
  let missing: { readonly from: number; readonly to: number } | undefined
  const close = (to: number): void => {
    if (missing !== undefined) {
      damage ??= []
      damage.push(span(missing.from, missing.to))
      missing = undefined
    }
    if (damage === undefined) return
    gaps.push({ from: lastAt, to, cause: 'damaged', detail: `records ${damage.join(', ')} are missing or unreadable` })
    damage = undefined
  }
  for (const [key, value] of sorted) {
    const seq = sequenceOf(key)
    if (seq === undefined) {
      (damage ??= []).push(key)
      continue
    }
    if (seq > expected) missing = { from: expected, to: seq - 1 }
    const record = parseEntryLogRecord(value)
    if (record === undefined || record.seq !== seq) {
      (damage ??= []).push(key)
    } else {
      if (record.kind === 'gap' && record.gap.cause === 'append-failed' && missing !== undefined) {
        // Only a loss the marker reaches behind stays reported; the positions it names were appends that failed.
        missing = missing.from > record.after ? undefined : { from: missing.from, to: Math.min(missing.to, record.after) }
      }
      close(record.at)
      if (record.kind === 'gap') gaps.push(record.gap)
      else entries.push(record)
      lastAt = record.at
    }
    last = Math.max(last, seq)
    expected = Math.max(expected, seq + 1)
  }
  close(now)
  return { entries, gaps, next: last + 1 }
}
