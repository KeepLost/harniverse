/**
 * Four-quadrant RPC message model. Channels and messages are decoupled: HTTP,
 * WebSocket, and in-process SSE are physical carriers, while logical messages
 * are channel-independent and form a four-member discriminated union.
 * api/ contract layer: zero Node dependencies, importable from the browser.
 */
import type {
  AuthenticationPrincipal, AuthenticationPrincipalIdentity,
} from '@deepseek-ai/dsh-authentication'
import type { z as zCore } from 'zod'
type ZodIssue = zCore.core.$ZodIssue
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Message correlation id: the initiator mints it on a request; a response
 * echoes the matching request's rpcId and never mints a new one.
 */
export type RpcId = Branded<'rpc-id'>

/**
 * Brands a string as RpcId (same precedent as core `SessionId()`). Minted by the initiator:
 * client-request → client mints; server-request → host mints (answerable frames get a stable
 * logical id, pure pushes mint a fresh one each time).
 * @param id - Raw id string (implementations mint UUIDs; tests may pass fixtures).
 * @returns The same string, branded (compile-time cast, zero runtime cost).
 */
export function RpcId(id: string): RpcId {
  return id as RpcId
}

/** Request correlation id: stable across retries of one logical client operation. */
export type RequestId = Branded<'request-id'>

/** Brand a raw request correlation id after the wire schema has validated it.
 * @param id - validated non-empty request correlation id.
 * @returns the branded request correlation id.
 */
export function RequestId(id: string): RequestId {
  return id as RequestId
}

/** Error code → details type map (a second table isomorphic to RpcMethodMap). New code = one row here + one branch in the error schema. */
export interface RpcErrorDetailsMap {
  /** The authenticated principal changed after the client initiated a mutation. */
  'authentication-principal-mismatch': {}
  'bad-request': { issues: ZodIssue[] }
  'cancelled': {}
  'session-not-found': { sessionId: SessionId }
  'model-unavailable': { provider: string; model: string }
  'model-not-allowed': { profileId: string }
  'session-conflict': { sessionId: SessionId; requestedCwd: string; existingCwd?: string }
  'session-has-children': { sessionId: SessionId; childSessionIds: SessionId[] }
  'invalid-time-zone': { value: string }
  'workspace-attach-failed': { sessionId: SessionId; workspaceId: string }
  'workspace-not-found': { workspaceId: string }
  'workspace-invalid-path': { path: string }
  'workspace-name-conflict': { name: string }
  'workspace-move-invalid': { workspaceId: string; sessionId: SessionId; beforeSessionId?: SessionId }
  /** At least one of the Workspace's unarchived sessions still runs work; nothing was archived. */
  'workspace/sessions-active': {
    workspaceId: string
    sessions: { sessionId: SessionId; activity: import('./workspace.ts').SessionActivityView[] }[]
  }
  'workspace-path-invalid': { workspaceId: string; path: string }
  'workspace-entry-not-found': { workspaceId: string; path: string }
  'workspace-entry-not-readable': { workspaceId: string; path: string }
  'workspace-entry-type-invalid': { workspaceId: string; path: string }
  'workspace-file-binary': { workspaceId: string; path: string }
  'workspace-file-preview-unsupported': { workspaceId: string; path: string }
  'workspace-file-too-large': { workspaceId: string; path: string }
  /** The ripgrep-backed workspace file search could not run or exited abnormally. */
  'workspace-search-failed': { workspaceId: string; path: string }
  /** One filesystem inspection operation exceeded the watchdog bound and was abandoned. */
  'workspace-entry-stalled': { workspaceId: string; path: string }
  /** The workspace root's breaker is open: repeated stalls paused its operations. */
  'workspace-root-stalled': { workspaceId: string; path: string }
  'workspace-git-not-repository': { workspaceId: string }
  'workspace-git-failed': { workspaceId: string; operation: string }
  /**
   * A workspace file watch stream could not initialize its watcher (the
   * platform refused the filesystem watch or the anchor vanished mid-open).
   */
  'workspace-watch-unsupported': { workspaceId: string; path: string }
  /** Open workspace file watch streams reached the per-workspace cap. */
  'workspace-watch-limit-reached': { workspaceId: string; limit: number }
  /** Host-path workspace inspection is refused while the execution world is remote. */
  'workspace-world-remote': {}
  /** An entity-stream subscription addressed a page with no live downlink. */
  'stream-channel-absent': { page: string }
  /** Open entity-stream subscriptions reached the per-page cap. */
  'stream-sub-limit-reached': { limit: number }
  'directory-unreadable': { path: string }
  'directory-exists': { path: string }
  'directory-create-failed': { path: string }
  'directory-picker-unavailable': { capability: string }
  /**
   * host.openPath addressed a target the host cannot see: no entry exists at
   * the path, or it cannot be stat'd (both report the same refusal so a caller
   * cannot probe for the existence of inaccessible paths).
   */
  'host-path-not-found': { path: string }
  'agent-preset-read-only': { agentPreset: string; reason: string }
  'agent-preset-conflict': { sessionId: SessionId; requestedPreset: string; existingPreset?: string }
  'agent-preset-not-found': { agentPreset: string; available: string[] }
  'agent-preset-invalid': { agentPreset: string; reason: string }
  /**
   * `SESSION_ACTIVE` archive refusals carry the host-reported activity list
   * (archive admission); other reasons carry none.
   */
  'agent-busy': { reason: string; activities?: import('./workspace.ts').SessionActivityView[] }
  'attachment-error': { reason: string }
  /**
   * The addressed pending occurrence is gone. `status` reports its durable
   * lifecycle so a caller can separate "the model already claimed it"
   * (claimed/settled) from "another client already discarded it" (discarded);
   * `{ state: 'unknown' }` covers a cold session the Host did not resume.
   */
  'queue-item-not-found': { itemId: MessageId; status: import('./sessions.ts').SessionWorkStatus }
  /** A next-step pending occurrence is not user-origin, so queue mutation refuses it. */
  'queue-item-not-user': { itemId: MessageId }
  'steer-unavailable': { itemId: MessageId }
  /** A known slash command reported a usage/state error; the message is the command's own text. */
  'command-error': {}
  /** A leading-/ prompt named no registered command; the message names the token. */
  'unknown-command': {}
  /**
   * A settings write was refused (schema validation, unknown namespace,
   * read-only provider, or storage failure); the message is the seam's text.
   */
  'settings-rejected': { ns: string }
  /**
   * A settings namespace exists in the seam but is outside the configuration
   * plane's model-provider boundary, so this proxy neither reads nor writes
   * it; the message names the namespace.
   */
  'settings-not-exposed': { ns: string }
  /**
   * A settings write carried an `expectedRevision` the namespace has already
   * moved past: another writer (tab, editor, or an external file edit) landed
   * first. The details carry both revisions so a client can re-read and retry.
   */
  'settings-conflict': { ns: string; expected: number; actual: number }
  /** A credential write was refused (read-only shadowing layer or storage failure); the message is the seam's own text. */
  'credential-rejected': { ref: string }
  /**
   * Interrogating a draft provider endpoint did not produce a model listing:
   * no adapter family serves the namespace, the protocol has no listing this
   * build can read, or the endpoint was unreachable, refused the credential,
   * or answered with something else. The message is the adapter's own text —
   * it is what the form shows before falling back to hand-entry — and the
   * details name the endpoint asked, never the credential offered.
   */
  'model-discovery-failed': { settingsNs: string; baseURL?: string }
  'title-invalid': { sessionId: SessionId }
  'fork-unavailable': { sessionId: SessionId }
  'subagent-parent-unavailable': { parentSessionId: SessionId }
  'subagent-not-found': { parentSessionId: SessionId; childSessionId: SessionId }
  'subagent-catalog-diagnostic': {
    parentSessionId: SessionId
    childSessionId: SessionId
    reason: 'corrupt' | 'unsupported' | 'unavailable'
  }
  'subagent-not-resumable': { childSessionId: SessionId }
  'subagent-unauthorized': { childSessionId: SessionId }
  'subagent-delivery-unavailable': { childSessionId: SessionId }
  /** The terminal identity is missing or has begun process cleanup. */
  'terminal-unavailable': {}
  'shell-unavailable': {}
  /** Input or resize was refused without invalidating the output attachment. */
  'terminal-control-unavailable': { reason: 'read-only' | 'not-running' }
  /** Retained screens and pending allocations consume the Session's terminal quota. */
  'terminal-limit-reached': { limit: number }
  /** The page identity is missing, closed, or the host has no usable browser. */
  'browser-unavailable': {}
  /** Navigation or input was refused without invalidating the page attachment. */
  'browser-control-unavailable': { reason: 'read-only' | 'not-running' }
  /** Open pages and pending allocations consume the Session's browser quota. */
  'browser-limit-reached': { limit: number }
  /** The operator's navigation policy refused the requested destination. */
  'browser-navigation-refused': {}
  /**
   * A remote-host operation failed. `reason` is the remote-hosts package's own
   * closed code (`VERIFY_FAILED`, `KEY_FILE_READ_FAILED`, `INVALID_INPUT`, …),
   * carried so the management view localizes the actionable ones instead of
   * showing a wire message.
   */
  'remote-host-failed': { reason: string }
  /**
   * A chat-bot management call failed. `reason` is the chat-manager package's
   * own closed code (`invalid-input`, `invalid-credentials`, `unreachable`,
   * `duplicate-bot`, `not-found`, `bridge-unavailable`); the message is a
   * Chinese sentence free of secrets, so the Settings page shows or maps it.
   */
  'chat-bot-failed': { reason: string }
  /**
   * A peer Remote call failed. `reason` is the peer family's closed code
   * (`SURFACE_DENIED`, `INVALID_PROOF`, `SESSION_NOT_FOUND`, …), carried
   * verbatim so the initiator CLI discriminates without parsing messages.
   */
  'peer-failed': { reason: string }
  /**
   * An instance network Remote call failed. `reason` and `retry` are the
   * network authority's closed codes, `opId` names the refused operation, and
   * `observedRevision` is the revision a stale author should read again.
   */
  'network-failed': { reason: string; retry?: string; opId?: string; observedRevision?: number }
  /**
   * The workspaceFileWrite Remote's own closed codes (open, stat, save, and
   * exclusive create), carried verbatim so the workbench and the editor
   * discriminate them (a save conflict, an exclusive create collision)
   * instead of showing a wire message. Details mirror the remote's failure
   * vocabulary: the on-disk version for `stale-version`/`changed`, viable
   * encoding names for `not-text`.
   */
  'workspace-unknown': {}
  'path-invalid': {}
  'not-found': {}
  'not-regular': {}
  'symlink': {}
  'git-dir': {}
  'exists': {}
  'too-large': {}
  'not-text': { candidates?: string[] }
  'mixed-eol': {}
  'unmappable': {}
  'stale-version': { currentVersion?: string }
  'changed': { currentVersion?: string }
  'io': {}
  'internal': {}
  /** The same idempotency key was reused with a different operation payload. */
  'idempotency-key-reused': { key: string }
  /** No operation with that id is visible in this Host process. */
  'operation-not-found': { operationId: string }
  /** The job registry is absent or rejected the job read/stop (unknown or foreign id). */
  'job-unavailable': {}
  /**
   * The job registry refused a complete-output page: an unknown or foreign
   * job, a job without paged output, or an offset no longer recoverable. The
   * message is the registry's own text.
   */
  'job-output-unavailable': {}
  /**
   * The spill store is absent from this deployment or refused an artifact
   * page. The message is the store's own text.
   */
  'artifact-unavailable': {}
  /** The speech seam is absent, disabled, or selected to an unknown recognizer. */
  'speech-unavailable': {}
  /** Audio intake or recognizer execution failed. */
  'speech-transcription-failed': {}
  /** The global-rules seam is absent from this deployment. */
  'global-rules-unavailable': {}
  /** The rules file changed after the client's last read; its current token rides the details. */
  'global-rules-conflict': { version?: string }
  /** The replacement content exceeds the write cap; the cap rides the details. */
  'global-rules-too-large': { maxBytes: number }
  /** Reading the rules file failed for a filesystem reason other than absence. */
  'global-rules-read-failed': {}
  /** Writing the rules file failed at the filesystem. */
  'global-rules-write-failed': {}
  /**
   * A `session.prompt` declared an origin its caller may not declare: a `bot`
   * origin that no listener vouches for. The innermost resolution logs `web`
   * and `cli` as declared and refuses `bot`.
   */
  'origin-not-allowed': {}
  /** An owner pairing code is malformed, unknown, or already used. */
  'invalid-code': {}
  /** An owner pairing code is past its expiry. */
  'expired-code': {}
  /** The usage ledger is absent from this deployment: no session-query provider keeps one, or its index is disabled. */
  'usage-unavailable': {}
  /**
   * The ledger refused a usage read or summary. `reason` is the session-query
   * service's closed code (`SESSION_QUERY_INVALID_CURSOR`,
   * `SESSION_QUERY_INVALID_LIMIT`, `SESSION_QUERY_INVALID_FILTER`); the
   * message is the service's own text.
   */
  'usage-request-rejected': { reason: string }
  /**
   * The session-query service refused a `session.search` batch: a malformed or
   * foreign continuation cursor, one whose index generation moved on, or one the
   * provider no longer accepts. `reason` is the service's closed code
   * (`SESSION_QUERY_INVALID_CURSOR`, `SESSION_QUERY_STALE_CURSOR`); the message
   * is the service's own text. A refused continuation leaves the previous
   * batches valid; the client restarts from the first batch.
   */
  'session-search-rejected': { reason: string }
  /** The host composes no tool registry: no session can read or change a tool plan. */
  'tools-unavailable': { sessionId: SessionId }
  /**
   * The registry refused a tool plan draft: it names no offered template, the
   * session runs without a plan, or the change id was committed with other
   * content. The message is the registry's own text.
   */
  'tools-plan-invalid': { sessionId: SessionId }
  /**
   * A tool plan change was previewed against an earlier revision or a moved
   * tool catalog. The committed plan is unchanged; preview again.
   */
  'tools-plan-conflict': { sessionId: SessionId }
}

/** Closed error-code union (the keys of RpcErrorDetailsMap). */
export type RpcErrorCode = keyof RpcErrorDetailsMap

/**
 * Runtime registry of every error code, mirroring {@link RpcErrorDetailsMap}
 * for catalog generation and artifact locking. The assignment below fails to
 * compile when a map key is missing here; the catalog spec locks duplicates
 * and {@link rpcErrorSchema} branch parity at runtime.
 */
export const RPC_ERROR_CODES = [
  'workspace/sessions-active',
  'workspace-search-failed',
  'workspace-entry-stalled',
  'workspace-root-stalled',
  'authentication-principal-mismatch',
  'bad-request',
  'cancelled',
  'session-not-found',
  'model-unavailable',
  'model-not-allowed',
  'session-conflict',
  'session-has-children',
  'invalid-time-zone',
  'workspace-attach-failed',
  'workspace-not-found',
  'workspace-invalid-path',
  'workspace-name-conflict',
  'workspace-move-invalid',
  'workspace-path-invalid',
  'workspace-entry-not-found',
  'workspace-entry-not-readable',
  'workspace-entry-type-invalid',
  'workspace-file-binary',
  'workspace-file-preview-unsupported',
  'workspace-file-too-large',
  'workspace-git-not-repository',
  'workspace-git-failed',
  'workspace-watch-unsupported',
  'workspace-watch-limit-reached',
  'workspace-world-remote',
  'stream-channel-absent',
  'stream-sub-limit-reached',
  'directory-unreadable',
  'directory-exists',
  'directory-create-failed',
  'directory-picker-unavailable',
  'host-path-not-found',
  'agent-preset-read-only',
  'agent-preset-conflict',
  'agent-preset-not-found',
  'agent-preset-invalid',
  'agent-busy',
  'attachment-error',
  'queue-item-not-found',
  'queue-item-not-user',
  'steer-unavailable',
  'command-error',
  'unknown-command',
  'settings-rejected',
  'settings-not-exposed',
  'settings-conflict',
  'credential-rejected',
  'model-discovery-failed',
  'title-invalid',
  'fork-unavailable',
  'subagent-parent-unavailable',
  'subagent-not-found',
  'subagent-catalog-diagnostic',
  'subagent-not-resumable',
  'subagent-unauthorized',
  'subagent-delivery-unavailable',
  'terminal-unavailable',
  'shell-unavailable',
  'terminal-control-unavailable',
  'terminal-limit-reached',
  'browser-unavailable',
  'browser-control-unavailable',
  'browser-limit-reached',
  'browser-navigation-refused',
  'remote-host-failed',
  'chat-bot-failed',
  'peer-failed',
  'network-failed',
  'workspace-unknown',
  'path-invalid',
  'not-found',
  'not-regular',
  'symlink',
  'git-dir',
  'exists',
  'too-large',
  'not-text',
  'mixed-eol',
  'unmappable',
  'stale-version',
  'changed',
  'io',
  'internal',
  'idempotency-key-reused',
  'operation-not-found',
  'job-unavailable',
  'speech-unavailable',
  'speech-transcription-failed',
  'global-rules-unavailable',
  'global-rules-conflict',
  'global-rules-too-large',
  'global-rules-read-failed',
  'global-rules-write-failed',
  'origin-not-allowed',
  'invalid-code',
  'expired-code',
  'usage-unavailable',
  'usage-request-rejected',
  'session-search-rejected',
  'tools-unavailable',
  'tools-plan-invalid',
  'tools-plan-conflict',
  'job-output-unavailable',
  'artifact-unavailable',
] as const satisfies readonly RpcErrorCode[]

/** Compile-time exhaustiveness: a missing registry entry names itself here. */
type AssertErrorCodesExhaustive = Exclude<RpcErrorCode, (typeof RPC_ERROR_CODES)[number]> extends never
  ? true
  : ['RpcErrorDetailsMap key missing from RPC_ERROR_CODES: ', Exclude<RpcErrorCode, (typeof RPC_ERROR_CODES)[number]>]
const assertErrorCodesExhaustive: AssertErrorCodesExhaustive = true
void assertErrorCodesExhaustive

/**
 * Distributive union expanded from the map: code is the discriminant, so
 * `switch (error.code)` narrows details. details is required (internal uses an explicit {}).
 */
export type RpcError = {
  [C in RpcErrorCode]: { code: C; message: string; details: RpcErrorDetailsMap[C] }
}[RpcErrorCode]

/** Business success/failure result: the result slot of a unary response; methods never throw business errors. */
export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: RpcError }

/**
 * Fold a transport exception into the RpcResult error branch (unified error
 * API; 'internal' as the catch-all code). Lives with RpcResult so every
 * carrier consumer folds the same way.
 * @param error - the thrown value from the carrier.
 * @returns the error branch of an RpcResult.
 */
export function transportError<T>(error: unknown): RpcResult<T> {
  return {
    ok: false,
    error: { code: 'internal', message: error instanceof Error ? error.message : String(error), details: {} },
  }
}

/**
 * Signature-layer narrow form, request side (domain-interface view, shared by
 * both directions): rpcId is explicit in the signature, never mixed into the
 * business payload; the type tag and method are filled in by the carrier layer.
 */
export interface RpcRequest<P> {
  rpcId: RpcId
  payload: P
  /** Authenticated network identity; absent for in-process callers and server-originated frames. */
  principal?: AuthenticationPrincipal
  /** Correlates retries and server-side operation records independently of rpcId. */
  requestId?: RequestId
}

/** Signature-layer narrow form, response side: rpcId always echoes the matching request. */
export interface RpcResponse<T> {
  rpcId: RpcId
  result: RpcResult<T>
  /** Host-verified non-secret identity attached by an authenticated unary carrier. */
  authentication?: AuthenticationPrincipalIdentity
  /** Correlates the response with the logical client request. */
  requestId?: RequestId
}

/**
 * Compare the non-secret principal identities carried by browser transports.
 * @param left - one wire identity.
 * @param right - the other wire identity.
 * @returns whether both identify the same Host authorization generation.
 */
export function sameAuthenticationPrincipalIdentity(
  left: AuthenticationPrincipalIdentity | undefined,
  right: AuthenticationPrincipalIdentity | undefined,
): boolean {
  if (left?.kind === 'bypass') return right?.kind === 'bypass'
  if (left?.kind !== 'grant' || right?.kind !== 'grant') return false
  return left.grantId === right.grantId && left.grantRevision === right.grantRevision
}

// ---- Wire full forms: four named members of a discriminated union (discriminant = the four `type` literals) ----

/** Call initiated by the client (wire carrier: POST /api/<method> body). */
export interface ClientRequest {
  type: 'client-request'
  rpcId: RpcId
  method: string
  payload: unknown
  /** Initiating identity required on mutating methods and checked by the authenticated Host carrier. */
  expectedPrincipal?: AuthenticationPrincipalIdentity
  /** Correlation id stable across retries of one logical request. */
  requestId?: RequestId
}

/** Response to a ClientRequest (wire carrier: the HTTP response body of that POST); rpcId echoed. */
export interface ServerResponse {
  type: 'server-response'
  rpcId: RpcId
  result: RpcResult<unknown>
  /** Host-verified non-secret identity attached by an authenticated unary carrier. */
  authentication?: AuthenticationPrincipalIdentity
  /** Correlation id copied from the initiating ClientRequest. */
  requestId?: RequestId
}

/** Transport control method preceding every authenticated downstream stream. */
export const CONNECTION_AUTHENTICATED_METHOD = 'connection.authenticated'

/**
 * Message initiated by the server (wire carrier: downstream stream frame). Answerable interactions
 * (approval/question requested — stable rpcId, reused on replay) and pure pushes
 * (session/event etc. — rpcId identifies that one push) share this shape; whether a
 * response is expected is determined statically by method (a strict dichotomy, no third kind).
 */
export interface ServerRequest {
  type: 'server-request'
  rpcId: RpcId
  method: string
  payload: unknown
}

/** Response to a ServerRequest (wire carrier: POST /api/respond body); rpcId echoed, never minted anew. */
export interface ClientResponse {
  type: 'client-response'
  rpcId: RpcId
  result: RpcResult<unknown>
  /** Identity initiating this answer, checked before the Host claims the pending interaction. */
  expectedPrincipal?: AuthenticationPrincipalIdentity
}

/** Authoritative wire full-form union; narrow via `switch (message.type)`. */
export type RpcMessage = ClientRequest | ServerResponse | ServerRequest | ClientResponse

/**
 * Carrier receipt (not an RpcMessage — it belongs to the carrier layer, same
 * discipline as "HTTP status describes only the carrier"): the HTTP response
 * body of the POST carrying a client-response. Late/duplicate responses yield not-pending.
 */
export type RpcReceipt = {
  accepted: true
  /** Host-authenticated identity added by the carrier; absent on direct ApiProxy calls. */
  authentication?: AuthenticationPrincipalIdentity
} | {
  accepted: false
  reason: 'not-pending' | 'bad-response' | 'authentication-principal-mismatch'
  /** Host-authenticated identity added by the carrier; absent on direct ApiProxy calls. */
  authentication?: AuthenticationPrincipalIdentity
}
