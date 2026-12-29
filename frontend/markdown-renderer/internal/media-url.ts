// Keep a URL alive while any thumbnail, player or preview still owns it.
const urls = new WeakMap<Blob, string>()
const owners = new Map<string, { blob: Blob; count: number }>()

export function acquireMediaUrl(blob: Blob): string {
  const existing = urls.get(blob)
  if (existing) {
    owners.get(existing)!.count++
    return existing
  }
  const url = URL.createObjectURL(blob)
  urls.set(blob, url)
  owners.set(url, { blob, count: 1 })
  return url
}

export function releaseMediaUrl(url: string) {
  if (!url.startsWith('blob:')) return
  const entry = owners.get(url)
  if (entry) {
    if (--entry.count > 0) return
    urls.delete(entry.blob)
    owners.delete(url)
  }
  // Legacy loaders transfer ownership of a standalone Blob URL.
  URL.revokeObjectURL(url)
}
