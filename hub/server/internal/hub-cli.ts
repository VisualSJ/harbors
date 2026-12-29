import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HUB_SECRET_MIN_LENGTH, normalizeBuildId, randomHex, workbenchBuilds } from '@harbor/contracts'
import type { RelayLimits } from './relay-budget.js'
import { createHubServer, type HubServerHandle } from './hub-server.js'

export interface HubCliIo {
  readonly stdout?: (line: string) => void
  readonly stderr?: (line: string) => void
  readonly env?: NodeJS.ProcessEnv
  readonly onServerStarted?: (server: HubServerHandle) => void
}

const HUB_HELP = [
  'Usage: harbor-hub <command> [options]',
  '',
  'Commands:',
  '  keygen                                   Generate a random 64-hex Hub admission secret',
  '  start [options]                          Start standalone Harbor Hub (built-in web UI + E2EE relay by default)',
  '',
  'Trust Boundary:',
  '  By default, harbor-hub serves the bundled frontend/dist alongside the WebSocket E2EE relay',
  '  (single-service deployment, zero 404 on QR scan). HTTPS protects transport and business data',
  '  remains end-to-end encrypted; browsers loading the web UI from a Hub must trust that Hub for',
  '  initial static asset delivery. Pass --no-web (or HARBOR_HUB_NO_WEB=1) to run in pure WebSocket',
  '  blind relay mode (all non-/healthz HTTP requests return 404) for split/standalone client setups.',
  '',
  'Start Options (must specify --public OR --secret/--secret-file):',
  '  --host <addr>                            Bind address (default: 0.0.0.0)',
  '  --port <port>                            Bind port (default: 8787)',
  '  --public                                 Run as multi-tenant public E2EE relay (forced paired_only stealth)',
  '  --secret <secret>                        Private Hub admission secret (or HARBOR_HUB_SECRET)',
  '  --secret-file <path>                     Read private Hub admission secret from file',
  '  --max-conns-per-ip <n>                   Max concurrent connections per IP (default: 32 public / 128 private)',
  '  --max-channels-per-node <n>              Max concurrent client channels per nodeId (default: 16 public)',
  '  --max-bytes-per-sec <bytes>              Max inbound bytes/sec per connection (default: 4MiB public)',
  '  --relay-bytes-per-sec <n>                Aggregate forwarded bytes/sec (burst up to 2s or one max frame)',
  '  --relay-daily-bytes <n>                  Aggregate UTC day relay budget per process',
  '  --relay-monthly-bytes <n>                Aggregate UTC month relay budget per process',
  '  --relay-ip-daily-bytes <n>               Per sender IP daily forwarded bytes',
  '  --relay-node-daily-bytes <n>             Per node daily forwarded bytes (including its clients)',
  '  --trust-proxy                            Trust X-Forwarded-For / X-Real-IP / CF-Connecting-IP headers',
  '  --web                                    Serve bundled frontend/dist (default; retained for compatibility / HARBOR_HUB_WEB=1)',
  '  --static-dir <dir>                       Serve static frontend assets from <dir> instead of bundled frontend/dist',
  '  --host-domain <domain>                   Public relay with one HTTPS browser origin per node',
  '  --no-web                                 Disable HTTP static frontend hosting (pure WS relay, 404 on non-/healthz; or HARBOR_HUB_NO_WEB=1; overrides --web/--static-dir)',
  '  --tls-cert <pem-path>                    TLS certificate path for HTTPS/WSS',
  '  --tls-key <pem-path>                     TLS private key path for HTTPS/WSS'
].join('\n')

function resolveDefaultStaticDir(env: NodeJS.ProcessEnv): string | null {
  const configured = env.HARBOR_FRONTEND_DIST?.trim()
  if (configured) {
    const dir = resolve(configured)
    if (existsSync(resolve(dir, 'index.html'))) {
      return dir
    }
  }
  for (const url of workbenchBuilds(import.meta.url)) {
    const dir = fileURLToPath(url)
    if (existsSync(resolve(dir, 'index.html'))) {
      return dir
    }
  }
  return null
}

function resolveHubBuildId(env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = normalizeBuildId(env.HARBOR_BUILD_ID)
  if (fromEnv) return fromEnv
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  for (const rel of ['../../../../release-meta.json', '../../../release-meta.json']) {
    const metaPath = resolve(moduleDir, rel)
    if (!existsSync(metaPath)) continue
    try {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as { buildId?: unknown }
      const fromMeta = normalizeBuildId(parsed.buildId)
      if (fromMeta) return fromMeta
    } catch {
      // Ignore malformed optional release metadata
    }
  }
  return undefined
}

export async function runHubCli(
  argv: readonly string[],
  io: HubCliIo = {}
): Promise<number> {
  const stdout = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const stderr = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))
  const env = io.env ?? process.env

  const [cmd, ...rest] = argv
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    stdout(HUB_HELP)
    return 0
  }

  if (cmd === 'keygen') {
    stdout(randomHex(32))
    return 0
  }

  if (cmd !== 'start') {
    stderr(`Unknown harbor-hub command "${cmd}". Run "harbor-hub --help" for usage.`)
    return 2
  }

  let host = env.HARBOR_HUB_HOST?.trim() || '0.0.0.0'
  let port = Number.parseInt(env.HARBOR_HUB_PORT?.trim() || '8787', 10)
  let secret = env.HARBOR_HUB_SECRET?.trim() || ''
  let secretFile = ''
  let hostDomain: string | undefined
  let publicMode = env.HARBOR_HUB_PUBLIC?.trim() === '1'
  let trustProxy = env.HARBOR_HUB_TRUST_PROXY?.trim() === '1'
  let maxConnsPerIp: number | undefined
  let maxChannelsPerNode: number | undefined
  let maxBytesPerSec: number | undefined
  const relayLimits: RelayLimits = {}
  const budgetFlags = new Map<string, keyof RelayLimits>([
    ['relay-bytes-per-sec', 'bytesPerSecond'], ['relay-daily-bytes', 'dailyBytes'],
    ['relay-monthly-bytes', 'monthlyBytes'], ['relay-ip-daily-bytes', 'ipDailyBytes'],
    ['relay-node-daily-bytes', 'nodeDailyBytes']
  ])
  let staticDir: string | null | undefined
  let noWeb = env.HARBOR_HUB_NO_WEB?.trim() === '1'
  let webEnabled = env.HARBOR_HUB_WEB?.trim() === '1'
  let tlsCert = ''
  let tlsKey = ''

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!
    if (arg === '--no-web') {
      noWeb = true
      continue
    }
    if (arg === '--web') {
      webEnabled = true
      continue
    }
    if (arg === '--public') {
      publicMode = true
      continue
    }
    if (arg === '--trust-proxy') {
      trustProxy = true
      continue
    }
    if (arg === '-h' || arg === '--help') {
      stdout(HUB_HELP)
      return 0
    }
    const next = rest[i + 1]
    if (!arg.startsWith('--')) {
      stderr(`Unexpected argument "${arg}"`)
      return 2
    }
    const eq = arg.indexOf('=')
    const flag = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
    const val = eq === -1 ? next : arg.slice(eq + 1)
    if (val === undefined) {
      stderr(`Missing value for --${flag}`)
      return 2
    }
    if (eq === -1) i += 1
    const limit = budgetFlags.get(flag)
    if (limit) {
      if (!/^[1-9]\d*$/.test(val) || !Number.isSafeInteger(Number(val))) {
        stderr('Invalid --' + flag + ', expected a positive integer byte count')
        return 2
      }
      relayLimits[limit] = Number(val)
      continue
    }
    switch (flag) {
      case 'host-domain':
        hostDomain = val.trim()
        break
      case 'host':
        host = val.trim()
        break
      case 'port':
        port = Number.parseInt(val.trim(), 10)
        break
      case 'secret':
        secret = val.trim()
        break
      case 'secret-file':
        secretFile = val.trim()
        break
      case 'max-conns-per-ip':
        maxConnsPerIp = Number.parseInt(val.trim(), 10)
        break
      case 'max-channels-per-node':
        maxChannelsPerNode = Number.parseInt(val.trim(), 10)
        break
      case 'max-bytes-per-sec':
        maxBytesPerSec = Number.parseInt(val.trim(), 10)
        break
      case 'static-dir':
        staticDir = resolve(val.trim())
        break
      case 'tls-cert':
        tlsCert = resolve(val.trim())
        break
      case 'tls-key':
        tlsKey = resolve(val.trim())
        break
      default:
        stderr(`Unknown option "--${flag}"`)
        return 2
    }
  }

  if (secretFile) {
    try {
      secret = readFileSync(resolve(secretFile), 'utf8').trim()
    } catch (error) {
      stderr(`Failed to read --secret-file: ${(error as Error).message}`)
      return 1
    }
  }

  const hasSecret = secret.length > 0
  if (publicMode && hasSecret) {
    stderr('Cannot combine --public with --secret/--secret-file. Choose either public or private admission mode.')
    return 2
  }
  if (!publicMode && !hasSecret) {
    stderr('Must specify either --public or --secret/--secret-file (or HARBOR_HUB_SECRET).')
    return 2
  }
  if (!publicMode && secret.length < HUB_SECRET_MIN_LENGTH) {
    stderr(`Hub secret must be at least ${HUB_SECRET_MIN_LENGTH} characters.`)
    return 2
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    stderr('Invalid --port; expected 0..65535')
    return 2
  }
  for (const [label, n] of [
    ['--max-conns-per-ip', maxConnsPerIp],
    ['--max-channels-per-node', maxChannelsPerNode],
    ['--max-bytes-per-sec', maxBytesPerSec]
  ] as const) {
    if (n !== undefined && (!Number.isInteger(n) || n <= 0)) {
      stderr(`Invalid ${label}; expected a positive integer`)
      return 2
    }
  }
  if (Boolean(tlsCert) !== Boolean(tlsKey)) {
    stderr('Both --tls-cert and --tls-key must be provided together')
    return 2
  }

  // Default standalone Hub hosts bundled frontend/dist (single-service, zero 404).
  // --no-web / HARBOR_HUB_NO_WEB=1 always wins over --web, HARBOR_HUB_WEB=1, and --static-dir.
  // Keep --web / HARBOR_HUB_WEB=1 accepted for backward compatibility.
  void webEnabled
  const resolvedStaticDir = noWeb
    ? null
    : staticDir !== undefined
      ? staticDir
      : resolveDefaultStaticDir(env)
  const buildId = resolveHubBuildId(env)

  try {
    const tls = tlsCert && tlsKey ? { cert: readFileSync(tlsCert), key: readFileSync(tlsKey) } : undefined
    const handle = await createHubServer({
      host,
      port,
      hostDomain,
      ...(publicMode || Object.keys(relayLimits).length ? { relayLimits, reportRelayUsage: stderr } : {}),
      ...(publicMode ? { publicMode: true } : { secret }),
      ...(trustProxy ? { trustProxy: true } : {}),
      ...(maxConnsPerIp ? { rateLimit: { maxConcurrentPerIp: maxConnsPerIp } } : {}),
      ...(maxChannelsPerNode ? { maxChannelsPerNode } : {}),
      ...(maxBytesPerSec ? { trafficQuota: { maxBytesPerSec } } : {}),
      ...(buildId ? { buildId } : {}),
      staticDir: resolvedStaticDir,
      ...(tls ? { tls } : {})
    })
    const modeLabel = publicMode ? 'public-stealth' : 'private-secret'
    stdout(
      `Harbor Hub [${modeLabel}] listening on ${handle.wsUrl}${
        resolvedStaticDir ? ` (web: ${handle.httpUrl})` : ' (ws-only)'
      }`
    )
    io.onServerStarted?.(handle)
    return 0
  } catch (error) {
    stderr(`Failed to start Harbor Hub: ${(error as Error).message}`)
    return 1
  }
}
