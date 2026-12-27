import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workbenchBuilds, WorkbenchManifest, WORKBENCH_CHUNK } from '@harbor/contracts'

function read(root: string, name: string, limit: number) {
  const path = join(root, name)
  if (realpathSync(path) !== resolve(path)) throw Error('Unexpected link')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > limit || stat.size === 0) throw Error('Invalid asset')
    const bytes = Buffer.alloc(stat.size)
    if (readSync(fd, bytes) !== stat.size) throw Error('Incomplete asset')
    return bytes
  } finally {
    closeSync(fd)
  }
}

// Only the installed build is eligible. No cwd, environment or client paths.
export function loadWorkbench(nodeId: string, root = fileURLToPath(workbenchBuilds(import.meta.url)[0]!)) {
  const dir = join(root, 'workbench')
  const manifest = WorkbenchManifest.parse({
    ...JSON.parse(read(dir, 'manifest.json', 2048).toString()),
    nodeId
  })
  const files = manifest.files.map((file) => {
    const bytes = read(dir, file.name, file.size)
    if (bytes.length !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.digest)
      throw Error('Invalid digest')
    return bytes
  })
  return (input: unknown) => {
    const query = input as Record<string, unknown>
    if (query?.manifest === true && Object.keys(query).length === 1) return manifest
    const { index, offset, digest } = query
    if (
      Object.keys(query).length !== 3 ||
      (index !== 0 && index !== 1) ||
      digest !== manifest.files[index].digest ||
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % WORKBENCH_CHUNK ||
      offset >= files[index]!.length
    )
      throw Error('Invalid chunk')
    return { index, offset, data: files[index]!.subarray(offset, offset + WORKBENCH_CHUNK).toString('base64') }
  }
}
