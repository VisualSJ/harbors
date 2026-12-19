import type { PeerHost } from '../../plugin-api/index.js'
import type { HostedTask } from '../../state-tasks/index.js'
import { useState } from 'react'
import type { TaskCommand } from '@harbor/contracts'
import { Banner, Button, ClockIcon, EmptyState, HostLabel, Modal, Select, TaskListIcon, useI18n } from '../../design-system/index.js'
import { tasks } from '../../state-tasks/index.js'
import { TaskRow } from './TaskBoard.js'
import { formatLocalDatetime, formatTaskDate, newestTaskFirst, recurringRuleId } from './task-view.js'

interface Props {
  rows: HostedTask[]
  rules: HostedTask[]
  hosts: readonly PeerHost[]
  localName?: string
  filter: string
  setFilter: (value: string) => void
  limit: number
  setLimit: (value: number) => void
  draft?: Partial<HostedTask>
  setDraft: (value?: Partial<HostedTask>) => void
  stale: (host: string) => boolean
  filtered: boolean
  reset: () => void
  active: boolean
  loaded: boolean
  refresh: (host?: string) => Promise<void>
  view: (id: number, host: string) => void
}

export function RecurringOverview({
  rows,
  rules,
  hosts,
  localName = '本机',
  filter,
  setFilter,
  limit,
  setLimit,
  draft,
  setDraft,
  stale,
  filtered,
  reset,
  active,
  loaded,
  refresh,
  view
}: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const choices = hosts.filter((h) => !stale(h.id))
  const unavailable = (id = '') => stale(id) || (!!id && !choices.some((h) => h.id === id))
  const name = (id?: string) => (id ? (hosts.find((h) => h.id === id)?.name ?? l('离线', 'Offline')) : localName)
  const key = (t: HostedTask) => (t.host ?? '') + ':' + recurringRuleId(t)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const runs = rows.filter((t) => !t.schedule?.minutes).sort(newestTaskFirst)
  const openRuns = runs.filter((t) => !t.archived && t.status !== 'done' && t.status !== 'cancelled')
  const visible =
    filter === 'all' ? runs : filter === 'open' ? openRuns : runs.filter((t) => key(t) === filter)

  async function save(command: TaskCommand, host = draft?.host ?? '') {
    if (busy) return
    if (unavailable(host)) {
      setError(l('目标主机不可用', 'Host unavailable'))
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
      <h3>
        <ClockIcon size={18} aria-hidden />
        {l('循环规则', 'Schedules')} <b>{rules.length}</b>
      </h3>
      {!draft && error && <Banner variant="danger">{error}</Banner>}
      {loaded && !rules.length && (
        <EmptyState
          compact
          icon={<ClockIcon size={22} />}
          title={filtered ? l('没有符合条件的循环规则', 'No matching schedules') : l('暂无循环规则', 'No schedules yet')}
          description={!filtered ? l('点击「＋」设置周期生成个人待办的间隔。', 'Use + to set a recurring personal to-do interval.') : undefined}
          actions={filtered ? <Button onClick={reset}>{l('清除筛选', 'Clear filters')}</Button> : undefined}
        />
      )}
      {rules.map((rule) => {
        const schedule = rule.schedule!
        const offline = unavailable(rule.host)
        return (
          <div className="task-bar recurring-rule" key={key(rule)}>
            <div>
              <strong>{rule.title}</strong>
              <small>
                {hosts.length > 0 && <HostLabel name={name(rule.host)} />}
                {l('每 ', 'Every ')}
                {schedule.minutes}
                {l(' 分钟', ' min')} ·{' '}
                {offline && <strong>{l('设备未连接', 'Device offline')} · </strong>}
                {schedule.paused ? l('已暂停', 'Paused') : l('下次 ', 'Next ') + formatTaskDate(schedule.at, locale)}
              </small>
            </div>
            <Button
              size="sm"
              disabled={busy || offline}
              onClick={() => {
                setDraft(rule)
                setError('')
              }}
            >
              {l('编辑', 'Edit')}
            </Button>
            <Button
              size="sm"
              disabled={busy || offline}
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
      <div className="task-bar recurring-history">
        <h3>
          <TaskListIcon size={18} aria-hidden />
          {l('生成记录', 'Generated items')} <b>{visible.length}</b>
        </h3>
        <div className="recurring-filter">
          <Select
            ariaLabel={l('筛选生成记录', 'Filter generated items')}
            value={filter}
            onValueChange={(value) => {
              setFilter(value)
              setLimit(30)
            }}
            options={[
              { value: 'all', label: l('全部记录', 'All items') },
              { value: 'open', label: l('未完成', 'Open') + ' · ' + openRuns.length },
              ...rules.map((t) => ({ value: key(t), label: name(t.host) + ' #' + t.id + ' ' + t.title }))
            ]}
          />
        </div>
      </div>
      {loaded && !visible.length && (
        <EmptyState
          compact
          title={filter === 'open' ? l('暂无未完成的生成事项', 'No open generated items') : l('暂无生成记录', 'No generated items yet')}
          actions={filter !== 'all' ? <Button onClick={() => setFilter('all')}>{l('全部记录', 'All items')}</Button> : undefined}
        />
      )}
      {visible.slice(0, limit).map((run) => (
        <TaskRow
          task={run}
          key={(run.host ?? '') + ':' + run.id}
          onSelect={view}
          owner={run.archived ? l('已归档', 'Archived') : undefined}
        >
          <small className="task-meta">
            {hosts.length > 0 && <HostLabel name={name(run.host)} />}
            {formatTaskDate(run.created, locale)}
          </small>
        </TaskRow>
      ))}
      {visible.length > limit && <Button onClick={() => setLimit(limit + 30)}>{l('加载更多', 'Load more')}</Button>}
      <Modal
        open={active && !!draft}
        size="sm"
        className="hb-tasks task-schedule"
        title={draft?.id ? l('编辑循环规则', 'Edit recurring rule') : l('新建循环规则', 'New recurring rule')}
        onClose={() => {
          if (!busy) {
            setDraft(undefined)
            setError('')
          }
        }}
        onSubmit={(e) => {
          e.preventDefault()
          if (!draft) return
          const data = new FormData(e.currentTarget)
          void save({
            action: draft.id ? 'edit' : 'create',
            id: draft.id,
            version: draft.version,
            fields: {
              title: String(data.get('title')),
              description: String(data.get('description'))
            },
            at: Date.parse(String(data.get('at'))),
            minutes: Number(data.get('minutes'))
          })
        }}
        footer={
          <Button type="submit" variant="primary" disabled={busy || unavailable(draft?.host)}>
            {l('保存', 'Save')}
          </Button>
        }
      >
        {draft && (
          <>
            {hosts.length > 0 && (
              <label>
                {l('所属主机', 'Host')}
                <Select
                  value={draft.host || 'local'}
                  disabled={!!draft.id || busy}
                  options={[
                    { value: 'local', label: localName },
                    ...(draft.host && !choices.some((h) => h.id === draft.host)
                      ? [{ value: draft.host, label: l('远程 · 离线，请选择主机', 'Remote offline · select a host'), disabled: true }]
                      : []),
                    ...choices.map((h) => ({ value: h.id, label: h.name }))
                  ]}
                  onValueChange={(v) => setDraft({ ...draft, host: v === 'local' ? '' : v })}
                />
              </label>
            )}
            <label>
              {l('名称', 'Name')}
              <input required name="title" maxLength={160} defaultValue={draft.title} />
            </label>
            <label>
              {l('事项说明', 'Description')}
              <textarea
                name="description"
                rows={4}
                maxLength={16000}
                defaultValue={draft.description}
              />
            </label>
            <label>
              {l('下次生成时间', 'Next occurrence')}
              <input
                type="datetime-local"
                required
                name="at"
                defaultValue={formatLocalDatetime(draft.schedule?.at)}
              />
            </label>
            <label>
              {l('间隔分钟', 'Minutes between occurrences')}
              <input
                type="number"
                min="1"
                max="525600"
                required
                name="minutes"
                defaultValue={draft.schedule?.minutes}
              />
            </label>
            {unavailable(draft.host) && <Banner variant="warning">{l('设备未连接', 'Device offline')}</Banner>}
            {error && <Banner variant="danger">{error}</Banner>}
          </>
        )}
      </Modal>
    </div>
  )
}
