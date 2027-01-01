import { useState } from 'react'
import { managedTaskDecision, resourceHost, type TaskApproval, type TaskApprovalChanges } from '@harbor/contracts'
import { Badge, useI18n, useT } from '../../design-system/index.js'
import { useTaskApprovals } from '../../state-agents/index.js'
import { ShieldIcon } from './chat-helpers.js'

const editable = ['title', 'description', 'acceptance', 'timeOfDay'] as const
type Field = typeof editable[number]
type Draft = { original: TaskApproval['command']; values: TaskApprovalChanges }

function originalValue(command: TaskApproval['command'], key: Field) {
  return key === 'timeOfDay' ? command.recurrence?.timeOfDay : command.fields?.[key]
}

function previewChanges({ original, values }: Draft) {
  const changes: TaskApprovalChanges = {}
  for (const key of editable) {
    const before = originalValue(original, key)
    const value = values[key]
    if (before === undefined || value === undefined) continue
    const after = key === 'title' ? value.trim() : value
    if (before !== after) changes[key] = after
  }
  const { timeOfDay, ...fields } = changes
  const command = { ...original }
  if (Object.keys(fields).length) command.fields = { ...original.fields, ...fields }
  if (original.recurrence && timeOfDay !== undefined) command.recurrence = { ...original.recurrence, timeOfDay }
  return { command, changes }
}

export function TaskApprovalDock({ sessionId, active }: { sessionId: string; active: boolean }) {
  // Keep drafts outside the polling snapshot, including during reconnect.
  const [drafts, setDrafts] = useState(new Map<string, Draft>())
  function updateDraft(key: string, draft?: Draft) {
    setDrafts(previous => {
      const next = new Map(previous)
      if (draft) next.set(key, draft)
      else next.delete(key)
      return next
    })
  }
  const { feed, decide } = useTaskApprovals(sessionId, active)
  const { locale } = useI18n()
  const t = useT()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  if (!feed?.rows.length) return null
  const date = (ms: number) => new Date(ms).toLocaleString(locale)
  const labels = {
    pending: l('待确认', 'Pending'), applied: l('已执行', 'Applied'), denied: l('已拒绝', 'Denied'),
    failed: l('执行失败', 'Failed'), expired: l('已过期', 'Expired')
  }
  const fieldNames = {
    title: l('标题', 'Title'), description: l('描述', 'Description'),
    acceptance: l('验收标准', 'Acceptance criteria'), timeOfDay: l('执行时间', 'Time of day')
  }
  const pending = feed.rows.filter(row => row.status === 'pending')
  const receipts = feed.rows.filter(row => row.status !== 'pending').sort((a, b) => b.createdAt - a.createdAt)
  const latest = receipts.find(row => row.requestId === feed.lastDecision) ?? receipts[0]
  function details(row: TaskApproval) {
    return <>
      <div>{resourceHost(sessionId) || l('本机', 'Local')} · {row.requestId}</div>
      <div>{l('申请时间', 'Requested')} {date(row.createdAt)} · {l('到期时间', 'Expires')} {date(row.expiresAt)}</div>
      <pre className="hb-chat__approval-preview">{JSON.stringify(row.command, null, 2)}</pre>
    </>
  }
  function receipt(row: TaskApproval) {
    return <>{labels[row.status]} · {row.targetTitle ?? row.command.fields?.title} · {row.taskId ?? row.command.id}
      {row.version !== undefined && <> · v{row.version}</>}
      {row.paused && <> · {l('已暂停', 'Paused')}</>}
      {row.nextRunAt !== undefined && <> · {l('下次执行', 'Next run')} {date(row.nextRunAt)}</>}
      {row.error && <> · {row.error}</>}
    </>
  }
  return (
    <div className="hb-chat__approval-dock hb-chat__task-approvals" role="region" aria-label={l('任务确认', 'Task approvals')}>
      {feed.error && <div role="alert">{feed.error}</div>}
      {pending.map(row => {
        const key = JSON.stringify([sessionId, row.requestId])
        const draft = drafts.get(key)
        const preview = draft && previewChanges(draft)
        const command = preview?.command ?? row.command
        const stale = draft && JSON.stringify(draft.original) !== JSON.stringify(row.command)
        const fields = editable.filter(name => originalValue(command, name) !== undefined)
        const expired = row.expiresAt <= Date.now()
        const disabled = !feed.ready || !!feed.busy || expired
        const valid = managedTaskDecision(row.command) === 'confirm'
        const invalid = !!draft && managedTaskDecision(command) !== 'confirm'
        const edit = command.action === 'edit'
        const scheduled = !!command.recurrence || command.at !== undefined || command.minutes !== undefined
        const bot = command.fields?.assigneeBotId === undefined ? row.targetBotId : command.fields.assigneeBotId
        const rule = command.recurrence
        const count = command.fields?.acceptance?.split(/\r?\n/).filter(line => line.trim()).length
        const action = edit ? l('修改任务', 'Edit task') : command.action === 'create'
          ? l('创建定时任务', 'Create scheduled task') : l('调整任务排期', 'Schedule task')
        return (
          <div key={key} className="hb-chat__approval-card">
            <div className="hb-chat__approval-header">
              <div className="hb-chat__approval-heading">
                <span className="hb-chat__approval-icon"><ShieldIcon /></span>
                <Badge variant="warning">{expired ? labels.expired : labels.pending}</Badge>
                <strong>{valid ? action : l('不支持的申请', 'Unsupported request')}</strong>
              </div>
              {!draft && <div className="hb-chat__approval-actions">
                {valid && fields.length > 0 && <v-button type="button" className="hb-btn hb-btn--ghost hb-btn--sm hb-chat__approval-edit" size="sm"
                  disabled={disabled} onClick={() => updateDraft(key, { original: row.command, values: {} })}>{l('修改', 'Edit')}</v-button>}
                <v-button type="button" className="hb-btn hb-btn--ghost hb-btn--sm hb-chat__deny-btn" size="sm"
                  disabled={disabled} onClick={() => decide(row, 'deny')}>{t('chat.deny')}</v-button>
                {valid && <v-button type="button" className="hb-btn hb-btn--primary hb-btn--sm" size="sm"
                  disabled={disabled} onClick={() => decide(row, 'allow')}>{l('允许并执行', 'Allow and apply')}</v-button>}
              </div>}
            </div>
            {draft && <div className="hb-chat__approval-fields" onPaste={event => event.stopPropagation()}>
              {fields.map(name => {
                const props = {
                  name, disabled: !!feed.busy || expired, value: draft.values[name] ?? originalValue(command, name),
                  onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
                    updateDraft(key, { ...draft, values: { ...draft.values, [name]: event.currentTarget.value } })
                }
                return <label key={name}>{fieldNames[name]}
                  {name === 'description' || name === 'acceptance'
                    ? <textarea {...props} rows={3} maxLength={16000} />
                    : <input {...props} type={name === 'title' ? 'text' : 'time'} maxLength={160} required />}
                </label>
              })}
              <strong>{l('修改后预览', 'Preview changes')}</strong>
            </div>}
            <strong>{row.targetTitle ?? command.fields?.title ?? command.id}
              {row.taskId && <> · {row.taskId}</>}
              {row.version !== undefined && <> · v{row.version}</>}
            </strong>
            {scheduled && <div>{bot || l('个人待办', 'Personal reminder')}
              {rule && <> · {rule.frequency === 'daily' ? l('每天', 'Daily') : rule.frequency ?? rule.mode} {rule.timeOfDay} {rule.timeZone}</>}
            </div>}
            {count !== undefined && <div>{l('检查清单', 'Checklist')} · {count}</div>}
            {row.paused && <div>{l('修改后仍保持暂停', 'Schedule remains paused')}</div>}
            {(rule || command.minutes) && row.targetDue !== undefined &&
              <div>{l('循环将清除截止时间', 'Recurrence clears the due date')} {date(row.targetDue)}</div>}
            {valid && <div>{edit && !scheduled
              ? l('确认后立即写入以下字段，覆盖原值。', 'Approval immediately overwrites the listed fields.')
              : l('确认后排期生效，Bot 可按默认权限自动执行，无需逐次确认。', 'The schedule takes effect immediately. The Bot may run automatically with its default permissions.')}</div>}
            {command.at !== undefined && <div>{l('计划时间', 'Scheduled for')} {date(command.at)}</div>}
            {details({ ...row, command })}
            {draft && <>
              {stale ? <div role="alert">{l('原申请已变化，请取消修改后重新核对。', 'Request changed. Cancel edits and review again.')}</div>
                : invalid && <div role="alert">{l('请检查标题和执行时间。', 'Check the title and time of day.')}</div>}
              <div className="hb-chat__approval-actions">
                <v-button type="button" className="hb-btn hb-btn--ghost hb-btn--sm hb-chat__approval-cancel" size="sm"
                  disabled={!!feed.busy} onClick={() => updateDraft(key)}>{l('取消修改', 'Cancel edits')}</v-button>
                <v-button type="button" className="hb-btn hb-btn--primary hb-btn--sm" size="sm"
                  disabled={disabled || stale || invalid || !valid}
                  onClick={() => {
                    if (!stale && valid && !invalid) decide(row, 'allow', preview?.changes)
                  }}>{l('确认并执行', 'Confirm and apply')}</v-button>
              </div>
            </>}
          </div>
        )
      })}
      {latest && <details>
        <summary>{l('任务回执', 'Task receipts')} ({receipts.length}) · {receipt(latest)}</summary>
        {receipts.map(row => (
          <details key={row.requestId} className="hb-chat__approval-card">
            <summary>{receipt(row)}</summary>
            {details(row)}
          </details>
        ))}
      </details>}
    </div>
  )
}
