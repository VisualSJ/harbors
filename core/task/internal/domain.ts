import {
  pendingDecisions,
  TaskCommandSchema,
  TaskFieldsSchema,
  TaskPlanSchema,
  type TaskAttention,
  type TaskFields,
  type TaskPhase,
  type TaskRecord,
  type TaskCommand
} from '@harbor/contracts'

export function setTodo(t: TaskRecord) {
  t.status = 'todo'
  delete t.phase
  delete t.attention
}
export function setProgress(t: TaskRecord, phase: TaskPhase) {
  t.status = 'in_progress'
  t.phase = phase
  delete t.attention
}
export function setAttention(t: TaskRecord, attention: TaskAttention) {
  t.status = 'needs_me'
  t.attention = attention
  delete t.phase
}
export function setClosed(t: TaskRecord, status: 'done' | 'cancelled') {
  t.status = status
  delete t.phase
  delete t.attention
}

export const hasOpenRun = (t: TaskRecord) => {
  const run = t.runs.at(-1)
  return !!run && run.end === undefined
}
export const active = (t: TaskRecord) =>
  (t.status === 'in_progress' && t.phase === 'running') ||
  (t.status === 'needs_me' && t.attention === 'approval')
export const queued = (t: TaskRecord) => t.status === 'in_progress' && t.phase === 'queued'
export const inReview = (t: TaskRecord) => t.status === 'needs_me' && t.attention === 'review'
export const editable = (t: TaskRecord) =>
  !t.archived &&
  !t.schedule &&
  (t.status === 'todo' ||
    t.status === 'cancelled' ||
    (t.status === 'in_progress' && t.phase === 'tracking') ||
    (t.status === 'needs_me' && t.attention === 'failed'))
export function requireTask(rows: TaskRecord[], id?: number) {
  const task = rows.find((t) => t.id === id)
  if (!task) throw Error('任务不存在')
  return task
}
export function log(t: TaskRecord, action: string, note = '', author = 'system') {
  t.history.push({ time: Date.now(), action, note, author })
  t.version++
}
export function validateGraph(rows: TaskRecord[]) {
  const byId = new Map(rows.map((t) => [t.id, t]))
  const edges = new Map(rows.map((t) => [t.id, new Set(t.depends)]))
  for (const t of rows)
    if (t.parent) {
      const parent = byId.get(t.parent)
      if (!parent) throw Error('父任务不存在')
      edges.get(parent.id)!.add(t.id)
    }
  const ready: number[] = []
  const downstream = new Map<number, number[]>()
  for (const [id, deps] of edges) {
    if (!deps.size) ready.push(id)
    for (const ref of deps) {
      if (!byId.has(ref)) throw Error('依赖任务不存在')
      const list = downstream.get(ref) ?? []
      list.push(id)
      downstream.set(ref, list)
    }
  }
  for (const id of ready)
    for (const next of downstream.get(id) ?? []) {
      const deps = edges.get(next)!
      deps.delete(id)
      if (!deps.size) ready.push(next)
    }
  if (ready.length !== rows.length) throw Error('任务层级或依赖存在循环')
}
export function blockers(rows: TaskRecord[], t: TaskRecord) {
  return rows.filter((x) => (t.depends.includes(x.id) || x.parent === t.id) && x.status !== 'done')
}
export function add(rows: TaskRecord[], id: number, fields: Partial<TaskFields>, author: string) {
  const data = TaskFieldsSchema.parse({
    description: '',
    acceptance: '',
    project: '',
    bot: '',
    tags: [],
    priority: 2,
    parent: null,
    depends: [],
    due: null,
    source: '',
    ...fields
  })
  const task: TaskRecord = {
    ...data,
    id,
    created: Date.now(),
    author,
    archived: false,
    status: 'todo',
    version: 0,
    runs: [],
    history: []
  }
  log(task, 'create', '', author)
  rows.push(task)
  return task
}
export function split(rows: TaskRecord[], parent: TaskRecord, result: string, next: () => number) {
  const plan = TaskPlanSchema.parse(
    JSON.parse(
      result
        .trim()
        .replace(/^\x60\x60\x60(?:json)?\s*/i, '')
        .replace(/\x60\x60\x60$/, '')
    )
  )
  const ids = plan.map(next)
  const children = plan.map((item, i) =>
    add(
      rows,
      ids[i]!,
      {
        title: item.title,
        description: item.description ?? '',
        acceptance: item.acceptance ?? '',
        project: parent.project,
        bot: parent.bot,
        priority: parent.priority,
        parent: parent.id,
        depends: [
          ...new Set([
            ...parent.depends,
            ...(item.after ?? []).map((n) => {
              const id = ids[n - 1]
              if (!id) throw Error('计划中的依赖编号无效')
              return id
            })
          ])
        ]
      },
      parent.bot
    )
  )
  validateGraph(rows)
  return children
}
export function change(rows: TaskRecord[], raw: TaskCommand, next: () => number) {
  const c = TaskCommandSchema.parse(raw)
  if (c.choices && !(c.action === 'update' && ['question', 'revised'].includes(c.event ?? ''))) throw Error('仅提问可以附带选项')
  if (c.selections && c.action !== 'answer') throw Error('仅确认方案可以选择选项')
  const author = c.author || 'user'
  if (c.author && !['update', 'submit', 'comment'].includes(c.action))
    throw Error('请由用户确认此操作')
  if (c.action === 'track') {
    if (!c.session || !c.fields?.bot || c.fields.parent) throw Error('需要负责人和来源会话')
    const title = c.fields.title?.trim().toLowerCase()
    if (
      rows.some(
        (x) =>
          !x.archived &&
          x.bot === c.fields?.bot &&
          x.title.toLowerCase() === title &&
          !['done', 'cancelled'].includes(x.status)
      )
    )
      throw Error('已有同名目标，请关联已有任务')
    const t = add(rows, next(), c.fields, author)
    validateGraph(rows)
    setProgress(t, 'tracking')
    t.linked = [c.session]
    log(t, 'track', '', author)
    t.history.at(-1)!.session = c.session
    return t
  }
  if (c.action === 'create') {
    const t = add(rows, next(), c.fields ?? {}, author)
    if (t.parent && !editable(requireTask(rows, t.parent))) throw Error('父任务不可编辑')
    validateGraph(rows)
    return t
  }
  const t = requireTask(rows, c.id)
  if (c.version !== undefined && c.version !== t.version) throw Error('任务已更新，请刷新后重试')
  if (t.archived && c.action !== 'restore' && c.action !== 'delete') throw Error('请先恢复任务')
  const requireState = (ok: boolean) => {
    if (!ok) throw Error('当前状态不允许此操作')
  }
  if (c.author && (c.author !== t.bot || !c.session || !t.linked?.includes(c.session)))
    throw Error('此会话未获授权')
  if ((t.pending || t.discussion) && ['plan', 'start', 'workflow', 'schedule'].includes(c.action)) throw Error('请先处理待决事项')
  switch (c.action) {
    case 'link':
    case 'unlink': {
      if (!c.session) throw Error('缺少会话')
      const session = c.session
      if (c.action === 'link') {
        requireState(!t.schedule && !['cancelled', 'done'].includes(t.status) && !!t.bot)
        if (t.linked?.includes(session)) return t
        t.linked = [...(t.linked ?? []), session]
        if (t.status === 'todo') setProgress(t, 'tracking')
        else if (t.status === 'needs_me' && t.attention === 'failed') {
          if (t.pending) setAttention(t, 'decision')
          else setProgress(t, 'tracking')
        }
      } else {
        if (!t.linked?.includes(session)) return t
        t.linked = t.linked.filter((id) => id !== session)
      }
      break
    }
    case 'discuss': {
      requireState(!!t.pending && c.version === t.version && !!c.session && !c.worker &&
        !!t.linked?.includes(c.session) && pendingDecisions(t).some(d => d.session === c.session))
      t.discussion = t.pending
      delete t.pending
      if (!(t.status === 'needs_me' && t.attention === 'approval')) setProgress(t, 'discussing')
      break
    }
    case 'answer': {
      requireState(c.version === t.version && !!t.pending && !!t.bot && !t.schedule &&
        !hasOpenRun(t) && t.status === 'needs_me' &&
        (t.attention === 'decision' || t.attention === 'failed') && !blockers(rows, t).length)
      const question = t.history.findLast(h => h.action === 'question')
      const session = question?.session
      if (!session || !t.linked?.includes(session) || c.session || c.worker)
        throw Error('提问会话未关联，请先恢复关联')
      const open = pendingDecisions(t)
      const choices = open.flatMap(d => d.choice ?? [])
      const selections = c.selections ?? []
      if (choices.length !== selections.length) throw Error('请确认全部选项')
      const answers = choices.map((item, i) => {
        const selected = item.options[selections[i]!]
        if (!selected) throw Error('选项已变更')
        return item.question + ' → ' + selected
      })
      const decision = [...answers, c.note?.trim()].filter(Boolean).join('\n')
      if (!decision || decision.length > 8000) throw Error('请填写决定（最多 8000 字）')
      delete t.pending
      delete t.openDecisions
      setProgress(t, 'running')
      t.runs.push({ kind: 'work', start: Date.now(), bot: t.bot, session })
      log(t, 'answer', decision, 'user')
      t.history.at(-1)!.session = session
      t.history.at(-1)!.decisions = open.map(d => d.id)
      return t
    }
    case 'update': {
      if (!c.note?.trim() || !c.event || !c.session || !t.linked?.includes(c.session))
        throw Error('请关联目标并填写进度')
      const decision = c.event === 'resolved' || c.event === 'revised'
      requireState(
        (t.status === 'in_progress' && t.phase !== 'queued') ||
          (t.status === 'needs_me' && (t.attention === 'approval' || t.attention === 'decision')) ||
          (decision && t.status === 'needs_me' && t.attention === 'failed')
      )
      if (c.author && (t.pending || t.discussion) && ['stage','execution'].includes(c.event))
        throw Error('请先用 decision.resolve 同步决定，成功后再推进。讨论进展可用 progress 记录')
      if (c.event === 'stage') t.stage = c.note
      if (c.event === 'question') {
        if (t.pending || t.discussion) throw Error('已有待决事项，请逐项修改或确认')
        const start = t.history.reduce((n, h) => h.action === 'question' ? n + (h.choices?.length ?? 1) : n, 1)
        t.openDecisions = Array.from({length: c.choices?.length ?? 1}, (_, index) => ({
          id: 'D' + (start + index), revision: 1, event: t.history.length, index
        }))
        t.pending = c.note
        setAttention(t, 'decision')
      }
      if (decision) {
        const open = pendingDecisions(t)
        const item = open.find(d => d.id === c.decision)
        if (!item || item.revision !== c.revision || item.session !== c.session || c.worker)
          throw Error('请核对原会话、待决编号和版本')
        if (!c.author && c.version !== t.version) throw Error('请刷新后确认')
        const revise = c.event === 'revised'
        if (c.note.length > 8000 && !revise) throw Error('决定摘要最多 8000 字')
        if (revise && (c.choices?.length ?? 0) !== (item.choice ? 1 : 0))
          throw Error('请按原格式修改一个问题')
        log(t, c.event, revise ? c.note : item.question.slice(0, 160) + ' → ' + c.note, author)
        Object.assign(t.history.at(-1)!, { session: c.session, decisions: [item.id],
          revision: item.revision + Number(revise), choices: c.choices })
        t.openDecisions = open.filter(d => revise || d !== item).map(({id, revision, event, index}) =>
          id === item.id ? {id, revision: revision + 1, event: t.history.length - 1, index: 0}
            : {id, revision, event, index})
        const remaining = pendingDecisions(t).map(d => d.question).join(' · ')
        if (remaining) {
          if (t.discussion && !revise) {
            t.discussion = remaining
            if (!(t.status === 'needs_me' && t.attention === 'approval')) setProgress(t, 'discussing')
          } else {
            delete t.discussion
            t.pending = remaining
            setAttention(t, 'decision')
          }
        } else {
          delete t.discussion
          delete t.pending
          delete t.openDecisions
          if (hasOpenRun(t)) {
            if (!(t.status === 'needs_me' && t.attention === 'approval')) setProgress(t, 'running')
          } else {
            setProgress(t, 'tracking')
          }
        }
        return t
      }
      break
    }
    case 'edit': {
      requireState(editable(t))
      if (t.linked?.length && c.fields?.bot !== undefined && t.bot !== c.fields.bot)
        throw Error('请先解除已有会话关联')
      const oldParent = t.parent
      Object.assign(t, c.fields)
      if (t.parent && t.parent !== oldParent && !editable(requireTask(rows, t.parent)))
        throw Error('父任务不可编辑')
      validateGraph(rows)
      break
    }
    case 'archive':
      requireState(!active(t) && !hasOpenRun(t) && !queued(t) && !t.schedule)
      t.archived = true
      break
    case 'restore':
      requireState(t.archived)
      t.archived = false
      break
    case 'delete':
      requireState(t.archived && !rows.some((x) => x.parent === t.id || x.depends.includes(t.id)))
      rows.splice(rows.indexOf(t), 1)
      break
    case 'cancel':
      requireState(!active(t) && !hasOpenRun(t) && !['done', 'cancelled'].includes(t.status))
      setClosed(t, 'cancelled')
      delete t.schedule
      break
    case 'unschedule':
      requireState(!!t.schedule)
      delete t.schedule
      break
    case 'schedule':
      requireState(
        editable(t) && !!c.at && !!t.bot && !t.parent && !rows.some((x) => x.parent === t.id)
      )
      t.schedule = { at: c.at!, minutes: c.minutes }
      setTodo(t)
      break
    case 'plan':
      requireState(!rows.some((x) => x.parent === t.id) && editable(t) && !!t.bot && !t.schedule)
      setProgress(t, 'queued')
      break
    case 'workflow':
    case 'start':
      requireState(editable(t) && !!t.bot && !t.schedule)
      setProgress(t, 'queued')
      break
    case 'submit':
      requireState(!t.pending && !t.discussion)
      if (active(t) || hasOpenRun(t)) {
        const run = t.runs.at(-1)
        requireState(!!c.author && run?.kind === 'work' && run.session === c.session)
        run!.end = Date.now()
      } else requireState(editable(t))
      requireState(!!c.note?.trim() && !blockers(rows, t).length && !t.schedule)
      setAttention(t, 'review')
      break
    case 'acceptMerge':
    case 'accept':
      requireState(inReview(t) && !blockers(rows, t).length)
      if (!t.delivery) throw Error('缺少交付材料，请补充后再验收')
      if (c.action === 'acceptMerge') {
        if (
          !t.delivery.change ||
          !c.commit ||
          c.commit !== t.delivery.commit ||
          c.version !== t.version
        )
          throw Error('请确认当前交付版本后再合入')
      } else if (t.delivery.historical) {
        if (c.commit !== t.delivery.commit || c.version !== t.version) throw Error('请核对历史提交')
      } else if (t.delivery.commit) throw Error('请明确确认验收并合入当前提交')
      setClosed(t, 'done')
      break
    case 'reject':
      requireState(inReview(t) && !!c.note?.trim())
      if (t.linked?.length) setProgress(t, 'tracking')
      else setTodo(t)
      break
    case 'comment':
      requireState(!!c.note?.trim())
      break
  }
  if (['reject', 'cancel', 'edit', 'start', 'workflow', 'plan'].includes(c.action)) {
    delete t.delivery
    delete t.deliveryVersion
  }
  if (['cancel', 'accept', 'acceptMerge', 'archive'].includes(c.action)) t.linked = []
  if (['cancel', 'submit', 'accept', 'acceptMerge'].includes(c.action)) {
    delete t.pending
    delete t.discussion
  }
  log(
    t,
    c.action === 'update' ? c.event! : c.action,
    c.action === 'acceptMerge' ? c.commit : c.note,
    author
  )
  const event = t.history.at(-1)!
  if (!t.pending && !t.discussion) delete t.openDecisions
  if (event.action === 'question') event.decisions = t.openDecisions?.map(d => d.id)
  if (c.session) event.session = c.session
  if (c.choices) event.choices = c.choices
  if (c.action === 'update' && c.worker) event.worker = c.worker
  return t
}

// Keep the persisted watch key stable across daemon restarts.
export function notificationState(task: TaskRecord | undefined, parent: string) {
  const binding = task ? task.id + '/' + task.history.findLastIndex(h =>
    h.session === parent && ['link', 'unlink', 'track'].includes(h.action)) : ''
  return {
    binding,
    retired: !!task && (
      task.archived ||
      task.status === 'done' ||
      task.status === 'cancelled' ||
      inReview(task)
    ),
    paused: !!(
      task?.pending ||
      task?.discussion ||
      (task?.status === 'needs_me' && task.attention === 'decision') ||
      (task?.status === 'in_progress' && task.phase === 'discussing')
    )
  }
}
