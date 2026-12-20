import { createHash, createPublicKey, randomUUID, verify, type KeyObject } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { Script } from 'node:vm'
import { join } from 'node:path'
import {
  PluginManifest,
  pluginIds,
  type PluginBundle,
  type PluginId,
  type PluginStatus,
  type SecurityAuditPort
} from '@harbor/contracts'

type Pair = { frontend?: string; backend?: string }
interface RecordOnDisk {
  current: Pair
  previous?: Pair
  superseded?: { frontend?: string[]; backend?: string[] }
  highWaterVersion?: { frontend?: string; backend?: string }
}
interface Active extends RecordOnDisk {
  status: PluginStatus
  assets?: PluginBundle['frontend']
}
export interface Prepared {
  activate(): void
  discard?(): void
}
export type Prepare = (id: PluginId, code?: string) => Promise<Prepared>

export interface PluginSecurityAlert {
  readonly event:
    | 'signature_invalid'
    | 'hash_mismatch'
    | 'version_revoked'
    | 'downgrade_rejected'
    | 'replay_rejected'
    | 'publisher_key_unsafe'
    | 'revocation_list_invalid'
    | 'rollback_applied'
  readonly pluginId?: PluginId | string
  readonly version?: string
  readonly digest?: string
  readonly detail: string
}

export interface ReleaseManagerOptions {
  readonly securityAudit?: SecurityAuditPort
  readonly onAlert?: (alert: PluginSecurityAlert) => void
}

interface RevocationEntry {
  readonly id: PluginId
  readonly version?: string
  readonly digest?: string
  readonly reason?: string
}

interface RevocationListPayload {
  readonly schemaVersion: 1
  readonly updatedAt?: string
  readonly entries: readonly RevocationEntry[]
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const sha256Integrity = (value: string) =>
  'sha256-' + createHash('sha256').update(value).digest('base64')

function parseSemver(version: string) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z0-9.-]+))?$/.exec(version.trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : []
  }
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) throw Error(`Invalid plugin semver: "${a}" vs "${b}"`)
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i]
    const ib = pb.prerelease[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    const na = /^\d+$/.test(ia) ? Number(ia) : null
    const nb = /^\d+$/.test(ib) ? Number(ib) : null
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb
    } else if (na !== null) {
      return -1
    } else if (nb !== null) {
      return 1
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1
    }
  }
  return 0
}

function assertSafeKeyFile(filePath: string): void {
  const st = lstatSync(filePath)
  if (st.isSymbolicLink()) {
    throw Error(`Unsafe publisher key (symlink forbidden): ${filePath}`)
  }
  if (!st.isFile()) {
    throw Error(`Unsafe publisher key (not a regular file): ${filePath}`)
  }
  if (process.platform !== 'win32') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (uid !== undefined && st.uid !== uid) {
      throw Error(`Unsafe publisher key (unexpected owner uid=${st.uid}, expected=${uid}): ${filePath}`)
    }
    if ((st.mode & 0o022) !== 0) {
      throw Error(`Unsafe publisher key (group/world writable mode=0o${(st.mode & 0o777).toString(8)}): ${filePath}`)
    }
  }
}

export function createReleaseManager(
  config: string,
  prepare: Prepare,
  options?: ReleaseManagerOptions
) {
  const root = join(config, 'plugins-v1')
  const active = new Map<PluginId, Active>()
  let changing = false
  let closed = false

  function emitAlert(alert: PluginSecurityAlert, severity: 'high' | 'info' = 'high'): void {
    const line = `[SECURITY ALERT][plugin-release][${alert.event}] plugin=${alert.pluginId ?? 'unknown'}${alert.version ? ` version=${alert.version}` : ''}: ${alert.detail}`
    if (severity === 'high') {
      console.error(line)
    }
    options?.onAlert?.(alert)
    if (options?.securityAudit) {
      void options.securityAudit.record({
        actionClass: 'informational',
        category: 'plugin_release',
        action: alert.event,
        outcome: severity === 'high' ? 'denied' : 'allowed',
        subject: 'plugin_release_manager',
        target: String(alert.pluginId ?? 'global'),
        ...(severity === 'high' ? { denialReason: alert.detail } : { reason: alert.detail }),
        meta: {
          severity,
          ...(alert.version ? { version: alert.version } : {}),
          ...(alert.digest ? { digest: alert.digest } : {})
        }
      }).catch(() => {})
    }
  }

  function loadPublisherKeys(): KeyObject[] {
    const keys: KeyObject[] = []
    const addPem = (pem: string, source: string) => {
      const key = createPublicKey(pem)
      if (key.asymmetricKeyType !== 'ed25519') {
        throw Error(`Unsupported publisher key type (${source}): expected ed25519`)
      }
      keys.push(key)
    }

    const singlePath = join(config, 'publisher.pem')
    if (existsSync(singlePath) || (() => { try { lstatSync(singlePath); return true } catch { return false } })()) {
      try {
        assertSafeKeyFile(singlePath)
        addPem(readFileSync(singlePath, 'utf8'), 'publisher.pem')
      } catch (err) {
        emitAlert({
          event: 'publisher_key_unsafe',
          detail: err instanceof Error ? err.message : String(err)
        })
        throw err
      }
    }

    const keyringDir = join(config, 'publishers.d')
    if (existsSync(keyringDir)) {
      const dst = lstatSync(keyringDir)
      if (dst.isSymbolicLink() || !dst.isDirectory()) {
        const err = Error(`Unsafe publisher keyring directory: ${keyringDir}`)
        emitAlert({ event: 'publisher_key_unsafe', detail: err.message })
        throw err
      }
      if (process.platform !== 'win32') {
        const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
        if ((uid !== undefined && dst.uid !== uid) || (dst.mode & 0o022) !== 0) {
          const err = Error(`Unsafe publisher keyring directory permissions: ${keyringDir}`)
          emitAlert({ event: 'publisher_key_unsafe', detail: err.message })
          throw err
        }
      }
      for (const name of readdirSync(keyringDir).sort()) {
        if (!name.endsWith('.pem') && !name.endsWith('.pub')) continue
        const full = join(keyringDir, name)
        try {
          assertSafeKeyFile(full)
          addPem(readFileSync(full, 'utf8'), `publishers.d/${name}`)
        } catch (err) {
          emitAlert({
            event: 'publisher_key_unsafe',
            detail: err instanceof Error ? err.message : String(err)
          })
          throw err
        }
      }
    }

    const keyringJsonPath = join(config, 'publisher-keyring.json')
    if (existsSync(keyringJsonPath)) {
      try {
        assertSafeKeyFile(keyringJsonPath)
        const parsed = JSON.parse(readFileSync(keyringJsonPath, 'utf8')) as {
          keys?: Array<{ publicKeyPem?: string; keyId?: string; revoked?: boolean }>
        }
        for (const item of parsed.keys ?? []) {
          if (item?.revoked === true) continue
          if (typeof item?.publicKeyPem === 'string') {
            addPem(item.publicKeyPem, item.keyId ?? 'publisher-keyring.json')
          }
        }
      } catch (err) {
        emitAlert({
          event: 'publisher_key_unsafe',
          detail: err instanceof Error ? err.message : String(err)
        })
        throw err
      }
    }

    if (keys.length === 0) {
      throw Error('No trusted Ed25519 publisher key found')
    }
    return keys
  }

  function verifyWithKeyring(payload: string, signature: string, keys: KeyObject[]): boolean {
    const payloadBuf = Buffer.from(payload, 'utf8')
    const sigBuf = Buffer.from(signature, 'base64')
    for (const key of keys) {
      try {
        if (verify(null, payloadBuf, key, sigBuf)) return true
      } catch {
        // try next key in keyring
      }
    }
    return false
  }

  function authenticate(archive: string) {
    let parsed: { payload?: unknown; signature?: unknown }
    try {
      parsed = JSON.parse(archive) as { payload?: unknown; signature?: unknown }
    } catch {
      emitAlert({ event: 'signature_invalid', detail: 'Malformed plugin archive JSON' })
      throw Error('Invalid plugin signature')
    }
    const { payload, signature } = parsed
    const keys = loadPublisherKeys()
    if (
      typeof payload !== 'string' ||
      typeof signature !== 'string' ||
      !verifyWithKeyring(payload, signature, keys)
    ) {
      emitAlert({ event: 'signature_invalid', detail: 'Ed25519 signature verification failed' })
      throw Error('Invalid plugin signature')
    }
    return PluginManifest.parse(JSON.parse(payload))
  }

  function loadRevocationEntries(): readonly RevocationEntry[] {
    const candidates = [
      join(config, 'revoked-versions.json'),
      join(config, 'revoked-versions')
    ]
    const filePath = candidates.find(candidate => {
      try {
        lstatSync(candidate)
        return true
      } catch {
        return false
      }
    })
    if (!filePath) return []
    try {
      assertSafeKeyFile(filePath)
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
        payload?: unknown
        signature?: unknown
      }
      const keys = loadPublisherKeys()
      if (
        typeof parsed.payload !== 'string' ||
        typeof parsed.signature !== 'string' ||
        !verifyWithKeyring(parsed.payload, parsed.signature, keys)
      ) {
        throw Error('Invalid revocation list signature')
      }
      const data = JSON.parse(parsed.payload) as Partial<RevocationListPayload>
      if (data.schemaVersion !== 1 || !Array.isArray(data.entries)) {
        throw Error('Invalid revocation list schema')
      }
      for (const entry of data.entries) {
        if (!entry || typeof entry.id !== 'string' || !pluginIds.includes(entry.id as PluginId)) {
          throw Error('Invalid revocation entry plugin ID')
        }
        if (entry.version !== undefined && typeof entry.version !== 'string') {
          throw Error('Invalid revocation entry version')
        }
        if (entry.digest !== undefined && !/^[0-9a-f]{64}$/.test(entry.digest)) {
          throw Error('Invalid revocation entry digest')
        }
        if (!entry.version && !entry.digest) {
          throw Error('Revocation entry must specify version or digest')
        }
      }
      return data.entries
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      emitAlert({ event: 'revocation_list_invalid', detail })
      throw Error(`Invalid revoked-versions list: ${detail}`)
    }
  }

  function assertNotRevoked(
    revocations: readonly RevocationEntry[],
    id: PluginId,
    version: string,
    digest: string,
    context: string
  ): void {
    const matched = revocations.find(
      entry =>
        entry.id === id &&
        ((entry.version !== undefined && entry.version === version) ||
          (entry.digest !== undefined && entry.digest === digest))
    )
    if (matched) {
      const reason = matched.reason ? ` (${matched.reason})` : ''
      const detail = `Plugin ${id} v${version} is revoked and blocked during ${context}${reason}`
      emitAlert({
        event: 'version_revoked',
        pluginId: id,
        version,
        digest,
        detail
      })
      throw Error(detail)
    }
  }

  function load(id: PluginId, digest: string, revocations: readonly RevocationEntry[], context: string) {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw Error('Invalid digest')
    const archive = readFileSync(join(root, digest + '.harbor'), 'utf8')
    const actualDigest = hash(archive)
    if (actualDigest !== digest) {
      emitAlert({
        event: 'hash_mismatch',
        pluginId: id,
        digest,
        detail: `Corrupt plugin archive hash mismatch: expected=${digest}, actual=${actualDigest}`
      })
      throw Error('Corrupt plugin archive')
    }
    const item = authenticate(archive)
    if (item.id !== id) throw Error('Plugin ID mismatch')
    assertNotRevoked(revocations, id, item.version, digest, context)
    return item
  }

  function save(id: PluginId, record: RecordOnDisk) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const temp = join(root, randomUUID() + '.tmp')
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
    renameSync(temp, join(root, id + '.json'))
  }

  async function switchTo(
    id: PluginId,
    record: RecordOnDisk,
    restart: false | 'frontend' | 'backend' | 'both',
    persist: boolean,
    context: string
  ) {
    const revocations = loadRevocationEntries()
    const { current } = record
    const old = active.get(id)
    const front = current.frontend ? load(id, current.frontend, revocations, context) : undefined
    const back = current.backend ? load(id, current.backend, revocations, context) : undefined
    if ((front && !front.frontend) || (back && !back.backend)) throw Error('Missing plugin entry')
    if (front?.frontend) new Script(front.frontend.js, { filename: id + '.js' })
    const status: PluginStatus = {
      id,
      revision: randomUUID(),
      rollback: !!record.previous,
      frontend: front && {
        generation:
          (!restart || restart === 'backend') && old?.status.frontend?.hash === current.frontend
            ? old!.status.frontend!.generation
            : randomUUID(),
        version: front.version,
        hash: current.frontend!,
        integrity: sha256Integrity(front.frontend!.js),
        cssIntegrity: sha256Integrity(front.frontend!.css)
      },
      backend: back && { version: back.version, hash: current.backend! }
    }
    const replace = current.backend !== old?.current.backend || (restart && restart !== 'frontend' && !!back)
    const staged = replace ? await prepare(id, back?.backend) : undefined
    try {
      if (closed) throw Error('Daemon is stopping')
      if (persist) save(id, record)
      try {
        staged?.activate()
      } catch (error) {
        if (persist) {
          save(id, {
            current: old?.current ?? {},
            previous: old?.previous,
            superseded: old?.superseded,
            highWaterVersion: old?.highWaterVersion
          })
        }
        throw error
      }
      active.set(id, { ...record, status, assets: front?.frontend })
    } catch (error) {
      staged?.discard?.()
      throw error
    }
  }

  async function restore() {
    for (const id of pluginIds) {
      const file = join(root, id + '.json')
      if (!existsSync(file)) continue
      try {
        const record: RecordOnDisk = JSON.parse(readFileSync(file, 'utf8'))
        try {
          await switchTo(id, record, false, false, 'restore')
        } catch (error) {
          if (!record.previous) throw error
          await switchTo(
            id,
            {
              current: record.previous,
              superseded: record.superseded,
              highWaterVersion: record.highWaterVersion
            },
            false,
            true,
            'restore-fallback'
          )
          console.warn('Restored previous plugin:', id)
        }
      } catch {
        console.warn('Using built-in plugin:', id)
      }
    }
  }

  const list = () =>
    pluginIds.map(id => active.get(id)?.status ?? { id, revision: 'builtin', rollback: false })

  async function request(params: Record<string, unknown>) {
    const { action, archive } = params
    if (action === 'status') return list()
    if (action === 'assets') {
      const entry = active.get(params.id as PluginId)
      if (!entry?.assets || entry.status.revision !== params.revision) throw Error('Stale release')
      return entry.assets
    }
    if (changing || closed) throw Error('Plugin change in progress')
    changing = true
    try {
      let id = params.id as PluginId
      let record: RecordOnDisk
      let restart: false | 'frontend' | 'backend' | 'both' = false
      let context = String(action)
      if (action === 'install' && typeof archive === 'string') {
        const revocations = loadRevocationEntries()
        const plugin = authenticate(archive)
        id = plugin.id
        const digest = hash(archive)
        assertNotRevoked(revocations, id, plugin.version, digest, 'install')

        const old = active.get(id)
        const previous = old?.current ?? {}
        const current = { ...previous }
        if (plugin.frontend) current.frontend = digest
        if (plugin.backend) current.backend = digest
        if (current.frontend === previous.frontend && current.backend === previous.backend) {
          return list()
        }

        const supersededFront = new Set(old?.superseded?.frontend ?? [])
        const supersededBack = new Set(old?.superseded?.backend ?? [])
        if (old?.previous?.frontend && old.previous.frontend !== previous.frontend) {
          supersededFront.add(old.previous.frontend)
        }
        if (old?.previous?.backend && old.previous.backend !== previous.backend) {
          supersededBack.add(old.previous.backend)
        }

        const nextHighWater = { ...(old?.highWaterVersion ?? {}) }
        const checkSideProgression = (side: 'frontend' | 'backend', superseded: Set<string>) => {
          const prevDigest = previous[side]
          if (prevDigest === digest) return
          if (superseded.has(digest)) {
            const detail = `Rejected replay of superseded ${side} archive for ${id} v${plugin.version}; use explicit rollback if allowed`
            emitAlert({ event: 'replay_rejected', pluginId: id, version: plugin.version, digest, detail })
            throw Error(detail)
          }
          const currentVer = old?.status[side]?.version
          if (currentVer && compareSemver(plugin.version, currentVer) < 0) {
            const detail = `Rejected downgrade of ${id} (${side}): ${plugin.version} < ${currentVer}; use explicit rollback`
            emitAlert({ event: 'downgrade_rejected', pluginId: id, version: plugin.version, digest, detail })
            throw Error(detail)
          }
          const hw = nextHighWater[side]
          if (hw && compareSemver(plugin.version, hw) < 0) {
            const detail = `Rejected downgrade of ${id} (${side}): ${plugin.version} < high-water ${hw}; use explicit rollback`
            emitAlert({ event: 'downgrade_rejected', pluginId: id, version: plugin.version, digest, detail })
            throw Error(detail)
          }
          if (prevDigest) superseded.add(prevDigest)
          if (!hw || compareSemver(plugin.version, hw) > 0) {
            nextHighWater[side] = plugin.version
          }
        }

        if (plugin.frontend) checkSideProgression('frontend', supersededFront)
        if (plugin.backend) checkSideProgression('backend', supersededBack)

        mkdirSync(root, { recursive: true, mode: 0o700 })
        const file = join(root, digest + '.harbor')
        if (!existsSync(file) || hash(readFileSync(file, 'utf8')) !== digest) {
          const temp = join(root, randomUUID() + '.tmp')
          writeFileSync(temp, archive, { mode: 0o600, flag: 'wx' })
          renameSync(temp, file)
        }
        record = {
          current,
          previous,
          superseded: {
            frontend: [...supersededFront],
            backend: [...supersededBack]
          },
          highWaterVersion: nextHighWater
        }
      } else {
        const old = active.get(id)
        if (!old || (params.revision && params.revision !== old.status.revision)) {
          throw Error('Unknown or stale plugin')
        }
        if (action === 'rollback' && old.previous) {
          context = 'rollback'
          record = {
            current: old.previous,
            previous: old.current,
            superseded: old.superseded,
            highWaterVersion: old.highWaterVersion
          }
        } else if (action === 'uninstall') {
          record = {
            current: {},
            previous: old.current,
            superseded: old.superseded,
            highWaterVersion: old.highWaterVersion
          }
        } else if (action === 'restart') {
          const side = params.side ?? 'both'
          if (side !== 'both' && side !== 'frontend' && side !== 'backend') {
            throw Error('Invalid side')
          }
          if (side !== 'both' && !old.current[side]) {
            throw Error('No installed release for ' + side)
          }
          restart = side
          record = {
            current: old.current,
            previous: old.previous,
            superseded: old.superseded,
            highWaterVersion: old.highWaterVersion
          }
        } else {
          throw Error('Unsupported action or no previous version')
        }
      }
      await switchTo(id, record, restart, !restart, context)
      if (action === 'rollback') {
        emitAlert(
          {
            event: 'rollback_applied',
            pluginId: id,
            version: active.get(id)?.status.backend?.version ?? active.get(id)?.status.frontend?.version,
            detail: `Plugin ${id} rolled back to previous verified non-revoked release`
          },
          'info'
        )
      }
      return list()
    } finally {
      changing = false
    }
  }
  return { restore, request, close() { closed = true } }
}
