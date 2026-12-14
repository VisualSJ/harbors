import { useEffect, useState } from 'react'
import type { NodeGrant, NodeOperation, NodeProgress, NodeSnapshot, NodeStatus } from '@harbor/contracts'
import { Button, Select } from '../../design-system/index.js'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'
import './nodes.css'

const labels = { none: '禁止访问', read: '只读', write: '读写' }
const short = (id: string) => id.slice(0, 12)
const message = (e: unknown) => (e instanceof Error ? e.message : '节点请求失败')

async function rpc<T>(method: string, params?: unknown) {
  const result = await client.call<T>(method, params)
  if (!result.ok) throw Error(result.error.message)
  return result.value
}

function request<T>(nodeId: string, input: NodeOperation) {
  return rpc<T>('node.call', { nodeId, input })
}

export default function NodePanel() {
  const [status, setStatus] = useState<NodeStatus>()
  const [revision, refresh] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState('')
  const [host, setHost] = useState<string>()
  const [invite, setInvite] = useState('')
  const [link, setLink] = useState('')
  const [nearby, setNearby] = useState('')
  useEffect(() => {
    let disposed = false
    let dirty = true
    async function update() {
      dirty = false
      try {
        const next = await rpc<NodeStatus>('node.status')
        if (disposed) return
        setStatus(next)
        refresh((r) => r + 1)
      } catch (e) {
        if (!disposed) setError(message(e))
      }
    }
    void update()
    const off = client.onServerEvent((e) => {
      if (e.kind === 'node') dirty = true
    })
    let ticks = 0
    const timer = setInterval(() => {
      if (dirty || ++ticks >= 10) {
        ticks = 0
        void update()
      }
    }, 500)
    return () => {
      disposed = true
      off()
      clearInterval(timer)
    }
  }, [])
  async function manage(action: string, fields = {}) {
    setBusy(true)
    setError('')
    try {
      const value = await rpc<NodeStatus | string>('node.manage', { action, ...fields })
      if (typeof value === 'string') setInvite(value)
      else {
        setStatus(value)
        if (action === 'pair') {
          setLink('')
          setNearby('')
        }
        if (action === 'revoke' || !value.enabled) setFilter('')
        if (!value.enabled || !value.discovery) setNearby('')
        if (!value.enabled) setInvite('')
      }
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  if (!status) return <p>{error || '正在读取节点…'}</p>
  const { enabled, peers, nodeId, hosts, discovery } = status
  const all = [{ nodeId, online: true, access: 'write' as const }, ...peers]
  const name = (id: string) => (id === nodeId ? '本机 · ' : '') + short(id)
  return (
    <div className="hb-nodes">
      <div className="hb-nodes-row">
        <strong title={nodeId}>{enabled ? name(nodeId) : '节点互联已关闭'}</strong>
        {enabled && <span>端口 {status.port}</span>}
        <Button size="sm" disabled={busy} onClick={() => manage(enabled ? 'disable' : 'enable')}>
          {enabled ? '关闭互联' : '开启互联'}
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!enabled ? (
        <p>开启后将在独立端口监听连接。请只在可信局域网或 Tailscale 内使用。</p>
      ) : (
        <>
          <details open={!peers.length}>
            <summary>分享本机与添加节点</summary>
            <p>
              邀请 5 分钟内有效，仅可使用一次。请私下传递。双方默认可读取全部任务摘要、Bot
              与关联会话最新一轮内容。
            </p>
            <div className="hb-nodes-row">
              <input
                list="node-hosts"
                aria-label="本机地址"
                placeholder="局域网 IP、Tailscale IP 或主机名"
                value={host ?? hosts[0] ?? ''}
                onChange={(e) => setHost(e.target.value)}
              />
              <datalist id="node-hosts">
                {hosts.map((ip) => (
                  <option key={ip} value={ip} />
                ))}
              </datalist>
              <Button size="sm" disabled={busy} onClick={() => manage('invite', { host: host || hosts[0] })}>
                生成邀请
              </Button>
            </div>
            {invite && (
              <div className="hb-nodes-row">
                <input readOnly aria-label="本机邀请" value={invite} onFocus={(e) => e.target.select()} />
                <Button
                  size="sm"
                  onClick={() =>
                    navigator.clipboard.writeText(invite).catch(() => setError('请手动复制邀请'))
                  }
                >
                  复制
                </Button>
              </div>
            )}
            <label>
              <input
                type="checkbox"
                checked={discovery}
                disabled={busy}
                onChange={(e) => manage('discover', { enabled: e.target.checked })}
              />
              在局域网广播身份并发现附近节点
            </label>
            {discovery && (
              <div className="hb-nodes-row">
                <Select
                  ariaLabel="附近节点"
                  value={nearby || 'direct'}
                  onValueChange={(id) => setNearby(id === 'direct' ? '' : id)}
                  options={[
                    { value: 'direct', label: '直接使用链接地址' },
                    ...status.nearby.map((n) => ({
                      value: n.nodeId,
                      label: short(n.nodeId) + ' · ' + n.host
                    }))
                  ]}
                />
                <span>发现后仍需对方邀请</span>
              </div>
            )}
            <div className="hb-nodes-row">
              <input
                aria-label="对方邀请"
                placeholder="粘贴 harbors://pair/… 邀请"
                value={link}
                onChange={(e) => setLink(e.target.value)}
              />
              <Button
                size="sm"
                disabled={busy || !link.trim()}
                onClick={() => manage('pair', { link: link.trim(), nearby: nearby || undefined })}
              >
                添加节点
              </Button>
            </div>
          </details>
          {!!peers.length && (
            <details>
              <summary>管理配对与授权 · {peers.length}</summary>
              <p>读写允许对方给本机 Bot 发送指令、创建和启动任务，可能触发本机执行。仅授权可信节点。</p>
              {peers.map((p) => (
                <div className="hb-nodes-row" key={p.nodeId}>
                  <strong title={p.nodeId}>{short(p.nodeId)}</strong>
                  <span>{p.address}</span>
                  <label>
                    允许对方{' '}
                    <Select
                      ariaLabel="允许对方"
                      value={p.grant}
                      disabled={busy}
                      onValueChange={(grant) => manage('grant', { nodeId: p.nodeId, grant })}
                      options={Object.entries(labels).map(([value, label]) => ({ value, label }))}
                    />
                  </label>
                  <Button size="sm" disabled={busy} onClick={() => manage('revoke', { nodeId: p.nodeId })}>
                    撤销配对
                  </Button>
                </div>
              ))}
            </details>
          )}
          <div className="hb-nodes-row">
            <strong>工作台</strong>
            <Select
              ariaLabel="筛选节点"
              value={filter || 'all'}
              onValueChange={(id) => setFilter(id === 'all' ? '' : id)}
              options={[
                { value: 'all', label: '全部节点' },
                ...all.map((p) => ({ value: p.nodeId, label: name(p.nodeId) }))
              ]}
            />
          </div>
          {all
            .filter((p) => !filter || p.nodeId === filter)
            .map((p) => (
              <section key={p.nodeId}>
                <div className="hb-nodes-row">
                  <strong title={p.nodeId}>{name(p.nodeId)}</strong>
                  <span>{p.online ? '在线 · ' + labels[p.access] : '离线'}</span>
                </div>
                {p.online && p.access !== 'none' && (
                  <Resources nodeId={p.nodeId} access={p.access} revision={revision} />
                )}
              </section>
            ))}
        </>
      )}
    </div>
  )
}

function Resources({ nodeId, access, revision }: { nodeId: string; access: NodeGrant; revision: number }) {
  const [data, setData] = useState<NodeSnapshot>()
  const [title, setTitle] = useState('')
  const [bot, setBot] = useState('')
  const [session, setSession] = useState('')
  const [progress, setProgress] = useState<NodeProgress>()
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [version, refresh] = useState(0)
  useEffect(() => {
    let current = true
    request<NodeSnapshot>(nodeId, { op: 'list' }).then(
      (value) => {
        if (current) setData(value)
      },
      (e) => {
        if (current) {
          setData(undefined)
          setError(message(e))
        }
      }
    )
    if (session)
      request<NodeProgress>(nodeId, { op: 'progress', sessionId: session }).then(
        (value) => {
          if (current) setProgress(value)
        },
        (e) => {
          if (current) {
            setProgress(undefined)
            setError(message(e))
          }
        }
      )
    return () => {
      current = false
    }
  }, [nodeId, revision, session, version])
  async function run(input: NodeOperation) {
    setBusy(true)
    setError('')
    try {
      await request(nodeId, input)
      if (input.op === 'send') setText('')
      if (input.op === 'task' && input.command.action === 'create') setTitle('')
      refresh((v) => v + 1)
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  const write = access === 'write'
  const active = data?.sessions.find((s) => s.sessionId === session)
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {data && (
        <>
          <details open>
            <summary>任务 · {data.tasks.length}</summary>
            {write && (
              <div className="hb-nodes-row">
                <input
                  placeholder="新任务标题"
                  aria-label="新任务标题"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
                <Select
                  ariaLabel="负责人"
                  value={bot || 'unassigned'}
                  onValueChange={(id) => setBot(id === 'unassigned' ? '' : id)}
                  options={[
                    { value: 'unassigned', label: '未分配' },
                    ...data.bots.map((b) => ({ value: b.botId, label: b.name }))
                  ]}
                />
                <Button
                  size="sm"
                  disabled={busy || !title.trim()}
                  onClick={() => run({ op: 'task', command: { action: 'create', fields: { title, bot } } })}
                >
                  创建
                </Button>
              </div>
            )}
            {data.tasks.map((t) => (
              <details key={t.id}>
                <summary>
                  #{t.id} {t.title} ·{' '}
                  {t.archived
                    ? '已归档'
                    : t.attention
                      ? `${t.status}(${t.attention})`
                      : t.phase
                        ? `${t.status}(${t.phase})`
                        : t.status}{' '}
                  {t.stage}
                </summary>
                <p>
                  {t.description || '暂无描述'} · {data.bots.find((b) => b.botId === t.bot)?.name || '未分配'}
                </p>
                {write && (
                  <div className="hb-nodes-row">
                    {(t.archived ? (['restore'] as const) : (['start', 'cancel', 'archive'] as const)).map(
                      (action) => (
                        <Button
                          size="sm"
                          key={action}
                          disabled={busy}
                          onClick={() =>
                            run({ op: 'task', command: { action, id: t.id, version: t.version } })
                          }
                        >
                          {{ start: '启动', cancel: '取消任务', archive: '归档', restore: '恢复' }[action]}
                        </Button>
                      )
                    )}
                  </div>
                )}
              </details>
            ))}
          </details>
          <details open>
            <summary>
              Bot · {data.bots.length}　Worker · {data.sessions.filter((s) => s.worker).length}
            </summary>
            {data.bots.map((b) => (
              <div key={b.botId} className="hb-nodes-row">
                <strong>{b.name}</strong>
                {data.sessions
                  .filter((s) => s.botId === b.botId)
                  .map((s) => (
                    <Button
                      size="sm"
                      key={s.sessionId}
                      variant={s.sessionId === session ? 'primary' : 'secondary'}
                      onClick={() => {
                        setSession(s.sessionId)
                        setProgress(undefined)
                        setText('')
                        refresh((v) => v + 1)
                      }}
                    >
                      {s.worker ? 'Worker' : '对话'} · {s.title} · {s.status}
                    </Button>
                  ))}
              </div>
            ))}
            {active && (
              <>
                <p>
                  {active.title} · 最新一轮{' '}
                  {progress && ' · ' + progress.status + ' · 工具调用 ' + progress.tools}
                </p>
                {progress && (
                  <pre>
                    {progress.prompt}
                    {'\n'}
                    {progress.reply || '暂无回复'}
                  </pre>
                )}
                {write && active.writable && (
                  <div className="hb-nodes-row">
                    <input
                      aria-label="消息"
                      placeholder="给这个 Bot 发消息"
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                    />
                    <Button
                      size="sm"
                      disabled={busy || !text.trim()}
                      onClick={() => run({ op: 'send', sessionId: session, text })}
                    >
                      发送
                    </Button>
                  </div>
                )}
              </>
            )}
          </details>
        </>
      )}
    </>
  )
}
