# ADR-0005: 采用「会话即视图」极简交互与多 Bot（文件级长期记忆 + CLI 跨项目会话编排）机制

- **状态**: Accepted（部分条款由 [ADR-0012](./ADR-0012-bot-conversations.md) 取代）
- **演进**: 主会话的特殊规则见后续修订。
- **日期**: 2026-12-12
- **相关文档**: [system-overview.md](../architecture/system-overview.md), [wire-protocol.md](../protocol/wire-protocol.md), [ADR-0004](./ADR-0004-session-process-decoupling.md)

## 1. 背景与问题 (Context)

1. **顶栏 4 视图切换心智冗余**：此前顶栏固定提供 `Agent 对话 | 终端 | 分屏 | 代码变更` 切换器，但每条会话在创建时本质上就已经确定是「结构化 Agent 对话」或「纯终端 Shell」，额外的视图切换增加了理解负担。
2. **缺少跨项目长期记忆与自动派活能力**：普通会话绑定在单一项目目录、服务于单次具体任务；用户需要可创建**多个不同职责的常驻 Bot**（如“前端管家”、“巡检管家”），由每个 Bot 独立维护长期记忆，并按需在指定项目中开启子会话执行任务、收集结果、完成后自动将子会话休眠收尾。

## 2. 备选方案 (Options Considered)

- **方案 A：为每个 Agent 编写私有 Function Calling / MCP 编排服务器**
  - *缺点*：不同 CLI（`agy` / `codex` / `claude`）MCP 配置形态不同，维护重且耦合度高。
- **方案 B（选定）：Bot 独立 Home 目录文件级长期记忆（`SOUL.md` + `MEMORY.md` + 原生 `AGENTS.md`/`GEMINI.md`/`CLAUDE.md`）+ 内置 `harbor` CLI Unix Socket 跨项目会话调度**
  - *优点*：
    1. **零污染消息流**：各主流 Agent CLI 原生自动加载工作目录（`~/.harbor/bots/<botId>/`）下的 `AGENTS.md` / `GEMINI.md` / `CLAUDE.md`，无需篡改用户聊天气泡即可在新建与唤醒（`resume`）时持久生效；
    2. **文件即记忆**：Bot 直接用自身文件读写工具沉淀 `MEMORY.md` 与 `memory/*.md`，用户在前端弹窗也能随时查看和手动编辑；
    3. **所有 CLI 通吃且过程透明**：守护进程启动时在 `~/.harbor/bin/harbor` 生成可执行入口并注入 Bot 进程 `PATH`（附带 `HARBOR_HOME` 与 `HARBOR_BOT_ID`）；Bot 开启的每一个项目子会话都是带 `createdByBotId` 标记的真实 `SessionRecord`（默认设为 `auto` 自动安全执行模式，任务结束后调用 `harbor session hibernate` 自动休眠保留记录）。

## 3. 决策结论 (Decision)

1. **会话即视图（Session-as-View）**：
   - 移除顶栏 4 态视图切换器及会话头部的跨视图跳转按钮；主工作区根据当前选中项直接渲染：Bot → Bot 对话与记忆面板；结构化会话 → `AgentChatPane`；终端会话 → `TerminalPane`。
   - `frontend/feature-diff/` 模块物理保留在仓库中暂不挂载，便于后续演进按需恢复（历史注记：`frontend/feature-diff/` 目录已在后续代码清理中移除）。
2. **多 Bot 模型与文件目录契约**：
   - SQLite 新增 `bots` 表，`sessions` 表平滑迁移新增 `bot_id`（标识所属 Bot，见修订后的 ADR-0012）与 `created_by_bot_id`（标识由某 Bot 开启的项目子会话）。
   - 每个 Bot 对应 `~/.harbor/bots/<botId>/`，包含 `SOUL.md`、`MEMORY.md`、`memory/` 以及自动同步的编排规则说明文件（`AGENTS.md`、`GEMINI.md`、`CLAUDE.md`）。
3. **跨项目子会话默认策略**：
   - Bot 通过 `harbor session start --project <name|id> --kind <agent> --title "<title>" --prompt "<task>" --wait` 开启项目子会话时，子会话默认自动切换为 **`auto`（自动安全执行）** 安全模式；
   - 子会话完成任务后，默认通过 `harbor session hibernate --id <sessionId>` 转入 **`dormant`（已休眠）** 状态，释放后台子进程内存并保留完整对话记录供用户回看或继续追问。

## 4. 影响与代价 (Consequences)

- **正向收益**：界面极其干净直观；Bot 的对话面板 100% 复用 `AgentChatPane` 与 `ADR-0004` 休眠唤醒底座，零重复造轮子；Bot 派活全过程在项目侧栏实时可见、可围观、可人工接管。
- **缓解措施 / 门禁**：`core/bot/` 作为 `core/` 内部顶层单向模块，通过 `.dependency-cruiser.cjs` 严格校验零反向依赖；端到端测试验证 CLI 编排子会话开启、等待完成与休眠收尾全链路。
