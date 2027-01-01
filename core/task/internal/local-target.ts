import { resourceHost, type TaskRecord } from '@harbor/contracts'

// A change can release another task through an explicit dependency or by
// detaching/completing a child. Check both sides of edits and whole subtrees.
export function assertLocalTargets(
  node: string, rows: readonly TaskRecord[], changed: readonly TaskRecord[],
  canDispatch?: (host: string) => boolean
) {
  const affected = new Set<string>()
  for (const row of changed) {
    affected.add(row.id)
    if (row.parent) affected.add(row.parent)
  }
  for (const row of [...rows, ...changed]) {
    const host = resourceHost(row.assigneeBotId)
    if (host && host !== node && (affected.has(row.id) || row.depends.some(id => affected.has(id))) &&
        !canDispatch?.(host)) {
      throw Error('工作台不能修改跨主机派发任务 / Remote task dispatch unavailable')
    }
  }
}
