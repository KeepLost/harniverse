/** Desktop admission Provider: the normal WebServer routes share one private update gate. */
/* The explicit constructor argument sets the service injection key. */
import type { IncomingMessage } from 'node:http'
import { Service, type Context } from '@deepseek-ai/cordis'
import { RPC_METHOD_EFFECTS } from '@deepseek-ai/dsh-host-apiproxy/api'
import WebServer, { type WebRoute, type WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'

declare module '@deepseek-ai/cordis' {
  interface Context { desktopAdmission: DesktopAdmission }
}

/** Process-local control consumed by the Web Provider and the private IPC adapter. */
export class DesktopAdmission extends Service {
  locked = false
  stopping = false
  pending = 0
  constructor(ctx: Context) {
    super(ctx, 'desktopAdmission')
    this.name = 'desktopAdmission'
  }
  stop(): void { this.stopping = true; this.locked = true }
}

/**
 * Whether one request addresses a read-only unary RPC. Every unary RPC rides a
 * POST, so the verb alone cannot tell the session list a page polls from a
 * prompt; the method named in the path is what the RPC layer dispatches on.
 * @param request - the admitted request.
 * @returns whether the request is a unary RPC the RPC layer classifies as a read.
 */
function isReadRpc(request: IncomingMessage): boolean {
  const path = (request.url ?? '').split('?', 1)[0] ?? ''
  if (!path.startsWith('/api/')) return false
  const method = path.slice('/api/'.length)
  return Object.hasOwn(RPC_METHOD_EFFECTS, method)
    && RPC_METHOD_EFFECTS[method as keyof typeof RPC_METHOD_EFFECTS] === 'read'
}

/** WebServer Provider preserving all existing HTTP authentication and route implementations. */
export default class DesktopWebServer extends WebServer {
  static inject = ['desktopAdmission']

  private guard(handler: WebRoute['handler']): WebRoute['handler'] {
    return async (request, response) => {
      const gate = this.ctx.desktopAdmission
      if (gate.locked || gate.stopping) {
        response.writeHead(503, { 'content-type': 'text/plain', connection: 'close' })
        response.end('Desktop Host admission is paused.')
        return
      }
      // GET streams do not start business work and may remain open indefinitely,
      // and a read RPC changes nothing a stop could interrupt; everything else
      // counts as a mutation, since no method vouches for it.
      const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(request.method ?? '') && !isReadRpc(request)
      if (mutation) gate.pending++
      try { await handler(request, response) } finally { if (mutation) gate.pending-- }
    }
  }

  override register(route: WebRoute): () => void { return super.register({ ...route, handler: this.guard(route.handler) }) }
  override registerFallback(handler: WebRoute['handler']): () => void { return super.registerFallback(this.guard(handler)) }
  override registerUpgrade(route: WebUpgradeRoute): () => void {
    return super.registerUpgrade({ ...route, handler: (request, socket, head) => {
      if (this.ctx.desktopAdmission.locked || this.ctx.desktopAdmission.stopping) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
        return
      }
      return route.handler(request, socket, head)
    } })
  }
}
