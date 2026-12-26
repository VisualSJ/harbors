import { constants } from 'node:fs'
import { lstat, open, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { parseMemoryEntries, type RequestParams, type RequestResults, type WorkspaceInfo } from '@harbor/contracts'
import { sha256 } from './memory-store.js'

type Note = RequestResults['memory.manage']
type Fix = NonNullable<Note['suggestions']>[number]
type Projects = readonly Pick<WorkspaceInfo, 'path'>[]

async function readRegular(path: string) {
  if (!(await lstat(path)).isFile()) throw Error('Expected a regular file')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > 524288) throw Error('File too large for review')
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

// Never open a path supplied by a memory entry. Only read the fixed policy file of a registered project.
export async function reviewMemory(text: string, projects: Projects): Promise<Fix[]> {
  const fixes: Fix[] = []
  const seen = new Map<string, number>()
  const policies = new Map<string, string>()
  for (const entry of parseMemoryEntries(text)) {
    if (fixes.length >= 200) break
    if (entry.inCodeBlock || entry.pending || entry.isReplacement) continue
    if (entry.kind === 'heading') seen.clear()
    const before = entry.rawLine
    if (!/^[-*+]\s+/.test(before)) continue
    const line = entry.lineNumber
    const add = (kind: Fix['kind'], after?: string, evidence?: string) => {
      const data = { kind, line, before, after, evidence }
      fixes.push({ ...data, id: sha256(JSON.stringify(data)) })
    }
    const previous = seen.get(before)
    if (previous) {
      add('duplicate', '', 'L' + previous)
      continue
    }
    seen.set(before, line)
    const link = /file:\/\/(\/[^)\s]+)\/AGENTS\.md/.exec(before)?.[1]
    if (link) {
      const direct = projects.find(p => p.path === link)
      const candidates = projects.filter(p => basename(p.path) === basename(link))
      const project = direct ?? (candidates.length === 1 ? candidates[0] : undefined)
      if (!project) { add('path', undefined, link); continue }
      const file = join(project.path, 'AGENTS.md')
      if (!policies.has(file)) policies.set(file, await readRegular(file).catch(() => ''))
      const policy = policies.get(file)!
      if (!policy) { add('path', undefined, file); continue }
      const next = before.replace('file://' + link + '/AGENTS.md', 'file://' + project.path + '/AGENTS.md')
      const rule = policy.split('\n').find(s => /origin/.test(s) && /upstream\/main/.test(s) && /PR/.test(s))
      if (rule && /快进合入\s*`?main`?/.test(before)) {
        add('policy', next.replace(/快进合入\s*`?main`?/, '推送个人 fork 并向 upstream/main 提 PR'), file + ' · ' + rule)
      } else if (!direct) add('path', next, file)
      else if (/直接推送|直接提交|直接合入|快进合入|direct push/i.test(before)) add('policy', undefined, file)
      continue
    }
    if (/^[-*+] +\[[Xx ]\][^\s]/.test(before)) {
      add('format', before.replace(/^[-*+] +(\[[Xx ]\])/, '- $1 '))
    } else if (/^(?:\*|\+) +\[[Xx ]\] /.test(before)) {
      add('format', '- ' + before.slice(2).trimStart())
    } else if (/已于 .*commit|已完成.*(?:测试|提交)|\bcommit [a-f0-9]{7,40}\b/i.test(before)) {
      add('history')
    } else if (/file:\/\/|\]\((?:\.\.?\/)?[^)]+\.md\)/.test(before)) {
      add('path')
    } else if (/快进合入|直接推送.*main|direct push.*main/i.test(before)) {
      add('policy')
    }
  }
  return fixes
}

function backupPath(home: string, name: string, version: string) {
  return join(home, '.repair-' + sha256(name + ':' + version) + '.json')
}

export async function hasRepairBackup(home: string, note: Note) {
  return lstat(backupPath(home, note.name, note.version)).then(s => s.isFile(), () => false)
}

export async function prepareRepair(home: string, note: Note, input: RequestParams<'memory.manage'>, projects: Projects) {
  if (note.version !== input.version || note.name !== (input.name ?? 'MEMORY.md')) {
    throw Error('Memory changed. Reload before applying repairs.')
  }
  let next: string
  if (input.action === 'restore') {
    const backup = JSON.parse(await readRegular(backupPath(home, note.name, note.version)))
    if (typeof backup.text !== 'string' || backup.name !== note.name || backup.version !== note.version ||
        sha256(backup.text) !== backup.hash) throw Error('Invalid memory backup')
    next = backup.text
  } else {
    const selected = new Set(input.fixes)
    const lines = note.text.split(/\r?\n/)
    const edits = (await reviewMemory(note.text, projects)).filter(f => selected.has(f.id) && f.after !== undefined)
    if (!edits.length || edits.length !== selected.size) throw Error('Review changed or invalid. Review again.')
    for (const edit of edits.reverse()) {
      if (lines[edit.line - 1] !== edit.before) throw Error('Memory line changed')
      if (edit.after === '') lines.splice(edit.line - 1, 1)
      else lines[edit.line - 1] = edit.after!
    }
    next = lines.join(note.text.includes('\r\n') ? '\r\n' : '\n')
  }
  const version = sha256(next)
  const file = backupPath(home, note.name, version)
  const data = JSON.stringify({ name: note.name, version, text: note.text, hash: note.version })
  if (Buffer.byteLength(data) > 524288 || next.length > 131072) throw Error('Memory too large for repair')
  try {
    await writeFile(file, data, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || await readRegular(file) !== data) throw error
  }
  return next
}
