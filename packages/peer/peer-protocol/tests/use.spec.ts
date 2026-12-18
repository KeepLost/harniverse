/** The canonical description of one peer business use: the value a `peer.use` permit binds on both endpoints. */

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { PEER_USE_METHODS, isPeerUseMethod, peerUseResource } from '../src/index.ts'

const SURFACE = { delegate: true, message: false, list: true, artifacts: false }
const MANIFEST = { name: 'quarterly-report.pdf', mediaType: 'application/pdf', bytes: 4096, sha256: 'AAA' }
const UPLOADS = [{ uploadId: 'staging-1', sha256: 'BBB' }]

/** Unpadded base64url SHA-256 of one UTF-8 text. */
const digestOf = (text: string): string => createHash('sha256').update(text, 'utf8').digest('base64url')

/** The append description of one canonical base64 chunk. */
const appendOf = (dataBase64: string) => peerUseResource('append', { uploadId: 'staging-1', offset: 6, dataBase64 })

describe('isPeerUseMethod', () => {
  it('names the ten business methods and nothing that pairs or is unknown', () => {
    expect([...PEER_USE_METHODS]).toStrictEqual([
      'delegate', 'followup', 'result', 'sessions', 'cancel', 'subscribe', 'surface', 'upload', 'append', 'download',
    ])
    for (const method of PEER_USE_METHODS) expect(isPeerUseMethod(method)).toBe(true)
    for (const method of ['challenge', 'hello', 'unknown', '', 'Delegate']) expect(isPeerUseMethod(method)).toBe(false)
  })
})

describe('peerUseResource', () => {
  it('binds a delegate to the prompt\'s digest and to every optional field it carries', () => {
    const prompt = 'Summarize the quarterly report'
    const digest = digestOf(prompt)
    const everything = { cwd: 'notes', profile: 'reviewer', timeoutMs: 30_000, uploads: UPLOADS }
    const carried: readonly (readonly [Record<string, unknown>, Record<string, unknown>])[] = [
      [{}, {}],
      [{ cwd: 'notes' }, { cwd: 'notes' }],
      [{ profile: 'reviewer' }, { profile: 'reviewer' }],
      [{ timeoutMs: 30_000 }, { timeoutMs: 30_000 }],
      [{ uploads: UPLOADS }, { uploads: UPLOADS }],
      [everything, everything],
    ]
    for (const [request, optional] of carried) {
      expect(peerUseResource('delegate', { prompt, ...request })).toStrictEqual({ method: 'delegate', prompt: digest, ...optional })
    }
    expect(digest).not.toContain('quarterly')
  })

  it('binds a follow-up to its session and the prompt\'s digest, with or without the wait and the uploads', () => {
    const prompt = 'And the risks?'
    const digest = digestOf(prompt)
    const both = { timeoutMs: 5_000, uploads: UPLOADS }
    const carried: readonly (readonly [Record<string, unknown>, Record<string, unknown>])[] = [
      [{}, {}],
      [{ timeoutMs: 5_000 }, { timeoutMs: 5_000 }],
      [{ uploads: UPLOADS }, { uploads: UPLOADS }],
      [both, both],
    ]
    for (const [request, optional] of carried) {
      expect(peerUseResource('followup', { sessionId: 's-1', prompt, ...request }))
        .toStrictEqual({ method: 'followup', sessionId: 's-1', prompt: digest, ...optional })
    }
  })

  it('binds a result, a cancellation, a surface change, an upload, and a download to exactly what they name', () => {
    expect(peerUseResource('result', { sessionId: 's-1', messageId: 'm-2' }))
      .toStrictEqual({ method: 'result', sessionId: 's-1', messageId: 'm-2' })
    expect(peerUseResource('cancel', { sessionId: 's-1' })).toStrictEqual({ method: 'cancel', sessionId: 's-1' })
    expect(peerUseResource('surface', { surface: SURFACE })).toStrictEqual({ method: 'surface', surface: SURFACE })
    expect(peerUseResource('upload', { manifest: MANIFEST })).toStrictEqual({ method: 'upload', manifest: MANIFEST })
    expect(peerUseResource('download', { path: 'notes/report.md' })).toStrictEqual({ method: 'download', path: 'notes/report.md' })
  })

  it('binds a listing and a subscription to the method alone', () => {
    expect(peerUseResource('sessions', {})).toStrictEqual({ method: 'sessions' })
    expect(peerUseResource('subscribe', {})).toStrictEqual({ method: 'subscribe' })
  })

  it('binds an append to the decoded length of its canonical base64 chunk, one- and two-character padding included', () => {
    const lengths: readonly (readonly [string, number])[] = [
      ['QQ==', 1], ['QUI=', 2], ['QUJD', 3], ['QUJDRA==', 4], ['QUJDREU=', 5], ['QUJDREVG', 6], ['AAAA', 3], ['AAAB', 3],
    ]
    const chunk = (bytes: number) => ({ method: 'append', uploadId: 'staging-1', offset: 6, bytes })
    for (const [dataBase64, bytes] of lengths) {
      expect(appendOf(dataBase64)).toStrictEqual(chunk(bytes))
    }
    for (let length = 0; length < 70; length += 1) {
      expect(appendOf(Buffer.alloc(length, 0x41).toString('base64'))).toStrictEqual(chunk(length))
    }
  })

  it('leaves the proof and the permit out of every description', () => {
    const carried = { proof: { instanceId: 'i', timestamp: 1, nonce: 'n', signature: 's' }, permit: 'token' }
    const business = {
      prompt: 'p', sessionId: 's', messageId: 'm', surface: SURFACE, manifest: MANIFEST, uploadId: 'u', offset: 0, dataBase64: 'QUJD',
      path: 'f',
    }
    for (const method of PEER_USE_METHODS) {
      const resource = peerUseResource(method, { ...carried, ...business })
      expect(resource.method).toBe(method)
      expect(Object.keys(resource)).not.toContain('proof')
      expect(Object.keys(resource)).not.toContain('permit')
      expect(JSON.stringify(resource)).not.toContain('token')
    }
  })
})
