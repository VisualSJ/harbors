import { add, blockers, log, requireTask, validateGraph } from '../../task/index.js'
import {
  completedSessions,
  pendingDecisions,
  TaskCommandSchema,
  TaskPlanSchema,
  type TaskAttention,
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

export function decisionBlock(t: TaskRecord) {
  const items = pendingDecisions(t).map(d => d.id + '@' + d.revision + ' ' + d.question.slice(0, 100))
  const help = t.checkpoint ? '请在任务中心审核阶段，不能跳过' :
    '请在任务卡片作答，或在原会话逐项使用 decision.resolve 确认或 decision.skip 授权跳过。可用 decision.discuss 继续讨论'
  return '任务 #' + t.id + ' 仍有待决事项 ' + items.join('、') + '。' + help +
    '。查看 harbor task decision.list ' + t.id + ' --json'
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
function advanceStage(t: TaskRecord, title: string, steps: TaskCommand['steps']) {
  const previous = t.steps ?? []
  const current = previous.findIndex(s => s.title === t.stage)
  if (steps) {
    for (const [i, step] of previous.entries()) {
      const next = steps[i]
      if (i <= current && (next?.title !== step.title || !!next.review !== !!step.review))
        throw Error('只能调整后续阶段')
      if (step.review && !steps.some(s => s.title === step.title && s.review))
        throw Error('不能移除已声明的审核阶段')
    }
    t.steps = [...previous.slice(0, current + 1), ...steps.slice(current + 1)]
  }
  if (t.steps) {
    const target = t.steps.findIndex(s => s.title === title)
    if (target < 0 || target < current || target > current + 1) throw Error('请按计划逐阶段推进')
    const step = t.steps[current]
    if (target > current && step?.review && !step.approved) throw Error('请先提交当前阶段审核')
  }
  t.stage = title
}

export function change(rows: TaskRecord[], raw: TaskCommand, next: () => number) {
  const c = TaskCommandSchema.parse(raw)
  if (c.choices && !(c.action === 'update' && ['question', 'revised'].includes(c.event ?? ''))) throw Error('仅提问可以附带选项')
  if (c.action === 'ask') throw Error('请从任务卡片发送追问')
  if ((c.selections || c.replaceChoices) && c.action !== 'answer') throw Error('仅确认方案可以选择选项')
  if (c.dispatch && !(c.action === 'update' && c.event === 'execution' && c.worker)) throw Error('派发编号仅用于记录 Worker 处理结论')
  if (c.steps && !(c.action === 'update' && c.event === 'stage')) throw Error('仅更新阶段时可以调整计划')
  if (c.verdict && c.action !== 'answer') throw Error('请在任务中心审核阶段')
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
    if (c.minutes !== undefined) {
      if (!c.at || !t.bot || t.parent) throw Error('循环任务需要开始时间和 Bot，不能设置父任务')
      t.schedule = { at: c.at, minutes: c.minutes }
      log(t, 'schedule')
    }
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
  if ((t.pending || t.discussion) && (
    ['delegate', 'plan', 'start', 'workflow', 'schedule', 'submit', 'complete', 'accept'].includes(c.action) ||
    (c.action === 'update' && ['criteria', 'stage', 'execution', 'deliverable', 'checkpoint'].includes(c.event ?? ''))
  )) throw Error(decisionBlock(t))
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
          else if (t.discussion) setProgress(t, 'discussing')
          else setProgress(t, 'tracking')
        }
      } else {
        if (!t.linked?.includes(session)) return t
        t.linked = t.linked.filter((id) => id !== session)
      }
      break
    }
    case 'discuss': {
      requireState(!t.checkpoint)
      requireState(!!t.pending && c.version === t.version && !!c.session && !c.worker &&
        !!t.linked?.includes(c.session) && pendingDecisions(t).some(d => d.session === c.session))
      t.discussion = t.pending
      delete t.pending
      if (!(t.status === 'needs_me' && t.attention === 'approval')) setProgress(t, 'discussing')
      break
    }
    case 'answer': {
      requireState(c.version === t.version && !!t.bot && !t.schedule && !hasOpenRun(t) &&
        ((!!t.pending && t.attention === 'decision') ||
          (!!(t.pending || t.discussion) && t.attention === 'failed') ||
          (!!t.discussion && t.phase === 'discussing')) && !blockers(rows, t).length)
      const question = t.history.findLast(h => h.action === 'question')
      const session = question?.session
      if (!session || !t.linked?.includes(session) || c.session || c.worker)
        throw Error('提问会话未关联，请先恢复关联')
      const open = pendingDecisions(t)
      const choices = open.flatMap(d => d.choice ?? [])
      const selections = c.selections ?? []
      if (c.replaceChoices) {
        requireState(!t.checkpoint && choices.length > 0 && !selections.length && !!c.note?.trim())
      } else if (choices.length !== selections.length) throw Error('请确认全部选项')
      const answers = c.replaceChoices ? ['用户确认以下新方案，替换全部剩余选项'] : choices.map((item, i) => {
        const answer = selections[i]!
        const selected = typeof answer === 'string' ? answer : item.options[answer]
        if (!selected) throw Error('选项已变更')
        return item.question + ' → ' + selected
      })
      if (t.checkpoint) {
        const step = t.steps?.find(s => s.title === t.stage)
        if (!step?.review || !c.verdict) throw Error('请选择通过或提出修改意见')
        if (c.verdict === 'approve') {
          step.approved = true
          answers.push('阶段已通过：' + step.title)
        } else {
          if (!c.note?.trim()) throw Error('请填写修改意见')
          answers.push('修改当前阶段并重新提交审核：' + step.title)
        }
        delete t.checkpoint
      } else requireState(!c.verdict)
      const decision = [...answers, c.note?.trim()].filter(Boolean).join('\n')
      if (!decision || decision.length > 8000) throw Error('请填写决定（最多 8000 字）')
      delete t.pending
      delete t.discussion
      delete t.openDecisions
      setProgress(t, 'queued')
      t.continuation = { reason: 'answer', session }
      log(t, 'answer', decision, 'user')
      t.history.at(-1)!.session = session
      t.history.at(-1)!.decisions = open.map(d => d.id)
      return t
    }
    case 'update': {
      if (!c.note?.trim() || !c.event || !c.session || !t.linked?.includes(c.session))
        throw Error('请关联目标并填写进度')
      const decision = ['resolved', 'skipped', 'revised', 'discussed', 'requested'].includes(c.event)
      requireState(
        (t.status === 'in_progress' && t.phase !== 'queued') ||
          (t.status === 'needs_me' && (t.attention === 'approval' || t.attention === 'decision')) ||
          (decision && t.status === 'needs_me' && t.attention === 'failed')
      )
      if (t.checkpoint && decision) throw Error(decisionBlock(t))
      if (decision && t.attention === 'approval') throw Error('请先处理工具审批')
      if (c.event === 'criteria') {
        requireState(!!c.author && !c.worker && !t.continuation && !t.checkpoint &&
          (t.phase === 'running' || t.phase === 'tracking') &&
          !(hasOpenRun(t) && t.runs.at(-1)?.kind === 'plan'))
        const prior = t.history.findLast(h => h.action === 'criteria')
        const supplement = c.note.trim()
        if (supplement === t.acceptance.trim()) return t
        // Only replace the exact suffix this Bot wrote since the last human revision.
        let base = t.acceptance
        if (prior?.session && prior.author === author) {
          if (base === prior.note) base = ''
          else if (base.endsWith('\n' + prior.note)) base = base.slice(0, -prior.note.length - 1)
        }
        const acceptance = base ? base + '\n' + supplement : supplement
        if (acceptance === t.acceptance) return t
        if (acceptance.length > 16000) throw Error('验收标准合计不能超过 16000 字')
        t.acceptance = acceptance
        log(t, 'criteria', supplement, author)
        t.history.at(-1)!.session = c.session
        return t
      }
      if (c.event === 'stage') advanceStage(t, c.note.trim(), c.steps)
      if (c.event === 'checkpoint') {
        const step = t.steps?.find(s => s.title === t.stage)
        requireState(!!step?.review && !step.approved)
        t.checkpoint = true
      }
      if (c.event === 'question' || c.event === 'checkpoint') {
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
        if (c.event === 'skipped' && !c.author) throw Error('跳过需要原会话用户授权')
        if (c.event === 'discussed' || c.event === 'requested') {
          const summary = t.pending ?? t.discussion
          if (c.event === 'discussed') {
            t.discussion = summary
            delete t.pending
            setProgress(t, 'discussing')
          } else {
            t.pending = summary
            delete t.discussion
            setAttention(t, 'decision')
          }
          log(t, c.event, c.note, author)
          Object.assign(t.history.at(-1)!, { session: c.session, decisions: [item.id], revision: item.revision })
          return t
        }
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
            if (t.phase !== 'processing') setProgress(t, 'discussing')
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
            setProgress(t, 'running')
          } else {
            setProgress(t, 'tracking')
          }
        }
        return t
      }
      break
    }
    case 'edit': {
      if (t.schedule?.minutes) {
        if (!c.at || !c.minutes || !c.fields?.bot || c.fields.parent || c.version !== t.version)
          throw Error('请核对循环任务版本、负责人和时间')
        t.schedule = { ...t.schedule, at: c.at, minutes: c.minutes }
      } else requireState(editable(t) && c.minutes === undefined)
      if (t.linked?.length && c.fields?.bot !== undefined && t.bot !== c.fields.bot)
        throw Error('请先解除已有会话关联')
      const oldParent = t.parent
      if (c.fields?.acceptance !== undefined && c.fields.acceptance !== t.acceptance &&
          t.history.findLast(h => h.action === 'criteria')?.session) log(t, 'criteria', '', 'user')
      Object.assign(t, c.fields)
      if (t.parent && t.parent !== oldParent && !editable(requireTask(rows, t.parent)))
        throw Error('父任务不可编辑')
      validateGraph(rows)
      break
    }
    case 'archive':
      if (t.pending || t.discussion || t.checkpoint || inReview(t) || t.runs.at(-1)?.uncertain)
        throw Error('请先处理待决事项、验收或未核对的执行结果，再归档任务')
      requireState(!active(t) && !hasOpenRun(t) && !queued(t) && !t.schedule)
      t.archived = true
      break
    case 'restore':
      requireState(t.archived)
      t.archived = false
      break
    case 'delete':
      requireState(t.archived && !rows.some((x) => x.parent === t.id || x.followUpOf === t.id || x.depends.includes(t.id)))
      rows.splice(rows.indexOf(t), 1)
      break
    case 'reconcile': {
      const run = t.runs.at(-1)
      requireState(!!run?.uncertain && t.version === c.version && c.checked === true && t.attention === 'failed')
      delete run!.uncertain
      if (t.pending) setAttention(t, 'decision')
      else if (run!.kind === 'plan') setTodo(t)
      else setProgress(t, t.discussion ? 'discussing' : 'tracking')
      break
    }
    case 'followup':
    case 'reopen': {
      requireState(!t.schedule && !t.runs.at(-1)?.uncertain && !hasOpenRun(t))
      if (t.status === 'done') {
        requireState(c.version === t.version)
        if (c.session && !completedSessions(t).includes(c.session)) throw Error('请选择原任务会话')
        if (c.action === 'followup') {
          if (!c.session || !c.fields?.title) throw Error('请选择原会话并填写后续任务标题')
          const child = add(rows, next(), { title: c.fields.title, bot: t.bot }, author)
          child.followUpOf = t.id
          child.linked = [c.session]
          setProgress(child, 'tracking')
          log(child, 'track', '', author)
          child.history.at(-1)!.session = c.session
          return child
        }
        if (rows.some(x => x.depends.includes(t.id) && x.status !== 'cancelled'))
          throw Error('已有下游任务依赖本次交付，请创建后续任务')
        delete t.delivery
        delete t.deliveryVersion
        delete t.steps
        delete t.stage
      } else requireState(t.status === 'cancelled' && !c.session && c.action === 'reopen')
      if (t.parent && !editable(requireTask(rows, t.parent))) throw Error('请先恢复父任务或创建后续任务')
      if (c.session) {
        requireState(!blockers(rows, t).length)
        t.linked = [c.session]
        setProgress(t, 'tracking')
        log(t, 'reopen', '', author)
        log(t, 'link', '', author)
        t.history.at(-1)!.session = c.session
        return t
      }
      setTodo(t)
      break
    }
    case 'backlog':
      requireState(c.version === t.version && t.status === 'in_progress' && t.phase === 'tracking' &&
        !t.schedule && !t.pending && !t.discussion && !t.continuation && !hasOpenRun(t) && !t.runs.at(-1)?.uncertain)
      t.linked = []
      delete t.waitReason
      setTodo(t)
      break
    case 'delegate': {
      const bot = c.fields?.bot?.trim()
      if (!bot || c.version !== t.version || t.linked?.length || t.schedule || hasOpenRun(t) ||
          t.runs.at(-1)?.uncertain || !(t.status === 'todo' ||
            (t.status === 'in_progress' && t.phase === 'tracking')))
        throw Error('请核对任务版本、当前状态和会话关联')
      if (blockers(rows, t).length) throw Error('请先完成子任务和前置任务')
      t.bot = bot
      setProgress(t, 'queued')
      break
    }
    case 'take':
      requireState(t.status === 'todo' && !t.schedule && !t.linked?.length && !blockers(rows, t).length)
      t.bot = ''
      setProgress(t, 'tracking')
      break
    case 'complete':
      requireState(!t.bot && !t.schedule && !blockers(rows, t).length &&
        (t.status === 'todo' || (t.status === 'in_progress' && t.phase === 'tracking')))
      setClosed(t, 'done')
      break
    case 'cancel':
      requireState(!active(t) && !hasOpenRun(t) && !['done', 'cancelled'].includes(t.status))
      setClosed(t, 'cancelled')
      delete t.schedule
      break
    case 'pause':
    case 'resume': {
      const rule = t.schedule
      if (!rule?.minutes || c.version !== t.version || !!rule.paused !== (c.action === 'resume'))
        throw Error('请刷新循环任务后重试')
      if (c.action === 'pause') rule.paused = true
      else {
        delete rule.paused
        const now = Date.now()
        const period = rule.minutes * 60000
        if (rule.at <= now) rule.at += (Math.floor((now - rule.at) / period) + 1) * period
      }
      break
    }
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
      if (t.steps && (t.stage !== t.steps.at(-1)?.title || t.steps.some(s => s.review && !s.approved)))
        throw Error('请先完成执行计划及阶段审核')
      requireState(!t.pending && !t.discussion)
      if (active(t) || hasOpenRun(t)) {
        const run = t.runs.at(-1)
        requireState(!!c.author && run?.kind === 'work' && run.session === c.session)
        run!.end = Date.now()
      } else requireState(editable(t))
      requireState(!!c.note?.trim() && !blockers(rows, t).length && !t.schedule)
      setAttention(t, 'review')
      break
    case 'accept':
      requireState(inReview(t) && !blockers(rows, t).length)
      if (!t.delivery) throw Error('缺少交付材料，请补充后再验收')
      setClosed(t, 'done')
      break
    case 'reject':
      requireState(inReview(t) && !!c.note?.trim())
      const owner = t.history.findLast(h => h.action === 'submit')?.session ??
        (t.linked?.length === 1 ? t.linked[0] : undefined)
      if (owner && t.linked?.includes(owner)) {
        t.continuation = { session: owner, reason: 'reject' }
        setProgress(t, 'queued')
      } else if (t.linked?.length || (!t.bot &&
        t.history.findLast(h => ['take', 'delegate', 'cancel', 'reopen'].includes(h.action))?.action === 'take')) {
        setProgress(t, 'tracking')
      } else setTodo(t)
      break
    case 'comment':
      requireState(!!c.note?.trim())
      break
  }
  if (['reject', 'cancel', 'edit', 'start', 'workflow', 'delegate', 'plan'].includes(c.action)) {
    delete t.delivery
    delete t.deliveryVersion
  }
  if (['cancel', 'accept', 'archive'].includes(c.action)) {
    t.linked = []
    delete t.continuation
    delete t.waitReason
  }
  if (['cancel', 'submit', 'accept'].includes(c.action)) {
    delete t.pending
    delete t.discussion
    delete t.checkpoint
  }
  log(
    t,
    c.action === 'update' ? (c.event === 'checkpoint' ? 'question' : c.event!) : c.action,
    c.note,
    author
  )
  const event = t.history.at(-1)!
  if (!t.pending && !t.discussion) delete t.openDecisions
  if (c.action === 'reject' && t.continuation) event.session = t.continuation.session
  if (event.action === 'question') event.decisions = t.openDecisions?.map(d => d.id)
  if (c.session) event.session = c.session
  if (c.choices) event.choices = c.choices
  if (c.action === 'update' && c.worker) event.worker = c.worker
  if (c.dispatch) event.dispatch = c.dispatch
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
      task?.continuation ||
      task?.pending ||
      task?.discussion ||
      (task?.status === 'needs_me' && task.attention === 'decision') ||
      (task?.status === 'in_progress' && task.phase === 'discussing')
    )
  }
}
