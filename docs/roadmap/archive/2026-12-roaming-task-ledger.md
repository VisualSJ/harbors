# 多主力机对等漫游任务账本、跨机资源引用与本机合并回滚方案

- **状态**：`Archived`（已在 `main` 工作区落地并通过全量自动化门禁，保持未提交；现行权威规则见 [ADR-0018](../../adr/ADR-0018-roaming-task-ledger-and-local-merge-reflog.md)、[task.md](../../design/features/task.md)、[nodes.md](../../protocol/nodes.md) 与 [module-boundaries.md](../../architecture/module-boundaries.md)）
- **日期**：`2026-12-19`
- **关联需求**：[backlog.md](../backlog.md) 中的 `P-010`
- **基线提交**：`f6bb46b1`（含工作区已落地的 `P-008`、`P-009`）

> 处于 `Draft` 状态时仅供讨论评审，不构成编码授权；确认对齐后改为 `Approved` 再按标准流程实施。全部落地并回填至终态文档后，将状态改为 `Archived`，在顶部注明现行权威文档链接并移入 `docs/roadmap/archive/`。

---

## 1. 背景与要解决的问题

### 1.1 现状与核心痛点

现行任务系统（`core/task` + `server/nodes` + `frontend/feature-task`）虽已剥离为对核心零侵入的 Things 3 风格个人事项看板与多会话活书签（`sessionIds[]`），但在多机互联下仍沿用早期的**「按物理机器分散独立建库 + 前端拉取硬拼」**模型，存在 5 个根本矛盾：

1. **人的待办被按机器切碎，且编号撞车**：每台机器维护各自独立的自增整数主键（`#1, #2, #3...`），新建一条个人待办被迫先思考“存到哪台机器”，多机混排时还会出现多个同号任务。
2. **双主力电脑轮流离线办公时体验断裂**：用户在台式机 A 与随身笔记本 B 之间切换工作（另一台随时合盖休眠或不在同一网络）时，既不能采用“固定单主库”（否则主库离线时手头电脑无法新建或勾选任务），也不能沿用“按机分散库”（否则电脑 A 离线后，在笔记本 B 上连将任务改期、记备注或打勾完成都被锁死为“设备离线只读”）。
3. **一张任务卡无法跨主机绑定多条会话，也无法跨主机串联依赖**：真实多机研发任务往往横跨多台机器（如一张任务卡同时追踪 `MacBook` 前端对话 + `Linux` 后端对话 + `Mini` 联调终端，或本机前置任务完成后自动解锁远端机器上的 Bot 任务）；单机隔离库卡死了跨机 `sessionIds[]` 关联与跨机 `depends[]` 依赖。
4. **纯计算服务器被迫承载个人待办插件**：纯远程被控编译机/GPU 服务器本只需提供终端、项目对话与 Bot 执行能力，无需存储用户的个人日程与循环待办。
5. **误同步（公私混库）缺乏后悔药**：传统 CRDT / 多主同步一旦误将私人电脑与团队/公司共享机器开启同步，两边数据混杂后无法精准拆离回滚，若直接在共享机器上执行普通删除又会反向同步删光私人电脑上的原始任务。

### 1.2 外部标杆调研与吸收

| 标杆产品 | 核心做法 | 本方案的吸收与针对性补强 |
| :--- | :--- | :--- |
| **Things 3** (*Things Cloud*) | 本地全量 SQLite + 属性级增量合并；**循环规则模板与生成的单次待办实例物理分离**；删除/完成优先防诈尸 | 吸收「模板与单次实例分离」「属性级合并」「删除墓碑优先（Delete-Wins）」 |
| **Actual Budget** (*James Long*) | 纯自托管本地 SQLite 业务表 + 不可变字段级变更日志表 + **HLC（混合逻辑时钟）**，零重型第三方 CRDT 库依赖 | 吸收 SQLite 双表（物化视图表 + HLC 变更日志表）解决无中心 P2P 系统时钟漂移 |
| **Linear** (*Sync Engine*) | 本地全量缓存秒开，对父子/前置依赖 **DAG 强制执行环路检测** | 针对无中心离线并发改依赖可能拼出 `A ↔ B` 环路的问题，补齐**合并事务内确定性自动破环机制** |
| **Git `reflog`**（本方案原创融合） | 仓库工作树跨端一致，但每台机器各自保留不跨端同步的本地引用变更历史以支持后悔回滚 | 引入**每台机器本地私有的「操作合并记录表（Local Merge Journal）」**，支持公私混库时一键断连并物理无痕剥离（Purge） |

### 1.3 明确不做什么（Non-Goals）

- **不引入任何官方中心云服务器或外部账号体系**：100% 运行在 Harbors 既有自托管 TLS 节点互联通道之上。
- **不破坏核心层与任务扩展的物理隔离红线**：`core/task` 继续零静态依赖 `session / bot / worker`；继续严禁受管 Agent / Bot 子进程调用 `harbor task` 或感知任务状态；不在任何对话/终端界面塞入任务横幅或会话锁。
- **不对配对节点默认自动混库**：工作台控制授权与「共享个人任务账本」严格解耦，未显式开启账本共享的节点绝不接收或流出任何个人任务数据。

---

## 2. 产品与交互路径

### 2.1 两类多机节点角色的自然分层

在多机网络中，任一已配对节点对任务中心而言清晰分为两类角色（在「设置 → 设备与连接 → 多机互联」的已配对设备项上通过一个独立开关控制）：

| 节点角色 | 开关状态 | 适用设备 | 存储与行为边界 |
| :--- | :---: | :--- | :--- |
| **纯计算/执行节点**（默认） | `共享个人任务账本：关` | 远端 Linux 开发机、GPU 服务器、临时协助的同事电脑 | **不存储、不拉取、不合并个人任务账本**（甚至无需启用 `task` 插件）；仅作为资源节点供你的任务卡跨机关联其会话（`@<nodeId>/sess_xxx`）或跨机指派其 Bot（`@<nodeId>/bot_xxx`） |
| **漫游账本对等节点**（本人多主力机） | `共享个人任务账本：开`（需双方已授予工作台互控并显式确认） | 本人的台式机 + 随身笔记本 | 本地持有**完整个人任务账本副本**；离线时各自 100% 可读可写，在线时自动双向增量同步收敛为同一份任务列表 |

- **首次开启确认**：打开「共享个人任务账本」开关时，弹窗明确提示“将把本机现有 `X` 条任务与 `<对端设备名>` 的现有任务双向合并为同一账本（首次合并将自动生成本地回滚点，可随时一键剥离还原）”。

### 2.2 日常漫游与多机并行推进路径

1. **免选存放主机，哪台在手头哪台就是主力机**：
   - 在任何一台主力电脑（或连着该电脑的已配对手机）打开任务中心，按 `N` 或点 `+` 原地新建任务时，**彻底移除“选择任务存放主机”下拉框**；任务立即写入当前机器本地账本（`0ms` 响应），无论其他电脑是否开机或在同一网络，新建、编辑、排期、Checklist 勾选、完成与撤销均 **100% 可用，彻底消灭任务卡片自身的“设备离线只读”限制**。
2. **跨机多会话活书签（`sessionIds[]`）**：
   - 在任务原地展开卡点「关联会话」，搜索选择器汇总列出**本机 + 所有已授权节点**的可见基础会话（项目对话、Bot 对话、Worker、持久终端），多机时标明所属主机；
   - 同一张任务卡可同时绑定多台不同机器上的会话（内部统一规范化为 `@<nodeId>/sess_xxx` 或本机指纹限定 ID，并随任务保存轻量冗余显示摘要 `{ hostName, scopeName, title, lastState }`）；
   - 当某台关联会话所在主机临时离线（或在 `A↔B↔C` 拓扑中当前电脑未直连该主机）时，仅该条关联会话行显示 `主机名（离线）· 会话标题`，**不阻塞任务本身的编辑与勾选完成**。
3. **跨机指派 Bot 与单点幂等触发**：
   - 「指派 Bot」选择器列出本机 + 所有已授权主机的 Bot（如 `研发 RD · Mini`）；
   - 前置依赖与计划时间就绪且 `sessionIds` 为空时：
     - 若目标 Bot 所在主机当前在线，自动在该目标主机上为该 Bot 启动第 1 条普通原生对话（使用确定性预留会话 ID `sess_task_<taskUid>` 保证跨机全局至多创建一次），并将新会话 ID 写回任务的 `sessionIds[]`；
     - 若目标 Bot 所在主机当前离线，任务状态留在 `todo` 并在行尾温和提示 **`等待 <主机名> 在线后启动`**（用户可随时改派或手动处理，目标主机一上线即自动补发启动）。

### 2.3 本机独立「操作合并记录」与公私混库一键无痕回滚

1. **查看本机合并历史**：
   - 在任务中心顶栏 `··· → 同步与合并记录`（或「设置 → 设备与连接」对应账本节点旁）打开本机合并记录抽屉；
   - 按时间倒序展示**当前这台机器本地接收合入的同步批次**（每台机器因接收顺序与本地旧值不同，记录各自独立，不跨机同步）：每行清晰列出 `时间 · 来源设备名 · 合入新增 X 条 / 更新 Y 条`（若发生过离线依赖环路自动破环，同步高亮列出具体解除的依赖边）。
2. **一键「断连并回滚剥离」（解决公私混用 / 误同步事故）**：
   - 支持**按单次合并批次**回滚，或**按某台来源设备（含经中间节点摆渡进来的原始作者 `originNodeId`）一键全量剥离**：
   - **执行步骤与保护**：
     1. **Dirty-Check 预览弹窗**：自动扫描将被剥离的任务中，是否存在“合入后用户又在本机手动修改过”的条目及“合入后已在本机触发运行中的 Bot 会话”，清晰列出明细并提供勾选项：
        - `保留我在本机后续编辑过的 N 条任务（转为本机独立任务）`（默认勾选，也可取消勾选以全部彻底清除）；
        - `同时停止并归档由被剥离任务在本机自动拉起的在途会话`（如有）。
     2. **先断同步再本地物理抹除（Purge）**：确认后，第一步自动关闭与该来源设备的「共享个人任务账本」开关并清空对应同步游标；第二步在本机单事务内逆向回放合入前快照（`Before-Image`）——**对方纯新增引入的任务直接从本机 `tasks` 与 `task_mutations` 物理 `DELETE` 彻底抹除（连墓碑都不留，零隐私残留，且绝不向对端广播任何删除墓碑，保证对方机器上的原始数据毫发无损）**；对方修改过的本机原有任务字段按 `prevValue` 精准还原。

---

## 3. 技术方案与边界影响

### 3.1 受影响分层与单向 DAG 核验

对照[层级隔离与单向模块依赖规范](../../architecture/module-boundaries.md)：

| 层级与模块 | 改动职责 | 依赖边界核验 |
| :--- | :--- | :--- |
| **`contracts/`** (`L0`) | 任务主键类型演进为紧凑字符串 `TaskUid`（兼容解析旧数字入参）；定义 HLC 字符串格式、任务增量同步帧 `TaskSyncDelta`、跨机资源引用结构 `{ refId, hostSnapshot }` 与本地合并批次查询/回滚契约 | 零外部依赖，纯类型与纯函数校验器 |
| **`core/task/`** (`L2` 独立扩展) | 升级 SQLite 存储为 `tasks` + `task_mutations` + `task_sync_peers` + `task_merge_batches / task_merge_undo_entries`；实现 HLC 时钟推进、标量 LWW + 集合 OR-Set 合并、Delete-Wins 墓碑、离线 DAG 成环自动破环、循环规则离散槽确定性派生及本地 Before-Image 物理剥离回滚 | **继续仅依赖 `contracts` 与 `node:sqlite`**，100% 零 `session / bot / worker` 引用，严守 `core-task-isolated` |
| **`server/nodes/` & `server/bootstrap/`** (`L3`) | 扩展配对节点状态持久化 `syncTasks: boolean` 显式双向开关；节点握手在线或本地任务变更时按版本向量（`VersionVector`）流转 `task.sync` 增量批次（整批事务提交后再唤醒组合根的任务派发钩子）；跨机指派 Bot 使用确定性 `reservedSessionId` 单点触发 | 仅在 `server` 唯一组合根协调节点通道与可选 `bot` 启动器，不破层 |
| **`cli/`** (`L4-A`) | `harbor task` 支持 `TaskUid`、4~8 位唯一短前缀（如 `a7f3`）及本机旧整数别名定位；新增 `harbor task sync-log` 与 `harbor task unmerge --batch <id> \| --from-node <nodeId> [--dry-run]` | 仅依赖 `contracts` 与本机 Unix RPC |
| **`frontend/`** (`L4-B`) | `state-tasks` 改为直连当前所连宿主单一融合账本（移除前端多主机 `task.list` 轮询拼表与新建任务选主机框）；`feature-task` 支持跨主机关联会话/跨主机指派 Bot 选择器、离线待派发状态胶囊与「同步与合并记录 / 一键回滚剥离」抽屉；`feature-settings` 在设备配对项增加「共享个人任务账本」确认开关 | 严守 `frontend-task-composition-only` 与 `design-system` 零硬编码色值 |

### 3.2 存储模型、HLC 同步算法与 7 项工程补丁

#### 1. 全局唯一标识与无感迁移
- 新建任务主键采用紧凑全局唯一格式：`<8位节点指纹前缀>-<单调ULID/Base36>`（例如 `44c78bbf-01jfe9k2m4`），循环规则单次生成实例采用确定性派生键 `rec-<ruleUid>-<slotIndex>`（其中 `slotIndex = floor((triggerMs - anchorMs) / intervalMs)`，彻底消除多机跨天或分钟级间隔算偏导致的双份生成）。
- **存量无缝迁移**：升级启动时，自动在写事务内先备份快照，再将本机既有整数 `id` 任务原地映射为 `<本机8位前缀>-<原数字id>`，同时保留 `legacy_local_id` 唯一索引，使旧脚本、书签与命令行输入原数字编号依然 100% 命中。

#### 2. SQLite 四类表结构分工
1. **`tasks`（物化当前视图表，跨账本节点终态收敛一致）**：保存当前各标量字段最新值与对应字段级 `*_hlc`、规范化后的集合快照（`tags`、`depends`、`session_refs`）、循环模板定义及 `deleted_hlc`（非空表示已软删除）。
2. **`task_mutations`（跨账本节点同步的不可变增量日志表）**：
   - 主键 `(origin_node_id, origin_seq)`，携带 `hlc TEXT`、`task_uid TEXT`、`op_kind`（`set_scalar` | `elem_add` | `elem_remove` | `task_delete` | `task_restore` | `comment_add`）、`field_or_set TEXT`、`payload_json TEXT`。
   - **标量合并**：同一 `(task_uid, field)` 比较 `hlc`（`物理毫秒15位:逻辑计数6位:节点ID`，字典序即全序）；若收到对端 HLC 物理部分超出本机当前时间 `+5 分钟`，拒绝推进本地时钟并返回时钟漂移告警提示用户校准系统时间。
   - **集合合并（`sessionIds` / `tags` / `depends`）**：按元素维护 `(task_uid, set_name, elem_key, added_hlc, removed_hlc)`，仅当 `added_hlc > COALESCE(removed_hlc, '')` 时元素有效，完美保留双端离线各自新增绑定的会话或标签。
   - **删除优先（Delete-Wins）**：当 `deleted_hlc` 非空且大于最新 `restore_hlc` 时，任务处于删除墓碑态（不出现在任何活跃/日志/归档清单中），任何并发的普通标量或集合修改虽照常落日志但不会令已删任务“诈尸”复活；墓碑满 90 天且所有已配对账本节点水位均已越过时可由离线精简工具回收。
3. **`task_sync_peers`（本机私有表，不跨机同步）**：
   - 记录显式开启账本同步的对端 `peer_node_id`、`enabled` 以及已知各 `origin_node_id` 的连续最大序号 `version_vector_json`（天然支持 `台式机 A ↔ 笔记本 B ↔ 家里主机 C` 的非直连摆渡传递）。
4. **`task_merge_batches` & `task_merge_undo_entries`（本机私有 `reflog` 表，绝不跨机同步）**：
   - 每次在单个 SQLite 事务内合入来自 `peer_node_id` 的一批远端 `task_mutations` 时，写入一条 `task_merge_batches(batch_id, peer_node_id, peer_name_snapshot, applied_at_ms, inserted_count, updated_count, cycle_fixes_json, rolled_back_at_ms)`；
   - 对批次内触及的每一个 `(task_uid, target_field_or_elem)`，在改写 `tasks` 前先将本机合入前的旧状态写入 `task_merge_undo_entries(batch_id, seq_in_batch, origin_node_id, task_uid, entry_kind, prev_state_json, applied_mutation_key)`。

#### 3. 离线依赖 DAG 成环的确定性自动破环
- 远端批次在同一事务内重放完所有 `parent` 与 `depends` 元素变更后，对本批次涉及的连通子图执行一次按 `task_uid` 字典序固定的拓扑/DFS 环路扫描：
  - 若检测到环路（如离线期间 A 设 `T1 -> T2`、B 设 `T2 -> T1`），在环上所有边中找出 **`added_hlc` 最小（或并列时字典序最小）的那条边**（或导致闭环的冲突边，规则在所有节点 100% 确定性一致，确保各节点破环后图结构完全相同），将其在物化视图中摘除并追加一条本地说明动态“检测到跨机离线循环依赖，已自动解除与《…》的冲突依赖边”，同时记入本次 `merge_batch.cycle_fixes_json`。

#### 4. 整批事务后再触发 Bot 调度 & 确定性预留会话防重
- **禁半截状态抢跑**：同步批次必须在单个 `BEGIN IMMEDIATE ... COMMIT` 事务内完整重放所有变更后，才发出一声 `tasks.synced` 事件触发本机任务调度检查器；
- **单点幂等拉起**：
  - 若 `assigneeBotId` 属于本机（或另一台账本节点），**严格只由该 Bot 物理所属的那台机器**在本地检查就绪并拉起对话；
  - 若 `assigneeBotId` 属于一台未加入账本同步的纯计算节点 `C`，由当前在线且与 `C` 连通的账本主机发起跨机创建，并强制传入确定性 `reservedSessionId = "sess_task_" + taskUid`——节点 `C` 按会话主键幂等保护，确保即便两台主力机同一毫秒并发请求，节点 `C` 也至多只创建 1 条对话并返回同一 `sessionId`。

---

## 4. 验证计划与完成定义 (DoD)

- [ ] **核心同步与冲突消解单测**（`tests/unit/core/task/`）：覆盖 HLC 时钟推进与 `+5min` 异常时钟漂移拦截、双端离线并发改不同字段合并、双端离线同时往同一任务追加 `sessionIds` 取并集、Delete-Wins 防删除诈尸、离线互设 `A ↔ B` 依赖环路确定性破环且双端收敛一致、分钟级/日级循环规则双端离线不生成重复待办。
- [ ] **三节点摆渡与防重派发集成测试**（`tests/e2e/`）：
  - `A ↔ B` 同步后断开 `A`，`B ↔ C` 连通后能把 `A` 创建的任务经版本向量完整摆渡同步至 `C`；
  - 双主力机同时在线时解锁指派给某台机器（及纯计算节点 C）Bot 的就绪任务，严格只创建 1 条原生对话；离线笔记本解锁指派给家里离线主机 Bot 的任务时呈现“等待主机在线后启动”，重连后自动补发。
- [ ] **公私混库一键无痕回滚单测与端到端测试**：
  - 模拟 `私人机 A` 与 `共享机 B` 误开启账本同步后，在 `B` 执行「断连并回滚剥离」：验证 `B` 上由 `A` 引入的任务与同步日志被 100% 物理抹除（零墓碑残留）、`B` 原有被覆盖字段精准恢复 `prevValue`、合入后在 `B` 手改过的任务支持按选项保留，且**重连工作台控制（不开启账本同步）后绝不会向 `A` 发送删除指令抹掉 `A` 的原始任务**。
- [ ] **静态与前端门禁**：`pnpm check`（含 `pnpm check:arch`、`pnpm check:tests`、`pnpm test`）与 `pnpm build:frontend` 全绿；中英双语、Graphite/Pearl 双主题、桌面与 `390px` 窄屏验收通过。

---

## 5. 与既有知识库文档的融合清单（Approval 后落地消解映射）

本方案与既有文档体系完全兼容衔接；待方案由 `Draft` 确认为 `Approved` 并实施落地时，按以下映射逐份融合回填至终态文档，确保单一真相源零冲突：

| 既有终态文档 | 当前文档表述 | 本方案融合与改写要点 | 保持不变的既有红线 |
| :--- | :--- | :--- | :--- |
| **[docs/design/information-architecture.md](../../design/information-architecture.md)** | 任务作为可选扩展单向关联同机会话与同机 Bot | 更新对象关系图：明确个人任务账本支持在本人多主力机间对等漫游，且单条任务可**跨主机**单向关联任意已授权节点的会话（`@<nodeId>/sess_xxx`）或指派跨机 Bot | 核心层（主机、项目、Bot、基础会话）对任务扩展继续 100% 零感知 |
| **[docs/design/features/task.md](../../design/features/task.md)** | 新建任务在多机下用 `Select` 选存放主机；仅能关联同机已有会话、指派同机 Bot | ① 移除“新建任务选存放主机”（免选主机本地即建）；② 关联会话与指派 Bot 扩展为跨机全目录可选，补齐远端离线时 `等待 <主机> 在线后启动` 与关联会话离线灰阶展示；③ 新增 `··· → 同步与合并记录` 及一键断连无痕回滚交互 | 保持 `P-009` 标准三栏同构外壳、统一 `44px` 顶栏、7 清单口径、单枚冷热聚合胶囊与零会话横幅 |
| **[docs/design/features/settings.md](../../design/features/settings.md)** & **[multi-host.md](../../design/features/multi-host.md)** | 「设备与连接」管理节点双向控制权；远端离线时该机任务呈离线只读 | 在「设备与连接 → 多机互联」已配对节点项增加独立的**「共享个人任务账本」显式开关**（区分“本人另一台主力电脑”与“纯计算服务器”）；明确漫游任务本身永不因远端节点离线而锁死只读 | 「设备与连接」单页三段式结构不变；未开账本共享的节点零个人任务落盘 |
| **[docs/design/checklist.md](../../design/checklist.md)** | 验证多机离线任务只读与同机多会话绑定 | 更新回归项：验证双主力机离线各自改任务重连无损合并、跨机绑定多台主机会话、跨机指派离线主机 Bot 挂起待上线补发、以及误开启账本共享后一键断连物理剥离回滚 | 其余 10 项核心工作台、输入栏、旁路问答与动效验收项保持不变 |
| **[docs/architecture/module-boundaries.md](../../architecture/module-boundaries.md)** & **[system-overview.md](../../architecture/system-overview.md)** | `core/task` 管理单机 `tasks` 表，组合根注入同机 Bot 启动函数 | 更新 `Task 精简存储` 小节为四表结构（`tasks` + `task_mutations` + 本地私有 `task_sync_peers` + 本地私有 `task_merge_batches/entries`）；组合根启动钩子支持按 Bot 归属机单点触发及纯计算节点 `reservedSessionId` 跨机幂等触发 | `core/task` 继续仅依赖 `contracts` 与 `node:sqlite`，`core-task-isolated` 架构门禁零放宽 |
| **[docs/protocol/nodes.md](../../protocol/nodes.md)** & **[business-plugin-control.md](../../protocol/business-plugin-control.md)** | `node.call` 透传单机 `task` 请求，任务按 `主机 + 数字 ID` 寻址；无跨节点任务同步协议 | 新增账本共享握手标识与 `task.sync`（基于 `VersionVector` 的 HLC 增量批次拉取/推送，允许经共同配对的账本节点摆渡账本日志，但仍严禁会话/终端控制指令多跳转发）；纯计算节点停用 `task` 插件不影响被跨机绑定会话 | 会话、终端与 RPC 控制面继续严格禁止递归多跳转发；本机业务插件启停安全契约不变 |
| **[docs/guides/usage/tasks.md](../../guides/usage/tasks.md)**、**[multi-host-nodes.md](../../guides/usage/multi-host-nodes.md)** & **[compact-tasks.md](../../guides/usage/compact-tasks.md)** | 命令行用整数 ID；多机按创建时间混排各机任务；离线精简旧交付表 | 更新使用手册：说明双主力机开启账本共享步骤、CLI 短唯一码/旧数字别名用法、`harbor task sync-log / unmerge` 回滚命令；`compact-tasks.md` 补充超过保留期的陈旧删除墓碑与已归档老合并回滚快照离线瘦身说明 | 单机用户零额外配置开箱即用 |
| **新增 `docs/adr/ADR-0018-roaming-task-ledger-and-local-merge-reflog.md`** | 尚无多机任务同步决策记录 | 落地时正式沉淀 ADR-0018，记录为何放弃中心云同步、放弃全自动无开关混库、采用 SQLite HLC + 元素集 + 本机独立 `reflog` 物理剥离回滚的完整架构权衡 | 与 [ADR-0001](../../adr/ADR-0001-layered-dag-isolation.md) 及 [ADR-0017](../../adr/ADR-0017-business-plugin-boundaries.md) 完全自洽 |
