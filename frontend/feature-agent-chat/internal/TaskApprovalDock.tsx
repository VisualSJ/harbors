import { managedTaskDecision, resourceHost, type TaskApproval } from '@harbor/contracts'
import { Badge, useI18n, useT } from '../../design-system/index.js'
import { useTaskApprovals } from '../../state-agents/index.js'
import { ShieldIcon } from './chat-helpers.js'

export function TaskApprovalDock({ sessionId, active }: { sessionId: string; active: boolean }) {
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
        const { command } = row
        const expired = row.expiresAt <= Date.now()
        const disabled = !feed.ready || !!feed.busy || expired
        const valid = managedTaskDecision(command) === 'confirm'
        const edit = command.action === 'edit'
        const scheduled = !!command.recurrence || command.at !== undefined || command.minutes !== undefined
        const bot = command.fields?.assigneeBotId === undefined ? row.targetBotId : command.fields.assigneeBotId
        const rule = command.recurrence
        const count = command.fields?.acceptance?.split(/\r?\n/).filter(line => line.trim()).length
        const action = edit ? l('修改任务', 'Edit task') : command.action === 'create'
          ? l('创建定时任务', 'Create scheduled task') : l('调整任务排期', 'Schedule task')
        return (
          <div key={row.requestId} className="hb-chat__approval-card">
            <div className="hb-chat__approval-header">
              <div className="hb-chat__approval-heading">
                <span className="hb-chat__approval-icon"><ShieldIcon /></span>
                <Badge variant="warning">{expired ? labels.expired : labels.pending}</Badge>
                <strong>{valid ? action : l('不支持的申请', 'Unsupported request')}</strong>
              </div>
              <div className="hb-chat__approval-actions">
                <v-button type="button" className="hb-btn hb-btn--ghost hb-btn--sm hb-chat__deny-btn" size="sm"
                  disabled={disabled} onClick={() => decide(row, 'deny')}>{t('chat.deny')}</v-button>
                {valid && <v-button type="button" className="hb-btn hb-btn--primary hb-btn--sm" size="sm"
                  disabled={disabled} onClick={() => decide(row, 'allow')}>{l('允许并执行', 'Allow and apply')}</v-button>}
              </div>
            </div>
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
            {details(row)}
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
