# 系统概览

Harbors 在工作所属主机上托管会话。用户从项目或 Bot 进入工作台。关闭视图只释放客户端资源，运行中的进程与历史由主机管理。核心能力、可选插件及测试归属见[模块职责](module-responsibilities.md)。

## 1. 接入路径

```mermaid
flowchart LR
  Local[本机浏览器] --> Proxy[CLI 工作台代理]
  Proxy -->|回环 WebSocket| D[本机 Daemon]
  CLI[本机 CLI] -->|Unix Socket| D
  Remote[已配对浏览器] <-->|WebSocket| Hub[局域网或外部 Hub]
  D <--> Hub
  Peer[其他主机 Daemon] <--> Hub
  D --> Store[(SQLite)]
  D --> Host[Process Host]
  Host --> Exec[Agent 与终端进程]
```

- **本机**。`harbor start` 启动或复用 Daemon，CLI 提供本机网页与代理。浏览器使用工作台会话。CLI 管理命令直接连接本机 Daemon。端口、认证和重启见[运行时布局](runtime-layout.md)。
- **跨设备与跨主机**。局域网共享和公网中继分别启用。Hub 转发端到端加密消息，目标主机核验身份与资源归属。切换路径不改变执行主机。见[节点协议](../protocol/nodes.md)与[设备信任](../security/permission-matrix.md)。

## 2. 主机内部

`server/bootstrap` 装配领域服务、存储、通信与运行时。Session 协调管理操作，Agent Supervisor 管理执行，适配器把原厂输出转换为 [AgentEvent](../protocol/agent-event-schema.md)。正式 Daemon 通过独立进程宿主托管子进程，程序化调用默认在进程内托管。重启能否接续取决于宿主存活与可回放数据。

[模块边界](module-boundaries.md)按 L0–L4 组织八个顶层包，约束静态导入。上图箭头表示运行时通信。

## 3. 核心运行时序

### 3.1 终端附着与快照恢复

```mermaid
sequenceDiagram
    participant UI as Frontend (xterm.js)
    participant Srv as server (harbor-daemon)
    participant VT as Headless VT Emulator
    participant PTY as OS PTY Process

    UI->>Srv: RPC terminal.attach(sessionId, cols, rows)
    Srv->>VT: snapshot() 获取当前完整屏幕序列化与 seq
    VT-->>Srv: { snapshotAnsi, seq: 1042 }
    Srv-->>UI: RPC Result { snapshotAnsi, seq: 1042 }
    Note over UI: 写入快照立即恢复当前画面，无需重放全量历史
    PTY->>Srv: 原始终端输出字节
    Srv->>VT: write(bytes) -> seq: 1043
    Srv-->>UI: Binary Frame PTY_DATA(sessionId, seq: 1043, bytes)
    UI->>Srv: Binary Frame PTY_WRITE(sessionId, keystrokes)
    Srv->>PTY: write(keystrokes)
```

### 3.2 Agent 识别与“终端 / 原生 App”双轨驱动

```mermaid
sequenceDiagram
    participant User as 用户 / Frontend UI
    participant Srv as server (harbor-daemon)
    participant Adapt as agent-adapters
    participant CLI as Agent CLI

    alt 结构化会话按需启动
        User->>Srv: agent.create 请求延迟启动
        Srv-->>User: 返回可输入的空会话
        User->>Srv: agent.sendTurn 发送首条消息
        Srv->>Adapt: 按会话配置启动引擎
        Adapt->>CLI: 启动结构化子进程
        CLI-->>Adapt: 请求工具审批
        Adapt-->>Srv: 归一化审批事件
        Srv->>Srv: 保存事件与会话状态
        Srv-->>User: 显示待审批内容
        User->>Srv: agent.approve 提交人工决定
        Srv->>Adapt: 传递审批结果
        Adapt->>CLI: 回写决定
    else 终端内手动运行 Agent
        User->>Srv: 在终端启动 CLI
        Srv->>Adapt: 传入前台进程快照与 Hook 信号
        Adapt-->>Srv: 返回识别结果
        Srv-->>User: 终端行显示只读提示，保留视图与按键控制

    end
```

---

### 3.3 历史、队列与草稿

首次连接取会话和待办摘要，按可见范围订阅正文。视图不可见时释放订阅，再次打开按游标补齐。查阅历史无需挂接 PTY。见[历史页与实时流](../protocol/wire-protocol.md#6-历史页与实时流)。

- 服务端按会话持久化待发队列。发送前按当前轮次 ID 匹配完成事件，复核状态与待决审批。旧轮次迟到的结束事件不结清当前轮次，运行时在线时继续等待匹配结果。重启后结果未知的发送暂停核对。附件保留到消息离队，删除会话同步清理队列。
- 浏览器按连接来源和会话标识保存文字草稿，区分远端节点。附件不写入草稿。确认发送或入队后只清除对应原文。

### 3.4 Bot、Worker 与个人任务看板

新对话在首条消息时启动引擎。初始值按[设置中心](../design/features/settings.md)选择，已有会话保留自身配置。项目对话使用仓库规则，平台只为 Bot 管理[长期记忆](../guides/usage/bot-memory.md)。

一次委派对应一条 Dispatch。子会话可以继续使用，回报按原父会话投递。父会话的执行摘要与自身进程状态分开。跨机断线后先核实本轮结果。配置继承和人工介入见[委派规则](../design/features/worker.md)，请求去重与回报见[通信协议](../protocol/wire-protocol.md)。

[任务看板](../design/features/task.md)通过公开能力关联会话或请求启动普通对话。停用看板不影响会话与委派。后台作业归属见[业务插件控制协议](../protocol/business-plugin-control.md)。

## 4. 请求与事实

请求只回复调用者。提交后按连接核验权限和订阅，再分发事实。单个监听器、编码或发送失败应与其他连接隔离。见[消息与诊断](../guides/contributing/messages-and-diagnostics.md)。

## 官方入口的三个发布边界

- 网关沿用 Hub 的路由契约，只处理外层准入、路由元数据、授权策略、限流和密文。网关归档不复制前端。
- 每台主机专属 HTTPS 来源上的可信引导负责配对、身份、加密通道、资源验证和缓存。连接就绪后再取工作台，避免直连依赖工作台启动。
- 完整包携带自己的业务工作台。引导将已验证的单模块及样式交给无同源权限的沙箱，原业务客户端通过专用 MessagePort 访问本次会话。普通工作台、LAN 和自建 Hub 继续原入口。
- 官方引导在临时断线时关闭旧 RPC 端口和保存、外链等请求入口，保留不可交互的 iframe。原控制端口只用于通知断线和交付新端口。重新认证后，仅当主机、设备、批准时间、启动标识和资源清单一致且授权有效时，才向原沙箱交付新的通信端口。客户端重新握手并同步状态，旧请求不重放。

详见[信任边界](../adr/ADR-0024-host-workbench.md)、[资源协议](../protocol/nodes.md#由主机分发工作台)和[发布说明](../../RELEASING.md)。

## 浏览器恢复与空闲请求

- 同一入口只有一个重连控制器。本机由 AppShell 负责，LAN 和已保存的 Hub 目标由 LanGate 的授权观察器负责，官方沙箱由域名对应的可信引导负责。共同使用 protocol-client 的 RetryBudget，在发起时计次。预算不适用于主机到 Hub 或主机间的无人值守重拨。
- 每个活动会话单独合并历史缺口。读取层不叠加重试。超时、临时不可用和背压可以退避，未授权、找不到会话及无效数据停止。释放、断开或目标更换时取消等待，旧响应不能恢复审批权。恢复后以新的实时订阅为准。
- 任务计数和任务中心按活动状态交替读取同一账本。节点设置复用本机节点上下文，远端目标单独订阅。前台依靠变更事件，另每 120 秒校准。隐藏、浏览器离线或断开时停止周期读取，唤醒合并刷新。用量页与诊断页也在后台暂停。保留授权过期、心跳、正在进行的用户操作及实时事件处理。

可信引导在标签页的 sessionStorage 中单独记录一次手动重试的时间戳，下一页读取后删除。重载后沿用首次点击的一秒窗口，受阻的点击不续期。新访问和配对邀请不继承冷却。存储不可用、时间戳损坏或时钟回拨时允许手动操作，仍有同页导航保护。自动重试的次数和截止时间继续独立管理。

唤醒合并按观察器独立记录一秒冷却，使用现有重连间隔常量，不增加计时器。隐藏或离线时结束本波唤醒，保留重试预算和暂停状态。事件合并只作用于浏览器提示，不延后原有退避、业务变更通知和授权清理。目标卸载时随观察器释放。

同源 Hub 标签页按目标节点、Hub 地址和本次握手对象确定连接归属。同目标重新操作也会替换握手。先使旧操作失效，再关闭连接。签名完成、接收状态、保存绑定和移交套接字时均检查归属。接管后只有当前会话处理消息。等待审批期间读取本地状态，通道关闭使等待结束。

LAN 已连探活不扣故障重拨预算。自动引导重载保留首次失败的绝对期限，在前台启动和创建套接字之前核对。LAN 状态检查结束后也要复核，过期不得继续拨号。工作台初始化重试绑定原连接快照。任务和节点读取在途时记录前台恢复，成功沿用结果，失败才补读一次，独立保留业务变更通知。

在设备身份初始化结束与实际拨号之间复查前台和联网状态。接入观察器收到本地延后信号时恢复未使用的拨号次数，远端错误文本不能重置预算。独立引导在当前尝试内等待唤醒。已连接时分别跟踪授权检查的失败与正常探活，恢复成功后重新开始稳定计时。冻结后的 resume 与持久页面 pageshow 只消费一次恢复机会。任务变更通知即使在后台到达也会标记在途查询已过时，前台补读一次，后台不增加轮询。

授权检查用本次检查序号标记在途状态。期间旧套接字断开，由该检查负责决定拨号、失败退避或暂停。进入新连接或探活阶段前释放检查标记，后续断线继续按原规则处理。撤权、卸载等仍可使旧序号失效。

工作台区分传输连接与可写身份。界面操作同时核对所展示的布局身份和当前连接快照，失去身份时撤销终端可写状态。共享客户端独立阻止未确认身份时的非只读 RPC、终端帧和附件上传。文件分片读取后还须核对原连接。通用协议客户端保留旧版协商规则。

## 直连期间的会话归属

官方浏览器的虚拟套接字与主机连接对象拥有授权、E2EE 序号和订阅，底层 WSS 只负责准入、信令和备用传输。两端各自观察 RTC 活性和中继状态。只有健康的直连保留原对象。物理断开时清理未完成握手，显式停用连接器仍销毁会话。备用重拨从 1.5 秒指数退避到 30 秒，握手和路由验证分别限时 10 秒，同一时刻只有一个候选。重挂取消时废弃旧回调。丢失两路后撤销备用重拨，交回引导层，不叠加新业务连接。详见[协议](../protocol/nodes.md)。
