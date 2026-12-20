import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HUB_SECRET_MIN_LENGTH, randomHex, workbenchBuilds } from '@harbor/contracts'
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
  '  start [options]                          Start standalone Harbor Hub blind E2EE relay (WS-only by default)',
  '',
  'Trust Boundary:',
  '  Standalone harbor-hub defaults to pure WebSocket blind relay mode (--no-web).',
  '  All non-/healthz HTTP requests return 404. Host the trusted frontend separately',
  '  (e.g. scripts/serve-standalone-frontend.mjs or static HTTPS CDN), or opt in with',
  '  --web / HARBOR_HUB_WEB=1 / --static-dir <dir> only for self-hosted trusted origins.',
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
  '  --trust-proxy                            Trust X-Forwarded-For / X-Real-IP / CF-Connecting-IP headers',
  '  --web                                    Explicitly enable HTTP static frontend hosting (or HARBOR_HUB_WEB=1)',
  '  --static-dir <dir>                       Explicitly enable static hosting from <dir> (frontend/dist)',
  '  --no-web                                 Force-disable HTTP static frontend hosting (default; overrides --web)',
  '  --tls-cert <pem-path>                    TLS certificate path for HTTPS/WSS',
  '  --tls-key <pem-path>                     TLS private key path for HTTPS/WSS'
].join('\n')

function resolveDefaultStaticDir(): string | null {
  for (const url of workbenchBuilds(import.meta.url)) {
    const dir = fileURLToPath(url)
    if (existsSync(resolve(dir, 'index.html'))) {
      return dir
    }
  }
  return null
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
  let publicMode = env.HARBOR_HUB_PUBLIC?.trim() === '1'
  let trustProxy = env.HARBOR_HUB_TRUST_PROXY?.trim() === '1'
  let maxConnsPerIp: number | undefined
  let maxChannelsPerNode: number | undefined
  let maxBytesPerSec: number | undefined
  let staticDir: string | null | undefined
  let webEnabled = env.HARBOR_HUB_WEB?.trim() === '1'
  let noWeb = false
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
    switch (flag) {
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

  // Default standalone Hub behavior is pure WS blind relay (staticDir = null).
  // --no-web always wins if combined with --web, HARBOR_HUB_WEB=1, or --static-dir.
  const resolvedStaticDir = noWeb
    ? null
    : staticDir !== undefined
      ? staticDir
      : webEnabled
        ? resolveDefaultStaticDir()
        : null

  try {
    const tls = tlsCert && tlsKey ? { cert: readFileSync(tlsCert), key: readFileSync(tlsKey) } : undefined
    const handle = await createHubServer({
      host,
      port,
      ...(publicMode ? { publicMode: true } : { secret }),
      ...(trustProxy ? { trustProxy: true } : {}),
      ...(maxConnsPerIp ? { rateLimit: { maxConcurrentPerIp: maxConnsPerIp } } : {}),
      ...(maxChannelsPerNode ? { maxChannelsPerNode } : {}),
      ...(maxBytesPerSec ? { trafficQuota: { maxBytesPerSec } } : {}),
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
