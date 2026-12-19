/** Service Definition of the remote-peer pairing service. No runtime code lives in this module. */
import type { RemoteArchitecture, RemoteHostProgress, RemoteHostState, RemotePlatform, SshConfigHost } from '@deepseek-ai/dsh-remote-hosts'
import type { PeerInstanceId, PeerTarget } from '@deepseek-ai/dsh-peer-protocol'

/** One remote-hosts record as the pairing service presents it to consumers; secret-free. */
export interface RemotePeerView {
  /** Local registry identity of the remote-hosts record. */
  id: string
  name: string
  platform: RemotePlatform
  architecture: RemoteArchitecture
  state: RemoteHostState
  /** Fixed diagnosis while the host is in the error state; never command output or secret data. */
  error?: string
  /** Bounded deployment step, present only while the host is deploying. */
  progress?: RemoteHostProgress
  /** Identity of the runtime this home holds an active pairing with, when it holds one. */
  instanceId?: PeerInstanceId
}

/** Runtime configuration of the remote-peer pairing service. */
export interface RemotePeersConfig {
  /** Harness home holding the identity, the signing key, and the target store; defaults to standard `DSH_HOME` resolution. */
  dshHome?: string
  /** Register the tool at host scope for a composition without agent presets, which mount it themselves. Off by default. */
  registerTool?: boolean
  /** The model-facing name of the `remote_host` tool (default `remote_host`). */
  toolName?: string
  /** Let consumers adopt an OpenSSH client alias as a new remote-hosts record; off by default. */
  allowAdopt?: boolean
  /** Request timeout of each pairing call in milliseconds (default 30000). */
  pairTimeoutMs?: number
}

/** Pairs this home with the runtimes of remote-hosts records. Consumed by the `peer` tool and by the `remote_host` tool. */
export interface RemotePeersProvider {
  /**
   * List every configured remote host with its connection state and pairing.
   * @returns secret-free views of all remote-hosts records.
   */
  list(): Promise<RemotePeerView[]>
  /**
   * Connect one remote host on demand, pair this home with its runtime, and return the paired target.
   * @param selector - remote-hosts record name or exact identity.
   * @returns the active target record addressed as that host.
   * @throws a `PeerError` with `PEER_LINK_CLOSED`, before anything dials toward the host, when its stored pairing holds a closed link.
   */
  resolve(selector: string): Promise<PeerTarget>
  /**
   * Connect one remote host on demand, pair this home with its runtime, and report the connected host.
   * @param selector - remote-hosts record name or exact identity.
   * @returns the connected host's view, carrying the paired runtime identity.
   * @throws a `PeerError` with `PEER_LINK_CLOSED`, before anything dials toward the host, when its stored pairing holds a closed link.
   */
  connect(selector: string): Promise<RemotePeerView>
  /**
   * Close this home's coordinator session with one remote host; its runtime exits once idle.
   * @param selector - remote-hosts record name or exact identity.
   * @returns the host's resulting view.
   */
  disconnect(selector: string): Promise<RemotePeerView>
  /**
   * List the concrete aliases of the operator's OpenSSH client configuration.
   * @returns resolved aliases sorted by name; empty when the file does not exist.
   */
  aliases(): Promise<SshConfigHost[]>
  /**
   * Adopt one OpenSSH client alias as a new remote-hosts record; requires `allowAdopt`.
   * @param alias - concrete `Host` alias of the client configuration.
   * @param name - record name; defaults to the alias.
   * @returns the adopted host's view.
   */
  adopt(alias: string, name?: string): Promise<RemotePeerView>
}
