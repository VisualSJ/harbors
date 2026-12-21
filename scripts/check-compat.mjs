import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkVersionsAligned } from './bump-version.mjs'

const rootDir = resolve(process.cwd())
const errors = []

// 1. Verify all package.json versions + HARBOR_VERSION + CLI_VERSION are aligned.
const versionCheck = checkVersionsAligned(rootDir)
if (!versionCheck.ok) {
  errors.push(...versionCheck.errors)
}

// 2. Verify ADR-0020 compatibility chain continuity & frozen baseline fixtures.
const contractsDist = join(rootDir, 'contracts/dist/index.js')
if (!existsSync(contractsDist)) {
  console.error('[check-compat] Missing contracts/dist/index.js. Run "pnpm build:hub" or "pnpm build:full" first.')
  process.exit(1)
}

const contracts = await import(pathToFileURL(contractsDist).href)
const {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  COMPAT_STEPS,
  CompatHelloSchema,
  HelloParamsSchema,
  HelloResultSchema,
  HubClientMessageSchema,
  assertCompatChainCovers,
  parseCompatHello,
  runCompatDown,
  runCompatUp
} = contracts

try {
  assertCompatChainCovers(1, COMPAT_PROTOCOL_VERSION, COMPAT_STEPS)
} catch (err) {
  errors.push(`Compat chain continuity failed: ${err instanceof Error ? err.message : String(err)}`)
}

const v1FixturePath = join(rootDir, 'tests/fixtures/compat/v1/baseline.json')
if (!existsSync(v1FixturePath)) {
  errors.push(`Missing frozen V1 compatibility fixture: ${v1FixturePath}`)
} else {
  const fixture = JSON.parse(readFileSync(v1FixturePath, 'utf8'))

  if (fixture.compatTag !== COMPAT_PROTOCOL_TAG) {
    errors.push(`V1 fixture compatTag mismatch: expected=${COMPAT_PROTOCOL_TAG}, got=${String(fixture.compatTag)}`)
  }
  if (fixture.protocolVersion !== 1) {
    errors.push(`V1 fixture protocolVersion must stay frozen at 1, got=${String(fixture.protocolVersion)}`)
  }

  // Positive parse checks for frozen V1 envelopes.
  if (!CompatHelloSchema.safeParse(fixture.compatHello).success) {
    errors.push('V1 fixture compatHello failed CompatHelloSchema validation')
  }
  if (!HelloParamsSchema.safeParse(fixture.rpcHelloParams).success) {
    errors.push('V1 fixture rpcHelloParams failed HelloParamsSchema validation')
  }
  if (!HelloResultSchema.safeParse(fixture.rpcHelloResult).success) {
    errors.push('V1 fixture rpcHelloResult failed HelloResultSchema validation')
  }
  if (!HubClientMessageSchema.safeParse(fixture.hubAuthNode).success) {
    errors.push('V1 fixture hubAuthNode failed HubClientMessageSchema validation')
  }
  if (!HubClientMessageSchema.safeParse(fixture.hubAuthClient).success) {
    errors.push('V1 fixture hubAuthClient failed HubClientMessageSchema validation')
  }

  // Negative pre-baseline check: missing compatTag must be rejected as LEGACY_PRE_BASELINE.
  const preBaseline = parseCompatHello(fixture.legacyPreBaselineHello, {
    layer: 'hub',
    localVersion: COMPAT_PROTOCOL_VERSION
  })
  if (preBaseline.ok || preBaseline.error.code !== 'LEGACY_PRE_BASELINE') {
    errors.push('V1 fixture legacyPreBaselineHello must fail with LEGACY_PRE_BASELINE')
  }

  // Round-trip V1 -> current -> V1 across registered adjacent steps.
  try {
    const upgraded = runCompatUp(fixture.compatHello, 1, COMPAT_PROTOCOL_VERSION, COMPAT_STEPS)
    const downgraded = runCompatDown(upgraded, COMPAT_PROTOCOL_VERSION, 1, COMPAT_STEPS)
    if (JSON.stringify(downgraded) !== JSON.stringify(fixture.compatHello)) {
      errors.push('V1 fixture compatHello failed bidirectional chain round-trip (1 -> current -> 1)')
    }
  } catch (err) {
    errors.push(`V1 chain round-trip threw: ${err instanceof Error ? err.message : String(err)}`)
  }
}

if (errors.length > 0) {
  console.error('[check-compat] FAILED:')
  for (const err of errors) console.error(`  - ${err}`)
  process.exitCode = 1
} else {
  console.log(
    `[check-compat] PASSED: version=${versionCheck.version}, compatTag=${COMPAT_PROTOCOL_TAG}, protocolVersion=${COMPAT_PROTOCOL_VERSION}, steps=${COMPAT_STEPS.length}`
  )
}
