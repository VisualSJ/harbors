import { useState } from 'react'
import type { BotRecord, TaskCommand, TaskRecord } from '@harbor/contracts'
import { Banner, Button, ChevronDownIcon, Modal, Select, useI18n } from '../../design-system/index.js'
import { formatLocalDatetime } from './task-view.js'

export type TaskDraft = Partial<TaskRecord> & { tagInput?: string }

export interface TaskFormModalProps {
  hostField?: import('react').ReactNode
  open: boolean
  draft?: TaskDraft
  rows: readonly TaskRecord[]
  bots: readonly Pick<BotRecord, 'botId' | 'name'>[]
  busy: boolean
  error?: string
  onChange: (next: TaskDraft) => void
  onClose: () => void
  onSubmit: (action: 'create' | 'edit', command: Partial<TaskCommand>, again?: boolean) => void
}

export function TaskFormModal({
  open,
  hostField,
  draft,
  rows,
  bots,
  busy,
  error,
  onChange,
  onClose,
  onSubmit
}: TaskFormModalProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const botOptions = bots.map((b) => ({ value: b.botId, label: b.name }))
  const title = draft?.id
    ? l('编辑任务', 'Edit task')
    : draft?.parent
      ? l('添加子任务', 'New subtask')
      : l('新建任务', 'New task')

  return (
    <Modal
      open={open && !!draft}
      size="md"
      className="hb-tasks task-form-modal"
      title={title}
      onClose={() => {
        if (!busy) onClose()
      }}
      onSubmit={(e) => {
        e.preventDefault()
        if (!draft) return
        const data = new FormData(e.currentTarget)
        const value = (k: string) => String(data.get(k) ?? '').trim()
        onSubmit(draft.id ? 'edit' : 'create', {
          id: draft.id,
          version: draft.version,
          fields: {
            title: value('title'),
            description: value('description'),
            acceptance: value('acceptance'),
            bot: draft.bot ?? '',
            priority: draft.priority ?? 2,
            tags: value('tags')
              .split(/[,，]/)
              .map((s) => s.trim())
              .filter(Boolean),
            source: String(data.get('source') ?? ''),
            planned: value('planned') || null,
            due: value('due') ? Date.parse(value('due')) : null,
            parent: draft.parent ?? null,
            depends: data.getAll('depends').map(Number)
          }
        }, (e.nativeEvent as SubmitEvent).submitter?.getAttribute('name') === 'again-submit')
      }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {l('取消', 'Cancel')}
          </Button>
          <Button variant="primary" type="submit" disabled={busy}>
            {draft?.id ? l('保存更改', 'Save changes') : l('创建任务', 'Create task')}
          </Button>
          {!draft?.id && !draft?.parent && <Button variant="secondary" type="submit" name="again-submit" disabled={busy}
            onClick={e => e.currentTarget.form?.querySelector<HTMLInputElement>('input[name=title]')?.focus()}>
            {l('创建并继续', 'Save and add another')}
          </Button>}
        </>
      }
    >
      {draft && (
        <div className="task-writing task-create">
          {error && <Banner variant="danger">{error}</Banner>}
          <label>
            {l('任务标题', 'Title')}
            <input
              placeholder={l('要完成什么？', 'What needs to be done?')}
              autoFocus
              onKeyDown={e => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                e.preventDefault()
                const form = e.currentTarget.form!
                const again = (e.ctrlKey || e.metaKey) && form.querySelector<HTMLButtonElement>('button[name=again-submit]')
                form.requestSubmit(again || undefined)
              }}
              name="title"
              required
              maxLength={160}
              value={draft.title ?? ''}
              onChange={(e) => onChange({ ...draft, title: e.target.value })}
            />
          </label>
          <details className="task-more" open={!!(draft.id || draft.description || draft.acceptance)}>
            <summary><ChevronDownIcon size={14} />{l('描述与验收标准', 'Description and acceptance criteria')}</summary>
            <label>
              {l('需求描述', 'Description')}
              <textarea
                rows={4}
                placeholder={l('写下目标和背景…', 'Describe the goal…')}
                name="description"
                value={draft.description ?? ''}
                onChange={(e) => onChange({ ...draft, description: e.target.value })}
              />
            </label>
            <label>
              {l('验收标准', 'Acceptance criteria')}
              <textarea
                rows={3}
                placeholder={l('每行一条验收标准…', 'One criterion per line…')}
                name="acceptance"
                value={draft.acceptance ?? ''}
                onChange={(e) => onChange({ ...draft, acceptance: e.target.value })}
              />
            </label>
          </details>
          {hostField}
          <div className="task-quick">
            <label>
              {l('优先级', 'Priority')}
              <Select
                value={String(draft.priority ?? 2)}
                options={[0, 1, 2, 3].map((n) => ({ value: String(n), label: 'P' + n }))}
                onValueChange={(v) => onChange({ ...draft, priority: Number(v) })}
              />
            </label>
            <label>
              {l('计划日期', 'Planned day')}
              <input type="date" name="planned" value={draft.planned ?? ''}
                onChange={e => onChange({ ...draft, planned: e.target.value || null })} />
              <small>{l('仅用于安排，不会自动启动。', 'For planning only. Does not start work.')}</small>
            </label>
            <label>
              {l('截止时间', 'Due')}
              <input
                name="due"
                type="datetime-local"
                value={formatLocalDatetime(draft.due)}
                onChange={(e) => onChange({ ...draft, due: e.target.value ? Date.parse(e.target.value) : null })}
              />
            </label>
          </div>
          <details
            className="task-more"
            open={!!(draft.source || draft.bot || draft.parent || draft.depends?.length || draft.tags?.length)}
          >
            <summary>
              <ChevronDownIcon size={14} />
              {l('更多属性', 'More properties')}
            </summary>
            <div className="task-options">
              {(draft.bot || (draft.id && draft.status === 'todo' && bots.length > 0)) && (
                <label>
                  {l('执行人', 'Assignee')}
                  <Select
                    disabled={!!draft.linked?.length}
                    value={draft.bot || '-'}
                    options={[{ value: '-', label: l('未分配', 'Unassigned') }, ...botOptions]}
                    onValueChange={(v) => onChange({ ...draft, bot: v === '-' ? '' : v })}
                  />
                  <small>{l('仅设置执行人，不会自动启动。', 'Assigns without starting.')}</small>
                </label>
              )}
              <label>
                {l('标签，逗号分隔', 'Tags, comma separated')}
                <input
                  name="tags"
                  value={draft.tagInput ?? draft.tags?.join(', ') ?? ''}
                  onChange={(e) => onChange({ ...draft, tagInput: e.target.value })}
                />
              </label>
              <label>
                {l('来源链接或说明', 'Source link or note')}
                <input name="source" maxLength={512} value={draft.source ?? ''}
                  onChange={e => onChange({ ...draft, source: e.target.value })} />
              </label>
              <label>
                {l('父任务', 'Parent')}
                <Select
                  value={String(draft.parent ?? '-')}
                  options={[
                    { value: '-', label: '—' },
                    ...rows
                      .filter((t) => t.id !== draft.id)
                      .map((t) => ({ value: String(t.id), label: '#' + t.id + ' ' + t.title }))
                  ]}
                  onValueChange={(v) => onChange({ ...draft, parent: v === '-' ? null : Number(v) })}
                />
              </label>
            </div>
            <details className="task-deps">
              <summary>
                <ChevronDownIcon size={14} />
                {l('前置任务', 'Dependencies')} · {draft.depends?.length ?? 0}
              </summary>
              {!rows.some((t) => t.id !== draft.id) && <small>{l('暂无其他任务', 'No other tasks')}</small>}
              {rows
                .filter((t) => t.id !== draft.id)
                .map((t) => (
                  <label key={t.id}>
                    <input
                      aria-label={t.title}
                      type="checkbox"
                      name="depends"
                      value={t.id}
                      checked={draft.depends?.includes(t.id) ?? false}
                      onChange={(e) =>
                        onChange({
                          ...draft,
                          depends: e.target.checked
                            ? [...(draft.depends ?? []), t.id]
                            : draft.depends?.filter((id) => id !== t.id)
                        })
                      }
                    />{' '}
                    #{t.id} {t.title}
                  </label>
                ))}
            </details>
          </details>
        </div>
      )}
    </Modal>
  )
}

export function TaskActionModal({
  task,
  bots,
  busy,
  error,
  onClose,
  onSubmit,
  action
}: Pick<TaskFormModalProps, 'bots' | 'busy' | 'error' | 'onClose'> & {
  task: TaskRecord
  action: 'delegate' | 'submit'
  onSubmit: (command: Partial<TaskCommand>) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [bot, setBot] = useState(bots.find((b) => b.botId === task.bot)?.botId ?? '')
  const [note, setNote] = useState('')
  const [version] = useState(task.version)
  const delegate = action === 'delegate'
  const changed = version !== task.version
  return (
    <Modal
      open
      size="sm"
      className="hb-tasks task-form-modal"
      title={delegate ? l('交给 Bot', 'Assign to bot') : l('提交验收', 'Submit for review')}
      subtitle={'#' + task.id + ' · ' + task.title}
      onClose={() => {
        if (!busy) onClose()
      }}
      onSubmit={(e) => {
        e.preventDefault()
        if (busy || changed || (delegate ? !bot : !note.trim())) return
        onSubmit({ version, note: note.trim(), ...(delegate && { fields: { bot } }) })
      }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {l('取消', 'Cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || changed || (delegate ? !bot : !note.trim())}>
            {delegate ? l('确认执行', 'Assign and start') : l('提交验收', 'Submit for review')}
          </Button>
        </>
      }
    >
      <div className="task-writing">
        {changed && (
          <Banner variant="warning">
            {l('任务已更新，请重新打开后核对。', 'Task changed. Reopen to review.')}
          </Banner>
        )}
        {error && <Banner variant="danger">{error}</Banner>}
        {delegate && (
          <>
            {bots.length ? (
              <label>
                {l('当前主机的 Bot', 'Bot on this host')}
                <Select
                  value={bot}
                  placeholder={l('选择 Bot', 'Select a bot')}
                  onValueChange={setBot}
                  options={bots.map((b) => ({ value: b.botId, label: b.name }))}
                />
              </label>
            ) : (
              <Banner variant="warning">
                {l('当前主机没有 Bot，请先创建。', 'Create a bot on this host first.')}
              </Banner>
            )}
          </>
        )}
        <label>
          {delegate
            ? l('补充执行要求（可选）', 'Additional instructions (optional)')
            : l('交付说明', 'Delivery summary')}
          <textarea
            rows={4}
            required={!delegate}
            value={note}
            maxLength={16000}
            onChange={(e) => setNote(e.target.value)}
            placeholder={
              delegate
                ? l('补充背景、限制或注意事项…', 'Add context or constraints…')
                : l('完成了什么？如何核对结果？', 'What changed and how can it be verified?')
            }
          />
        </label>
      </div>
    </Modal>
  )
}

export interface TaskScheduleModalProps {
  open: boolean
  busy: boolean
  error?: string
  onClose: () => void
  onSubmit: (at: number) => void
}

export function TaskScheduleModal({ open, busy, error, onClose, onSubmit }: TaskScheduleModalProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  return (
    <Modal
      open={open}
      className="hb-tasks task-schedule"
      size="sm"
      title={l('设置定时', 'Schedule task')}
      onClose={() => {
        if (!busy) onClose()
      }}
      onSubmit={(e) => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        onSubmit(Date.parse(String(data.get('at'))))
      }}
      footer={
        <Button variant="primary" type="submit" disabled={busy}>
          {l('设置定时', 'Schedule')}
        </Button>
      }
    >
      <label>
        {l('开始时间', 'Start')}
        <input type="datetime-local" required name="at" />
      </label>
      {error && <Banner variant="danger">{error}</Banner>}
    </Modal>
  )
}
