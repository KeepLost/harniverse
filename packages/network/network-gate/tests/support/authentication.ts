/** An authentication provider that admits a caller by the bearer token it presents and nothing else. */
import type { Context } from '@deepseek-ai/cordis'
import {
  authenticationGrantId,
  type AuthenticationAttempt,
  type AuthenticationCapability,
  type AuthenticationDecision,
  type InboundAuthentication,
} from '@deepseek-ai/dsh-authentication'

/** Cordis plugin name. */
const name = 'fake-authentication'

/** What each bearer token carries: the Grant's name and its capabilities. */
const TOKENS: Record<string, { readonly name: string; readonly capabilities: readonly AuthenticationCapability[] }> = {
  coordinator: { name: 'remote-host-7', capabilities: ['harniverse.administer', 'harniverse.network', 'harniverse.peer'] },
  owner: { name: 'owner', capabilities: ['harniverse.administer', 'harniverse.network', 'harniverse.peer'] },
  reader: { name: 'reader', capabilities: ['harniverse.network'] },
}

/** Provide the authentication service over the three fixed tokens. */
function apply(ctx: Context): void {
  const authenticate = (attempt: AuthenticationAttempt): Promise<AuthenticationDecision> => {
    const token = attempt.authorization?.replace(/^Bearer /u, '') ?? ''
    const grant = TOKENS[token]
    if (grant === undefined) return Promise.resolve({ kind: 'rejected', reason: 'invalid-credential' })
    return Promise.resolve({
      kind: 'accepted',
      principal: {
        kind: 'grant', grantId: authenticationGrantId(`fake-${token}`), grantRevision: 1, name: grant.name,
        capabilities: [...grant.capabilities], expiresAt: '2099-01-01T00:00:00.000Z',
      },
    })
  }
  const status = async () => ({ mode: 'authenticated' as const, sealed: false })
  ctx.provide('authentication', { mode: 'authenticated', authenticate, status } as unknown as InboundAuthentication)
}

/** The token authentication as one Loader plugin. */
export default { name, apply }
