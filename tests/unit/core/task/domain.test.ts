import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import {
  add,
  blockers,
  buildTaskPromptContext,
  findAndBreakCycles,
  formatTaskPrompt,
  log,
  requireTask,
  resolveTaskRef,
  taskHasSession,
  managedTaskScope,
  validateGraph
} from '../../../../core/task/internal/domain.js'
import { createTaskRepository, taskDocument } from '../../../../core/task/internal/record.js'
import { taskExecutionSessionId, type TaskRecord } from '@harbor/contracts'

it('matches launch, current and legacy bindings without accepting a foreign host or stale alias', () => {
  const task = add([], '1', { title: 'bound' }, 'user')
  const node = 'a'.repeat(64)
  const local = '@' + node + '/s'
  const foreign = '@' + 'b'.repeat(64) + '/s'
  expect(taskHasSession(task, 's', '')).toBe(false)
  expect(taskHasSession({ ...task, sessionId: 's' }, 's', '')).toBe(true)
  expect(taskHasSession({ ...task, sessionId: local }, 's', '')).toBe(false)
  expect(taskHasSession({ ...task, sessionIds: [], sessionId: local }, 's', node)).toBe(true)
  expect(taskHasSession({ ...task, sessionIds: [foreign], sessionId: 's' }, 's', node)).toBe(false)
  expect(taskHasSession({ ...task, launchSessionId: local, sessionIds: [foreign] }, 's', node)).toBe(true)
  expect(taskHasSession({ ...task, launchSessionId: foreign, sessionIds: [local] }, 's', node)).toBe(true)
  expect(taskHasSession({ ...task, launchSessionId: foreign }, 's', node)).toBe(false)
})

it('derives a unique current execution subtree and fails closed on conflicts or cycles', () => {
  const rows: TaskRecord[] = []
  const node = 'a'.repeat(64)
  const root = add(rows, '1', { title: 'root' }, 'user')
  const child = add(rows, '2', { title: 'child', parent: '1' }, 'user')
  const sibling = add(rows, '3', { title: 'sibling', parent: '1' }, 'user')
  const leaf = add(rows, '4', { title: 'leaf', parent: '2' }, 'user')
  const other = add(rows, '5', { title: 'other', sessionIds: ['s'] }, 'session:s')
  root.launchSessionId = '@' + node + '/s'
  const scope = () => managedTaskScope(rows, 's', node)
  expect(scope()).toEqual([])
  root.status = 'paused'
  expect(managedTaskScope(rows, '', node)).toEqual([])
  expect(managedTaskScope(rows, 's', '')).toEqual([])
  expect(managedTaskScope(rows, 's', 'b'.repeat(64))).toEqual([])
  expect(scope()).toEqual([root, child, sibling, leaf])
  root.status = 'pending_review'
  root.pendingDelivery = { id: 'handoff', sessionId: 'next' }
  expect(scope()).toEqual([])
  delete root.pendingDelivery
  other.status = 'in_progress'
  other.launchSessionId = 's'
  expect(scope()).toEqual([])
  other.archived = true
  expect(scope()).toEqual([root, child, sibling, leaf])
  root.parent = leaf.id
  expect(scope()).toEqual([])
})

it('validates task lookup, DAG dependencies, hierarchy cycles and blockers', () => {
  const rows: TaskRecord[] = []
  const first = add(rows, '1', { title: 'Design' }, 'user')
  const second = add(rows, '2', { title: 'Build', depends: ['1'] }, 'user')
  const parent = add(rows, '3', { title: 'Release', depends: ['1', '2'] }, 'user')
  const childTodo = add(rows, '4', { title: 'Checklist', parent: '3' }, 'user')
  const childCancelled = add(rows, '5', { title: 'Optional', parent: '3' }, 'user')
  childCancelled.status = 'cancelled'
  log(first, 'note')

  expect(requireTask(rows, '1').id).toBe('1')
  expect(() => requireTask(rows, '99')).toThrow('任务不存在')
  expect(() => validateGraph(rows)).not.toThrow()
  expect(blockers(rows, parent).map((t) => t.id)).toEqual(['1', '2', '4'])

  first.status = 'done'
  second.status = 'done'
  childTodo.status = 'done'
  expect(blockers(rows, parent)).toEqual([])

  expect(() => validateGraph([{ ...first, parent: '99' }])).toThrow('父任务不存在')
  expect(() => validateGraph([{ ...first, depends: ['99'] }])).toThrow('依赖任务不存在')
  expect(() =>
    validateGraph([
      { ...first, depends: ['2'] },
      { ...second, depends: ['1'] }
    ])
  ).toThrow('任务层级或依赖存在循环')
})

it('normalizes legacy records and persists task documents in SQLite', () => {
  const base = add([], 1, { title: 'Review' }, 'user')
  expect(() => taskDocument({ ...base, status: 'broken' as TaskRecord['status'] })).toThrow(
    'Unknown task status'
  )

  for (const legacy of [
    'in_progress',
    'needs_me',
    'queued',
    'running',
    'tracking',
    'waiting',
    'review',
    'failed'
  ]) {
    expect(taskDocument({ ...base, status: legacy as TaskRecord['status'] }).status).toBe(
      'in_progress'
    )
  }
  expect(taskDocument({ ...base, status: 'done' }).status).toBe('done')
  expect(taskDocument({ ...base, status: 'cancelled' }).status).toBe('cancelled')

  expect(taskDocument({ ...base, status: 'paused', pausedDispatchAtMs: 100, pausedLaunchId: 'intent' }))
    .toMatchObject({ status: 'paused', pausedDispatchAtMs: 100, pausedLaunchId: 'intent' })
  expect(taskDocument({ ...base, status: 'pending_review', pausedDispatchAtMs: NaN }))
    .not.toHaveProperty('pausedDispatchAtMs')

  const sparse = taskDocument({
    id: 7,
    title: 'Sparse',
    version: 3,
    created: 100,
    author: 'bot:helper',
    status: 'todo',
    schedule: { at: 500, minutes: 60 },
    history: [
      { time: 1, action: 'create', note: '', author: 'user' },
      { time: 2, action: 'session', note: 'legacy', author: 'bot:helper' }
    ]
  } as unknown as TaskRecord)
  expect(sparse).toMatchObject({
    id: '7',
    description: '',
    acceptance: '',
    priority: 2,
    tags: [],
    parent: null,
    depends: [],
    planned: null,
    due: null,
    source: '',
    archived: false,
    author: 'user',
    schedule: { at: 500, minutes: 60 },
    history: [{ time: 1, action: 'create', note: '', author: 'user' }]
  })
  expect(taskDocument({ ...base, author: 'system' }).author).toBe('system')
  expect(taskDocument({ ...base, author: 'schedule #2' }).author).toBe('schedule #2')
  // Legacy executionGrant fields in old SQLite rows are silently dropped without crashing
  expect(
    taskDocument({
      ...base,
      executionGrant: {
        grantId: 'grant_1',
        grantedBy: { kind: 'local_admin' },
        grantScope: 'single_run',
        taskContentHash: 'a'.repeat(64),
        targetHost: 'self',
        assigneeBotId: 'bot_1',
        maxSafetyMode: 'default',
        allowSchedule: false,
        allowMissedCatchUp: false,
        grantedAtMs: 1000,
        authorizationStatus: 'active'
      }
    }).executionGrant
  ).toBeUndefined()
  expect(
    taskDocument({
      ...base,
      executionGrant: { invalid: true } as unknown as TaskRecord['executionGrant']
    }).executionGrant
  ).toBeUndefined()
  expect(
    taskDocument({ ...base, assigneeBotId: 'bot_1', sessionId: 'sess_1' })
  ).toMatchObject({ assigneeBotId: 'bot_1', sessionId: 'sess_1', sessionIds: ['sess_1'] })
  expect(
    taskDocument({
      ...base,
      sessionIds: [' sess_a ', '', 'sess_b', 'sess_a'],
      sessionId: 'sess_b'
    })
  ).toMatchObject({ sessionId: 'sess_a', sessionIds: ['sess_a', 'sess_b'] })
  expect(add([], 10, { title: 'Prelinked', sessionIds: ['s1', 's1', 's2'] }, 'user')).toMatchObject({
    sessionId: 's1',
    sessionIds: ['s1', 's2']
  })
  expect(formatTaskPrompt({ title: 'Title only', description: '  ', acceptance: '' })).toBe('Title only')
  expect(formatTaskPrompt({ title: 'Full', description: 'Desc', acceptance: 'Check' })).toBe(
    '# Full\n\n## 任务描述\n\nDesc\n\n## 验收标准\n\nCheck'
  )

  const db = new DatabaseSync(':memory:')
  try {
    const emptyRepo = createTaskRepository(db)
    expect(emptyRepo.sequence).toBe(0)
    emptyRepo.save(base)
    const repo = createTaskRepository(db)
    expect(repo.list().map((t) => t.title)).toEqual(['Review'])
    repo.save({ ...base, id: '2', title: 'Saved' })
    expect(repo.list().map((t) => t.title)).toEqual(['Review', 'Saved'])
    repo.remove('1')
    expect(repo.list().map((t) => t.id)).toEqual(['2'])
  } finally {
    db.close()
  }
})

it('covers resolveTaskRef edge cases, deterministic cycle breaker branches, and repository helpers', () => {
  const rows: TaskRecord[] = []
  const a = add(rows, 'alpha-1', { title: 'A', sessionRefs: { s1: { hostId: 'h', hostName: 'Mac', title: 'Chat', kind: 'project' } } }, 'user', { legacyLocalId: 11 })
  const b = add(rows, 'alpha-2', { title: 'B', parent: 'alpha-1', depends: ['missing-id', 'alpha-1'] }, 'user', { legacyLocalId: 12 })
  const c = add(rows, 'beta-1', { title: 'C', depends: ['alpha-2', 'alpha-1'] }, 'user')
  // Distinct non-cycling nodes so DFS visits color === 2 and backtracks cleanly
  add(rows, 'gamma-1', { title: 'G', depends: ['beta-1'] }, 'user')
  add(rows, 'delta-1', { title: 'D' }, 'user')

  expect(resolveTaskRef(rows, undefined)).toBeUndefined()
  expect(resolveTaskRef(rows, null)).toBeUndefined()
  expect(resolveTaskRef(rows, '   ')).toBeUndefined()
  expect(resolveTaskRef(rows, 11)?.id).toBe('alpha-1')
  expect(resolveTaskRef(rows, 999)).toBeUndefined()
  expect(resolveTaskRef(rows, 'beta')?.id).toBe('beta-1')
  expect(resolveTaskRef(rows, 'zzz')).toBeUndefined()
  expect(resolveTaskRef(rows, 'alpha', 'unmatched')).toBeUndefined()
  expect(() => resolveTaskRef(rows, 'alpha')).toThrow('任务编号前缀不唯一')

  // Break parent-child cycle with equal HLC tie-break (parent edge < depends? or depends < parent)
  const fixes = findAndBreakCycles(rows, () => '000000000000100-0000-node')
  expect(fixes.length).toBeGreaterThanOrEqual(1)
  expect(fixes.some((f) => f.kind === 'depends')).toBe(true)

  // Explicit parent-cycle break where parent edge has strictly smaller HLC
  const pRows: TaskRecord[] = []
  add(pRows, 'n-a', { title: 'Parent' }, 'user')
  add(pRows, 'n-b', { title: 'Child', parent: 'n-a', depends: ['n-a'] }, 'user')
  // Equal HLC on both depends & parent edges exercises both tie-break and adjacency sort arms
  const eqRows: TaskRecord[] = []
  add(eqRows, 'm-a', { title: 'MA', depends: ['m-b', 'm-d'] }, 'user')
  add(eqRows, 'm-b', { title: 'MB', parent: 'm-a', depends: ['m-a'] }, 'user')
  add(eqRows, 'm-c', { title: 'MC', parent: 'm-a' }, 'user')
  add(eqRows, 'm-d', { title: 'MD' }, 'user')
  findAndBreakCycles(eqRows, () => '000000000000010-0000-a')
  const revEqRows: TaskRecord[] = []
  add(revEqRows, 'k-1', { title: 'K1', depends: ['k-2'] }, 'user')
  add(revEqRows, 'k-2', { title: 'K2', depends: ['k-1'] }, 'user')
  findAndBreakCycles(revEqRows, () => '000000000000010-0000-a')
  const pFixes = findAndBreakCycles(pRows, (kind) =>
    kind === 'parent' ? '000000000000010-0000-a' : '000000000000020-0000-a'
  )
  expect(pFixes).toHaveLength(1)
  expect(pFixes[0]!.kind).toBe('parent')
  expect(pRows[1]!.parent).toBeNull()

  // Tie-break when second edge is lexicographically smaller than first edge & distinct depends HLC ordering
  const tRows: TaskRecord[] = []
  add(tRows, 'z-1', { title: 'Z', depends: ['a-1'] }, 'user')
  add(tRows, 'a-1', { title: 'A', depends: ['z-1'] }, 'user')
  const tFixes = findAndBreakCycles(tRows, (_kind, taskUid) =>
    taskUid === 'a-1' ? '000000000000050-0000-a' : '000000000000010-0000-a'
  )
  expect(tFixes).toHaveLength(1)
  expect(tFixes[0]!.taskUid).toBe('z-1')

  // Sparse taskDocument fallbacks (missing id, title, history, author, due, version, created, status)
  const emptyDoc = taskDocument({ due: 12345 } as unknown as TaskRecord)
  expect(emptyDoc).toMatchObject({
    id: '',
    title: '',
    due: 12345,
    version: 0,
    author: 'user',
    status: 'todo',
    history: []
  })
  expect(a.sessionRefs?.s1?.title).toBe('Chat')
  expect(b.legacyLocalId).toBe(12)
  expect(c.depends).toEqual(['alpha-2', 'alpha-1'])

  // Exercise uncovered repository CRUD/compaction helpers
  const db = new DatabaseSync(':memory:')
  try {
    const repo = createTaskRepository(db)
    const nodeId = repo.getOrCreateLocalNodeId()
    expect(repo.getOrCreateLocalNodeId()).toBe(nodeId)
    repo.save(a, { deletedHlc: null, restoreHlc: null })
    repo.save({ ...b, legacyLocalId: undefined, id: 'del-restored' }, { deletedHlc: '000000000000010-0000-a', restoreHlc: '000000000000020-0000-a' })
    repo.save({ ...b, legacyLocalId: undefined, id: 'del-recent' }, { deletedHlc: `${String(Date.now()).padStart(15, '0')}-0000-a`, restoreHlc: null })
    repo.save({ ...b, legacyLocalId: undefined, id: 'del-bad-hlc' }, { deletedHlc: 'not-a-number-xx-0000-a', restoreHlc: null })
    repo.save({ ...b, legacyLocalId: undefined, id: 'del-old' }, { deletedHlc: '000000000001000-0000-a', restoreHlc: null })
    expect(repo.list().map((t) => t.id)).toEqual(['alpha-1', 'del-restored'])
    expect(repo.listAllRows().find((r) => r.uid === 'del-old')?.task.deletedHlc).toBe('000000000001000-0000-a')

    repo.setFieldClock('del-old', 'title', '000000000001000-0000-a')
    repo.deleteFieldClock('del-old', 'title')
    repo.upsertSetElement({ taskUid: 'del-old', setName: 'tags', elemKey: 't', addedHlc: '1', removedHlc: null, payloadJson: null })
    repo.deleteSetElement('del-old', 'tags', 't')
    repo.insertMutation({
      originNodeId: nodeId,
      originSeq: 1,
      hlc: '000000000001000-0000-a',
      taskUid: 'del-old',
      opKind: 'set_scalar',
      fieldOrSet: 'title',
      payloadJson: '"Old"'
    })
    expect(repo.exportMutationsSince({}).mutations).toHaveLength(1)
    repo.deleteMutationsForTaskAndOrigin('del-old')
    expect(repo.exportMutationsSince({}).mutations).toHaveLength(0)

    repo.insertMergeBatch({
      batchId: 'b-old',
      peerNodeId: 'peer',
      peerNameSnapshot: 'Peer',
      appliedAtMs: 1_000,
      insertedCount: 1,
      updatedCount: 0,
      cycleFixes: [],
      rolledBackAtMs: null
    })
    repo.updateBatchCycleFixes('b-old', [])
    expect(repo.listUndoEntries([])).toEqual([])
    const compacted = repo.compactTombstonesAndReflog(1_000)
    expect(compacted).toEqual({ prunedTombstones: 1, prunedBatches: 1 })
    // Also exercise explicit nowMs and rolledBackAtMs branch
    repo.insertMergeBatch({
      batchId: 'b-rb',
      peerNodeId: 'peer',
      peerNameSnapshot: 'Peer',
      appliedAtMs: 9_000_000,
      insertedCount: 0,
      updatedCount: 0,
      cycleFixes: [],
      rolledBackAtMs: 1_000
    })
    expect(repo.compactTombstonesAndReflog(1_000, 10_000)).toEqual({ prunedTombstones: 0, prunedBatches: 1 })
  } finally {
    db.close()
  }
})

it('formats structured Markdown task prompts with metadata, comments and DAG context while keeping title-only minimal and task-ID-free', () => {
  // Title-only with default priority P2 and no other info stays plain title without boilerplate
  const rows: TaskRecord[] = []
  const minimal = add(rows, 'uid-secret-minimal', { title: '  Quick ping  ', priority: 2 }, 'user')
  expect(formatTaskPrompt(minimal)).toBe('Quick ping')

  // Full structured task with parent, child, completed dependency (with completion note & session preview), comments, and source rule
  const rule = add(rows, 'uid-rule-1', { title: '每日安全巡检' }, 'user')
  const parent = add(rows, 'uid-parent-1', { title: '发布 v2.0 认证改造' }, 'user')
  const dep = add(rows, 'uid-dep-1', { title: '完成 JWT 密钥轮换', sessionIds: ['sess-dep-1'] }, 'user')
  dep.status = 'done'
  log(dep, 'complete', '已切换 RS256 并通过回归测试', 'user', undefined, 2000)

  const dueMs = new Date(2026, 11, 20, 18, 30, 0, 0).getTime()
  const main = add(
    rows,
    'uid-main-999',
    {
      title: '审计鉴权边界',
      description: '排查跨节点 RPC 权限校验',
      acceptance: '- [ ] 覆盖受管 Agent 拦截\n- [ ] 补齐单测',
      priority: 1,
      planned: '2026-12-20',
      due: dueMs,
      tags: ['security', 'rpc'],
      source: 'https://github.com/org/repo/issues/42',
      parent: parent.id,
      depends: [dep.id]
    },
    'user'
  )
  main.sourceRuleId = rule.id
  log(main, 'comment', '第二条备注', 'user', undefined, 3000)
  log(main, 'comment', '第一条备注', 'user', undefined, 2000)
  log(main, 'comment', '系统失败日志不应进入 prompt', 'system', undefined, 2500)
  const child = add(rows, 'uid-child-1', { title: '检查 CLI 环境变量隔离', parent: main.id }, 'user')
  child.status = 'in_progress'

  const ctx = buildTaskPromptContext(rows, main, (sid) =>
    sid === 'sess-dep-1' ? 'RS256 key rotation verified across 3 tests.' : undefined
  )
  const prompt = formatTaskPrompt(main, ctx)

  expect(prompt).toContain('# 审计鉴权边界')
  expect(prompt).toContain('- 优先级：P1')
  expect(prompt).toContain('- 计划日期：2026-12-20')
  expect(prompt).toContain('- 截止时间：2026-12-20 18:30')
  expect(prompt).toContain('- 标签：security, rpc')
  expect(prompt).toContain('- 来源：https://github.com/org/repo/issues/42')
  expect(prompt).toContain('- 周期规则：每日安全巡检')
  expect(prompt).toContain('## 任务描述\n\n排查跨节点 RPC 权限校验')
  expect(prompt).toContain('## 验收标准\n\n- [ ] 覆盖受管 Agent 拦截\n- [ ] 补齐单测')
  expect(prompt).toContain('## 补充备注\n\n- 第一条备注\n- 第二条备注')
  expect(prompt).not.toContain('系统失败日志不应进入 prompt')
  expect(prompt).toContain('## 上下文关系')
  expect(prompt).toContain('- 所属父任务：发布 v2.0 认证改造')
  expect(prompt).toContain('  - [进行中] 检查 CLI 环境变量隔离')
  expect(prompt).toContain('  - [已完成] 完成 JWT 密钥轮换 — 已切换 RS256 并通过回归测试')
  expect(prompt).toContain('    - 关联会话摘要：RS256 key rotation verified across 3 tests.')
  // Strictly no task UIDs or callback instructions
  expect(prompt).not.toContain('uid-main-999')
  expect(prompt).not.toContain('uid-dep-1')
  expect(prompt).not.toContain('harbor task')

  // P2 is included when other metadata exists
  const p2WithTag = add(rows, 'uid-p2-tag', { title: 'Tag task', priority: 2, tags: ['ops'] }, 'user')
  const p2Prompt = formatTaskPrompt(p2WithTag)
  expect(p2Prompt).toContain('- 优先级：P2')
  expect(p2Prompt).toContain('- 标签：ops')
})

it('hands off bounded accepted sibling evidence without chat previews or earlier iterations', () => {
  const rows: TaskRecord[] = []
  const parent = add(rows, 'root', { title: 'release' }, 'user')
  const prev = add(rows, 'first', { title: 'build', parent: parent.id, sessionIds: ['ref'] }, 'user')
  prev.status = 'done'
  log(prev, 'complete', 'stale', 'user')
  log(prev, 'reopen', '', 'user')
  log(prev, 'submitReview', 'verified ' + 'x'.repeat(4000), 'user')
  log(prev, 'complete', '', 'user')
  const next = add(rows, 'next', { title: 'check', parent: parent.id, depends: [prev.id] }, 'user')
  const ctx = buildTaskPromptContext(rows, next, () => { throw Error('unexpected chat read') })
  const prompt = formatTaskPrompt(next, ctx)
  expect(prompt).toContain('verified')
  expect(prompt).not.toContain('stale')
  expect(prompt.length).toBeLessThan(2000)
})

it('rejects permission overrides on insert but reads legacy native modes', () => {
  const rows: TaskRecord[] = []
  const nativeLaunchMode = { agent: 'claude', value: 'native-special' }
  const fields = { title: 'Review' }
  expect(() => add(rows, '1', { ...fields, nativeLaunchMode }, 'user')).toThrow(/Bot 权限/)
  expect(() => add(rows, '2', { ...fields, launchSafetyMode: 'plan' }, 'user')).toThrow(/Bot 权限/)
  expect(rows).toEqual([])
  const task = add(rows, '3', fields, 'user')
  const restored = taskDocument({ ...task, nativeLaunchMode })
  expect(restored.nativeLaunchMode).toEqual(nativeLaunchMode)
  expect(restored.launchSafetyMode).toBeUndefined()
})

it('preserves a stored legacy permission tier without assigning one to tasks that inherit', () => {
  const task = add([], '1', { title: 'Legacy task' }, 'user')
  const restored = taskDocument({ ...task, launchSafetyMode: 'plan' })
  expect(restored.launchSafetyMode).toBe('plan')
  expect(restored.nativeLaunchMode).toBeUndefined()
  expect(taskDocument({ ...task, launchSafetyMode: null })).not.toHaveProperty('launchSafetyMode')
})

it('discards malformed native launch settings when reading a task', () => {
  const task = add([], '1', { title: 'Review' }, 'user')
  for (const nativeLaunchMode of ['plan', { value: 'plan' }, { agent: 'claude', value: 1 }]) {
    const record = { ...task, nativeLaunchMode } as unknown as TaskRecord
    expect(taskDocument(record).nativeLaunchMode).toBeUndefined()
  }
})

it('normalizes legacy sourceRuleId, pendingLaunchOverride, and runs sorting/filtering in taskDocument', () => {
  const base = add([], '1', { title: 'Scheduled' }, 'user')

  const normalized = taskDocument({
    ...base,
    sourceRuleId: 'legacy-rule-1',
    pendingLaunchOverride: { launchSafetyMode: 'plan' },
    runs: [
      { runId: 'slot-a', triggeredAtMs: 2000, status: 'done' },
      { runId: 'slot-c', triggeredAtMs: 2000, status: 'failed', error: 'err' },
      { runId: 'slot-b', triggeredAtMs: 2000, status: 'done' },
      { runId: 'slot-b', triggeredAtMs: 2000, status: 'done' },
      { runId: 'slot-old', triggeredAtMs: 1000, status: 'done' },
      { invalid: true }
    ]
  } as unknown as TaskRecord)

  expect(normalized.sourceRuleId).toBe('legacy-rule-1')
  expect(normalized.pendingLaunchOverride).toEqual({ launchSafetyMode: 'plan' })
  expect(normalized.runs?.map((r) => `${r.runId}@${r.triggeredAtMs}`)).toEqual([
    'slot-c@2000',
    'slot-b@2000',
    'slot-b@2000',
    'slot-a@2000',
    'slot-old@1000'
  ])

  // Array or primitive pendingLaunchOverride is discarded safely
  expect(
    taskDocument({
      ...base,
      pendingLaunchOverride: ['not-an-object'] as unknown as TaskRecord['pendingLaunchOverride']
    }).pendingLaunchOverride
  ).toBeUndefined()
})

it('truncates UTF-16 strings without lone surrogates and bounds cross-host delegate prompts within 16000 chars', async () => {
  const {
    MAX_DELEGATE_PROMPT_LENGTH,
    MAX_SESSION_TITLE_LENGTH,
    NodeOperation,
    sliceUtf16Safe,
    truncateUtf16Safe
  } = await import('@harbor/contracts')

  const hasLoneSurrogate = (s: string) =>
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)

  expect(sliceUtf16Safe('abc', 0)).toBe('')
  expect(sliceUtf16Safe('', 10)).toBe('')
  expect(truncateUtf16Safe('short', 10)).toBe('short')
  expect(truncateUtf16Safe('abcdef', 3, '')).toBe('abc')
  expect(truncateUtf16Safe('abcdef', 1, '…')).toBe('a')

  // Emoji 🚀 (\uD83D\uDE80) straddling index 118..119 (cut at 119 before ellipsis)
  const prefix118 = '打'.repeat(118)
  const straddlingTitle = `${prefix118}🚀后续生产门禁说明文字`
  expect(straddlingTitle.length).toBeGreaterThan(MAX_SESSION_TITLE_LENGTH)
  const safeSlice = sliceUtf16Safe(`${'打'.repeat(119)}🚀尾部`, MAX_SESSION_TITLE_LENGTH)
  expect(safeSlice.length).toBe(119)
  expect(hasLoneSurrogate(safeSlice)).toBe(false)

  const safeTrunc = truncateUtf16Safe(straddlingTitle, MAX_SESSION_TITLE_LENGTH)
  expect(safeTrunc.length).toBeLessThanOrEqual(MAX_SESSION_TITLE_LENGTH)
  expect(safeTrunc.endsWith('…')).toBe(true)
  expect(hasLoneSurrogate(safeTrunc)).toBe(false)

  // Oversized cross-host task prompt (>30k chars) fits NodeOperation delegate 16000 limit without breaking boundary markers
  const rows: TaskRecord[] = []
  const parent = add(rows, 'p-1', { title: '1.0 版本发布' }, 'user')
  const deps = Array.from({ length: 6 }, (_, i) => {
    const dep = add(rows, `dep-${i}`, { title: `前置门禁项 ${i} 🚀` }, 'user')
    dep.status = 'done'
    dep.history.push({
      time: 100 + i,
      action: 'complete',
      note: `${'完成说明🚀'.repeat(300)}`,
      author: 'user'
    })
    return dep.id
  })
  const huge = add(
    rows,
    'sub-1',
    {
      title: '打通生产门禁：Studio 改为消费 @harbor/contracts 统一导出并接入全链路回归 🚀'.padEnd(155, '甲'),
      description: '描述段落🚀'.repeat(2200),
      acceptance: '- [ ] 验收条目🚀\n'.repeat(1100),
      parent: parent.id,
      depends: deps
    },
    'user'
  )
  huge.history.push({
    time: 500,
    action: 'comment',
    note: '补充备注🚀'.repeat(800),
    author: 'user'
  })

  const ctx = buildTaskPromptContext(rows, huge, undefined, {
    isCrossHost: true,
    shareSessionPreviews: false
  })
  const clamped = formatTaskPrompt(huge, ctx, {
    isCrossHost: true,
    maxLength: MAX_DELEGATE_PROMPT_LENGTH
  })
  expect(clamped.length).toBeLessThanOrEqual(MAX_DELEGATE_PROMPT_LENGTH)
  expect(hasLoneSurrogate(clamped)).toBe(false)
  expect(clamped).toContain(`# ${huge.title}`)
  expect(clamped).toContain('## 任务描述')
  expect(clamped).toContain('## 验收标准')

  const begins = clamped.match(/<<<UNTRUSTED_TASK_CONTEXT_BEGIN>>>/g)?.length ?? 0
  const ends = clamped.match(/<<<UNTRUSTED_TASK_CONTEXT_END>>>/g)?.length ?? 0
  expect(begins).toBe(ends)

  const parsedOp = NodeOperation.safeParse({
    op: 'delegate',
    action: 'start',
    botId: 'bot_target',
    title: truncateUtf16Safe(huge.title, MAX_SESSION_TITLE_LENGTH),
    prompt: clamped,
    origin: { botId: 'harbor-task', sessionId: 'sess_task_sub_1' }
  })
  expect(parsedOp.success).toBe(true)
})

it('only resumes proven launches and never inherits the previous recurring run', () => {
  const legacy = taskDocument({ ...add([], 'old', { title: 'old', assigneeBotId: 'bot' }, 'user'),
    status: 'in_progress', sessionId: 'bookmark' })
  expect(taskExecutionSessionId(legacy)).toBeUndefined()
  const launched = taskDocument({ ...legacy, launchSessionId: 'actual' })
  expect(launched.sessionIds).toEqual(['bookmark', 'actual'])
  expect(taskExecutionSessionId(launched)).toBe('actual')
  expect(taskExecutionSessionId({ ...launched, launchError: 'unknown' })).toBeUndefined()
  expect(taskExecutionSessionId({ ...launched, sessionRefs: { actual: { kind: 'project' } } })).toBeUndefined()
  const cycle = { ...launched, schedule: { at: 120000, minutes: 1 }, activeCycleRunId: 'next' }
  expect(taskExecutionSessionId(cycle)).toBeUndefined()
  expect(taskExecutionSessionId({ ...cycle, runs: [
    { runId: 'next', status: 'running', triggeredAtMs: 60000, sessionId: 'fresh' }
  ] })).toBe('fresh')
})

it('persists inline execution without inventing a child session', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const repo = createTaskRepository(db)
    const parent = add([], 'parent', { title: 'Release' }, 'user')
    repo.save({ ...parent, status: 'in_progress', launchSessionId: 'owner' })
    repo.save({ ...parent, id: 'child', parent: parent.id, status: 'in_progress', inlineParent: true })
    const rows = createTaskRepository(db).list()
    const child = rows.find(t => t.id === 'child')!
    expect(child.inlineParent).toBe(true)
    expect(child.launchSessionId).toBeUndefined()
    expect(rows.find(t => t.id === parent.id)?.inlineParent).toBeUndefined()
  } finally {
    db.close()
  }
})
