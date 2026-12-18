/** Network destinations a `rest.call` names: normalized origins, HTTP methods, and path-segment prefixes. */

import { describe, expect, it } from 'vitest'
import { normalizeMethod, normalizeOrigin, normalizePath, normalizePrefix, prefixCovers } from '../src/index.ts'
import { failure } from './harness.ts'

const LIMIT = 2048

describe('normalizeOrigin', () => {
  it('keeps the scheme and the lowercase host, dropping only the scheme\'s own default port', () => {
    expect(normalizeOrigin('https://Orders.Example')).toBe('https://orders.example')
    expect(normalizeOrigin('HTTPS://ORDERS.EXAMPLE:443/')).toBe('https://orders.example')
    expect(normalizeOrigin('https://orders.example:443')).toBe('https://orders.example')
    expect(normalizeOrigin('https://orders.example:0443')).toBe('https://orders.example')
    expect(normalizeOrigin('http://orders.example:80')).toBe('http://orders.example')
    expect(normalizeOrigin('http://orders.example')).toBe('http://orders.example')
    expect(normalizeOrigin('https://orders.example:80')).toBe('https://orders.example:80')
    expect(normalizeOrigin('http://orders.example:443')).toBe('http://orders.example:443')
    expect(normalizeOrigin('https://orders.example:8443')).toBe('https://orders.example:8443')
    expect(normalizeOrigin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
  })

  it('keeps an IPv6 host in its brackets', () => {
    expect(normalizeOrigin('https://[2001:db8::1]')).toBe('https://[2001:db8::1]')
    expect(normalizeOrigin('http://[2001:DB8::1]:80')).toBe('http://[2001:db8::1]')
    expect(normalizeOrigin('http://[2001:db8::1]:8080')).toBe('http://[2001:db8::1]:8080')
  })

  it('refuses garbage that is no URL at all', () => {
    const detail = 'an endpoint is an absolute origin'
    for (const value of ['', 'orders.example', 'not a url', '//orders.example', 'https//orders.example', 'https://']) {
      expect(failure(() => normalizeOrigin(value))).toMatchObject({ reason: 'INVALID_COMMAND', detail })
    }
  })

  it('refuses another scheme, a path, a query, a fragment, and userinfo', () => {
    const detail = 'an endpoint is a bare http or https origin without a path'
    for (const value of [
      'ftp://orders.example',
      'ws://orders.example',
      'wss://orders.example:443',
      'file:///srv/agents',
      'javascript:alert(1)',
      'https://orders.example/api',
      'https://orders.example/api/',
      'https://orders.example?x=1',
      'https://orders.example/?x=1',
      'https://orders.example#top',
      'https://orders.example/#top',
      'https://user:secret@orders.example',
      'https://user@orders.example',
      'https://user@orders.example:8443',
      'https://orders.example@evil.example/',
      'https://orders.example:8443/api?x=1#top',
    ]) {
      expect(failure(() => normalizeOrigin(value))).toMatchObject({ reason: 'INVALID_COMMAND', detail })
    }
  })
})

describe('normalizePrefix', () => {
  it('returns a clean prefix unchanged: a leading slash and never a trailing one, except the root', () => {
    expect(normalizePrefix('/')).toBe('/')
    expect(normalizePrefix('/x')).toBe('/x')
    expect(normalizePrefix('/x/y')).toBe('/x/y')
    expect(normalizePrefix('/x-y_z~.')).toBe('/x-y_z~.')
    expect(normalizePrefix('/x/~/y/:id')).toBe('/x/~/y/:id')
    expect(normalizePrefix(`/${'a'.repeat(LIMIT - 1)}`)).toBe(`/${'a'.repeat(LIMIT - 1)}`)
  })

  it('refuses a prefix that is not a clean path prefix', () => {
    const detail = 'a path prefix starts with a slash and carries no query, fragment, or trailing slash'
    const longest = `/${'a'.repeat(LIMIT)}`
    for (const prefix of ['', 'x', 'x/', '//', '///', '/x//y', '/x/', '/x/y/', '/x?y=1', '/x?', '/x#top', '/x#', '/x\\y', '/x\\', longest]) {
      expect(failure(() => normalizePrefix(prefix))).toMatchObject({ reason: 'INVALID_COMMAND', detail })
    }
  })
})

describe('normalizePath', () => {
  it('returns a concrete path unchanged, trailing slash and repeated slash included', () => {
    expect(normalizePath('/')).toBe('/')
    expect(normalizePath('/x')).toBe('/x')
    expect(normalizePath('/x/y/')).toBe('/x/y/')
    expect(normalizePath('/x//y')).toBe('/x//y')
    expect(normalizePath(`/${'a'.repeat(LIMIT - 1)}`)).toBe(`/${'a'.repeat(LIMIT - 1)}`)
  })

  it('refuses a path without a leading slash or with a query or a fragment', () => {
    const detail = 'a request path starts with a slash and carries no query or fragment'
    for (const value of ['', 'x', 'x/y', '/x?y=1', '/x?', '/x#top', '/x#', '/x\\y', '/x\\', `/${'a'.repeat(LIMIT)}`]) {
      expect(failure(() => normalizePath(value))).toMatchObject({ reason: 'INVALID_COMMAND', detail })
    }
  })
})

describe('normalizeMethod', () => {
  it('returns the method in uppercase', () => {
    expect(normalizeMethod('get')).toBe('GET')
    expect(normalizeMethod('patch')).toBe('PATCH')
    expect(normalizeMethod('mkCalendar')).toBe('MKCALENDAR')
    expect(normalizeMethod('x-custom_1')).toBe('X-CUSTOM_1')
    expect(normalizeMethod("!'a*b+c.d-e^f_g`h|i~j")).toBe("!'A*B+C.D-E^F_G`H|I~J")
    expect(normalizeMethod('a'.repeat(32))).toBe('A'.repeat(32))
  })

  it('refuses an empty method, an oversized one, or one that is not an HTTP token', () => {
    const detail = 'a method is an HTTP token'
    for (const value of ['', 'GET POST', 'GET\n', ' GET', 'GET ', 'GET,', 'GET;', 'GET"', 'Ü', 'a'.repeat(33), "a'b("]) {
      expect(failure(() => normalizeMethod(value))).toMatchObject({ reason: 'INVALID_COMMAND', detail })
    }
  })
})

describe('prefixCovers', () => {
  it('lets a prefix cover itself and the paths under it, segment by segment', () => {
    expect(prefixCovers('/x', '/x')).toBe(true)
    expect(prefixCovers('/x', '/x/')).toBe(true)
    expect(prefixCovers('/x', '/x/y')).toBe(true)
    expect(prefixCovers('/x', '/x/y/z')).toBe(true)
    expect(prefixCovers('/x/y', '/x/y/z')).toBe(true)
    expect(prefixCovers('/x', '/xyz')).toBe(false)
    expect(prefixCovers('/x', '/')).toBe(false)
    expect(prefixCovers('/x/y', '/x/yz')).toBe(false)
    expect(prefixCovers('/x/y', '/x')).toBe(false)
    expect(prefixCovers('/x/', '/x/y')).toBe(false)
  })

  it('lets the root prefix cover every path', () => {
    expect(prefixCovers('/', '/')).toBe(true)
    expect(prefixCovers('/', '/anything')).toBe(true)
    expect(prefixCovers('/', '/at/all/deeply/nested/')).toBe(true)
  })
})
