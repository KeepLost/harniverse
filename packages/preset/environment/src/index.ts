/**
 * The environment-facts system section: the OS and the working machine, as
 * static system-prompt prose.
 *
 * The row contributes one prompt section whose text is computed once at mount
 * from process-stable platform facts and references no prompt variable. The
 * working directory and the shell dialect are deliberately absent: both are
 * session-mutable facts owned by the runtime-context snapshot plane
 * (`@deepseek-ai/dsh-working-directory`, `@deepseek-ai/dsh-session-shell` on
 * switching hosts), never static prose.
 * @module @deepseek-ai/dsh-environment
 */

import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { EnvironmentFacts } from './types.ts'

export type { EnvironmentFacts } from './types.ts'

/** Cordis plugin name. */
export const name = 'environment'

/** The prompt registry this row contributes to. */
export const inject = ['systemPrompt']

/** The contributed section's registry name. */
export const ENVIRONMENT_SECTION = 'environment:facts'

/** Prompt order: after the harness identity (−100), before tool guidance (100+). */
export const ENVIRONMENT_ORDER = -90

/** Whether this Linux host runs the BusyBox (Alpine) userland rather than GNU. */
const busyboxUserland = (): boolean => existsSync('/etc/alpine-release')

/**
 * Detect the process-stable environment facts for one machine.
 * @param platform - Node platform identifier; defaults to the current host.
 * @param machine - working-machine label; defaults to the host name.
 * @param busybox - Linux probe for a BusyBox (Alpine) userland.
 * @returns the coarse OS, optional userland, and machine label.
 */
export function detectEnvironmentFacts(
  platform: NodeJS.Platform = process.platform,
  machine: string = hostname(),
  busybox: () => boolean = busyboxUserland,
): EnvironmentFacts {
  const os = platform === 'darwin' ? 'macOS'
    : platform === 'win32' ? 'Windows'
      : platform === 'linux' ? 'Linux' : platform
  const userland = platform === 'darwin' ? 'BSD'
    : platform === 'linux' ? (busybox() ? 'BusyBox' : 'GNU')
      : undefined
  return { os, ...userland === undefined ? {} : { userland }, machine }
}

/**
 * Render the section prose for one machine's facts.
 * @param facts - the detected environment facts.
 * @returns the section text.
 */
export function environmentSectionText(facts: EnvironmentFacts): string {
  const userland = facts.userland === undefined ? '' : ` with a ${facts.userland} userland`
  return `You are working on the machine ${facts.machine} (${facts.os}${userland}).`
}

/**
 * Register the environment-facts section for the mounting context's scope.
 * @param ctx - the mounting context; an agent preset scope is the intended seat.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.systemPrompt.section({
    name: ENVIRONMENT_SECTION,
    order: ENVIRONMENT_ORDER,
    text: environmentSectionText(detectEnvironmentFacts()),
  }), 'environment.section()')
}
