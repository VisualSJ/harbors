import { createContext, useContext, useEffect, useState } from 'react'
import type { NodeStatus } from '@harbor/contracts'
import {
  Button,
  Select,
  HomeIcon,
  ServerIcon,
  PlusIcon,
  SettingsIcon,
  ChevronRightIcon,
  StatusDot
} from '../../design-system/index.js'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'
import './nodes.css'

type Peer = NodeStatus['peers'][number]
export function connected(p: Peer) {
  return p.online && !p.paused && p.supportsControl && p.workbench === true
}
export function connectionLabel(p: Peer) {
  if (p.paused) return '已断开'
  if (!p.online) return '离线'
  if (!p.supportsControl) return '需更新'
  if (connected(p)) return '已连接'
  if (p.allowWorkbench) return '对方已连接'
  return p.address ? '待对方确认' : '待本机确认'
}
function connectionHint(p: Peer) {
  if (p.paused) return '恢复连接后沿用原有授权。'
  if (!p.online) return '等待对方上线后自动重连。'
  if (!p.supportsControl) return '请更新对方的 Harbors 并重启后台，再由对方确认连接。'
  if (connected(p)) return p.allowWorkbench ? '双方均可操作对方的工作台。' : '可在本机操作对方的工作台。'
  if (p.allowWorkbench) return '对方可操作本机。反向访问需要对方确认。'
  return p.address
    ? '请在对方的「管理设备」里确认允许本机连接。'
    : '核对设备身份后，确认是否允许对方操作本机。'
}
export const short = (id: string) => id.slice(0, 12)
export const message = (e: unknown) => (e instanceof Error ? e.message : '节点请求失败')

async function rpc<T>(method: string, params?: unknown) {
  const result = await client.call<T>(method, params)
  if (!result.ok) throw Error(result.error.message)
  return result.value
}

export const nodesPlugin = {
  id: 'harbor.nodes',
  label: 'nodes.title',
  required: true,
  localOnly: true,
  panels: [],
  settings: [
    {
      id: 'nodes',
      group: 'service',
      label: 'nodes.title',
      keywords: '设备 主机 节点 配对 邀请 host remote',
      localOnly: true,
      Page: NodePanel
    }
  ]
} as const

function defaultKey(id: string) {
  return 'harbor.defaultHost.' + id
}

export function useNodes(connection: string) {
  const [status, setStatus] = useState<NodeStatus>()
  const [error, setError] = useState('')
  const [refresh, reload] = useState(0)
  useEffect(() => {
    setStatus(undefined)
    setError('')
  }, [connection])
  useEffect(() => {
    if (!connection) return
    let disposed = false
    let dirty = true
    let running = false
    async function update() {
      if (running) return
      running = true
      dirty = false
      try {
        const next = await rpc<NodeStatus>('node.status')
        if (!disposed) {
          setStatus(next)
          setError('')
        }
      } catch (e) {
        if (!disposed) {
          setError(message(e))
        }
      } finally {
        running = false
      }
    }
    void update()
    const off = client.onServerEvent((e) => {
      if (e.kind === 'node' && (!e.payload.topic || e.payload.topic === 'catalog')) dirty = true
    })
    let ticks = 0
    const timer = setInterval(() => {
      if (dirty || ++ticks >= 60) {
        ticks = 0
        void update()
      }
    }, 500)
    return () => {
      disposed = true
      off()
      clearInterval(timer)
    }
  }, [connection, refresh])
  return {
    status: connection ? status : undefined,
    error,
    preferred: status?.enabled
      ? (status.defaultHost ?? localStorage.getItem(defaultKey(status.nodeId)) ?? '')
      : '',
    changed: (next: NodeStatus) => {
      setStatus(next)
      reload((n) => n + 1)
    }
  }
}

type Nodes = ReturnType<typeof useNodes>
export const NodesContext = createContext<Nodes | null>(null)

function NodePanel() {
  const { status, changed, error: loadError, preferred: defaultHost } = useContext(NodesContext)!
  const [error, setError] = useState('')
  const [peerName, setPeerName] = useState('')
  const [name, setName] = useState<string>()
  const [confirmRemoval, setConfirmRemoval] = useState(false)
  const [busy, setBusy] = useState(false)
  const [selected, select] = useState('')
  const [page, setPage] = useState<'home' | 'add' | 'invite' | 'settings'>('home')
  function openDevice(peer: Peer) {
    setPage('home')
    setError('')
    setInvite('')
    select(peer.nodeId)
    setPeerName(peer.name ?? peer.alias ?? '')
    setConfirmRemoval(false)
  }
  function home() {
    select('')
    setPage('home')
    setError('')
  }
  const [host, setHost] = useState<string>()
  const [invite, setInvite] = useState('')
  const [link, setLink] = useState('')
  const [invitedFrom, setInvitedFrom] = useState<string[]>([])
  useEffect(() => {
    if (page !== 'invite' || !invite) return
    const incoming = status?.peers.find((p) => !p.address && p.online && !invitedFrom.includes(p.nodeId))
    if (incoming) openDevice(incoming)
  }, [status, page, invite, invitedFrom])
  const [nearby, setNearby] = useState('')
  async function renamePeer(device: Peer) {
    setBusy(true)
    setError('')
    try {
      const result = await client.callHost(device.nodeId, 'device.rename', { name: peerName.trim() })
      if (!result.ok) throw Error(result.error.message)
      changed(await rpc<NodeStatus>('node.status'))
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  async function manage(action: string, fields = {}) {
    setBusy(true)
    setError('')
    try {
      const value = await rpc<NodeStatus | string>('node.manage', { action, ...fields })
      if (typeof value === 'string') {
        setInvitedFrom(status?.peers.map((p) => p.nodeId) ?? [])
        setInvite(value)
      } else {
        if (action === 'revoke' && defaultHost === selected) {
          localStorage.removeItem(defaultKey(value.nodeId))
        }
        if (action === 'rename') setName(undefined)
        changed(value)
        if (action === 'pair') {
          setLink('')
          setNearby('')
          const peer = value.peers.find((p) => p.nodeId === link.trim().split('/')[3])
          if (peer) openDevice(peer)
          else home()
        }
        if (action === 'revoke' || !value.enabled) home()
        if (!value.enabled || !value.discovery) setNearby('')
        if (!value.enabled) setInvite('')
      }
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  if (!status) return <p>{loadError || error || '正在读取节点…'}</p>
  if (status.pairingVersion !== 2) return <p>请更新并重启本机 Harbors 后台，再管理设备连接。</p>
  const { enabled, peers, nodeId, hosts, discovery } = status
  const device = peers.find((p) => p.nodeId === selected)
  return (
    <div className="hb-nodes">
      {(error || loadError) && <p role="alert">{error || loadError}</p>}
      {!device && page === 'home' && (
        <div className="hb-nodes-row">
          本机名称
          <input
            aria-label="本机名称"
            maxLength={48}
            value={name ?? status.name ?? ''}
            onChange={(e) => setName(e.target.value)}
          />
          <Button
            disabled={busy || !name?.trim() || name.trim() === status.name}
            onClick={() => manage('rename', { name })}
          >
            保存名称
          </Button>
        </div>
      )}
      {!enabled ? (
        <>
          <strong>节点互联已关闭</strong>
          <p>开启后将在独立端口监听连接。请只在可信网络内使用。</p>
          <Button variant="primary" disabled={busy} onClick={() => manage('enable')}>
            开启互联
          </Button>
        </>
      ) : (
        <>
          {(device || page !== 'home') && (
            <div className="hb-nodes-row">
              <Button variant="ghost" size="sm" onClick={home}>
                ‹ 设备列表
              </Button>
              <strong>
                {device
                  ? device.nodeId === nodeId
                    ? '本机'
                    : device.name || device.alias || '远程设备'
                  : { home: '', add: '添加设备', invite: '邀请其他设备', settings: '互联设置' }[page]}
              </strong>
            </div>
          )}
          {page === 'home' && !device && (
            <>
              <div className="hb-nodes-row">
                <Button variant="primary" onClick={() => setPage('add')}>
                  <PlusIcon size={15} />
                  添加设备
                </Button>
                <Button onClick={() => setPage('invite')}>邀请其他设备</Button>
              </div>
              <div className="hb-nodes-row hb-nodes-heading">
                <strong>我的设备 · {peers.length + 1}</strong>
                <span>互联已开启</span>
              </div>
            </>
          )}
          {page === 'home' && !device && (
            <>
              <div className="hb-node-device">
                <HomeIcon size={20} />
                <span className="hb-node-info">
                  <strong>本机</strong>
                  {status.name}
                </span>
                <StatusDot tone="running" />
                在线
              </div>
              {peers.map((p) => (
                <button className="hb-node-device" key={p.nodeId} onClick={() => openDevice(p)}>
                  <ServerIcon size={20} />
                  <span className="hb-node-info">
                    <strong>{p.name || p.alias || '远程设备'}</strong>
                    {connectionHint(p)}
                  </span>
                  <StatusDot
                    tone={
                      connected(p) || (p.online && p.supportsControl && p.allowWorkbench)
                        ? 'running'
                        : 'muted'
                    }
                  />
                  {connectionLabel(p)}
                  <ChevronRightIcon size={16} />
                </button>
              ))}
              <div className="hb-nodes-row">
                默认创建主机
                <Select
                  ariaLabel="默认创建主机"
                  value={defaultHost || 'local'}
                  disabled={busy}
                  options={[
                    { value: 'local', label: status.name || '本机' },
                    ...peers
                      .filter(connected)
                      .map((p) => ({ value: p.nodeId, label: p.name || p.alias || '远程设备' })),
                    ...(defaultHost && !peers.some((p) => p.nodeId === defaultHost && connected(p))
                      ? [
                          {
                            value: defaultHost,
                            label:
                              (peers.find((p) => p.nodeId === defaultHost)?.name ?? '原主机') + ' · 离线',
                            disabled: true
                          }
                        ]
                      : [])
                  ]}
                  onValueChange={(id) => void manage('defaultHost', { nodeId: id === 'local' ? '' : id })}
                />
                <span>只用于新建资源，不影响列表</span>
              </div>
            </>
          )}
          {device && (
            <>
              {connected(device) && (
                <div className="hb-nodes-row">
                  设备名称
                  <input
                    aria-label="设备名称"
                    maxLength={48}
                    value={peerName}
                    onChange={(e) => setPeerName(e.target.value)}
                  />
                  <Button
                    onClick={() => void renamePeer(device)}
                    disabled={busy || !peerName.trim() || peerName.trim() === device.name}
                  >
                    保存名称
                  </Button>
                  <small>保存后会同步修改这台电脑在所有工作台中的名称。</small>
                </div>
              )}
              <details>
                <summary>连接信息</summary>
                <p>设备 ID　{device.nodeId}</p>
                {device.address && <p>连接地址　{device.address}</p>}
              </details>
              <section className="hb-nodes-settings">
                <strong>{connectionLabel(device)}</strong>
                <p>{connectionHint(device)}</p>
                {!connected(device) && device.online && device.supportsControl && (
                  <p>本机 ID　{short(nodeId)}　请在对方电脑上核对此编号。</p>
                )}
              </section>
              {(device.allowWorkbench || (device.online && device.supportsControl)) && (
                <section className="hb-nodes-settings">
                  <strong>
                    {device.allowWorkbench
                      ? '已允许对方控制本机'
                      : device.address || connected(device)
                        ? '允许对方反向连接本机'
                        : '确认连接请求'}
                  </strong>
                  <p>
                    授权后，对方可以查看本机全部项目和会话，操作
                    Bot、任务和终端，并在本机执行命令。请只允许可信设备。
                  </p>
                  {device.allowWorkbench ? (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => manage('deauthorize', { nodeId: device.nodeId })}
                    >
                      撤销对方控制权
                    </Button>
                  ) : (
                    <>
                      <p>
                        请核对对方设备 ID　<strong>{short(device.nodeId)}</strong>
                      </p>
                      <Button
                        variant="primary"
                        disabled={busy}
                        onClick={() => manage('authorize', { nodeId: device.nodeId })}
                      >
                        确认允许对方控制本机
                      </Button>
                    </>
                  )}
                </section>
              )}
              <section className="hb-nodes-settings">
                <strong>连接管理</strong>
                <p>断开连接会保留授权。移除设备后，重新连接需要新的邀请和确认。</p>
                <div className="hb-nodes-row">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => manage('pause', { nodeId: device.nodeId, paused: !device.paused })}
                  >
                    {device.paused ? '恢复连接' : '断开连接'}
                  </Button>
                  {confirmRemoval ? (
                    <>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() => manage('revoke', { nodeId: device.nodeId })}
                      >
                        确认移除设备
                      </Button>
                      <Button size="sm" disabled={busy} onClick={() => setConfirmRemoval(false)}>
                        取消
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" disabled={busy} onClick={() => setConfirmRemoval(true)}>
                      移除设备
                    </Button>
                  )}
                </div>
              </section>
            </>
          )}
          {page === 'home' && !device && (
            <div className="hb-nodes-settings">
              <Button variant="ghost" onClick={() => setPage('settings')}>
                <SettingsIcon size={15} />
                互联设置
              </Button>
            </div>
          )}
          {page === 'settings' && (
            <>
              <p>
                本机 · {short(nodeId)}　端口 {status.port}
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={discovery}
                  disabled={busy}
                  onChange={(e) => manage('discover', { enabled: e.target.checked })}
                />
                在局域网广播身份并发现附近节点
              </label>

              <p>关闭互联会断开连接，保留配对，已启动的任务会继续运行。</p>
              <Button disabled={busy} onClick={() => manage('disable')}>
                关闭互联
              </Button>
            </>
          )}

          {page === 'invite' && (
            <>
              <p>
                选择可访问的本机地址，把一次性邀请私下发给对方。5 分钟内有效。对方添加后，请在这里核对设备 ID
                并确认授权。
              </p>
              <div className="hb-nodes-row">
                <input
                  list="node-hosts"
                  aria-label="本机地址"
                  placeholder="本机 IP 或主机名"
                  value={host ?? hosts[0] ?? ''}
                  onChange={(e) => setHost(e.target.value)}
                />
                <datalist id="node-hosts">
                  {hosts.map((ip) => (
                    <option key={ip} value={ip} />
                  ))}
                </datalist>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => manage('invite', { host: host || hosts[0] })}
                >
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
            </>
          )}
          {page === 'add' && (
            <>
              <p>
                在另一台电脑的「管理设备」中选择「邀请其他设备」，将链接粘贴到这里。对方确认后，你就能操作它的完整工作台。
              </p>
              {discovery && (
                <div className="hb-nodes-row">
                  <Select
                    ariaLabel="附近设备"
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
                  申请连接
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}
