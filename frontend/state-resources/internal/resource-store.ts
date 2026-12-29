import type { ResourceMediaKind } from '@harbor/contracts'
import { ResourcePool } from '../../protocol-client/index.js'

export type ResourceFile = {
  blob: Blob
  name: string
  kind?: ResourceMediaKind
  revision: string
}

const MAX_BYTES = 32 * 1024 * 1024
const MAX_FILES = 128

class ResourceStore {
  readonly requests = new ResourcePool<ResourceFile>()
  private readonly files = new Map<string, ResourceFile>()
  private bytes = 0

  constructor(lifetime: AbortSignal) {
    lifetime.addEventListener('abort', () => {
      this.requests.clear()
      this.files.clear()
      this.bytes = 0
    }, { once: true })
  }

  peek(key: string) { return this.files.get(key) }

  private remove(key: string) {
    const old = this.files.get(key)
    if (old) {
      this.bytes -= old.blob.size
      this.files.delete(key)
    }
  }

  remember(key: string, file: ResourceFile) {
    this.remove(key)
    if (!file.revision || file.blob.size > MAX_BYTES) return
    this.files.set(key, file)
    this.bytes += file.blob.size
    while (this.bytes > MAX_BYTES || this.files.size > MAX_FILES) {
      this.remove(this.files.keys().next().value!)
    }
  }
}

const stores = new WeakMap<AbortSignal, ResourceStore>()
export function resourcesFor(lifetime: AbortSignal) {
  lifetime.throwIfAborted()
  let store = stores.get(lifetime)
  if (!store) {
    store = new ResourceStore(lifetime)
    stores.set(lifetime, store)
  }
  return store
}
