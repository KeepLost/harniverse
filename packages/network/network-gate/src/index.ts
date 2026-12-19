/**
 * The network gate of one Harness home: the peer call gate, the outbound policy, the gateway reviewer, and the local
 * close of peer links a root decision closed. One function plugin, mounted wherever the network authority is; a home
 * bound to no network changes nothing.
 * @module @deepseek-ai/dsh-network-gate
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { setOutboundPolicy } from '@deepseek-ai/dsh-http-proxy'
import type {} from '@deepseek-ai/dsh-network-authority'
import { installPeerCallGate } from '@deepseek-ai/dsh-peer-client'
import z from '@deepseek-ai/schemastery'
import { closeLocalLinks } from './decisions.ts'
import { createOutboundPolicy } from './outbound.ts'
import { createPeerCallGate } from './peer-gate.ts'
import { createGatewayReviewer } from './reviewer.ts'

/** Cordis plugin name. */
export const name = 'network-gate'

/** Plugin configuration. */
export interface Config {
  /** Harness home whose peer targets the gate closes when the root closes their link; absent means standard `DSH_HOME` resolution. */
  readonly dshHome?: string
}

/** Config schema. */
export const Config: z<Config> = z.object({ dshHome: z.string() })

/**
 * Gate the network side effects of one home for as long as the plugin is mounted.
 * The peer call gate and the outbound policy are effects of this plugin and leave with it; the gateway reviewer is
 * provided for the plugin's lifetime and is withdrawn with its fiber, the way every provided value is.
 * @param ctx - owning Cordis Context, where the network authority and the peer host are optional services.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const home = resolveDshHome(config.dshHome)
  ctx.effect(() => installPeerCallGate(home, createPeerCallGate(ctx)), 'network-gate: peer call gate')
  ctx.effect(() => setOutboundPolicy(createOutboundPolicy(ctx)), 'network-gate: outbound policy')
  ctx.provide('typertGatewayReviewer', createGatewayReviewer(ctx))
  ctx.on('network/decision', (record) => {
    void closeLocalLinks(ctx, home, record)
  })
}
