# Bot 长期记忆与专题笔记

Harbors 仅维护 **Bot 记忆**；单项目规范与本地记忆完全交由代码仓自身文件（`AGENTS.md`、`CLAUDE.md` 等）与底层原生 Agent CLI 原厂机制管理，平台不在项目会话或项目 Worker 中拼接任何隐式记忆。

## 在设置中心管理 Bot 记忆

在工作台「设置 → Bot」中可分别编辑：

- **角色与主记忆（`SOUL.md` / `MEMORY.md`）**：维护 Bot 的角色职责、跨项目协作习惯与用户长期偏好，保存时通过 SHA-256 哈希做乐观并发校验。
- **Bot 专题笔记（`memory/*.md`）**：按主题拆分详细参考笔记（如 `release-checklist.md`），支持搜索、新建、修改与删除。保存冲突时先复制草稿并重新加载最新内容。

## 目录结构与规则文件同步

每个 Bot 拥有独立的 `homePath` 目录（默认位于 `~/.harbor/bots/<botId>/`）：

- `SOUL.md`：角色定位与协作风格。
- `MEMORY.md`：长期记忆主索引（启动快照自动截断保护，避免撑爆上下文）。
- `memory/<topic>.md`：按需读取的专题 Markdown 笔记（以 `# 标题` 开头，同步时自动提取标题生成近期笔记索引）。
- `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`：由 `core/bot` 自动签发同步的原生 CLI 指令文件，仅包含身份头、一页式 `harbor` 编排速查表、可选全局规则 `~/.harbor/GLOBAL.md` 以及上述人格与记忆索引。若用户手工改写了某份规则文件，Harbors 会识别签名变化并保留手工版本不覆盖。
