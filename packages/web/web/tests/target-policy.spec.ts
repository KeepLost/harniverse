import { describe, expect, it } from 'vitest'
import { assertPublicTarget, isPublicIp, parseHttpUrl } from '../src/target-policy.ts'

describe('parseHttpUrl', () => {
  it('returns the parsed target for an http(s) URL without embedded credentials', () => {
    expect(parseHttpUrl('https://example.com/x?y=1').hostname).toBe('example.com')
    expect(parseHttpUrl('http://example.com:8080/').port).toBe('8080')
  })

  it.each(['not a url', 'ftp://example.com', 'file:///etc/passwd'])('reports %s as WEB_INVALID_URL', (input) => {
    expect(() => parseHttpUrl(input)).toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
  })

  it('reports embedded credentials as WEB_BLOCKED_URL', () => {
    expect(() => parseHttpUrl('https://user:pass@example.com')).toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
  })
})

describe('assertPublicTarget', () => {
  it.each([
    'https://example.com/',
    'https://8.8.8.8/',
    'https://[2606:4700:4700::1111]/',
    'https://intranet.example.com/',
  ])('admits a public target: %s', (input) => {
    expect(() => { assertPublicTarget(new URL(input)) }).not.toThrow()
  })

  it.each([
    'http://0.0.0.0/',
    'http://10.0.0.1/',
    'http://100.64.0.1/',
    'http://127.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://172.16.0.1/',
    'http://192.168.1.1/',
    'http://[::]/',
    'http://[::1]/',
    'http://[::ffff:93.184.216.34]/',
    'http://[64:ff9b::1.2.3.4]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://localhost/',
    'http://LOCALHOST/',
    'http://api.localhost/',
  ])('refuses an obviously non-public target as WEB_BLOCKED_URL without resolving it: %s', (input) => {
    expect(() => { assertPublicTarget(new URL(input)) }).toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
  })
})

describe('isPublicIp', () => {
  it.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.1.1',
    '172.16.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
  ])('classifies the non-public IPv4 address %s', (address) => {
    expect(isPublicIp(address)).toBe(false)
  })

  it.each(['1.1.1.1', '8.8.8.8', '93.184.216.34'])('classifies the public IPv4 address %s', (address) => {
    expect(isPublicIp(address)).toBe(true)
  })

  it.each([
    '::',
    '::127.0.0.1',
    '::1',
    '::ffff:93.184.216.34',
    '64:ff9b::1',
    '64:ff9b:1::1',
    '100::1',
    '2001::1',
    '2001:0:1::1',
    '2001:0:10::1',
    '2001:0:20::1',
    '2001:0db8:0000:0000:0000:0000:0000:0001',
    '2001:2::1',
    '3fff::1',
    'fc00::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
  ])('classifies the non-public IPv6 address %s', (address) => {
    expect(isPublicIp(address)).toBe(false)
  })

  it.each([
    '2606:4700::',
    '2606:4700:4700:1111:2222:3333:4444:5555',
    '2001:4860:4860::8888',
    '2001:4860:4860:8888:0:0:0:8888',
  ])('classifies the public IPv6 address %s', (address) => {
    expect(isPublicIp(address)).toBe(true)
  })

  it('strips the brackets a URL hostname keeps around an IPv6 literal', () => {
    expect(isPublicIp('[2606:4700:4700::1111]')).toBe(true)
    expect(isPublicIp('[::1]')).toBe(false)
  })

  it('treats a non-IP string as non-public', () => {
    expect(isPublicIp('example.com')).toBe(false)
    expect(isPublicIp('')).toBe(false)
  })
})
