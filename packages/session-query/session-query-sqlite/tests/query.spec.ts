import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionSearchCursor, type SessionQueryErrorCode } from '@deepseek-ai/dsh-session-query'
import {
  buildActivityWhere,
  buildEventWhere,
  buildSessionWhere,
  ftsTermList,
  makeSnippet,
  ngramFtsText,
  normalizeEventRequest,
  normalizeFindRequest,
  normalizeSessionRequest,
  quoteFtsData,
  relevanceExpression,
  requestFingerprint,
  SQLITE_FTS5_OUTER_PREDICATE_LIMIT,
  SQLITE_MAX_PAGE_LIMIT,
  type NormalizedEventRequest,
  type NormalizedFindRequest,
  type NormalizedSessionRequest,
} from '../src/query.ts'

const limits = { defaultLimit: 2, maxLimit: 3 }

function expectCode(code: SessionQueryErrorCode): Error {
  return expect.objectContaining({ code }) as Error
}

describe('SQLite search request normalization', () => {
  it('normalizes both scopes, defaults arrays and limits, and preserves cursors', () => {
    expect(normalizeSessionRequest({ query: '  alpha\n beta  ' }, limits)).toEqual({
      kind: 'sessions',
      query: 'alpha beta',
      sessionFilters: [],
      eventFilters: [],
      limit: 2,
    })
    expect(normalizeSessionRequest({
      query: 'needle',
      sessionFilters: [{ kind: 'availability', values: ['live'] }],
      eventFilters: [{ kind: 'surface', values: ['current'] }],
      limit: 3,
      cursor: SessionSearchCursor('next'),
    }, limits)).toEqual({
      kind: 'sessions',
      query: 'needle',
      sessionFilters: [{ kind: 'availability', values: ['live'] }],
      eventFilters: [{ kind: 'surface', values: ['current'] }],
      limit: 3,
      cursor: SessionSearchCursor('next'),
    })
    expect(normalizeEventRequest({ sessionId: SessionId('s'), query: 'needle' }, limits)).toEqual({
      kind: 'events',
      sessionId: SessionId('s'),
      query: 'needle',
      filters: [],
      limit: 2,
    })
    expect(normalizeEventRequest({
      sessionId: SessionId('s'),
      query: 'needle',
      filters: [{ kind: 'seq', from: 1 }],
      cursor: SessionSearchCursor('next'),
    }, limits)).toEqual({
      kind: 'events',
      sessionId: SessionId('s'),
      query: 'needle',
      filters: [{ kind: 'seq', from: 1 }],
      limit: 2,
      cursor: SessionSearchCursor('next'),
    })
    expect(normalizeFindRequest({
      title: '  Current   title ',
      sessionFilters: [{ kind: 'cwd', values: ['/work'] }],
      activity: { from: 10, to: 20 },
    }, limits)).toEqual({
      kind: 'find',
      title: 'Current title',
      sessionFilters: [{ kind: 'cwd', values: ['/work'] }],
      activity: { from: 10, to: 20 },
      limit: 2,
    })
    expect(normalizeFindRequest({ title: 'open-ended start', activity: { to: 20 } }, limits)).toEqual({
      kind: 'find',
      title: 'open-ended start',
      sessionFilters: [],
      activity: { to: 20 },
      limit: 2,
    })
    expect(normalizeFindRequest({ title: 'open-ended end', activity: { from: 10 } }, limits)).toEqual({
      kind: 'find',
      title: 'open-ended end',
      sessionFilters: [],
      activity: { from: 10 },
      limit: 2,
    })
  })

  it('rejects non-text, blank, non-integer, non-positive, and oversized requests', () => {
    expect(() => normalizeSessionRequest({ query: 1 as never }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
    expect(() => normalizeSessionRequest({ query: ' \n ' }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
    expect(() => normalizeSessionRequest({ query: 'bad\0query' }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
    expect(() => normalizeFindRequest({ title: '   ' }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
    expect(() => normalizeFindRequest({ activity: { from: 2, to: 1 } }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => normalizeEventRequest({ sessionId: 1 as never, query: 'x' }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => normalizeEventRequest({
      sessionId: SessionId('s'),
      query: 'x',
      cursor: 1 as never,
    }, limits)).toThrow(expectCode('SESSION_QUERY_INVALID_CURSOR'))
    expect(() => normalizeSessionRequest({
      query: 'x',
      eventFilters: [{ kind: 'text', text: 'x' } as never],
    }, limits)).toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => normalizeSessionRequest({
      query: 'x',
      eventFilters: [{} as never],
    }, limits)).toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    for (const limit of [1.5, 0, 4]) {
      expect(() => normalizeEventRequest({ sessionId: SessionId('s'), query: 'x', limit }, limits))
        .toThrow(expectCode('SESSION_QUERY_INVALID_LIMIT'))
    }
    expect(() => normalizeEventRequest({
      sessionId: SessionId('s'),
      query: 'x',
      limit: SQLITE_MAX_PAGE_LIMIT + 1,
    }, { defaultLimit: 1, maxLimit: SQLITE_MAX_PAGE_LIMIT + 1 }))
      .toThrow(expectCode('SESSION_QUERY_INVALID_LIMIT'))
  })

  it('materializes owned filter values during normalization', () => {
    const values = ['live'] as Array<'live' | 'persisted'>
    const filter = { kind: 'availability' as const, values }
    const request = { query: 'needle', sessionFilters: [filter] }
    const normalized = normalizeSessionRequest(request, limits)

    values[0] = 'persisted'
    request.sessionFilters.push({ kind: 'availability', values: ['persisted'] })
    expect(normalized.sessionFilters).toEqual([{ kind: 'availability', values: ['live'] }])
  })
})

describe('SQLite search predicate compilation', () => {
  it('compiles optional raw-activity ranges independently from content predicates', () => {
    expect(buildActivityWhere(undefined)).toEqual({ sql: '', params: [], predicateCount: 0 })
    expect(buildActivityWhere({ from: 1, to: 2 })).toEqual({
      sql: 'CAST(time AS INTEGER) >= ? AND CAST(time AS INTEGER) <= ?',
      params: [1, 2],
      predicateCount: 2,
    })
  })

  it('compiles all logical-session clauses including empty and nullable values', () => {
    expect(buildSessionWhere([])).toEqual({ sql: '', params: [], predicateCount: 0 })
    expect(buildSessionWhere([{ kind: 'id', values: [] }])).toEqual({
      sql: '0',
      params: [],
      predicateCount: 1,
    })
    expect(buildSessionWhere([{ kind: 'id', values: [SessionId('a'), SessionId('b')] }])).toEqual({
      sql: 'session_id IN (?, ?)',
      params: [SessionId('a'), SessionId('b')],
      predicateCount: 1,
    })
    expect(buildSessionWhere([{ kind: 'cwd', values: [] }])).toEqual({
      sql: '0',
      params: [],
      predicateCount: 1,
    })
    expect(buildSessionWhere([{ kind: 'cwd', values: [null] }])).toEqual({
      sql: '(cwd IS NULL)',
      params: [],
      predicateCount: 1,
    })
    expect(buildSessionWhere([{ kind: 'cwd', values: ['/a'] }])).toEqual({
      sql: '(cwd IN (?))',
      params: ['/a'],
      predicateCount: 1,
    })
    expect(buildSessionWhere([{ kind: 'parent', values: [SessionId('p'), null] }])).toEqual({
      sql: '(parent_session IN (?) OR parent_session IS NULL)',
      params: [SessionId('p')],
      predicateCount: 1,
    })
    expect(buildSessionWhere([
      { kind: 'created-at', from: 1, to: 2 },
      { kind: 'availability', values: [] },
      { kind: 'availability', values: ['live', 'live'] },
      { kind: 'availability', values: ['live', 'persisted'] },
    ])).toEqual({
      sql: 'CAST(created_at AS INTEGER) >= ? AND CAST(created_at AS INTEGER) <= ? AND 0 AND live = 1',
      params: [1, 2],
      predicateCount: 4,
    })
    expect(buildSessionWhere([{ kind: 'created-at' }])).toEqual({
      sql: '',
      params: [],
      predicateCount: 0,
    })
  })

  it('compiles every event clause and empty lists', () => {
    expect(buildEventWhere([
      { kind: 'seq', from: 1 },
      { kind: 'time', to: 9 },
      { kind: 'type', values: ['user/message'] },
      { kind: 'surface', values: ['current', 'log-only'] },
    ])).toEqual({
      sql: 'CAST(seq AS INTEGER) >= ? AND CAST(time AS INTEGER) <= ? AND type IN (?) AND surface IN (?, ?)',
      params: [1, 9, 'user/message', 'current', 'log-only'],
      predicateCount: 4,
    })
    expect(buildEventWhere([
      { kind: 'type', values: [] },
      { kind: 'surface', values: [] },
    ])).toEqual({ sql: '0 AND 0', params: [], predicateCount: 2 })
  })

  it('rejects predicate builders above the supported FTS5 outer budget', () => {
    const filters = Array.from(
      { length: SQLITE_FTS5_OUTER_PREDICATE_LIMIT },
      () => ({ kind: 'id' as const, values: [SessionId('safe')] }),
    )

    expect(buildSessionWhere(filters).predicateCount).toBe(SQLITE_FTS5_OUTER_PREDICATE_LIMIT)
    expect(() => buildSessionWhere([
      ...filters,
      { kind: 'id', values: [SessionId('over')] },
    ])).toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
  })

  it('rejects runtime-unknown filter discriminants in both SQL builders', () => {
    expect(() => buildSessionWhere([{ kind: 'future' } as never]))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => buildEventWhere([{ kind: 'future' } as never]))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => buildSessionWhere([{ kind: 'availability', values: ['future'] } as never]))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => buildSessionWhere([{} as never]))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
  })
})

describe('SQLite query identity and presentation', () => {
  it('quotes all caller MATCH syntax as data', () => {
    expect(quoteFtsData('say "needle" OR *')).toBe('"say" """needle""" "OR" "*"')
  })

  it('binds the strict conjunction into request identity and rejects every other mode', () => {
    expect(normalizeSessionRequest({ query: 'needle', match: 'all' }, limits)).toMatchObject({ match: 'all' })
    expect(normalizeEventRequest({ sessionId: SessionId('s'), query: 'needle', match: 'all' }, limits))
      .toMatchObject({ match: 'all' })
    expect(normalizeSessionRequest({ query: 'needle' }, limits)).not.toHaveProperty('match')
    expect(normalizeEventRequest({ sessionId: SessionId('s'), query: 'needle' }, limits)).not.toHaveProperty('match')
    for (const match of ['any', 'sometimes']) {
      expect(() => normalizeSessionRequest({ query: 'needle', match: match as never }, limits))
        .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
      expect(() => normalizeEventRequest({ sessionId: SessionId('s'), query: 'needle', match: match as never }, limits))
        .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    }

    const events: NormalizedEventRequest = {
      kind: 'events', sessionId: SessionId('s'), query: 'needle', limit: 2, filters: [],
    }
    expect(requestFingerprint(events)).not.toBe(requestFingerprint({ ...events, match: 'all' as const }))
    const sessions: NormalizedSessionRequest = {
      kind: 'sessions', query: 'needle', limit: 2, sessionFilters: [], eventFilters: [],
    }
    expect(requestFingerprint(sessions)).not.toBe(requestFingerprint({ ...sessions, match: 'all' as const }))
  })

  it('recalls every token and weighs every whole word of the relevance query', () => {
    expect(relevanceExpression('renderLoginPage 登录超时 timeout')).toBe(
      '"render" OR "Login" OR "Page" OR "登录" OR "录超" OR "超时" OR "timeout"'
      + ' OR "render Login Page" OR "登录 录超 超时"',
    )
    // Tokens FTS5 splits from a chunk, a quoted word, and separator-only text
    // all stay literal phrases.
    expect(relevanceExpression('p12-13 say "needle" *')).toBe(
      '"p12" OR "p" OR "12" OR "13" OR "say" OR "needle" OR "p12 p 12-13" OR """needle""" OR "*"',
    )
    expect(relevanceExpression('p103')).toBe('"p103" OR "p" OR "103" OR "p103 p 103"')
  })

  it('splits camel-case identifiers into their parts on both sides of the index', () => {
    expect(ngramFtsText('renderLoginPage XMLHttpRequest v4Pro iOS TODO 登录页面'))
      .toBe('render Login Page XML Http Request v4 v 4 Pro i OS TODO 登录 录页 页面')
    expect(ftsTermList(ngramFtsText('renderLoginPage'))).toEqual(['render', 'Login', 'Page'])
  })

  it('canonicalizes request and filter ordering in both scopes', () => {
    const sessionA: NormalizedSessionRequest = {
      kind: 'sessions',
      query: 'needle',
      limit: 2,
      sessionFilters: [
        { kind: 'cwd', values: ['/b', '/a'] },
        { kind: 'parent', values: [null, SessionId('p')] },
        { kind: 'id', values: [SessionId('same'), SessionId('same')] },
        { kind: 'created-at', from: 1 },
      ],
      eventFilters: [{ kind: 'time', to: 9 }],
    }
    const sessionB: NormalizedSessionRequest = {
      kind: 'sessions',
      query: 'needle',
      limit: 2,
      sessionFilters: [
        { kind: 'created-at', from: 1 },
        { kind: 'id', values: [SessionId('same'), SessionId('same')] },
        { kind: 'parent', values: [SessionId('p'), null] },
        { kind: 'cwd', values: ['/a', '/b'] },
      ],
      eventFilters: [{ kind: 'time', to: 9 }],
    }
    expect(requestFingerprint(sessionA)).toBe(requestFingerprint(sessionB))

    const eventA: NormalizedEventRequest = {
      kind: 'events',
      sessionId: SessionId('s'),
      query: 'needle',
      limit: 2,
      filters: [{ kind: 'seq' }, { kind: 'surface', values: ['shadowed', 'current'] }],
    }
    const eventB: NormalizedEventRequest = {
      kind: 'events',
      sessionId: SessionId('s'),
      query: 'needle',
      limit: 2,
      filters: [{ kind: 'surface', values: ['current', 'shadowed'] }, { kind: 'seq' }],
    }
    expect(requestFingerprint(eventA)).toBe(requestFingerprint(eventB))
    expect(requestFingerprint(eventA)).not.toBe(requestFingerprint({ ...eventB, sessionId: SessionId('other') }))

    const findA: NormalizedFindRequest = {
      kind: 'find',
      title: 'title',
      sessionFilters: [{ kind: 'cwd', values: ['/b', '/a'] }],
      activity: { from: 1, to: 2 },
      limit: 2,
    }
    const findB: NormalizedFindRequest = {
      kind: 'find',
      title: 'title',
      sessionFilters: [{ kind: 'cwd', values: ['/a', '/b'] }],
      activity: { from: 1, to: 2 },
      limit: 2,
    }
    expect(requestFingerprint(findA)).toBe(requestFingerprint(findB))
    expect(requestFingerprint(findA)).not.toBe(requestFingerprint({ ...findB, title: 'other' }))
  })

  it('normalizes, bounds, and positions snippets by Unicode code point', () => {
    expect(makeSnippet('  short\ntext  ', [], 20)).toBe('short text')
    expect(makeSnippet('abcdef', ['f'], 1)).toBe('…')
    expect(makeSnippet('abcdefghij', [], 5)).toBe('abcd…')
    expect(makeSnippet('abcdefghij', ['c'], 5)).toBe('…bcd…')
    expect(makeSnippet('abcdefghij', ['c'], 3)).toBe('…c…')
    expect(makeSnippet('abcdef', ['f'], 2)).toBe('…f')
    expect(makeSnippet('abcdef', ['f'], 5)).toBe('…cdef')
    expect(makeSnippet('  x—café\n y  ', ['café'], 20)).toBe('x—café y')
  })

  it('presents folded script continua as their source prose', () => {
    // Bigram folding is how CJK/kana/hangul sub-words stay searchable under
    // `unicode61`. It is an index encoding: snippets carry the source prose,
    // so no character repeats and no author whitespace disappears.
    for (const prose of [
      '中文文字符总是会重复吗',
      '压缩会话历史检索',
      '你好 世界',
      '日本語 テスト',
      '한국어 검색',
      'hello 世界 foo',
    ]) {
      expect(makeSnippet(prose, ftsTermList(ngramFtsText(prose)), 240)).toBe(prose)
    }
  })

  it('anchors the excerpt window on the earliest folded term occurrence', () => {
    const prose = `${'补白'.repeat(20)}锚点${'补白'.repeat(20)}`
    const anchored = makeSnippet(prose, ftsTermList(ngramFtsText('锚点')), 12)
    expect(anchored).toBe('…补白补白锚点补白补白…')
    // Terms are tried in query order, but the window follows the earliest hit.
    expect(makeSnippet('alpha bravo charlie', ['charlie', 'bravo'], 9)).toBe('…ha brav…')
    // Case and diacritics fold for anchoring; an unmatched term keeps the head.
    expect(makeSnippet('a—Café serves tea', ['cafe'], 9)).toBe('a—Café s…')
    expect(makeSnippet('abcdefghij', ['zz'], 5)).toBe('abcd…')
    // Combining marks and characters whose lowercase expands stay comparable.
    expect(makeSnippet(`abc\u0301İ${'d'.repeat(20)}`, ['İ'], 6)).toBe('…c\u0301İd…')
  })

  it('splits folded text into anchor terms and drops empty pieces', () => {
    expect(ftsTermList(ngramFtsText('压缩会话 归档'))).toEqual(['压缩', '缩会', '会话', '归档'])
    expect(ftsTermList('')).toEqual([])
    expect(ftsTermList(' alpha  bravo ')).toEqual(['alpha', 'bravo'])
  })
})
