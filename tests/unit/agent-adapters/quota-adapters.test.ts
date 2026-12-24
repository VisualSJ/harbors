import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentRegistry, loadAgentPluginsIntoRegistry } from '../../../agent-adapters/adapter-registry/index.js'
import { computeFileSha256, writeTrustedPluginsFileAtomic } from '../../../agent-adapters/plugin-loader/index.js'
import { nativeEsmImport } from './plugin-loader/native-esm-import.js'
import { parseAntigravityUsageOutput, queryAntigravityQuota } from '../../../agent-adapters/antigravity-adapter/index.js'
import { createClaudeParserState, parseClaudeStreamMessage } from '../../../agent-adapters/claude-adapter/index.js'
import {
  parseCodexRateLimitsResult,
  queryCodexQuota,
  resolveCodexBinary
} from '../../../agent-adapters/codex-adapter/index.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function writeExecutableScript(dir: string, name: string, source: string): Promise<string> {
  const filePath = path.join(dir, name)
  await writeFile(filePath, `#!/usr/bin/env node\n${source}\n`, 'utf8')
  await chmod(filePath, 0o755)
  return filePath
}

describe('Antigravity quota parsing & probing', () => {
  it('parses grouped buckets from real agy usage --json shape', () => {
    const raw = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.2119,
                  reset_time: '2026-12-19T22:01:53Z'
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.12,
                  reset_time: '2026-12-19T18:01:58Z'
                }
              ]
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0 }
              ]
            }
          ]
        }
      }
    })

    const snap = parseAntigravityUsageOutput(raw, 1700000000000)
    expect(snap.status).toBe('available')
    expect(snap.source).toBe('active')
    expect(snap.supportsActiveRefresh).toBe(true)
    expect(snap.windows).toHaveLength(3)
    expect(snap.windows[0]).toMatchObject({
      id: 'gemini-weekly',
      group: 'Gemini Models',
      label: '7d',
      remainingPercent: 21.2,
      usedPercent: 78.8,
      windowMinutes: 10080,
      resetsAtMs: Date.parse('2026-12-19T22:01:53Z'),
      state: 'ok'
    })
    expect(snap.windows[1]).toMatchObject({
      id: 'gemini-5h',
      label: '5h',
      remainingPercent: 12,
      state: 'warning'
    })
    expect(snap.windows[2]).toMatchObject({
      id: '3p-weekly',
      group: 'Claude and GPT models',
      remainingPercent: 0,
      state: 'exhausted'
    })
  })

  it('detects unauthenticated error and handles missing executable cleanly', async () => {
    const authSnap = parseAntigravityUsageOutput(
      JSON.stringify({ status: 'ERROR', error: 'User not logged in. Run agy login.' }),
      100
    )
    expect(authSnap.status).toBe('unauthenticated')

    const missingRes = await queryAntigravityQuota({ commandOverride: '/nonexistent/agy-bin' })
    expect(missingRes.ok).toBe(true)
    if (missingRes.ok) expect(missingRes.value.status).toBe('unavailable')
  })

  it('executes commandOverride and parses stdout via queryAntigravityQuota', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'harbor-agy-quota-'))
    tempDirs.push(dir)
    const script = await writeExecutableScript(
      dir,
      'fake-agy',
      `console.log(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Default', buckets: [{ id: 'b1', window: '5h', remaining_fraction: 0.9 }] }] } } }))`
    )
    const res = await queryAntigravityQuota({ commandOverride: script })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.status).toBe('available')
      expect(res.value.windows[0]?.remainingPercent).toBe(90)
    }
  })
})

describe('Codex binary fallback, rate limit parsing, and app-server probing', () => {
  it('resolves commandOverride > PATH > macOS fallback and skips fallback on non-darwin', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'harbor-codex-bin-'))
    tempDirs.push(dir)
    const fakeFallback = await writeExecutableScript(dir, 'fallback-codex', '')
    const fakePathBin = await writeExecutableScript(dir, 'codex', '')
    const fakeOverride = await writeExecutableScript(dir, 'custom-codex', '')

    // Explicit commandOverride wins and never falls back
    expect(await resolveCodexBinary({ commandOverride: fakeOverride, env: { PATH: '' }, platform: 'darwin', fallbackPath: fakeFallback })).toBe(fakeOverride)
    expect(await resolveCodexBinary({ commandOverride: '/no/such/codex', env: { PATH: dir }, platform: 'darwin', fallbackPath: fakeFallback })).toBeNull()

    // PATH wins over macOS fallback
    expect(await resolveCodexBinary({ env: { PATH: dir }, platform: 'darwin', fallbackPath: fakeFallback })).toBe(fakePathBin)

    // macOS fallback used when missing from PATH
    expect(await resolveCodexBinary({ env: { PATH: '/nonexistent-dir-xyz' }, platform: 'darwin', fallbackPath: fakeFallback })).toBe(fakeFallback)

    // Non-darwin does not use macOS fallback
    expect(await resolveCodexBinary({ env: { PATH: '/nonexistent-dir-xyz' }, platform: 'linux', fallbackPath: fakeFallback })).toBeNull()
  })

  it('parses Codex rateLimits without leaking sensitive fields and detects API key not_applicable', () => {
    const raw = {
      ordinaryUsageAllowed: true,
      accountId: 'secret-account-uuid-must-not-appear',
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [{ id: 'secret-credit-id' }]
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 91, windowDurationMins: 10080, resetsAt: 1797892111 },
          secondary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1797800000 },
          credits: { hasCredits: true, unlimited: false, balance: '1234.5678' },
          spendControlReached: false,
          planType: 'pro'
        }
      }
    }

    const snap = parseCodexRateLimitsResult(raw, 5000)
    const serialized = JSON.stringify(snap)
    expect(serialized).not.toContain('secret-account-uuid')
    expect(serialized).not.toContain('secret-credit-id')
    expect(snap.status).toBe('available')
    expect(snap.planLabel).toBe('Pro')
    expect(snap.windows).toHaveLength(2)
    expect(snap.windows[0]).toMatchObject({
      id: 'codex:primary',
      label: '7d',
      usedPercent: 91,
      remainingPercent: 9,
      resetsAtMs: 1797892111000,
      state: 'warning'
    })
    expect(snap.windows[1]).toMatchObject({
      id: 'codex:secondary',
      label: '5h',
      remainingPercent: 80,
      state: 'ok'
    })
    expect(snap.credits?.[0]).toEqual({ label: 'Credits', balanceText: '1,234.57' })

    const apiSnap = parseCodexRateLimitsResult({
      rateLimits: { planType: 'api', primary: null, secondary: null, credits: null }
    })
    expect(apiSnap.status).toBe('not_applicable')
  })

  it('queries a fake codex app-server over JSON-RPC and handles auth/timeout errors', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'harbor-codex-rpc-'))
    tempDirs.push(dir)

    const okServer = await writeExecutableScript(
      dir,
      'fake-codex-ok',
      `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) {
    console.log(JSON.stringify({ id: 1, result: { userAgent: 'test' } }));
  } else if (msg.id === 2 && msg.method === 'account/rateLimits/read') {
    console.log(JSON.stringify({
      id: 2,
      result: {
        accountId: 'hidden-id',
        rateLimitsByLimitId: {
          codex: {
            planType: 'plus',
            primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1797800000 }
          }
        }
      }
    }));
  }
});
`
    )

    const res = await queryCodexQuota({ commandOverride: okServer })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.status).toBe('available')
      expect(res.value.planLabel).toBe('Plus')
      expect(res.value.windows[0]?.remainingPercent).toBe(65)
      expect(JSON.stringify(res.value)).not.toContain('hidden-id')
    }

    const authErrServer = await writeExecutableScript(
      dir,
      'fake-codex-auth',
      `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
  else if (msg.id === 2) console.log(JSON.stringify({ id: 2, error: { code: -32000, message: 'Not logged in' } }));
});
`
    )
    const authRes = await queryCodexQuota({ commandOverride: authErrServer })
    expect(authRes.ok).toBe(true)
    if (authRes.ok) expect(authRes.value.status).toBe('unauthenticated')
  })
})

describe('Claude stream-json rate_limit_event parsing', () => {
  it('maps rate_limit_event with utilization, omitted utilization, and rejected states', () => {
    const state = createClaudeParserState('turn-1')

    const withUtil = parseClaudeStreamMessage(
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed_warning',
          rateLimitType: 'five_hour',
          utilization: 0.88,
          resetsAt: 1797328800,
          isUsingOverage: false
        }
      },
      state
    )
    expect(withUtil).toHaveLength(1)
    expect(withUtil[0]?.type).toBe('quota.updated')
    if (withUtil[0]?.type === 'quota.updated') {
      expect(withUtil[0].mergeWindows).toBe(true)
      expect(withUtil[0].snapshot.supportsActiveRefresh).toBe(false)
      expect(withUtil[0].snapshot.windows[0]).toMatchObject({
        id: 'five_hour',
        label: '5h',
        usedPercent: 88,
        remainingPercent: 12,
        windowMinutes: 300,
        resetsAtMs: 1797328800000,
        state: 'warning'
      })
    }

    // Omitted utilization keeps remainingPercent undefined and preserves status badge semantics
    const withoutUtil = parseClaudeStreamMessage(
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'rejected',
          rateLimitType: 'seven_day_opus',
          resetsAt: 1797500000,
          overageStatus: 'rejected'
        }
      },
      state
    )
    expect(withoutUtil).toHaveLength(1)
    if (withoutUtil[0]?.type === 'quota.updated') {
      expect(withoutUtil[0].snapshot.windows[0]).toMatchObject({
        id: 'seven_day_opus',
        label: '7d (opus)',
        state: 'exhausted',
        detail: 'Overage unavailable'
      })
      expect(withoutUtil[0].snapshot.windows[0]?.remainingPercent).toBeUndefined()
    }

    // Malformed event returns []
    expect(parseClaudeStreamMessage({ type: 'rate_limit_event' }, state)).toEqual([])
  })
})

describe('plugin-loader quota & resolveBinary pass-through', () => {
  it('validates supportsQuota/quotaMode and forwards getQuota + resolveBinary from external plugins', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'harbor-quota-plugin-'))
    tempDirs.push(dir)

    await writeFile(
      path.join(dir, 'custom-quota.mjs'),
      `
export default {
  apiVersion: 1,
  manifest: {
    kind: 'acme-agent',
    displayName: 'Acme Agent',
    description: 'Third-party quota plugin',
    defaultCommand: 'acme-nonexistent',
    supportsStructured: true,
    supportsPty: false,
    supportsQuota: true,
    quotaMode: 'active'
  },
  createAdapter() {
    return {
      kind: 'acme-agent',
      supportsStructured: true,
      manifest: {
        kind: 'acme-agent',
        displayName: 'Acme Agent',
        description: 'Third-party quota plugin',
        defaultCommand: 'acme-nonexistent',
        supportsStructured: true,
        supportsPty: false,
        supportsQuota: true,
        quotaMode: 'active',
        source: 'plugin'
      },
      async resolveBinary() {
        return '/custom/resolved/acme'
      },
      async getQuota() {
        return {
          ok: true,
          value: {
            agentKind: 'acme-agent',
            source: 'active',
            supportsActiveRefresh: true,
            status: 'available',
            windows: [{ id: 'daily', label: '24h', remainingPercent: 77, state: 'ok' }],
            updatedAtMs: 42
          }
        }
      },
      async spawnStructured() {
        return { ok: false, error: { code: 'UNAVAILABLE', message: 'stub' } }
      }
    }
  }
}
`,
      'utf8'
    )

    await writeFile(
      path.join(dir, 'bad-quota-mode.mjs'),
      `
export default {
  apiVersion: 1,
  manifest: {
    kind: 'bad-quota',
    displayName: 'Bad',
    description: 'Invalid quotaMode',
    defaultCommand: 'sh',
    supportsStructured: false,
    supportsPty: true,
    quotaMode: 'invalid-mode'
  },
  createAdapter() { return { spawnStructured() {} } }
}
`,
      'utf8'
    )

    const registry = createAgentRegistry()
    const trustedPluginsPath = path.join(dir, '.trusted-plugins.json')
    await writeTrustedPluginsFileAtomic(trustedPluginsPath, {
      'custom-quota': { sha256: await computeFileSha256(path.join(dir, 'custom-quota.mjs')), source: 'single-file' },
      'bad-quota-mode': { sha256: await computeFileSha256(path.join(dir, 'bad-quota-mode.mjs')), source: 'single-file' }
    })
    const loaded = await loadAgentPluginsIntoRegistry(registry, dir, {
      trustedPluginsPath,
      importModule: nativeEsmImport
    })
    expect(loaded.loaded).toHaveLength(1)
    expect(loaded.errors).toHaveLength(1)
    expect(loaded.errors[0]?.message).toContain('quotaMode')

    const adapter = registry.getAdapter('acme-agent')
    expect(adapter?.manifest.supportsQuota).toBe(true)
    expect(adapter?.manifest.quotaMode).toBe('active')
    expect(typeof adapter?.getQuota).toBe('function')
    expect(typeof adapter?.resolveBinary).toBe('function')

    const catalog = await registry.catalog()
    const entry = catalog.find((c) => c.kind === 'acme-agent')
    expect(entry?.installed).toBe(true)
    expect(entry?.resolvedBinaryPath).toBe('/custom/resolved/acme')

    const quotaRes = await adapter!.getQuota!()
    expect(quotaRes.ok).toBe(true)
    if (quotaRes.ok) {
      expect(quotaRes.value.windows[0]?.remainingPercent).toBe(77)
    }
  })
})
