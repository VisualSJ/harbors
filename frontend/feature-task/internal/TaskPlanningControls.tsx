import { useEffect, useRef, useState } from 'react'
import { Button, ClockIcon, CloseIcon, PlusIcon, useI18n } from '../../design-system/index.js'
import { localDay } from './task-planning.js'

export function QuickCapture({
  title,
  setTitle,
  host,
  busy,
  create
}: {
  title: string
  setTitle: (title: string) => void
  host?: string
  busy: boolean
  create: (title: string) => Promise<boolean>
}) {
  const { locale } = useI18n()
  const input = useRef<HTMLInputElement>(null)
  const label = locale === 'zh' ? '快速添加任务' : 'Quick add task'
  return (
    <form
      className="task-capture"
      onSubmit={async (e) => {
        e.preventDefault()
        if (!title.trim() || busy) return
        if (await create(title.trim())) {
          setTitle('')
          input.current?.focus()
        }
      }}
    >
      <PlusIcon size={18} aria-hidden />
      <input
        ref={input}
        aria-label={label}
        placeholder={label}
        maxLength={160}
        readOnly={busy}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape' && !busy) {
            setTitle('')
            e.currentTarget.blur()
          }
        }}
      />
      {host && <small title={host}>{host}</small>}
      <Button size="sm" variant="ghost" type="submit" disabled={busy || !title.trim()}>
        {locale === 'zh' ? '添加' : 'Add'} ↵
      </Button>
    </form>
  )
}

export function PlanDay({
  title,
  planned,
  busy,
  save
}: {
  title: string
  planned?: string | null
  busy: boolean
  save: (day: string | null) => Promise<boolean>
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const editor = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (open) editor.current?.querySelector('button')?.focus()
  }, [open])
  const label = l('安排日期', 'Plan day') + ' · ' + title
  const tomorrow = new Date()
  tomorrow.setDate(tomorrow.getDate() + 1)
  function close() {
    setOpen(false)
    trigger.current?.focus()
  }
  async function apply(day: string | null) {
    if (day === (planned ?? null) || (await save(day))) close()
  }
  return (
    <>
      <button
        type="button"
        ref={trigger}
        aria-expanded={open}
        aria-label={label}
        title={label}
        className="task-plan-trigger"
        aria-disabled={busy}
        onClick={() => !busy && setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close()
        }}
      >
        <ClockIcon size={15} aria-hidden />
      </button>
      {open && (
        <form
          ref={editor}
          className="task-plan-editor"
          aria-label={label}
          onKeyDown={(e) => {
            if (e.key === 'Escape') close()
          }}
          onSubmit={(e) => {
            e.preventDefault()
            void apply(String(new FormData(e.currentTarget).get('day')))
          }}
        >
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void apply(localDay())}>
            {l('今天', 'Today')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void apply(localDay(tomorrow))}>
            {l('明天', 'Tomorrow')}
          </Button>
          {planned && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void apply(null)}>
              {l('清除日期', 'Clear date')}
            </Button>
          )}
          <input
            name="day"
            type="date"
            required
            aria-label={l('计划日期', 'Planned day')}
            defaultValue={planned ?? ''}
          />
          <Button size="sm" type="submit" disabled={busy}>
            {l('保存', 'Save')}
          </Button>
          <Button size="sm" variant="ghost" aria-label={l('关闭', 'Close')} onClick={close}>
            <CloseIcon size={14} />
          </Button>
        </form>
      )}
    </>
  )
}
