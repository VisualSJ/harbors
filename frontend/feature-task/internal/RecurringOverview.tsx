import { resourceHost } from '@harbor/contracts'
import type { TaskHost } from '../../plugin-api/index.js'
import type { HostedTask } from '../../state-tasks/index.js'
import { useState } from 'react'
import type { BotRecord, TaskCommand, WorkspaceInfo } from '@harbor/contracts'
import { Button, ClockIcon, Modal, PlusIcon, Select, useI18n } from '../../design-system/index.js'
import { tasks } from '../../state-tasks/index.js'
import { TaskStatusBadge } from './TaskBoard.js'
import { formatLocalDatetime, formatTaskDate, newestTaskFirst, recurringRuleId } from './task-view.js'

interface Props {
  rows: HostedTask[]
  hosts: readonly TaskHost[]
  localName?: string
  initialHost: string
  bots: readonly BotRecord[]
  projects: readonly WorkspaceInfo[]
  active: boolean
  loaded: boolean
  refresh: (host?: string) => Promise<void>
  view: (id: number, host: string) => void
}

export function RecurringOverview({
  rows,
  hosts,
  localName = '本机',
  initialHost,
  bots,
  projects,
  active,
  loaded,
  refresh,
  view
}: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [draft, setDraft] = useState<Partial<HostedTask>>()
  const choices = hosts
  const name = (id?: string) => (id ? (choices.find((h) => h.id === id)?.name ?? '远程 · 离线') : localName)
  const key = (t: HostedTask) => (t.host ?? '') + ':' + recurringRuleId(t)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('all')
  const [limit, setLimit] = useState(30)
  const rules = rows.filter((t) => t.schedule?.minutes).sort(newestTaskFirst)
  const runs = rows.filter((t) => !t.schedule?.minutes).sort(newestTaskFirst)
  const attention = runs.filter((t) => !t.archived && t.status === 'needs_me')
  const visible =
    filter === 'all' ? runs : filter === 'attention' ? attention : runs.filter((t) => key(t) === filter)

  async function save(command: TaskCommand, host = draft?.host ?? '') {
    if (busy) return
    if (host && !choices.some((h) => h.id === host)) {
      setError('目标主机不可用')
      return
    }
    setBusy(true)
    setError('')
    const result = await tasks.change(command, host)
    if (result.ok) setDraft(undefined)
    else setError(result.error.message)
    await refresh(host)
    setBusy(false)
  }

  return (
    <div className="recurring-overview" data-plugin-busy={busy || undefined}>
      <div className="task-bar">
        <h3>
          {l('循环规则', 'Schedules')} · {rules.length}
        </h3>
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => {
            setError('')
            setDraft({
              host: initialHost,
              schedule: { at: Date.now() + 60000, minutes: 20 }
            })
          }}
        >
          <PlusIcon size={15} />
          {l('新建循环任务', 'New recurring task')}
        </Button>
      </div>
      {!draft && error && <div role="alert">{error}</div>}
      {loaded && !rules.length && (
        <p>
          {l(
            '选择 Bot 和执行间隔，例如每 20 分钟巡检一次。',
            'Choose a Bot and interval for recurring work.'
          )}
        </p>
      )}
      {rules.map((rule) => {
        const schedule = rule.schedule!
        return (
          <div className="task-bar recurring-rule" key={key(rule)}>
            <ClockIcon size={16} />
            <div>
              <strong>
                {rule.title} {hosts.length > 0 && ' · ' + name(rule.host)}
              </strong>
              <small>
                {bots.find((b) => b.botId === rule.bot)?.name ?? rule.bot} · {l('每 ', 'Every ')}
                {schedule.minutes}
                {l(' 分钟', ' min')} ·{' '}
                {schedule.paused ? l('已暂停', 'Paused') : l('下次 ', 'Next ') + formatTaskDate(schedule.at)}
              </small>
            </div>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                setDraft(rule)
                setError('')
              }}
            >
              {l('编辑', 'Edit')}
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void save(
                  {
                    action: schedule.paused ? 'resume' : 'pause',
                    id: rule.id,
                    version: rule.version
                  },
                  rule.host
                )
              }
            >
              {schedule.paused ? l('恢复', 'Resume') : l('暂停', 'Pause')}
            </Button>
          </div>
        )
      })}
      <div className="task-bar">
        <h3>
          {l('执行记录', 'Run history')} · {visible.length}
        </h3>
        <div className="recurring-filter">
          <Select
            ariaLabel={l('筛选执行记录', 'Filter runs')}
            value={filter}
            onValueChange={(value) => {
              setFilter(value)
              setLimit(30)
            }}
            options={[
              { value: 'all', label: l('全部记录', 'All runs') },
              { value: 'attention', label: l('待我关注', 'Needs me') + ' · ' + attention.length },
              ...rules.map((t) => ({ value: key(t), label: name(t.host) + ' #' + t.id + ' ' + t.title }))
            ]}
          />
        </div>
      </div>
      {attention.length > 0 && filter !== 'attention' && (
        <Button variant="ghost" onClick={() => setFilter('attention')}>
          {l('待我关注', 'Needs me')} · {attention.length}
        </Button>
      )}
      {loaded && !visible.length && <p>{l('暂无执行记录', 'No runs yet')}</p>}
      {visible.slice(0, limit).map((run) => (
        <button
          className="task-card"
          key={(run.host ?? '') + ':' + run.id}
          onClick={() => view(run.id, run.host ?? '')}
        >
          <span className="task-copy">
            <b>{run.title}</b>
            <small>
              {hosts.length > 0 && name(run.host) + ' · '}#{run.id} · {formatTaskDate(run.created)}
            </small>
          </span>
          {run.archived && <small>{l('已归档', 'Archived')}</small>}
          <TaskStatusBadge task={run} />
        </button>
      ))}
      {visible.length > limit && (
        <Button onClick={() => setLimit(limit + 30)}>{l('加载更多', 'Load more')}</Button>
      )}
      <Modal
        open={active && !!draft}
        size="sm"
        className="hb-tasks task-schedule"
        title={draft?.id ? l('编辑循环任务', 'Edit recurring task') : l('新建循环任务', 'New recurring task')}
        onClose={() => {
          if (!busy) {
            setDraft(undefined)
            setError('')
          }
        }}
        onSubmit={(e) => {
          e.preventDefault()
          if (!draft) return
          if (!draft.bot) return setError(l('请选择 Bot', 'Select a Bot'))
          const data = new FormData(e.currentTarget)
          void save({
            action: draft.id ? 'edit' : 'create',
            id: draft.id,
            version: draft.version,
            fields: {
              bot: draft.bot,
              project: draft.project ?? '',
              title: String(data.get('title')),
              description: String(data.get('description'))
            },
            at: Date.parse(String(data.get('at'))),
            minutes: Number(data.get('minutes'))
          })
        }}
        footer={
          <Button type="submit" variant="primary" disabled={busy}>
            {l('保存', 'Save')}
          </Button>
        }
      >
        {draft && (
          <>
            <label>
              执行主机
              <Select
                value={draft.host || 'local'}
                disabled={!!draft.id || busy}
                options={[
                  { value: 'local', label: localName },
                  ...(draft.host && !choices.some((h) => h.id === draft.host)
                    ? [{ value: draft.host, label: '远程 · 离线，请选择主机', disabled: true }]
                    : []),
                  ...choices.map((h) => ({ value: h.id, label: h.name }))
                ]}
                onValueChange={(v) =>
                  setDraft({ ...draft, host: v === 'local' ? '' : v, project: '', bot: '' })
                }
              />
            </label>
            <label>
              {l('名称', 'Name')}
              <input required name="title" maxLength={160} defaultValue={draft.title} />
            </label>
            <label>
              {l('执行指令', 'Instructions')}
              <textarea
                required
                name="description"
                rows={4}
                maxLength={16000}
                defaultValue={draft.description}
              />
            </label>
            <label>
              Bot
              <Select
                value={draft.bot || '-'}
                onValueChange={(bot) => setDraft({ ...draft, bot: bot === '-' ? '' : bot })}
                options={[
                  { value: '-', label: l('请选择 Bot', 'Select a Bot') },
                  ...bots
                    .filter((b) => resourceHost(b.botId) === (draft.host ?? ''))
                    .map((b) => ({ value: b.botId, label: b.name }))
                ]}
              />
            </label>
            <label>
              {l('项目', 'Project')}
              <Select
                value={draft.project || '-'}
                onValueChange={(project) => setDraft({ ...draft, project: project === '-' ? '' : project })}
                options={[
                  { value: '-', label: l('无项目', 'None') },
                  ...projects
                    .filter((p) => resourceHost(p.workspaceId) === (draft.host ?? ''))
                    .map((p) => ({ value: p.workspaceId, label: p.name }))
                ]}
              />
            </label>
            <label>
              {l('下次执行', 'Next run')}
              <input
                type="datetime-local"
                required
                name="at"
                defaultValue={formatLocalDatetime(draft.schedule?.at)}
              />
            </label>
            <label>
              {l('间隔分钟', 'Minutes between runs')}
              <input
                type="number"
                min="1"
                max="525600"
                required
                name="minutes"
                defaultValue={draft.schedule?.minutes}
              />
            </label>
            {error && <div role="alert">{error}</div>}
          </>
        )}
      </Modal>
    </div>
  )
}
