/** Parent-private Child Profile resolution and its authority boundary. */

import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
// Type-only: make `ctx.get('sandboxPolicy')` resolve to the policy service when
// composed — a delegation is admitted against it opportunistically (the
// documented `ctx.get` pattern), never as a hard dep.
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import { assertNever } from './never.ts'
import { assertUsableCwd } from './out-of-process.ts'
import type {
  ChildDelegationParams, ChildProfileGrant, ChildProfileSpec, ResolvedChildProfile,
} from './types.ts'

const PROFILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const PROFILE_DIGEST_PATTERN = /^[0-9a-f]{64}$/

/** Profile id of a delegation that named no Profile and passed its parameters directly. */
export const AD_HOC_PROFILE_ID = 'adhoc'

/**
 * The delegating parent's standing sandbox policy, or undefined where no
 * sandbox policy is composed.
 * @param parent - the exact live Agent delegating.
 * @returns the policy every child of this delegation is admitted against.
 */
export function childAdmissionOf(parent: Agent): SandboxExecutionPolicy | undefined {
  // Narrow once: partial test doubles may omit `ctx`; the runtime tolerates them.
  const ctx = parent.ctx as Context | undefined
  return ctx?.get('sandboxPolicy')?.resolve({ session: parent.session })
}

/**
 * Admit one delegation's Child Profile against the delegating parent's
 * standing policy: the mode the Profile requested, or the parent's own when it
 * requested none, against the directory it resolved to.
 * @param parent - the exact live Agent delegating.
 * @param profile - the Profile the request carries.
 * @throws when the child's mode or directory exceeds what the parent holds.
 */
export function assertDelegationAdmitted(parent: Agent, profile: ResolvedChildProfile): void {
  const admission = childAdmissionOf(parent)
  const mode = profile.sandboxMode ?? admission?.mode
  if (mode !== undefined) assertChildAdmission(admission, profile.workspaceCwd, mode)
}

function isSupervisionMode(value: unknown): value is 'supervised' | 'unsupervised' {
  return value === 'supervised' || value === 'unsupervised'
}

function isSandboxMode(value: unknown): value is SandboxMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
}

function assertId(value: string, field: string): void {
  if (!PROFILE_ID_PATTERN.test(value)) throw new Error(`child profile ${field} must be a non-empty opaque id`)
}

function assertUniqueSubset(requested: readonly string[], granted: readonly string[], field: string): string[] {
  const allowed = new Set(granted)
  const result = [...new Set(requested)]
  const denied = result.filter(value => !allowed.has(value))
  if (denied.length > 0) {
    throw new Error(`child profile ${field} requests ids outside the parent grant: ${denied.join(', ')}`)
  }
  return result.sort()
}

function assertSafeInteger(value: number | undefined, field: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error(`child profile ${field} must be a non-negative safe integer`)
  }
}

/**
 * Admit one child's sandbox mode and working directory against the delegating
 * parent's standing policy. A read-only parent delegates read-only children
 * only. A `workspace-write` parent delegates `workspace-write` children inside
 * its own workspace, or read-only children anywhere. A `danger-full-access`
 * parent delegates every mode and directory. Read-only children may work in
 * any directory under every parent, because they cannot write anywhere.
 * @param admission - the parent's resolved policy, or undefined where no sandbox policy is composed.
 * @param cwd - the child's absolute working directory.
 * @param mode - the child's resolved sandbox mode.
 * @throws when the child's mode or directory exceeds what the parent holds.
 */
export function assertChildAdmission(
  admission: SandboxExecutionPolicy | undefined,
  cwd: string,
  mode: SandboxMode,
): void {
  if (admission === undefined || admission.mode === 'danger-full-access') return
  switch (mode) {
    case 'read-only':
      return
    case 'danger-full-access':
      throw new Error('child delegation: only a danger-full-access parent may delegate a danger-full-access child')
    case 'workspace-write':
      if (admission.mode === 'read-only') {
        throw new Error('child delegation: a read-only parent may only delegate read-only children')
      }
      if (!isWorkspaceDescendant(admission.workspaceRoot, cwd)) {
        throw new Error('child delegation: a workspace-write child must work inside the parent workspace')
      }
      return
    /* v8 ignore next -- the closed-union guard is unreachable while the mode union is exhaustive above. */
    default:
      assertNever(mode)
  }
}

/**
 * The child's working directory: the requested one — absolute, or relative to
 * the delegating parent's effective directory — else the parent's own. Where
 * it lands is the admission's to judge, not the resolution's.
 * @param parentCwd - the delegating parent's effective directory.
 * @param requested - the requested directory, or undefined to inherit.
 * @returns the absolute child working directory.
 */
function childWorkspace(parentCwd: string, requested: string | undefined): string {
  return resolve(resolve(parentCwd), requested ?? '.')
}

/**
 * Whether `candidate` is equal to or below `root` without prefix confusion.
 * @param root - the containing workspace path.
 * @param candidate - the path to classify.
 * @returns whether `candidate` is equal to or below `root`.
 */
export function isWorkspaceDescendant(root: string, candidate: string): boolean {
  const suffix = relative(resolve(root), resolve(candidate))
  return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix))
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function freezeProfile(profile: ResolvedChildProfile): ResolvedChildProfile {
  Object.freeze(profile.tools)
  Object.freeze(profile.skills)
  Object.freeze(profile.mcpServerIds)
  Object.freeze(profile.childProfileIds)
  return Object.freeze(profile)
}

function profileDigest(profile: Omit<ResolvedChildProfile, 'digest'> & { readonly digest?: string }): string {
  return createHash('sha256').update(canonicalJson({ ...profile, digest: '' }), 'utf8').digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredString(value: Record<string, unknown>, key: string): string {
  const field = value[key]
  if (typeof field !== 'string' || field.length === 0) throw new Error(`persisted child profile ${key} must be a non-empty string`)
  return field
}

function requiredStringArray(value: Record<string, unknown>, key: string): string[] {
  const field = value[key]
  if (!Array.isArray(field) || field.some(item => typeof item !== 'string')) {
    throw new Error(`persisted child profile ${key} must be an array of strings`)
  }
  return [...new Set(field as string[])]
}

function optionalNumber(value: Record<string, unknown>, key: string): number | undefined {
  if (!Object.hasOwn(value, key)) return undefined
  const field = value[key]
  if (typeof field !== 'number') throw new Error(`persisted child profile ${key} must be a number`)
  return field
}

function optionalString(value: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(value, key)) return undefined
  const field = value[key]
  if (typeof field !== 'string') throw new Error(`persisted child profile ${key} must be a string`)
  return field
}

/**
 * Validate the detached profile crossing a provider or persistence boundary.
 * @param profile - the profile snapshot to validate.
 */
export function assertResolvedChildProfile(profile: ResolvedChildProfile): void {
  assertId(profile.profileId, 'profileId')
  assertId(profile.harnessId, 'harnessId')
  assertId(profile.modelRouteId, 'modelRouteId')
  if (!isAbsolute(profile.workspaceCwd)) throw new Error('child profile workspaceCwd must be absolute')
  assertSafeInteger(profile.revision, 'revision')
  if (profile.revision === 0) throw new Error('child profile revision must be greater than zero')
  if (profile.supervisionMode !== undefined && !isSupervisionMode(profile.supervisionMode)) {
    throw new Error('child profile supervisionMode must be "supervised" or "unsupervised"')
  }
  if (profile.sandboxMode !== undefined && !isSandboxMode(profile.sandboxMode)) {
    throw new Error('child profile sandboxMode must be a sandbox mode')
  }
  if (!PROFILE_DIGEST_PATTERN.test(profile.digest) || profileDigest(profile) !== profile.digest) {
    throw new Error('child profile digest does not match its immutable contents')
  }
  for (const [field, values] of Object.entries({
    tools: profile.tools,
    skills: profile.skills,
    mcpServerIds: profile.mcpServerIds,
    childProfileIds: profile.childProfileIds,
  })) {
    if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) {
      throw new Error(`child profile ${field} must be an array of strings`)
    }
  }
  assertSafeInteger(profile.maxDepth, 'maxDepth')
  assertSafeInteger(profile.maxTokens, 'maxTokens')
  assertSafeInteger(profile.modelRoutePriority, 'modelRoutePriority')
  assertSafeInteger(profile.schedulerPriority, 'schedulerPriority')
}

/**
 * Combine a profile's tool grant with an optional narrower per-start filter.
 * @param profile - the immutable profile grant.
 * @param requested - the optional narrower request.
 * @returns the effective tool restriction.
 */
export function childProfileToolFilter(
  profile: ResolvedChildProfile,
  requested: ToolRestriction | undefined,
): ToolRestriction {
  const granted = new Set(profile.tools)
  if (requested?.allow !== undefined) {
    const outside = requested.allow.filter(name => !granted.has(name))
    if (outside.length > 0) throw new Error(`child toolFilter requests tools outside child profile: ${outside.join(', ')}`)
  }
  return {
    allow: requested?.allow === undefined ? profile.tools : [...new Set(requested.allow)].sort(),
    ...requested?.deny !== undefined ? { deny: requested.deny } : {},
  }
}

/**
 * Parse and validate a persisted resolved profile snapshot.
 * @param value - the untrusted persisted value.
 * @returns the validated immutable profile.
 */
export function parseResolvedChildProfile(value: unknown): ResolvedChildProfile {
  if (!isRecord(value)) throw new Error('persisted child profile must be an object')
  const allowed = new Set([
    'profileId', 'revision', 'digest', 'harnessId', 'modelRouteId', 'tools', 'skills',
    'mcpServerIds', 'childProfileIds', 'workspaceCwd', 'sandboxMode', 'maxDepth', 'maxTokens',
    'modelRoutePriority', 'schedulerPriority',
    'supervisionMode',
  ])
  const unknown = Object.keys(value).find(key => !allowed.has(key))
  if (unknown !== undefined) throw new Error(`persisted child profile has unknown field "${unknown}"`)
  const profile = {
    profileId: requiredString(value, 'profileId'),
    revision: value['revision'],
    digest: requiredString(value, 'digest'),
    harnessId: requiredString(value, 'harnessId'),
    modelRouteId: requiredString(value, 'modelRouteId'),
    tools: requiredStringArray(value, 'tools'),
    skills: requiredStringArray(value, 'skills'),
    mcpServerIds: requiredStringArray(value, 'mcpServerIds'),
    childProfileIds: requiredStringArray(value, 'childProfileIds'),
    workspaceCwd: requiredString(value, 'workspaceCwd'),
    ...optionalString(value, 'sandboxMode') !== undefined ? { sandboxMode: optionalString(value, 'sandboxMode') } : {},
    ...optionalNumber(value, 'maxDepth') !== undefined ? { maxDepth: optionalNumber(value, 'maxDepth') } : {},
    ...optionalNumber(value, 'maxTokens') !== undefined ? { maxTokens: optionalNumber(value, 'maxTokens') } : {},
    ...optionalNumber(value, 'modelRoutePriority') !== undefined ? { modelRoutePriority: optionalNumber(value, 'modelRoutePriority') } : {},
    ...optionalNumber(value, 'schedulerPriority') !== undefined ? { schedulerPriority: optionalNumber(value, 'schedulerPriority') } : {},
    ...value['supervisionMode'] !== undefined ? { supervisionMode: value['supervisionMode'] } : {},
  } as unknown as ResolvedChildProfile
  if (typeof profile.revision !== 'number') throw new Error('persisted child profile revision must be a number')
  if (profile.supervisionMode !== undefined && !isSupervisionMode(profile.supervisionMode)) {
    throw new Error('persisted child profile supervisionMode must be "supervised" or "unsupervised"')
  }
  assertResolvedChildProfile(profile)
  return freezeProfile(profile)
}

/**
 * The Child Profile spec one delegation resolves: this call's parameters over
 * the named Profile, else over a per-call Profile the parent's grant defaults
 * — the configured provider and the parent's own model route. A named
 * Profile keeps its id and revision; a per-call one carries `adhoc`.
 * @param base - the named Profile, or undefined when the call passed parameters alone.
 * @param grant - the parent's granted capabilities and bounds.
 * @param params - the parameters this call passed directly.
 * @returns the complete spec to resolve.
 * @throws when the grant names neither a harness nor a model route.
 */
export function childDelegationSpec(
  base: ResolvedChildProfile | undefined,
  grant: ChildProfileGrant,
  params: ChildDelegationParams,
): ChildProfileSpec {
  const harnessId = base?.harnessId ?? grant.harnessIds[0]
  const modelRouteId = base?.modelRouteId ?? grant.modelRouteIds[0]
  if (harnessId === undefined || modelRouteId === undefined) {
    throw new Error('child delegation requires the parent grant to name a harness and a model route')
  }
  const tools = params.tools ?? base?.tools
  const skills = params.skills ?? base?.skills
  const mcpServerIds = params.mcpServerIds ?? base?.mcpServerIds
  const childProfileIds = base?.childProfileIds
  const workspaceCwd = params.workspaceCwd ?? base?.workspaceCwd
  const sandboxMode = params.sandboxMode ?? base?.sandboxMode
  const maxDepth = params.maxDepth ?? base?.maxDepth
  const maxTokens = params.maxTokens ?? base?.maxTokens
  const modelRoutePriority = base?.modelRoutePriority
  const schedulerPriority = base?.schedulerPriority
  const supervisionMode = params.supervisionMode ?? base?.supervisionMode
  return {
    profileId: base?.profileId ?? AD_HOC_PROFILE_ID,
    harnessId,
    modelRouteId,
    ...tools !== undefined ? { tools } : {},
    ...skills !== undefined ? { skills } : {},
    ...mcpServerIds !== undefined ? { mcpServerIds } : {},
    ...childProfileIds !== undefined ? { childProfileIds } : {},
    ...workspaceCwd !== undefined ? { workspaceCwd } : {},
    ...sandboxMode !== undefined ? { sandboxMode } : {},
    ...maxDepth !== undefined ? { maxDepth } : {},
    ...maxTokens !== undefined ? { maxTokens } : {},
    ...modelRoutePriority !== undefined ? { modelRoutePriority } : {},
    ...schedulerPriority !== undefined ? { schedulerPriority } : {},
    ...supervisionMode !== undefined ? { supervisionMode } : {},
  }
}

/**
 * Resolve a requested profile against the parent grant without silently
 * clipping it, admitting its mode and directory against the delegating
 * parent's standing policy. The returned object is detached and immutable for
 * cold resume.
 * @param spec - the requested child profile.
 * @param grant - the parent's granted capabilities and bounds.
 * @param revision - the positive profile revision to persist.
 * @param admission - the delegating parent's resolved sandbox policy, or
 *   undefined where none is composed; an omitted sandbox mode is admitted as
 *   the parent's own and stays absent on the Profile.
 * @returns the resolved immutable profile.
 * @throws when a requested capability lies outside the grant, or the mode or
 *   directory exceeds what the parent holds.
 */
export function resolveChildProfile(
  spec: ChildProfileSpec,
  grant: ChildProfileGrant,
  revision: number,
  admission?: SandboxExecutionPolicy,
): ResolvedChildProfile {
  assertId(spec.profileId, 'profileId')
  assertId(spec.harnessId, 'harnessId')
  assertId(spec.modelRouteId, 'modelRouteId')
  assertSafeInteger(revision, 'revision')
  if (revision === 0) throw new Error('child profile revision must be greater than zero')
  if (!grant.harnessIds.includes(spec.harnessId)) throw new Error(`child profile harnessId is not granted: ${spec.harnessId}`)
  if (!grant.modelRouteIds.includes(spec.modelRouteId)) throw new Error(`child profile modelRouteId is not granted: ${spec.modelRouteId}`)
  assertSafeInteger(spec.maxDepth, 'maxDepth')
  assertSafeInteger(spec.maxTokens, 'maxTokens')
  if (spec.maxDepth !== undefined && grant.maxDepth !== undefined && spec.maxDepth > grant.maxDepth) {
    throw new Error('child profile maxDepth exceeds the parent grant')
  }
  if (spec.maxTokens !== undefined && grant.maxTokens !== undefined && spec.maxTokens > grant.maxTokens) {
    throw new Error('child profile maxTokens exceeds the parent grant')
  }
  assertSafeInteger(spec.modelRoutePriority, 'modelRoutePriority')
  assertSafeInteger(spec.schedulerPriority, 'schedulerPriority')
  if (spec.supervisionMode !== undefined && !isSupervisionMode(spec.supervisionMode)) {
    throw new Error('child profile supervisionMode must be "supervised" or "unsupervised"')
  }
  if (spec.sandboxMode !== undefined && !isSandboxMode(spec.sandboxMode)) {
    throw new Error('child profile sandboxMode must be a sandbox mode')
  }
  if (!isWorkspaceDescendant(resolve(grant.workspaceRoot), resolve(grant.parentWorkspaceCwd))) {
    throw new Error('parent workspace cwd must be inside the workspace root')
  }

  const requestedMode = spec.sandboxMode ?? admission?.mode
  const workspaceCwd = childWorkspace(grant.parentWorkspaceCwd, spec.workspaceCwd)
  if (requestedMode === undefined) {
    // No composed policy speaks for the parent: the grant's root is the only bound.
    if (!isWorkspaceDescendant(grant.workspaceRoot, workspaceCwd)) {
      throw new Error('child profile workspaceCwd must remain inside the parent workspace')
    }
  } else {
    assertChildAdmission(admission, workspaceCwd, requestedMode)
  }
  const profile: ResolvedChildProfile = {
    profileId: spec.profileId,
    revision,
    digest: '',
    harnessId: spec.harnessId,
    modelRouteId: spec.modelRouteId,
    tools: assertUniqueSubset(spec.tools ?? grant.tools, grant.tools, 'tools'),
    skills: assertUniqueSubset(spec.skills ?? grant.skills, grant.skills, 'skills'),
    mcpServerIds: assertUniqueSubset(spec.mcpServerIds ?? grant.mcpServerIds, grant.mcpServerIds, 'mcpServerIds'),
    childProfileIds: assertUniqueSubset(spec.childProfileIds ?? grant.childProfileIds, grant.childProfileIds, 'childProfileIds'),
    workspaceCwd,
    ...spec.sandboxMode !== undefined ? { sandboxMode: spec.sandboxMode } : {},
    ...spec.maxDepth !== undefined || grant.maxDepth !== undefined
      ? { maxDepth: spec.maxDepth ?? grant.maxDepth }
      : {},
    ...spec.maxTokens !== undefined || grant.maxTokens !== undefined
      ? { maxTokens: spec.maxTokens ?? grant.maxTokens }
      : {},
    ...spec.modelRoutePriority !== undefined ? { modelRoutePriority: spec.modelRoutePriority } : {},
    ...spec.schedulerPriority !== undefined ? { schedulerPriority: spec.schedulerPriority } : {},
    ...spec.supervisionMode !== undefined ? { supervisionMode: spec.supervisionMode } : {},
  }
  const digest = profileDigest(profile)
  return freezeProfile({ ...profile, digest })
}

/**
 * Resolve one delegation's Child Profile from the parent's live state: this
 * call's parameters over the named Profile, admitted against the parent's
 * standing policy, in a directory that must exist and be enterable.
 * @param parentGrant - the parent's bound grant.
 * @param base - the named Profile, or undefined when the call passed parameters alone.
 * @param params - the parameters this call passed directly.
 * @param admission - the delegating parent's resolved sandbox policy, or undefined where none is composed.
 * @returns the resolved immutable profile the delegation carries.
 * @throws when the merged request lies outside the grant or the admission, or its directory is unusable.
 */
export function resolveChildDelegation(
  parentGrant: ChildProfileGrant,
  base: ResolvedChildProfile | undefined,
  params: ChildDelegationParams,
  admission?: SandboxExecutionPolicy,
): ResolvedChildProfile {
  const spec = childDelegationSpec(base, parentGrant, params)
  const resolved = resolveChildProfile(spec, parentGrant, base?.revision ?? 1, admission)
  assertUsableCwd('child delegation', 'workspaceCwd', resolved.workspaceCwd)
  return resolved
}
