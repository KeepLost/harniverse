/** Closed failures of the remote-peer pairing service and its tool; coordinator failures keep their own diagnosis beside the host name. */

/** Every closed failure the pairing service reports. */
export type RemotePeersErrorReason =
  | 'COORDINATOR_UNAVAILABLE'
  | 'HOST_NOT_FOUND'
  | 'AMBIGUOUS_HOST'
  | 'ADOPTION_DISABLED'
  | 'ALIAS_NOT_FOUND'
  | 'ALIAS_NEEDS_IDENTITY_FILE'

/** A failure of the pairing service, naming the selector or alias it concerns. */
export class RemotePeersError extends Error {
  /** The closed failure the service reports. */
  readonly reason: RemotePeersErrorReason
  /** The selector or alias the failure concerns. */
  readonly subject: string
  constructor(reason: RemotePeersErrorReason, subject: string) {
    super(`remote-peers: ${reason} (${subject})`)
    this.name = 'RemotePeersError'
    this.reason = reason
    this.subject = subject
  }
}
