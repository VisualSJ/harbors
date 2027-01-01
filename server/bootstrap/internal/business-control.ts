import { randomUUID } from 'node:crypto'
import { openSync, closeSync, fsyncSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pluginIds, type PluginStatus } from '@harbor/contracts'
import type { createBusinessPlugins } from './business-plugins.js'
import type { BusinessId } from './business-runtime.js'

const ids = ['task', 'bot'] as const
type State = { version: 1; generation: string; task: boolean; bot: boolean }
type Request = (params: Record<string, unknown>) => Promise<unknown>
function load(file: string, initial?: State): State {
  let text: string
  try { text = readFileSync(file, 'utf8') }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return initial ?? { version: 1, generation: randomUUID(), task: true, bot: true }
  }
  const state = JSON.parse(text)
  if (state?.version !== 1 || typeof state.generation !== 'string' || !state.generation ||
      typeof state.task !== 'boolean' || typeof state.bot !== 'boolean' || Object.keys(state).length !== 4)
    throw Error('Invalid or unsupported business selection')
  return state
}

export function validateBusinessSelection(config: string) {
  load(join(config, 'business-v1.json'))
}

export function createBusinessControl(config: string,
  boot: (enabled: BusinessId[]) => ReturnType<typeof createBusinessPlugins>,
  notify?: (id: BusinessId) => void) {
  const file = join(config, 'business-v1.json')
  const initial: State = { version: 1, generation: randomUUID(), task: true, bot: true }
  let state = load(file, initial)
  function verifySelection() {
    const current = load(file, initial)
    if (state.generation !== current.generation || current.bot !== state.bot || current.task !== state.task)
      throw Error('Stale selection')
  }
  const runtime = boot(ids.filter(id => state[id]))
  let changing = false
  // Rename commits the selection. After that point publish the matching owner even
  // if the directory flush fails, but never acknowledge uncertain durability.
  let uncertain = false
  function persist(next: State) {
    verifySelection()
    const tmp = file + '.' + randomUUID()
    const dir = openSync(config, 'r')
    try {
      const fd = openSync(tmp, 'wx', 0o600)
      try {
        try { writeFileSync(fd, JSON.stringify(next)); fsyncSync(fd) }
        finally { closeSync(fd) }
        renameSync(tmp, file)
      } catch (e) { unlinkSync(tmp); throw e }
      state = next
      uncertain = true
      try { fsyncSync(dir); uncertain = false } catch { /* report after owner publication */ }
    } finally {
      try { closeSync(dir) } catch { uncertain = true }
    }
  }
  function project(rows: PluginStatus[]) {
    return rows.map(row => {
      if (row.id !== 'bot' && row.id !== 'task') return row
      const enabled = runtime.available(row.id)
      return { ...row, business: {
        version: 1, generation: state.generation, enabled,
        execution: enabled && row.id === 'bot' ? 1 : null
      } }
    })
  }
  const request: Request = async params => {
    if (params.action !== 'setEnabled' && params.action !== 'status') {
      throw Error('Dynamic code patch plugins-v1 has been retired; only built-in task/bot status and setEnabled are supported')
    }
    // Preserve all V1 status rows for older clients. Only task and bot are switchable.
    const rows: PluginStatus[] = pluginIds.map(id => ({ id, revision: 'builtin', rollback: false }))
    if (params.action === 'status' && params.businessVersion === undefined) return rows
    if (changing) throw Error('Plugin change in progress')
    changing = true
    try {
      if (params.businessVersion !== 1) throw Error('Unsupported business version')
      if (params.action === 'status') return project(rows)
      const { id, enabled, generation, revision } = params
      if (Object.keys(params).length !== 6 || (id !== 'task' && id !== 'bot') || typeof enabled !== 'boolean')
        throw Error('Invalid business selection')
      if (revision !== 'builtin' || generation !== state.generation)
        throw Error('Stale selection')
      if (uncertain && state[id] === enabled) throw Error('Selection durability uncertain')
      const previous = state
      runtime.setEnabled(id, enabled, () => persist({ ...state, [id]: enabled, generation: randomUUID() }))
      if (state !== previous) notify?.(id)
      if (uncertain) throw Error('Selection changed but durability uncertain. Check status before proceeding')
      return project(rows)
    } finally { changing = false }
  }
  return { runtime, request, verifySelection }
}
