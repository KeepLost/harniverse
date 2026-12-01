/** API key lookup through the credentials seam, falling back to the launching environment without that seam. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'

/**
 * Resolve the DeepSeek API key named by `ref`.
 * @param ctx - host context; `ctx.credentials` is optional.
 * @param ref - credential reference.
 * @returns the key, or undefined while none is stored.
 */
export async function resolveApiKey(ctx: Context, ref: CredentialRef): Promise<string | undefined> {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) return (await credentials.resolve(ref))?.value
  // Without the seam the environment is the whole credential plane.
  const ambient = launchEnvironmentOf(ctx).get(ref)
  return ambient !== undefined && ambient.value.length > 0 ? ambient.value : undefined
}
