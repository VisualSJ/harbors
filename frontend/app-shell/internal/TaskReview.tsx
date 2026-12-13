import { useEffect, useState } from 'react'
import { RPC_METHOD, type TaskDelivery, type TaskRecord } from '@harbor/contracts'
import { Button, Modal, useI18n } from '../../design-system/index.js'
import { MarkdownContent } from '../../feature-agent-chat/index.js'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

import { TaskAssets, TaskPatch } from './TaskAssets.js'
import { taskMarkdown } from './task-view.js'

interface Props {
  task: TaskRecord
  busy: boolean
  active: boolean
  approve: (merge: boolean, commit?: string) => void
}

export default function TaskReview(props: Props) {
  const { task } = props
  const { locale } = useI18n()
  const [prior, setPrior] = useState<number>()
  const versions = task.history.filter((h) => h.deliveryVersion)
  return (
    <>
      {versions.some((h) => h.deliveryVersion !== task.deliveryVersion) && (
        <div className="task-review-tabs">
          <Button
            size="sm"
            variant={!prior ? 'secondary' : 'ghost'}
            onClick={() => setPrior(undefined)}
          >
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
      {(prior || task.status === 'review' || task.status === 'done' || task.delivery) && (
        <Review key={prior ?? 'current'} {...props} prior={prior} />
      )}
    </>
  )
}

function Review({ task, busy, active, approve, prior }: Props & { prior?: number }) {
  const version = prior ?? task.deliveryVersion
  const source = { id: task.id, version }
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [delivery, setDelivery] = useState<TaskDelivery | null>()
  const [confirm, setConfirm] = useState(false)
  const [tab, setTab] = useState<'report' | 'preview' | 'diff'>('report')
  const [fallback, setFallback] = useState('')
  const sessionId = task.runs.at(-1)?.session
  useEffect(() => {
    if (!active) {
      setConfirm(false)
      return
    }
    let live = true
    async function load() {
      const reply = await client.call<TaskDelivery | null>(RPC_METHOD.TASK_MATERIAL, {
        id: task.id,
        version
      })
      if (!live) return
      setDelivery(reply.ok ? reply.value : null)
      if (
        reply.ok &&
        reply.value?.change &&
        !reply.value.artifact &&
        !reply.value.artifacts?.length
      )
        setTab(reply.value.change.preview ? 'preview' : 'diff')
      if ((!reply.ok || !reply.value) && sessionId) {
        const summary = await client.call<{ assistantReply: string }>(
          RPC_METHOD.AGENT_READ_SUMMARY,
          { sessionId }
        )
        if (live && summary.ok) setFallback(summary.value.assistantReply)
      }
    }
    void load()
    return () => {
      live = false
    }
  }, [active, task.id, sessionId, version])
  if (delivery === undefined) return <small>{l('正在核对交付材料…', 'Checking delivery…')}</small>
  if (!delivery)
    return (
      <section className="task-review">
        <h3>{l('缺少可核实的交付材料', 'No verified delivery')}</h3>
        {task.status === 'review' && (
          <p>
            {l(
              '请填写原因并打回修改，让负责人补交成果与逐项证据。',
              'Request changes with a reason and ask for the deliverable and evidence.'
            )}
          </p>
        )}
        {task.acceptance && <p>{task.acceptance}</p>}
        {fallback && (
          <details>
            <summary>{l('最近一次会话回复 · 仅供参考', 'Last reply · for reference')}</summary>
            <MarkdownContent content={fallback} loadImages={false} />
          </details>
        )}
      </section>
    )
  const { historical, commit, change, summary, artifact, verification, evidence, risks } = delivery
  const merge = !!commit && !historical
  const criteria = (delivery.criteria ?? task.acceptance)
    .split(/\r?\n/)
    .filter((line) => line.trim())
  const label = merge
    ? l('验收通过并合入', 'Accept and merge')
    : historical
      ? l('确认验收 · 不再合入', 'Accept without merging')
      : l('验收通过', 'Accept')
  return (
    <section className="task-review">
      <h3>
        {historical
          ? l('历史交付 · 已合入 main', 'Historical delivery · already on main')
          : l('交付成果', 'Delivery')}
      </h3>
      {historical ? (
        <p className="task-question">
          {l(
            '该提交已在 main 上。以下为会话报告与本地提交的改动，验收不会再次合入。',
            'Already on main. Approval records your review only.'
          )}
        </p>
      ) : (
        <p>{summary}</p>
      )}
      {!!delivery.artifacts?.length && <TaskAssets items={delivery.artifacts} source={source} />}
      {!!delivery.reviewGuide?.length && (
        <section>
          <h3>{l('建议这样验收', 'How to review')}</h3>
          <ol>
            {delivery.reviewGuide.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        </section>
      )}
      {!!delivery.limitations?.length && (
        <section>
          <h3>{l('已知限制', 'Limitations')}</h3>
          <ul>
            {delivery.limitations.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ul>
        </section>
      )}
      {commit && (
        <code title={commit}>
          {commit.slice(0, 12)} ·{' '}
          {prior
            ? l('历史版本', 'Previous version')
            : task.status === 'done' || historical
              ? 'main'
              : l('等待合入 main', 'Pending merge into main')}
        </code>
      )}
      {change && (
        <div className="task-review-tabs">
          {(['report', 'preview', 'diff'] as const).map((key) =>
            (key === 'preview' && !change.preview) || (key === 'report' && !artifact) ? null : (
              <Button
                key={key}
                size="sm"
                variant={tab === key ? 'secondary' : 'ghost'}
                aria-pressed={tab === key}
                onClick={() => setTab(key)}
              >
                {key === 'report'
                  ? l('交付报告', 'Report')
                  : key === 'preview'
                    ? change.file
                    : 'Diff'}
              </Button>
            )
          )}
        </div>
      )}
      {tab === 'diff' && change ? (
        <TaskPatch source={source} change={change} />
      ) : tab === 'preview' && change?.preview ? (
        <div className="task-document" key="preview">
          {change.file?.toLowerCase().endsWith('.md') ? (
            <MarkdownContent loadImages={false} content={taskMarkdown(change.preview)} />
          ) : (
            <pre>{change.preview}</pre>
          )}
        </div>
      ) : (
        artifact && (
          <div className="task-document" key="report">
            <MarkdownContent loadImages={false} content={artifact} />
          </div>
        )
      )}
      {!historical && (verification || risks) && (
        <>
          <h3>{l('验证结果 · 提交人自述', 'Verification · reported')}</h3>
          <p>{verification}</p>
          <h3>{l('风险与限制', 'Limitations')}</h3>
          <p>{risks}</p>
        </>
      )}
      {(criteria.length > 0 || evidence.length > 0) && (
        <section>
          <h3>
            {evidence.length
              ? l('验收标准与证据', 'Criteria and evidence')
              : l('验收标准', 'Acceptance criteria')}
          </h3>
          {(criteria.length ? criteria : [l('交付依据', 'Evidence')]).map((line, i) => (
            <div className="task-proof" key={i}>
              <strong>
                {i + 1}. {line.replace(/^\s*[-*•]\s+/, '')}
              </strong>
              {evidence[i] && <p>{evidence[i]}</p>}
            </div>
          ))}
        </section>
      )}
      {!prior && task.status === 'review' && !task.archived && (
        <>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => setConfirm(true)}>
            {label}
          </Button>
          <Modal
            open={active && confirm}
            title={label}
            size="sm"
            onClose={() => setConfirm(false)}
            footer={
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => {
                  setConfirm(false)
                  approve(merge, commit)
                }}
              >
                {label}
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
              {merge
                ? l(
                    '确认后将此提交快进合入本地 main。不会推送或删除分支。',
                    'Fast-forward local main to this commit. No push or branch deletion.'
                  )
                : l(
                    '确认后将任务标记为已完成，不执行 Git 操作。',
                    'Mark the task complete without running Git.'
                  )}
            </p>
          </Modal>
        </>
      )}
    </section>
  )
}
