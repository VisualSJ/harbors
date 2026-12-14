import type { BotRecord, TaskCommand, TaskRecord, WorkspaceInfo } from '@harbor/contracts'
import { Button, ChevronDownIcon, Modal, Select, useI18n } from '../../design-system/index.js'
import { formatLocalDatetime } from './task-view.js'

export type TaskDraft = Partial<TaskRecord> & { tagInput?: string }

export interface TaskFormModalProps {
  open: boolean
  draft?: TaskDraft
  rows: readonly TaskRecord[]
  bots: readonly BotRecord[]
  projects: readonly WorkspaceInfo[]
  busy: boolean
  error?: string
  onChange: (next: TaskDraft) => void
  onClose: () => void
  onSubmit: (action: 'create' | 'edit', command: Partial<TaskCommand>) => void
}

export function TaskFormModal({
  open,
  draft,
  rows,
  bots,
  projects,
  busy,
  error,
  onChange,
  onClose,
  onSubmit
}: TaskFormModalProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const botOptions = bots.map((b) => ({ value: b.botId, label: b.name }))
  const projectOptions = projects.map((p) => ({ value: p.workspaceId, label: p.name }))
  const title = draft?.id
    ? l('编辑任务', 'Edit task')
    : draft?.parent
      ? l('添加子任务', 'New subtask')
      : l('新建任务', 'New task')

  return (
    <Modal
      open={open && !!draft}
      size="lg"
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
            project: draft.project ?? '',
            priority: draft.priority ?? 2,
            tags: value('tags')
              .split(/[,，]/)
              .map((s) => s.trim())
              .filter(Boolean),
            due: value('due') ? Date.parse(value('due')) : null,
            parent: draft.parent ?? null,
            depends: data.getAll('depends').map(Number)
          }
        })
      }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {l('取消', 'Cancel')}
          </Button>
          <Button variant="primary" type="submit" disabled={busy}>
            {draft?.id ? l('保存更改', 'Save changes') : l('创建任务', 'Create task')}
          </Button>
        </>
      }
    >
      {draft && (
        <div className="task-grid task-grid--modal">
          <div className="task-writing">
            {error && <div role="alert">{error}</div>}
            <label>
              {l('任务标题', 'Title')}
              <input
                placeholder={l('要完成什么？', 'What needs to be done?')}
                name="title"
                required
                maxLength={160}
                value={draft.title ?? ''}
                onChange={(e) => onChange({ ...draft, title: e.target.value })}
              />
            </label>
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
            <details className="task-deps">
              <summary>
                <ChevronDownIcon size={14} />
                {l('前置任务', 'Dependencies')} · {draft.depends?.length ?? 0}
              </summary>
              {!rows.some((t) => t.id !== draft.id) && (
                <small>{l('暂无其他任务', 'No other tasks')}</small>
              )}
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
          </div>
          <div className="task-fields">
            <label>
              {l('负责人', 'Owner')}
              <Select
                disabled={!!draft.id && !!draft.linked?.length}
                value={draft.bot || '-'}
                options={[{ value: '-', label: l('未分配', 'Unassigned') }, ...botOptions]}
                onValueChange={(v) => onChange({ ...draft, bot: v === '-' ? '' : v })}
              />
            </label>
            <label>
              {l('项目', 'Project')}
              <Select
                value={draft.project || '-'}
                options={[{ value: '-', label: l('无项目', 'None') }, ...projectOptions]}
                onValueChange={(v) => onChange({ ...draft, project: v === '-' ? '' : v })}
              />
            </label>
            <label>
              {l('优先级', 'Priority')}
              <Select
                value={String(draft.priority ?? 2)}
                options={[0, 1, 2, 3].map((n) => ({ value: String(n), label: 'P' + n }))}
                onValueChange={(v) => onChange({ ...draft, priority: Number(v) })}
              />
            </label>
            <label>
              {l('截止时间', 'Due')}
              <input
                name="due"
                type="datetime-local"
                defaultValue={formatLocalDatetime(draft.due)}
                onChange={(e) =>
                  onChange({ ...draft, due: e.target.value ? Date.parse(e.target.value) : null })
                }
              />
            </label>
            <label>
              {l('标签，逗号分隔', 'Tags, comma separated')}
              <input
                name="tags"
                value={draft.tagInput ?? draft.tags?.join(', ') ?? ''}
                onChange={(e) => onChange({ ...draft, tagInput: e.target.value })}
              />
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
        </div>
      )}
    </Modal>
  )
}

export interface TaskScheduleModalProps {
  open: boolean
  repeat: boolean
  busy: boolean
  error?: string
  onRepeatChange: (repeat: boolean) => void
  onClose: () => void
  onSubmit: (at: number, minutes?: number) => void
}

export function TaskScheduleModal({
  open,
  repeat,
  busy,
  error,
  onRepeatChange,
  onClose,
  onSubmit
}: TaskScheduleModalProps) {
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
        onSubmit(
          Date.parse(String(data.get('at'))),
          repeat ? Number(data.get('minutes')) : undefined
        )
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
      <label>
        {l('重复', 'Repeat')}
        <Select
          value={repeat ? 'repeat' : 'once'}
          onValueChange={(v) => onRepeatChange(v === 'repeat')}
          options={[
            { value: 'once', label: l('仅一次', 'Once') },
            { value: 'repeat', label: l('按间隔重复', 'At intervals') }
          ]}
        />
      </label>
      {repeat && (
        <label>
          {l('间隔分钟', 'Minutes between runs')}
          <input
            type="number"
            min="1"
            max="525600"
            defaultValue={60}
            required
            name="minutes"
          />
        </label>
      )}
      {error && <div role="alert">{error}</div>}
    </Modal>
  )
}
