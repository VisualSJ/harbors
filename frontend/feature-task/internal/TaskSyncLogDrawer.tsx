import { useEffect, useId, useState } from 'react'
import type { TaskSyncLogResponse, TaskUnmergePreview, TaskUnmergeRequest } from '@harbor/contracts'
import { Banner, Modal, useI18n } from '../../design-system/index.js'
import { tasks as taskApi } from '../../state-tasks/index.js'

export function TaskSyncLogDrawer({
  open,
  onClose,
  onRolledBack
}: {
  open: boolean
  onClose: () => void
  onRolledBack: () => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [log, setLog] = useState<TaskSyncLogResponse | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [previewReq, setPreviewReq] = useState<TaskUnmergeRequest | null>(null)
  const [preview, setPreview] = useState<TaskUnmergePreview | null>(null)
  const keepDirtyId = useId()
  const stopSessionsId = useId()
  const [keepDirty, setKeepDirty] = useState(true)
  const [stopSessions, setStopSessions] = useState(false)

  const load = async () => {
    setError('')
    const res = await taskApi.syncLog()
    if (!res.ok) {
      setError(res.error.message)
      return
    }
    setLog(res.value)
  }

  useEffect(() => {
    if (!open) return
    void load()
  }, [open])

  const openPreview = async (req: TaskUnmergeRequest) => {
    setBusy(true)
    setError('')
    try {
      const res = await taskApi.unmergePreview(req)
      if (!res.ok) {
        setError(res.error.message)
        return
      }
      setPreviewReq(req)
      setPreview(res.value)
      setKeepDirty(true)
      setStopSessions(false)
    } finally {
      setBusy(false)
    }
  }

  const executeUnmerge = async () => {
    if (!previewReq) return
    setBusy(true)
    setError('')
    try {
      const res = await taskApi.unmerge({
        ...previewReq,
        keepDirty,
        stopSessions
      })
      if (!res.ok) {
        setError(res.error.message)
        return
      }
      setPreview(null)
      setPreviewReq(null)
      await load()
      onRolledBack()
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Modal
        open={open}
        size="lg"
        title={l('同步与合并记录', 'Sync & merge log')}
        onClose={onClose}
      >
        <div className="task-sync-log">
          {error ? <Banner variant="danger">{error}</Banner> : null}
          {log?.clockDrifts.map((d) => (
            <Banner key={d.peerNodeId} variant="warning">
              {l(
                `对端 ${d.peerNodeId.slice(0, 8)} 时钟超前约 ${Math.max(1, Math.round(d.driftMs / 60000))} 分钟，已拦截异常时间戳`,
                `Peer ${d.peerNodeId.slice(0, 8)} clock is ahead by ~${Math.max(1, Math.round(d.driftMs / 60000))} min; drifted updates were skipped`
              )}
            </Banner>
          ))}
          <p className="task-sync-log__hint">
            {l(
              '记录仅保存在当前设备本地（不跨机同步）。误将私人电脑与共享设备混库时，可一键断开账本共享并物理抹除对端引入任务，不会影响对方机器上的原始数据。',
              'Stored strictly on this device (never synced). If a personal computer was mistakenly merged with a shared machine, disconnect and physically purge imported tasks without sending tombstones to the peer.'
            )}
          </p>
          {log && log.batches.length === 0 ? (
            <p className="task-sync-log__empty">
              {l('暂无远端合并批次记录。', 'No remote merge batches recorded yet.')}
            </p>
          ) : (
            <ul className="task-sync-log__list">
              {log?.batches.map((batch) => (
                <li key={batch.batchId} className="task-sync-log__item">
                  <div className="task-sync-log__meta">
                    <strong>{batch.peerNameSnapshot}</strong>
                    <span>
                      {new Date(batch.appliedAtMs).toLocaleString()} ·{' '}
                      {l(
                        `新增 ${batch.insertedCount} / 更新 ${batch.updatedCount}`,
                        `+${batch.insertedCount} / ~${batch.updatedCount}`
                      )}
                    </span>
                    {batch.cycleFixes.length > 0 ? (
                      <small className="task-sync-log__cycle">
                        {l(
                          `已自动破除 ${batch.cycleFixes.length} 条循环依赖：${batch.cycleFixes.map((f) => f.targetTitle).join('、')}`,
                          `Broke ${batch.cycleFixes.length} dependency cycle(s): ${batch.cycleFixes.map((f) => f.targetTitle).join(', ')}`
                        )}
                      </small>
                    ) : null}
                  </div>
                  <div className="task-sync-log__actions">
                    {batch.rolledBackAtMs ? (
                      <span className="task-sync-log__rolled">{l('已回滚', 'Rolled back')}</span>
                    ) : (
                      <>
                        <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                          size="sm"
                          disabled={busy}
                          onClick={() => void openPreview({ batchId: batch.batchId })}
                        >
                          {l('回滚此批次', 'Rollback batch')}
                        </v-button>
                        <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                          size="sm"
                          disabled={busy}
                          onClick={() => void openPreview({ fromNodeId: batch.peerNodeId })}
                        >
                          {l('剥离此设备全部', 'Purge all from peer')}
                        </v-button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Modal>

      {preview && previewReq ? (
        <Modal
          open
          size="md"
          title={l('断连并回滚剥离预览', 'Disconnect & rollback preview')}
          onClose={() => {
            setPreview(null)
            setPreviewReq(null)
          }}
          footer={
            <>
              <v-button className="hb-btn hb-btn--ghost hb-btn--md"
                disabled={busy}
                onClick={() => {
                  setPreview(null)
                  setPreviewReq(null)
                }}
              >
                {l('取消', 'Cancel')}
              </v-button>
              <v-button className="hb-btn hb-btn--danger hb-btn--md" disabled={busy} onClick={() => void executeUnmerge()}>
                {l('确认断连并剥离', 'Disconnect & purge')}
              </v-button>
            </>
          }
        >
          <div className="task-sync-log">
            {log &&
            log.peers.filter(
              (p) => p.enabled && !preview.peerNodeIds.includes(p.peerNodeId)
            ).length > 0 ? (
              <Banner variant="warning">
                {l(
                  '当前设备仍与其他已开启账本共享的主机保持同步。若那些主机也与本次剥离的来源设备互通，建议一并关闭中继共享，防止数据经第三台设备再次摆渡回流。',
                  'This device still syncs its task ledger with other peers. If any of those peers also syncs with the unmerged source node, disable relay sharing there too so changes are not echoed back.'
                )}
              </Banner>
            ) : null}
            <p>
              {l(
                `将先关闭与目标设备的账本共享开关，再在本地物理抹除 ${preview.purelyIntroduced.length} 条纯引入任务，并将 ${preview.updatedExisting.length} 条原有任务还原为合入前状态。不会向对方发送任何删除指令。`,
                `Task ledger sync will be disabled first. ${preview.purelyIntroduced.length} imported task(s) will be physically purged locally, and ${preview.updatedExisting.length} existing task(s) restored. No tombstones will be sent to the peer.`
              )}
            </p>
            {preview.dirtyLocally.length > 0 ? (
              <div className="task-sync-log__check">
                <v-checkbox
                  id={keepDirtyId}
                  disabled={busy}
                  checked={keepDirty}
                  onchange={(e) => setKeepDirty(e.detail.checked)}
                />
                <label htmlFor={keepDirtyId}>
                  {l(
                    `保留我在本机后续编辑过的 ${preview.dirtyLocally.length} 条任务（转为本机独立任务）`,
                    `Keep ${preview.dirtyLocally.length} task(s) I edited locally afterwards`
                  )}
                </label>
              </div>
            ) : null}
            {preview.activeLocalSessions.length > 0 ? (
              <div className="task-sync-log__check">
                <v-checkbox
                  id={stopSessionsId}
                  disabled={busy}
                  checked={stopSessions}
                  onchange={(e) => setStopSessions(e.detail.checked)}
                />
                <label htmlFor={stopSessionsId}>
                  {l(
                    `同时停止并归档由被剥离任务在本机拉起的 ${preview.activeLocalSessions.length} 条会话`,
                    `Also stop and archive ${preview.activeLocalSessions.length} local session(s) launched by affected tasks`
                  )}
                </label>
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  )
}
