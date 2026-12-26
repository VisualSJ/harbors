import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AgentsIndexV1Schema, compareSemver, parseSemverTriplet } from '../contracts/dist/index.js'
import { BUILTIN_ADAPTER_DIRS } from './pack-online-agents.mjs'

const ids = Object.keys(BUILTIN_ADAPTER_DIRS)
const ref = 'refs/heads/plugin-registry'
const filename = 'agents-index.json'
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function validate(index) {
  const parsed = AgentsIndexV1Schema.parse(index)
  const keys = parsed.plugins.map(p => p.id)
  if (keys.length !== ids.length || !ids.every(id => keys.includes(id))) throw new Error('Incomplete or duplicate registry')
  return parsed
}

// A single-plugin release also contains a snapshot of other plugins. Never replay those entries.
export function selectPublished(index, tag, repo) {
  const match = /^plugin-(?:([a-z]+)-)?v(\d+\.\d+\.\d+(?:\+[\w.-]+)?)$/.exec(tag)
  if (!match || !parseSemverTriplet(match[2])) throw new Error('Expected stable plugin tag')
  const [, id = 'all', version] = match
  const selected = validate(index).plugins.filter(p => id === 'all' || p.id === id)
  if (!selected.length || (id !== 'all' && selected[0].version !== version)) throw new Error('Tag mismatch')
  for (const p of selected) {
    const url = `https://github.com/${repo}/releases/download/${tag}/${p.id}-${p.version}.harbor-agent`
    if (p.downloadUrl !== url || p.version.split('+')[0].includes('-')) throw new Error('Unexpected release URL or version')
  }
  return selected
}

export function mergePublished(current, updates) {
  const index = validate(current)
  let changed = false
  const plugins = index.plugins.map(old => {
    const next = updates.find(p => p.id === old.id)
    if (!next) return old
    const cmp = compareSemver(next.version, old.version)
    if (cmp === null || cmp < 0) throw new Error(`Refusing to downgrade ${old.id}`)
    if (cmp === 0) {
      if (old.sha256 !== next.sha256) throw new Error(`Different content for ${old.id}`)
      return old
    }
    changed = true
    return next
  })
  return changed ? { format: index.format, generatedAt: new Date().toISOString(), plugins } : null
}

function download(tag, name) {
  const dir = mkdtempSync(join(tmpdir(), 'registry-'))
  try {
    execFileSync('gh', ['release', 'download', tag, '--pattern', name, '--dir', dir])
    return readFileSync(join(dir, name))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function publish(tag) {
  const seed = tag === 'bootstrap'
  let updates
  if (seed) {
    if (git('ls-remote', '--heads', 'origin', ref)) return
    const bytes = readFileSync(new URL('./plugin-registry-seed.json', import.meta.url))
    if (sha256(bytes) !== 'b0c9989f4e810e6483c3613386d9f7c1bd92b8900b327895d5bcc696b6b70df9') throw new Error('Seed mismatch')
    updates = validate(JSON.parse(bytes)).plugins
  } else {
    if (!/^plugin-[a-zA-Z0-9.+-]+$/.test(tag)) throw new Error('Invalid release tag')
    const release = JSON.parse(execFileSync('gh', ['release', 'view', tag, '--json', 'isDraft,isPrerelease,tagName']))
    if (release.isDraft || release.isPrerelease || tag !== release.tagName) throw new Error('Expected published stable release')
    updates = selectPublished(JSON.parse(download(tag, filename)), tag, process.env.GITHUB_REPOSITORY)
  }
  for (const p of updates) {
    const bytes = download(p.downloadUrl.split('/').at(-2), `${p.id}-${p.version}.harbor-agent`)
    if (bytes.length !== p.size || sha256(bytes) !== p.sha256) throw new Error(`Invalid asset for ${p.id}`)
  }

  // A normal fast-forward push rejects competing writes. Re-read and merge only our entries.
  for (let attempt = 0; attempt < 4; attempt++) {
    let parent
    let next
    if (seed) {
      next = JSON.parse(readFileSync(new URL('./plugin-registry-seed.json', import.meta.url)))
    } else {
      git('fetch', '--no-tags', 'origin', ref)
      parent = git('rev-parse', 'FETCH_HEAD')
      next = mergePublished(JSON.parse(git('show', `${parent}:${filename}`)), updates)
      if (!next) return
    }
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { input: JSON.stringify(next, null, 2) }).toString().trim()
    const tree = execFileSync('git', ['mktree'], { input: `100644 blob ${blob}\t${filename}\n` }).toString().trim()
    const commit = git('commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `chore(plugins): sync ${tag}`)
    try {
      git('push', 'origin', `${commit}:${ref}`)
      return
    } catch (error) {
      if (seed || attempt === 3 || git('ls-remote', 'origin', ref).startsWith(parent)) throw error
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) publish(process.argv[2])
