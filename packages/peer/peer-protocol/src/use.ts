/**
 * The business use one peer link carries: the `peer` methods that act on the other endpoint on a caller's behalf.
 * Both endpoints derive the same description from the same request, so the permit one side obtains is the permit the other verifies.
 */
import { createHash } from 'node:crypto'
import type {
  PeerCancelRequest,
  PeerDelegateRequest,
  PeerDownloadRequest,
  PeerFollowupRequest,
  PeerResultRequest,
  PeerSurface,
  PeerSurfaceRequest,
  PeerUploadAppendRequest,
  PeerUploadBeginRequest,
  PeerUploadManifest,
  PeerUploadRef,
} from './types.ts'

/** The `peer` methods that are business use; pairing (`challenge`, `hello`) is not. */
export const PEER_USE_METHODS = [
  'delegate', 'followup', 'result', 'sessions', 'cancel', 'subscribe', 'surface', 'upload', 'append', 'download',
] as const

/** One business-use method. */
export type PeerUseMethod = (typeof PEER_USE_METHODS)[number]

/** Canonical description of one peer use; a permit for the use binds exactly this value. */
export type PeerUseResource =
  | {
    readonly method: 'delegate'
    /** Unpadded base64url SHA-256 of the prompt; the prompt itself stays off the token. */
    readonly prompt: string
    readonly cwd?: string
    readonly profile?: string
    readonly timeoutMs?: number
    readonly uploads?: readonly PeerUploadRef[]
  }
  | { readonly method: 'followup'; readonly sessionId: string; readonly prompt: string; readonly timeoutMs?: number; readonly uploads?: readonly PeerUploadRef[] }
  | { readonly method: 'result'; readonly sessionId: string; readonly messageId: string }
  | { readonly method: 'sessions' }
  | { readonly method: 'subscribe' }
  | { readonly method: 'cancel'; readonly sessionId: string }
  | { readonly method: 'surface'; readonly surface: PeerSurface }
  | { readonly method: 'upload'; readonly manifest: PeerUploadManifest }
  | { readonly method: 'append'; readonly uploadId: string; readonly offset: number; readonly bytes: number }
  | { readonly method: 'download'; readonly path: string }

/**
 * Whether one `peer` method is business use.
 * @param method - the Remote method name.
 * @returns whether a permit must cover it.
 */
export function isPeerUseMethod(method: string): method is PeerUseMethod {
  return (PEER_USE_METHODS as readonly string[]).includes(method)
}

/**
 * Describe one business use from its validated request.
 * @param method - the `peer` method the request carries.
 * @param request - the request without its proof and permit.
 * @returns the canonical description both endpoints bind.
 */
export function peerUseResource(method: PeerUseMethod, request: Record<string, unknown>): PeerUseResource {
  switch (method) {
    case 'delegate': {
      const { prompt, cwd, profile, timeoutMs, uploads } = request as unknown as PeerDelegateRequest
      return {
        method, prompt: digestOf(prompt),
        ...(cwd === undefined ? {} : { cwd }),
        ...(profile === undefined ? {} : { profile }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(uploads === undefined ? {} : { uploads }),
      }
    }
    case 'followup': {
      const { prompt, sessionId, timeoutMs, uploads } = request as unknown as PeerFollowupRequest
      return {
        method, sessionId, prompt: digestOf(prompt),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(uploads === undefined ? {} : { uploads }),
      }
    }
    case 'result': {
      const { sessionId, messageId } = request as unknown as PeerResultRequest
      return { method, sessionId, messageId }
    }
    case 'cancel': return { method, sessionId: (request as unknown as PeerCancelRequest).sessionId }
    case 'surface': return { method, surface: (request as unknown as PeerSurfaceRequest).surface }
    case 'upload': return { method, manifest: (request as unknown as PeerUploadBeginRequest).manifest }
    case 'append': {
      const { uploadId, offset, dataBase64 } = request as unknown as PeerUploadAppendRequest
      return { method, uploadId, offset, bytes: decodedLength(dataBase64) }
    }
    case 'download': return { method, path: (request as unknown as PeerDownloadRequest).path }
    default: return { method }
  }
}

function digestOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('base64url')
}

/** Byte length of one canonical base64 chunk, without decoding it. */
function decodedLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.floor(base64.length / 4) * 3 - padding
}
