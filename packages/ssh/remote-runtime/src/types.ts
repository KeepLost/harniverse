/** Non-secret process status. Unlock state belongs to the encrypted provider. */
export interface RemoteRuntimeStatus {
  locked: boolean
  bootId: string
  platform: string
  arch: string
  /** Whether any live agent runs a turn or holds pending input. */
  busy: boolean
  /** Digest of the running release; absent when the app declares none. */
  release?: string
  /** Identity of this home's instance; a coordinator names it to its outbound policy when it forwards a call. */
  instanceId?: string
}

/** Discovery document consumed locally over SSH, never a credential carrier. */
export interface RuntimeEndpoint {
  version: 1
  host: '127.0.0.1'
  port: number
  protocol: 'http:' | 'https:'
  pid: number
  bootId: string
}
