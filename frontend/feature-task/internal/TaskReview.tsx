import { useEffect, useState } from 'react'
import { type TaskDelivery } from '@harbor/contracts'
import { Button, Modal, useI18n } from '../../design-system/index.js'
import { useResources } from '../../state-resources/index.js'
import { MarkdownContent, ResourceContext } from '../../markdown-renderer/index.js'
import { tasks as taskApi, type HostedTask } from '../../state-tasks/index.js'

import { TaskAssets } from './TaskAssets.js'

export interface TaskReviewProps {
  task: HostedTask
  busy: boolean
  active: boolean
  approve?: () => void
  reject?: (note: string) => void
  initialDelivery?: TaskDelivery | null
}

export default function TaskReview(props: TaskReviewProps) {
  const { task } = props
  const { locale } = useI18n()
  const [prior, setPrior] = useState<number>()
  const versions = task.history.filter((h) => h.deliveryVersion)
  const isReview = task.status === 'needs_me' && task.attention === 'review'
  return (
    <>
      {versions.some((h) => h.deliveryVersion !== task.deliveryVersion) && (
        <div className="task-review-tabs">
          <Button size="sm" variant={!prior ? 'secondary' : 'ghost'} onClick={() => setPrior(undefined)}>
            {locale === 'zh' ? '当前' : 'Current'}
          </Button>
          {versions.map(
            (h, i) =>
              h.deliveryVersion !== task.deliveryVersion && (
                <Button
                  key={i}
                  size="sm"
                  variant={prior === h.deliveryVersion ? 'secondary' : 'ghost'}
                  onClick={() => setPrior(h.deliveryVersion)}
                >
                  {locale === 'zh' ? '历史交付' : 'Past delivery'} {i + 1}
                </Button>
              )
          )}
        </div>
      )}
      {(prior || isReview || task.status === 'done' || task.delivery) && (
        <Review key={prior ?? task.deliveryVersion ?? 'current'} {...props} prior={prior} />
      )}
    </>
  )
}

function Review({
  task,
  busy,
  active,
  approve,
  reject,
  prior,
  initialDelivery
}: TaskReviewProps & { prior?: number }) {
  const version = prior ?? task.deliveryVersion
  const { host } = task
  const source = { id: task.id, version, host }
  const resources = useResources({host,taskId:task.id,version})
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [delivery, setDelivery] = useState<TaskDelivery | null | undefined>(initialDelivery)
  const [confirm, setConfirm] = useState(false)
  const [rejectOpen, setRejectOpen] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [fallback, setFallback] = useState('')
  const sessionId = task.runs.at(-1)?.session
  const isReview = task.status === 'needs_me' && task.attention === 'review'

  useEffect(() => {
    if (!active || initialDelivery !== undefined) {
      setConfirm(false)
      return
    }
    let live = true
    async function load() {
      const reply = await taskApi.material({
        id: task.id,
        host,
        version
      })
      if (!live) return
      const next = reply.ok ? reply.value : null
      setDelivery(next)
      if ((!reply.ok || !reply.value) && sessionId) {
        const summary = await taskApi.summary(sessionId)
        if (live && summary.ok) setFallback(summary.value.assistantReply)
      }
    }
    void load()
    return () => {
      live = false
    }
  }, [active, host, task.id, sessionId, version, initialDelivery])

  if (delivery === undefined) return <small>{l('正在核对交付材料…', 'Checking delivery…')}</small>
  const canReview = (approve || reject) && !prior && isReview && !task.archived
  const acceptLabel = l('验收通过', 'Accept')

  const actions = (
    <>
      {canReview && (
        <div className="task-review-actions">
          {reject && (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setRejectOpen((v) => !v)}>
              {l('打回修改', 'Request changes')}
            </Button>
          )}
          {delivery && approve && (
            <Button variant="primary" size="sm" disabled={busy} onClick={() => setConfirm(true)}>
              {acceptLabel}
            </Button>
          )}
        </div>
      )}
      {canReview && reject && rejectOpen && (
        <div className="task-reject-box">
          <small>
            {l(
              '若已关联 Bot 会话，打回后将自动请求修改。',
              'A linked bot will be asked to revise automatically.'
            )}
          </small>
          <textarea
            rows={2}
            aria-label={l('打回原因', 'Feedback for changes')}
            placeholder={l('填写需要修改的原因和建议…', 'Describe what needs to be changed…')}
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
          />
          <div className="task-bar">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setRejectOpen(false)
                setFeedback('')
              }}
            >
              {l('取消', 'Cancel')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={busy || !feedback.trim()}
              onClick={() => {
                const reason = feedback.trim()
                setRejectOpen(false)
                setFeedback('')
                reject(reason)
              }}
            >
              {l('确认打回', 'Send feedback')}
            </Button>
          </div>
        </div>
      )}
    </>
  )
  if (!delivery)
    return (
      <section className="task-review">
        <h3>{l('缺少可核实的交付材料', 'No verified delivery')}</h3>
        {canReview && reject && (
          <p>
            {l(
              '请填写原因并打回修改，让负责人补交交付说明和验证材料。',
              'Request changes with a reason and ask for a verified delivery.'
            )}
          </p>
        )}
        {task.acceptance && <p>{task.acceptance}</p>}
        {actions}
        {fallback && (
          <details>
            <summary>{l('最近一次会话回复 · 仅供参考', 'Last reply · for reference')}</summary>
            <MarkdownContent content={fallback} loadImages={false} />
          </details>
        )}
      </section>
    )

  const { summary, artifacts, reviewGuide, limitations } = delivery
  const submitted = task.history.findLastIndex(event => event.action === 'submit' && event.deliveryVersion === version)
  const earlier = submitted < 0 ? [] : task.history.slice(0, submitted)
  const versions = earlier.filter(event => event.deliveryVersion)
  const previous = earlier.findLast(event => event.action === 'reject' || event.action === 'submit')
  const lastSummary = versions.at(-1)?.note
  const criteria = (delivery.criteria ?? task.acceptance).split(/\r?\n/).filter((line) => line.trim())
  return (
    <ResourceContext.Provider value={resources}>
    <section className="task-review">
      <h3>{l('交付成果', 'Delivery')}{submitted >= 0 && ' · ' + l('第 ', 'Revision ') +
        (versions.length + 1) + l(' 版', '')}</h3>
      {submitted >= 0 && previous?.action === 'reject' && previous.note &&
        <p className="task-feedback">{l('上次修改要求', 'Previous feedback')} · {previous.note}</p>}
      {lastSummary && <details>
        <summary>{l('对照上一版摘要', 'Compare with previous summary')}</summary>
        <p>{lastSummary}</p>
      </details>}
      <MarkdownContent content={summary} loadImages={false} />
      {!!artifacts?.length && <TaskAssets items={artifacts} source={source} />}
      {!!reviewGuide?.length && (
        <section>
          <h3>{l('建议这样验收', 'How to review')}</h3>
          <ol>
            {reviewGuide.map((step, i) => (
              <li key={i}><MarkdownContent content={step} loadImages={false} /></li>
            ))}
          </ol>
        </section>
      )}
      {!!limitations?.length && (
        <section>
          <h3>{l('已知限制', 'Limitations')}</h3>
          <ul>
            {limitations.map((item, i) => (
              <li key={i}><MarkdownContent content={item} loadImages={false} /></li>
            ))}
          </ul>
        </section>
      )}
      {criteria.length > 0 && (
        <section>
          <h3>{l('验收标准', 'Acceptance criteria')}</h3>
          <ul>
            {criteria.map((line, i) => (
              <li key={i}>{line.replace(/^\s*[-*•]\s+/, '')}</li>
            ))}
          </ul>
        </section>
      )}
      {actions}
      {canReview && approve && (
        <Modal
          open={active && !!confirm}
          title={acceptLabel}
          size="sm"
          onClose={() => setConfirm(false)}
          footer={
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => {
                setConfirm(false)
                approve()
              }}
            >
              {acceptLabel}
            </Button>
          }
        >
          <p>
            #{task.id} · {task.title}
          </p>
          <p>
            {l('确认后将任务标记为已完成。', 'Mark the task complete.')}
          </p>
        </Modal>
      )}
    </section>
    </ResourceContext.Provider>
  )
}
