import { WORKBENCH_CHUNK, WorkbenchManifest } from '@harbor/contracts'

async function digest(bytes: Uint8Array) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice())), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('')
}

function cache(key: string, files?: Uint8Array[]) {
  return new Promise<unknown>((resolve, reject) => {
    const open = indexedDB.open('harbor-workbench-v1', 2)
    open.onupgradeneeded = (event) => {
      if (!event.oldVersion) open.result.createObjectStore('versions')
      open.result.createObjectStore('recent')
    }
    open.onerror = open.onblocked = () => reject(Error('storage'))
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction(['versions', 'recent'], files ? 'readwrite' : 'readonly')
      const store = tx.objectStore('versions')
      const req = files ? store.put(files, key) : store.get(key)
      if (files) {
        // Two validated pairs of <= 8 MiB files. Eviction rolls back with the write.
        const recent = tx.objectStore('recent')
        const prior = recent.get('keys')
        prior.onsuccess = () => {
          const keep = [key, ...((prior.result ?? []) as string[]).filter((k) => k !== key)].slice(0, 2)
          recent.put(keep, 'keys')
          const keys = store.getAllKeys()
          keys.onsuccess = () => {
            for (const old of keys.result) if (!keep.includes(String(old))) store.delete(old)
          }
        }
      }
      tx.oncomplete = () => resolve(req.result)
      tx.onabort = () => reject(Error('storage'))
      db.close()
    }
  })
}

export async function download(id: string, request: (params: unknown) => Promise<unknown>, mountedKey?: string) {
  const parsed = WorkbenchManifest.safeParse(await request({ manifest: true }))
  if (!parsed.success || parsed.data.nodeId !== id) throw Error('integrity')
  const manifest = parsed.data
  const key = JSON.stringify(manifest)
  // A live sandbox already runs the verified bytes for this exact manifest.
  if (key === mountedKey) return { key, files: [], transferred: 0, saved: true, version: manifest.version }
  const cached = await cache(key).catch(() => undefined)
  const files: Uint8Array[] = []
  let transferred = 0
  for (const [index, file] of manifest.files.entries()) {
    const hit = Array.isArray(cached) && cached[index]
    if (hit instanceof Uint8Array && hit.length === file.size && (await digest(hit)) === file.digest) {
      files.push(hit)
      continue
    }
    const bytes = new Uint8Array(file.size)
    for (let offset = 0; offset < bytes.length; offset += WORKBENCH_CHUNK) {
      const result = (await request({ index, offset, digest: file.digest })) as Record<string, unknown>
      const expected = Math.min(WORKBENCH_CHUNK, bytes.length - offset)
      if (
        result.index !== index ||
        result.offset !== offset ||
        typeof result.data !== 'string' ||
        result.data.length !== 4 * Math.ceil(expected / 3)
      )
        throw Error('integrity')
      const raw = atob(result.data)
      if (raw.length !== expected) throw Error('integrity')
      for (let i = 0; i < expected; i++) bytes[offset + i] = raw.charCodeAt(i)
      transferred += expected
    }
    if ((await digest(bytes)) !== file.digest) throw Error('integrity')
    files.push(bytes)
  }
  const saved = await cache(key, files).then(
    () => true,
    () => false
  )
  return { key, files, transferred, saved, version: manifest.version }
}
