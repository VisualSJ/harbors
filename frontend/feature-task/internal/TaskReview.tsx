import { useEffect, useState } from 'react'
import { type TaskDelivery } from '@harbor/contracts'
import { Button, Modal, SegmentedControl, useI18n } from '../../design-system/index.js'
import { useResources } from '../../state-resources/index.js'
import { MarkdownContent, ResourceContext } from '../../markdown-renderer/index.js'
import { tasks as taskApi, type HostedTask } from '../../state-tasks/index.js'

import { TaskAssets, TaskPatch } from './TaskAssets.js'
import { taskMarkdown } from './task-view.js'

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
  const [dispatch, selectDispatch] = useState<string>()
  const [mergeError, setMergeError] = useState('')
  const [merging, setMerging] = useState(false)
  const source = { id: task.id, version, host, dispatch }
  const resources = useResources({host,taskId:task.id,version})
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [delivery, setDelivery] = useState<TaskDelivery | null | undefined>(initialDelivery)
  const [confirm, setConfirm] = useState(false)
  const [rejectOpen, setRejectOpen] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [tab, setTab] = useState<'preview' | 'diff'>(delivery?.change?.preview ? 'preview' : 'diff')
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
        dispatch,
        version
      })
      if (!live) return
      const next = reply.ok ? reply.value : null
      setDelivery(next)
      if (next?.change) {
        setTab(next.change.preview ? 'preview' : 'diff')
      }
      if ((!reply.ok || !reply.value) && sessionId) {
        const summary = await taskApi.summary(sessionId)
        if (live && summary.ok) setFallback(summary.value.assistantReply)
      }
    }
    void load()
    return () => {
      live = false
    }
  }, [active, host, task.id, sessionId, version, initialDelivery, dispatch])

  if (delivery === undefined) return <small>{l('正在核对交付材料…', 'Checking delivery…')}</small>
  const canReview = (approve || reject) && !prior && isReview && !task.archived
  const selected = delivery?.changes?.find(c => c.dispatchId === dispatch) ?? delivery?.changes?.[0]
  const merged = task.history.slice(task.history.findLastIndex(h => h.action === 'submit') + 1)
    .some(h => h.action === 'acceptMerge' && (selected ? h.dispatch === selected.dispatchId : h.note === delivery?.commit))
  const target = delivery?.change?.target ?? 'main'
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

  const { historical, commit, change, summary, artifacts, reviewGuide, limitations } = delivery
  const criteria = (delivery.criteria ?? task.acceptance).split(/\r?\n/).filter((line) => line.trim())
  return (
    <ResourceContext.Provider value={resources}>
    <section className="task-review">
      <h3>
        {historical
          ? l('历史交付 · 已合入 main', 'Historical delivery · already on main')
          : l('交付成果', 'Delivery')}
      </h3>
      {historical && (
        <p className="task-question">
          {l(
            '该提交已在 main 上。以下为会话报告与本地提交的改动，验收不会再次合入。',
            'Already on main. Approval records your review only.'
          )}
        </p>
      )}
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
      {selected && (
        <section>
          <h3>{l('项目变更', 'Project changes')}</h3>
          <div className="task-review-tabs">
            {delivery.changes?.map(item => (
              <Button key={item.dispatchId} size="sm" disabled={merging}
                variant={item === selected ? 'secondary' : 'ghost'}
                onClick={() => {
                  if (selected === item) return
                  setDelivery(undefined)
                  setMergeError('')
                  selectDispatch(item.dispatchId)
                }}>
                {item.projectName} · {item.commit.slice(0, 12)}
              </Button>
            ))}
          </div>
          {canReview && !merged && !historical && !change?.reviewOnly && (
            <Button size="sm" disabled={busy || merging} onClick={async () => {
              if (!window.confirm(l('仅将此提交快进合入，不完成任务', 'Fast-forward only this change without closing the task') +
                '\n' + selected.projectName + ' → ' + target + '\n' + selected.commit)) return
              setMerging(true)
              try {
                const result = await taskApi.change({ action: 'acceptMerge', id: task.id,
                  version: task.version, dispatch: selected.dispatchId, commit: selected.commit }, host)
                setMergeError(result.ok ? '' : result.error.message)
              } finally { setMerging(false) }
            }}>{l('合入该提交', 'Merge this commit')}</Button>
          )}
          {mergeError && <p role="alert">{mergeError}</p>}
        </section>
      )}
      {commit && (
        <code title={commit}>
          {commit.slice(0, 12)} ·{' '}
          {prior
            ? l('历史版本', 'Previous version')
            : historical || merged
              ? l('已合入 ', 'Merged into ') + target
              : change?.reviewOnly
                ? l('仅供核对，不能据此合入 · ', 'Review only · ') + target
                : task.status === 'done' ? l('已验收，未执行合入', 'Accepted without merge') : l('目标分支 · ', 'Target · ') + target}
        </code>
      )}
      {change?.preview && (
        <SegmentedControl<'preview' | 'diff'>
          ariaLabel={l('查看变更', 'View changes')}
          size="sm"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'preview', label: change.file, title: change.file },
            { value: 'diff', label: 'Diff' }
          ]}
        />
      )}
      {tab === 'diff' && change ? (
        <TaskPatch key={selected?.dispatchId} source={source} change={change} />
      ) : tab === 'preview' && change?.preview ? (
        <div className="task-document" key="preview">
          {change.file?.toLowerCase().endsWith('.md') ? (
            <MarkdownContent loadImages={false} content={taskMarkdown(change.preview)} />
          ) : (
            <pre>{change.preview}</pre>
          )}
        </div>
      ) : null}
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
          {commit && (
            <p style={{ overflowWrap: 'anywhere' }}>
              <code>{commit}</code>
            </p>
          )}
          <p>
            {l('确认后将任务标记为已完成，不执行 Git 操作。', 'Mark the task complete without running Git.')}
          </p>
        </Modal>
      )}
    </section>
    </ResourceContext.Provider>
  )
}
