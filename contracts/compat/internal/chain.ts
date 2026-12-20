/**
 * A single adjacent-generation bidirectional transform step.
 * `toVersion` MUST equal `fromVersion + 1`; direct multi-hop shortcuts are forbidden.
 */
export interface CompatStep<TFrom = unknown, TTo = unknown> {
  readonly fromVersion: number
  readonly toVersion: number
  up(payload: TFrom): TTo
  down(payload: TTo): TFrom
}

/**
 * Official ordered registry of adjacent-generation protocol transforms.
 * The baseline release starts at generation 1 with no historical hops required.
 * Whenever `COMPAT_PROTOCOL_VERSION` advances from N to N+1, register the
 * adjacent `N <-> N+1` step here. CI verifies continuity via
 * `assertCompatChainCovers(1, COMPAT_PROTOCOL_VERSION, COMPAT_STEPS)`.
 */
export const COMPAT_STEPS: readonly CompatStep<any, any>[] = Object.freeze([])

export type CompatChainCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly missingFrom: number
      readonly missingTo: number
      readonly message: string
    }

function assertPositiveSafeInteger(version: number, label: string): void {
  if (!Number.isInteger(version) || version < 1 || !Number.isSafeInteger(version)) {
    throw new Error(`Invalid ${label}: ${String(version)} (expected positive safe integer)`)
  }
}

/**
 * Non-throwing handshake-time verification that `steps` covers every adjacent
 * hop between `fromVersion` and `toVersion` (order independent).
 * Same-generation checks always succeed without touching `steps`.
 */
export function checkCompatChainRange(
  fromVersion: number,
  toVersion: number,
  steps: readonly CompatStep<any, any>[]
): CompatChainCheckResult {
  if (
    !Number.isInteger(fromVersion) ||
    fromVersion < 1 ||
    !Number.isSafeInteger(fromVersion) ||
    !Number.isInteger(toVersion) ||
    toVersion < 1 ||
    !Number.isSafeInteger(toVersion)
  ) {
    return {
      ok: false,
      missingFrom: Math.max(0, Math.min(fromVersion || 0, toVersion || 0)),
      missingTo: Math.max(0, Math.max(fromVersion || 0, toVersion || 0)),
      message: `Invalid protocol version range for compat chain: ${String(fromVersion)} <-> ${String(toVersion)}`
    }
  }

  const low = Math.min(fromVersion, toVersion)
  const high = Math.max(fromVersion, toVersion)
  if (low === high) {
    return { ok: true }
  }

  try {
    validateCompatChain(steps)
  } catch (error) {
    return {
      ok: false,
      missingFrom: low,
      missingTo: low + 1,
      message: error instanceof Error ? error.message : 'Invalid compat chain'
    }
  }

  const availableFrom = new Set(steps.map((s) => s.fromVersion))
  for (let v = low; v < high; v += 1) {
    if (!availableFrom.has(v)) {
      return {
        ok: false,
        missingFrom: v,
        missingTo: v + 1,
        message: `Missing adjacent compat step ${v} -> ${v + 1}`
      }
    }
  }

  return { ok: true }
}

/**
 * Release/CI gate ensuring every adjacent step from `baselineVersion` to
 * `currentVersion` is registered in `steps`.
 */
export function assertCompatChainCovers(
  baselineVersion: number,
  currentVersion: number,
  steps: readonly CompatStep<any, any>[]
): void {
  const result = checkCompatChainRange(baselineVersion, currentVersion, steps)
  if (!result.ok) {
    throw new Error(result.message)
  }
}

/**
 * Validates that every step is strictly adjacent (`toVersion === fromVersion + 1`),
 * unique, and forms a contiguous chain with no skipped generations.
 */
export function validateCompatChain(steps: readonly CompatStep<any, any>[]): void {
  if (steps.length === 0) return

  const seenFrom = new Set<number>()
  for (const step of steps) {
    assertPositiveSafeInteger(step.fromVersion, 'step.fromVersion')
    assertPositiveSafeInteger(step.toVersion, 'step.toVersion')
    if (step.toVersion !== step.fromVersion + 1) {
      throw new Error(
        `Non-adjacent compat step forbidden: ${step.fromVersion} -> ${step.toVersion} (must equal fromVersion + 1)`
      )
    }
    if (seenFrom.has(step.fromVersion)) {
      throw new Error(`Duplicate compat step for version ${step.fromVersion} -> ${step.toVersion}`)
    }
    seenFrom.add(step.fromVersion)
  }

  const sorted = [...steps].sort((a, b) => a.fromVersion - b.fromVersion)
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]!
    const curr = sorted[i]!
    if (curr.fromVersion !== prev.toVersion) {
      throw new Error(
        `Compat chain gap detected between ${prev.fromVersion}->${prev.toVersion} and ${curr.fromVersion}->${curr.toVersion}`
      )
    }
  }
}

function buildStepMap(steps: readonly CompatStep<any, any>[]): Map<number, CompatStep<any, any>> {
  validateCompatChain(steps)
  const map = new Map<number, CompatStep<any, any>>()
  for (const step of steps) {
    map.set(step.fromVersion, step)
  }
  return map
}

/**
 * Upgrades a payload step-by-step from `fromVersion` up to `toVersion`.
 * Same-generation calls return the exact input reference without invoking any step.
 */
export function runCompatUp<TResult = unknown>(
  payload: unknown,
  fromVersion: number,
  toVersion: number,
  steps: readonly CompatStep<any, any>[]
): TResult {
  assertPositiveSafeInteger(fromVersion, 'fromVersion')
  assertPositiveSafeInteger(toVersion, 'toVersion')

  if (fromVersion === toVersion) {
    return payload as TResult
  }
  if (fromVersion > toVersion) {
    throw new Error(
      `Invalid compat up direction: ${fromVersion} -> ${toVersion} (use runCompatDown to downgrade)`
    )
  }

  const stepMap = buildStepMap(steps)
  let current: unknown = payload
  for (let v = fromVersion; v < toVersion; v += 1) {
    const step = stepMap.get(v)
    if (!step) {
      throw new Error(`Missing adjacent compat step ${v} -> ${v + 1}`)
    }
    current = step.up(current)
  }
  return current as TResult
}

/**
 * Downgrades a payload step-by-step from `fromVersion` down to `toVersion`.
 * Same-generation calls return the exact input reference without invoking any step.
 */
export function runCompatDown<TResult = unknown>(
  payload: unknown,
  fromVersion: number,
  toVersion: number,
  steps: readonly CompatStep<any, any>[]
): TResult {
  assertPositiveSafeInteger(fromVersion, 'fromVersion')
  assertPositiveSafeInteger(toVersion, 'toVersion')

  if (fromVersion === toVersion) {
    return payload as TResult
  }
  if (fromVersion < toVersion) {
    throw new Error(
      `Invalid compat down direction: ${fromVersion} -> ${toVersion} (use runCompatUp to upgrade)`
    )
  }

  const stepMap = buildStepMap(steps)
  let current: unknown = payload
  for (let v = fromVersion; v > toVersion; v -= 1) {
    const step = stepMap.get(v - 1)
    if (!step) {
      throw new Error(`Missing adjacent compat step ${v - 1} -> ${v}`)
    }
    current = step.down(current)
  }
  return current as TResult
}
