import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { join } from 'node:path'
import { PluginManifest, pluginIds, type PluginBundle, type PluginId, type PluginStatus } from '@harbor/contracts'

type Pair = { frontend?: string; backend?: string }
interface RecordOnDisk { current: Pair; previous?: Pair }
interface Active extends RecordOnDisk { status: PluginStatus; assets?: PluginBundle['frontend'] }
export interface Prepared {
  activate(): void
  discard?(): void
}
export type Prepare = (id: PluginId, code?: string) => Promise<Prepared>
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

export function createReleaseManager(config: string, prepare: Prepare) {
  const root = join(config, 'plugins-v1')
  const active = new Map<PluginId, Active>()
  let changing = false
  let closed = false

  function authenticate(archive: string) {
    const { payload, signature } = JSON.parse(archive)
    const key = createPublicKey(readFileSync(join(config, 'publisher.pem')))
    if (key.asymmetricKeyType !== 'ed25519' || typeof payload !== 'string' || typeof signature !== 'string' ||
      !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) throw Error('Invalid plugin signature')
    return PluginManifest.parse(JSON.parse(payload))
  }

  function load(id: PluginId, digest: string) {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw Error('Invalid digest')
    const archive = readFileSync(join(root, digest + '.harbor'), 'utf8')
    if (hash(archive) !== digest) throw Error('Corrupt plugin archive')
    const item = authenticate(archive)
    if (item.id !== id) throw Error('Plugin ID mismatch')
    return item
  }

  function save(id: PluginId, record: RecordOnDisk) {
    const temp = join(root, randomUUID() + '.tmp')
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
    renameSync(temp, join(root, id + '.json'))
  }

  async function switchTo(id: PluginId, record: RecordOnDisk, restart: false | 'frontend' | 'backend' | 'both', persist: boolean) {
    const { current } = record
    const old = active.get(id)
    const front = current.frontend ? load(id, current.frontend) : undefined
    const back = current.backend ? load(id, current.backend) : undefined
    if ((front && !front.frontend) || (back && !back.backend)) throw Error('Missing plugin entry')
    if (front?.frontend) new Script(front.frontend.js, { filename: id + '.js' })
    const status: PluginStatus = {
      id, revision: randomUUID(), rollback: !!record.previous,
      frontend: front && {
        generation: (!restart || restart === 'backend') && old?.status.frontend?.hash === current.frontend
          ? old!.status.frontend!.generation : randomUUID(),
        version: front.version, hash: current.frontend!,
        integrity: 'sha256-' + createHash('sha256').update(front.frontend!.js).digest('base64') },
      backend: back && { version: back.version, hash: current.backend! }
    }
    const replace = current.backend !== old?.current.backend || (restart && restart !== 'frontend' && !!back)
    const staged = replace ? await prepare(id, back?.backend) : undefined
    try {
      if (closed) throw Error('Daemon is stopping')
      if (persist) save(id, record)
      try { staged?.activate() }
      catch (error) {
        if (persist) save(id, { current: old?.current ?? {}, previous: old?.previous })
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
        try { await switchTo(id, record, false, false) }
        catch (error) {
          if (!record.previous) throw error
          await switchTo(id, { current: record.previous }, false, true)
          console.warn('Restored previous plugin:', id)
        }
      } catch { console.warn('Using built-in plugin:', id) }
    }
  }

  const list = () => pluginIds.map(id => active.get(id)?.status ??
    { id, revision: 'builtin', rollback: false })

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
      if (action === 'install' && typeof archive === 'string') {
        const plugin = authenticate(archive)
        id = plugin.id
        const previous = active.get(id)?.current ?? {}
        const current = { ...previous }
        const digest = hash(archive)
        if (plugin.frontend) current.frontend = digest
        if (plugin.backend) current.backend = digest
        if (current.frontend === previous.frontend && current.backend === previous.backend) return list()
        mkdirSync(root, { recursive: true, mode: 0o700 })
        const file = join(root, digest + '.harbor')
        if (!existsSync(file) || hash(readFileSync(file, 'utf8')) !== digest) {
          const temp = join(root, randomUUID() + '.tmp')
          writeFileSync(temp, archive, { mode: 0o600, flag: 'wx' })
          renameSync(temp, file)
        }
        record = { current, previous }
      } else {
        const old = active.get(id)
        if (!old || (params.revision && params.revision !== old.status.revision)) throw Error('Unknown or stale plugin')
        if (action === 'rollback' && old.previous) record = { current: old.previous, previous: old.current }
        else if (action === 'uninstall') record = { current: {}, previous: old.current }
        else if (action === 'restart') {
          const side = params.side ?? 'both'
          if (side !== 'both' && side !== 'frontend' && side !== 'backend') throw Error('Invalid side')
          if (side !== 'both' && !old.current[side]) throw Error('No installed release for ' + side)
          restart = side
          record = { current: old.current, previous: old.previous }
        }
        else throw Error('Unsupported action or no previous version')
      }
      await switchTo(id, record, restart, !restart)
      return list()
    } finally { changing = false }
  }
  return { restore, request, close() { closed = true } }
}
