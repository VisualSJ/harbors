# 循环任务日历化重塑、停机错过补跑护栏与守护进程开机自启方案

- **状态**：`Archived`（已落地并通过全量自动化门禁，现行规则已回填至 `docs/design/`、`docs/protocol/`、`docs/architecture/` 与 `docs/guides/`）
- **现行文档**：[任务看板](../../design/features/task.md)、[设置中心](../../design/features/settings.md)、[运行时布局](../../architecture/runtime-layout.md)
- **日期**：`2026-12-19`
- **关联需求**：[backlog.md](../backlog.md) 中的 `P-012`
- **基线提交**：`f6bb46b1`（含工作区已落地的 `P-008`..`P-011`）

---

## 1. 背景与要解决的问题

### 1.1 现状痛点

1. **周期定义反直觉且日历漂移**：现行循环任务仅支持填写“分钟间隔（`1–525600` 分钟）”，用户无法自然表达“每个工作日 09:00”“每周一、五”“每月 1 号/月末”或“打勾完成后隔 N 天再生成”，按固定分钟累加在大小月和夏令时下还会逐月漂移。
2. **电脑重启未手动启动程序时调度静默停摆**：Harbors 虽然具备独立后台 `daemon`（关闭浏览器网页不影响调度），但缺乏可选的用户级开机后台自启开关（macOS `LaunchAgents` / Linux `systemd --user`），也缺少未开启自启时的诚实预期提示。
3. **停机/休眠错过触发点再启动时的行为粗糙，且缺乏“前期未完不叠卡/不空跑 Bot”护栏**：
   - 若上一期生成的待办尚未打勾完成，继续派生新实例会在「今天」堆叠重复垃圾卡片，若指派了 Bot 更会在用户休假无人值守期间每天重复拉起 Agent 白烧 Token；
   - 若休眠或关机错过了预定时刻，纯个人待办需要唤醒即补进「今天」防漏事，而指派了 Bot 的重型任务在错过许久才开机时若不经确认直接在后台突袭跑 Agent，既抢占资源又违背用户预期。
4. **界面交互与主任务列表割裂**：缺少在普通任务排期浮层一键设重复的顺手入口，「循环任务」清单也尚未完全统一为 Things 3 风格的无分割线原地展开卡片与 `[立即运行一次]` 试跑能力；同时指派 Bot 无人值守运行时若处于 `default (Request Review)` 档位极易卡在工具权限审批上停滞。

### 1.2 明确不做什么（Non-Goals）

- **不引入外部云端托管调度服务器**：继续 100% 本地自托管执行。
- **不强制篡改系统启动项**：开机后台自启默认关闭，完全由本机管理员显式开关控制，且严禁通过远端节点或局域网手机连接远程开启/修改宿主机 OS 自启配置。
- **不向受管 Agent 注入任何任务或定时控制指令**：继续严守 `core-task-isolated` 与核心对任务扩展零感知红线。

---

## 2. 产品与交互路径

### 2.1 自然日历周期 + 两种重复基准（替代填分钟数）

1. **固定日历重复（`calendar`）**：绑定规则记录的本地 IANA 时区（如 `Asia/Shanghai`）与触发时刻 `HH:mm`（默认 `09:00`）：
   - **每天**（每 `1` 天，或自定义每 `N` 天）；
   - **每个工作日**（周一至周五）；
   - **每周**（可多选周一至周日，默认当前星期几）；
   - **每月**（指定 `1..31` 号或 `月末`；选 `29..31` 号遇到短月时自动吸附至当月最后一天，不丢月不漂移）；
   - *(底层兼容保留 `custom_minutes` 以无缝兼容存量旧规则与 CLI 分钟级高频巡检)*。
2. **完成后间隔重复（`after_completion`）**：
   - 设定「**上次完成后隔 `N` 天**（`1..365` 天，于 `HH:mm` 生成下一期）」——仅当最新一期实例被标记为 `done`（或 `cancelled`）后，才从完成日往后推算 `N` 天排定下一期，适合不卡死固定星期几的周期维护工作。

### 2.2 后台未启动与开机自启（解决“没启动程序怎么办”）

1. **关网页不断调度**：只要本机 `harbor daemon` 在后台运行，关闭所有浏览器标签页后循环任务照常准点触发。
2. **可选一键「开机后台自启守护进程」**：
   - 在本机桌面工作台「设置 → 设备与连接 → 当前工作台连接」提供**「登录系统时自动在后台启动守护进程」**开关（同步提供 CLI `harbor daemon autostart status | enable | disable`）：
     - macOS 管理用户级 `~/Library/LaunchAgents/dev.harbors.daemon.plist`；
     - Linux 管理用户级 `~/.config/systemd/user/harbors-daemon.service`；
     - 不支持当前 OS 用户级服务管理器时，界面优雅显示只读说明与手动命令提示，不报错崩溃；手机端与跨机工作台仅只读显示状态。
   - 若本机未开启开机自启且存在启用中的循环规则，「循环任务」清单顶部温和提示：`未开启开机后台自启，后台未运行期间到期的任务将在下次启动时按错过策略处理 · [去设置开启]`（可收起）。

### 2.3 停机/休眠错过后再启动的补跑规则与双层硬护栏

#### 两条永不违反的底层硬护栏
1. **单活跃实例护栏（`Forbid` Overlap · 前期未完不叠卡、不空跑 Bot）**：
   - 只要某条循环规则上一次生成的任务实例仍处于未完结状态（`todo` 或 `in_progress` 且未归档删除），无论到达新周期还是重启后台，**一律不再生成第 2 张重复卡片，也绝不重复拉起新的 Bot 会话**（规则列表副标题显示 `等待当前一期完成后继续`）；待用户将当前实例打勾 `done` 或 `cancelled` 后，自动恢复排定下一未来周期。
2. **多次错过合并为至多 1 次 + 7 天陈旧停机上限（Coalesce to 1）**：
   - 停机或休眠期间无论连续错过了 3 期还是 30 期，再启动时**永远只评估最近错过的最后 1 期**（更早错过的周期直接记为已跳过，绝不批量补建垃圾列表）；若距离最近一次预定触发时间已超过 **7 天**，不再自动追跑历史陈旧批次，直接推进至下一个未来周期（仅纯个人待办在 `catch_up_once` 下允许补 1 张今日待办提醒）。

#### 每条规则可选的 3 档「错过预定时间后」策略（`missedPolicy`）

| 策略选项 | 默认适用对象 | 再启动 / 唤醒时的具体行为 |
| :--- | :--- | :--- |
| **`启动后自动补齐最新一次` (`catch_up_once`)** | **纯个人待办默认** | 错过预定时刻后启动时，立即补生成最新这 1 期今日待办放入「今天」；若该规则指派了 Bot 且显式选了此项：滞后 `≤ 2 小时` 内唤醒自动拉起 Bot，**滞后 `> 2 小时` 自动安全降级为“仅补建待办待确认启动”**，防止久未开机突然偷跑重型 Agent |
| **`仅补建待办提醒，暂不自动跑 Bot` (`remind_only`)** | **指派了 Bot 的循环规则默认** | 准点在线（误差 `≤ 15 分钟` 内）正常自动启动 Bot；若因关机/休眠错过超过 `15 分钟` 后才启动，照常将最新 1 期任务卡补进「今天」，但标记为**待确认启动**（不后台偷跑 Bot），行内提示 `错过 HH:mm 预定运行` 并附一键 **`[立即运行]`** 按钮（点一下即刻拉起 Bot，或直接打勾跳过） |
| **`直接跳过，等下一周期` (`skip`)** | 严格定点时效任务按需选择 | 错过预定窗口（`> 15 分钟`）后不补建过期任务、不启动 Bot，直接排定下一个未来周期 |

### 2.4 统一原地卡片交互、`[立即运行一次]` 与无人值守 Bot 权限预设

1. **随处可设重复**：在任意普通任务原地展开卡的「排期日期浮层（`TaskDatePopover`）」底部增加紧凑的「重复：`不重复 ▾`」快捷选择（选定重复规则后自动转为/创建循环规则母版并派生当前待办）。
2. **「循环任务」清单页与普通任务 100% 同构**：
   - 采用一致的无分割线列表 + 第二栏/底栏 `+`（及 `N` 键）1 秒原地新建循环卡 + 单击原地微抬展开编辑卡（移除旧式分钟数大表单）；
   - 折叠行展示：`[循环状态图标]` 标题、自然语言周期与指派摘要（如 `每个工作日 09:00 · 研发 RD · Plan`）、右侧 `下次：明天 09:00` 或 `已暂停`；
   - 原地展开卡直接编辑：标题、描述、**每次派生自动重置为空白未勾选的 Checklist 母版**、日历周期 + 时刻 + 错过策略、可选指派 Bot + **启动权限档位预设（`launchSafetyMode`，指派 Bot 时默认推荐 `plan` 只读巡检以防无人值守卡在工具授权弹窗，选 `default` 时给出温和提示）**；
   - 卡片操作栏提供：**`[▶ 立即运行一次]`**（当场试跑派生 1 条待办实例并可一键跳转查看）、**`[暂停 / 恢复]`**、归档/删除规则，以及折叠查看最近生成的历史实例链接。

---

## 3. 技术方案与边界影响

1. **`contracts/`**：
   - 扩展 `TaskSchedule` 支持结构化 `recurrence`（`calendar` 的 `daily | weekdays | weekly | monthly | custom_minutes` 与 `after_completion` 的 `afterDays`，含 `timeOfDay`、`timeZone`、`missedPolicy: 'catch_up_once' | 'remind_only' | 'skip'`、`launchSafetyMode?: PermissionTier`），完全向后兼容既有 `{ at, minutes }` 字段；
   - `TaskRecord` 支持可选 `sourceRuleId?: TaskUid`、`missedScheduleAtMs?: number`（标识错过窗口待人工点 `[立即运行]` 确认启动的实例）；
   - 新增 `task` 动作 `runNow`（针对循环规则立即手动派生 1 期）与 `confirmMissedRun`（针对 `remind_only` 补建的待确认任务一键触发 Bot 启动）；
   - 新增本机管理 RPC `daemon.autostart`（`{ action: 'status' | 'enable' | 'disable' }` → `{ supported, enabled, platform, servicePath?, reason? }`），安全策略同 `lan.*` 严格限本机连接调用（绝不加入 `nodes.ts` 跨机白名单，且禁止受管 Agent 调用）。
2. **`core/task/`（继续严守 `core-task-isolated`）**：
   - 纯函数日历计算器（基于 `Intl.DateTimeFormat` 指定 IANA `timeZone` 精确推算下一个日历触发点，大小月短月月末吸附，零第三方重型日期库依赖）；
   - 漫游账本确定性实例 ID：日历规则按目标周期槽派生 `rec-<ruleUid>-<slotKey>`，完成后间隔规则按 `rec-<ruleUid>-after-<doneTaskUid>`，HLC 同步跨主力机天然幂等防双份；
   - 调度扫描强制执行「存在未完结 `sourceRuleId` 实例即 `Forbid` 跳过」+「多次错过只取最后 1 期（7 天截止）」+「按 `missedPolicy` 区分自动运行 vs 写入 `missedScheduleAtMs` 待确认」。
3. **`server/` & `cli/`**：
   - `server` 本机系统处理器实现 macOS `LaunchAgents` plist 与 Linux `systemd --user` unit 的幂等写入/启停/状态探测（校验可执行路径与 `HARBOR_HOME`）；
   - `server/bootstrap` 任务自动派发钩子尊重 `missedScheduleAtMs`（未人工确认前不自动调 Bot）并将规则预设的 `launchSafetyMode` 透传给新建的原生 Bot 会话；
   - `cli` 新增 `harbor daemon autostart status|enable|disable`，并扩展 `harbor task schedule` 支持 `--every <daily|weekdays|weekly|monthly|after:Nd>`、`--time <HH:mm>`、`--days <1,3,5>`、`--day-of-month <1..31|last>`、`--on-miss <catch-up|remind|skip>`、`--safety <tier>` 与 `harbor task run-now <ruleId>`（保留 `--minutes` 向后兼容）。
4. **`frontend/`**：
   - `feature-task`：重构 `RecurringOverview` 为与主列表统一的极简原地新建/展开循环母版卡片，`TaskDatePopover` 底部集成快捷设重复，任务行支持 `错过预定运行 · [立即运行]` 一键启动；
   - `feature-settings`：「设备与连接 → 当前工作台连接」接入本机「登录系统时自动在后台启动守护进程」开关（远程/手机只读展示）。

---

## 4. 验证计划与完成定义 (DoD)

- [ ] **日历推算与边界单测**：覆盖 `daily`、`weekdays`（周五跨周末到周一）、`weekly` 多选星期、`monthly`（`31` 号在 2 月平年/闰年及 4 月吸附月底、`last` 月末）、`after_completion`（完成后才起算 N 天）及旧 `minutes` 兼容。
- [ ] **停机补跑与防重叠单测**：① 停机错过 10 个周期重启后严格只补建最新 1 条（超过 7 天停机按策略截止）；② 前一期实例仍为 `todo` 或 `in_progress` 时到点或重启严格 `Forbid` 不生第 2 条、不重跑 Bot；③ 指派 Bot 的规则在延迟 `> 15min`（`remind_only`）或 `> 2h`（`catch_up_once` 安全降级）重启时只建待确认卡片不偷跑 Bot，点 `confirmMissedRun` 后按预设 `launchSafetyMode`（如 `plan`）准确拉起 Bot；④ `runNow` 手动立即试跑正常生效。
- [ ] **开机自启契约与权限隔离单测**：验证 macOS plist / Linux systemd unit 生成与移除逻辑（测试使用隔离临时目录，**严禁在自动化测试中修改宿主机真实的 `~/Library/LaunchAgents` 或 `~/.config/systemd`**！），验证手机/远程连接与受管 Agent 子进程调用 `daemon.autostart` 被拒绝。
- [ ] 全量门禁：`pnpm build`、`pnpm build:frontend`、`pnpm check:tests`、`pnpm check:arch`（0 违规，CSS 0 硬编码色值）与 `pnpm test` 全绿。
