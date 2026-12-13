import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { TaskArtifact } from '@harbor/contracts'

function references(items: TaskArtifact[]) {
  return items.flatMap((item) =>
    item.type === 'comparison' ? [item.before, item.after] : 'ref' in item ? [item.ref] : []
  )
}
function hash(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}
export function storeAssets(
  path: string,
  id: number,
  items: TaskArtifact[],
  uploads: Record<string, string> = {}
) {
  const dir = join(dirname(path), 'task-artifacts', String(id))
  const files = new Map<string, Buffer>()
  let total = 0
  for (const ref of new Set(references(items))) {
    const key = /^artifact:\/\/([a-f0-9]{64})$/.exec(ref)?.[1]
    if (!key || !uploads[key]) throw Error('请使用 --delivery 上传本地文件')
    const bytes = Buffer.from(uploads[key], 'base64')
    total += bytes.length
    if (
      !bytes.length ||
      bytes.length > 4 * 1024 * 1024 ||
      total > 8 * 1024 * 1024 ||
      hash(bytes) !== key
    )
      throw Error('附件无效或超出大小限制')
    files.set(key, bytes)
  }
  for (const item of items) {
    if (item.type !== 'image' && item.type !== 'comparison') continue
    for (const ref of references([item])) {
      const bytes = files.get(ref.slice(11))!
      if (!imageType(bytes)) throw Error('图片仅支持 PNG、JPEG、GIF、WebP')
    }
  }
  if (!files.size) return
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const [key, bytes] of files) {
    try {
      writeFileSync(join(dir, key), bytes, { flag: 'wx', mode: 0o600 })
    } catch (e) {
      if (
        (e as NodeJS.ErrnoException).code !== 'EEXIST' ||
        hash(readFileSync(join(dir, key))) !== key
      )
        throw e
    }
  }
}
function imageType(bytes: Buffer) {
  const magic = bytes.subarray(0, 12).toString('hex')
  if (magic.startsWith('89504e470d0a1a0a')) return 'image/png'
  if (magic.startsWith('ffd8ff')) return 'image/jpeg'
  if (magic.startsWith('47494638')) return 'image/gif'
  if (/^52494646.{8}57454250/.test(magic)) return 'image/webp'
}
export function readAsset(path: string, id: number, items: TaskArtifact[], ref: string) {
  const key = /^artifact:\/\/([a-f0-9]{64})$/.exec(ref)?.[1]
  if (!key || !references(items).includes(ref)) throw Error('附件不属于本次交付')
  const data = readFileSync(join(dirname(path), 'task-artifacts', String(id), key))
  if (hash(data) !== key) throw Error('文件已改变')
  return { data: data.toString('base64'), mime: imageType(data) ?? 'application/octet-stream' }
}

export function removeAssets(path: string, id: number) {
  if (path === ':memory:') return
  try {
    rmSync(join(dirname(path), 'task-artifacts', String(id)), { recursive: true, force: true })
  } catch {
    console.warn('Unable to remove attachments for deleted task', id)
  }
}
