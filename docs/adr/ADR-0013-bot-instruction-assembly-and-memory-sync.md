# ADR-0013: Bot 分层提示词拼装、差异化规则文件与记忆同步机制

- **状态**: Accepted
- **日期**: 2026-12-13
- **相关文档**: [ADR-0005](./ADR-0005-multi-bot-memory-and-session-orchestration.md), [ADR-0012](./ADR-0012-bot-conversations.md), [wire-protocol.md](../protocol/wire-protocol.md), [module-boundaries.md](../architecture/module-boundaries.md)

## 1. 背景与问题 (Context)

在 [ADR-0005](./ADR-0005-multi-bot-memory-and-session-orchestration.md) 与 [ADR-0012](./ADR-0012-bot-conversations.md) 落地后，每个 Bot 拥有独立目录 `~/.harbor/bots/<botId>/` 并通过原生 CLI 规则文件注入身份、长期记忆与 `harbor` CLI 编排协议。实际运行中暴露出四类结构性问题：

1. **规则文件双倍注入与 CLI 耦合**：原有实现将同一份完整文档同时写入 `AGENTS.md`、`GEMINI.md` 与 `CLAUDE.md`。Antigravity (`agy`) 会同时加载工作目录下的 `AGENTS.md` 与 `GEMINI.md`，导致整份指令与记忆被重复注入两次，不仅浪费上下文窗口，还削弱模型注意力；同时面向 Antigravity 沙箱的 `BypassSandbox` 说明也污染了 Codex / Claude 的上下文。
2. **上下文无界膨胀与缓存命中率低**：原有实现将 `MEMORY.md` 全量内联且未限制预算，也不索引 `./memory/*.md` 专题笔记；一旦 `MEMORY.md` 持续增长，会挤压会话上下文，且若直接按字符硬截断可能截断未闭合的代码块（```` ``` ```` / `~~~`），进而吞掉尾部 checksum 注释破坏托管校验。此外，缺少按变更频率由低到高排列的分层结构，不利于各模型 Provider 的 Prompt Prefix Cache 命中。
3. **同步闭环不完整**：此前仅在 `bot.create`、`bot.getMemory`、`bot.setMemory` 时刷新派生规则文件，未在 Bot 新建对话、休眠唤醒（`resume`）或轮次结束（特别是 Codex 逐轮 `exec resume`）时触发同步；Bot 自行改写 `MEMORY.md` 或用户编辑 Bot 名称/简介后，新会话可能继续读取陈旧快照。
4. **多端并发写覆盖与手改感知缺失**：前端打开 Bot 设置弹窗期间，后台 Bot 会话可能已更新 `MEMORY.md`；原有 `bot.setMemory` 缺少乐观锁校验，直接整份覆盖易导致记忆丢失。同时，当用户手动修改某份派生规则文件（如 `AGENTS.md`）导致系统跳过覆写时，客户端无法得知哪些文件已脱离自动同步。

## 2. 备选方案 (Options Considered)

- **方案 A：在消息发送时动态拼接系统前缀（不落盘规则文件）**
  - *缺点*：污染对话历史与 UI 消息流，且各 CLI（`agy` / `codex` / `claude`）对额外系统提示参数的形态与 `resume` 行为不一致，违背 ADR-0005「零污染消息流」原则。
- **方案 B：在 `core/agent-supervisor` 中直接依赖 `core/bot` 触发同步**
  - *缺点*：违反 [ADR-0001](./ADR-0001-layered-dag-isolation.md) 与 `.dependency-cruiser.cjs` 的 `core/` 内部单向 DAG 规则（`core/bot` 依赖 `core/agent-supervisor`，反向引入会形成循环依赖）。
- **方案 C（选定）：差异化三文件分工 + Prefix-Cache 友好分层拼装 + 组合根生命周期钩子同步 + 原子写盘与哈希乐观锁（CAS）**
  - *优点*：
    1. 彻底消除 Antigravity 的双倍注入，同时兼容 `agy` / `codex` / `claude` 各自原生加载机制；
    2. 静态前缀稳定、高频变动内容置于末尾且带行级安全截断与代码块自动闭合，兼顾缓存命中与格式完整；
    3. 同步闭环通过组合根注入钩子完成，保持 `core/` 单向 DAG 零环；
    4. 原子写盘 + 独立文件 checksum + `expectedSoulHash`/`expectedMemoryHash` CAS 保障磁盘一致性与并发安全。

## 3. 决策结论 (Decision)

### 3.1 差异化规则文件分工与独立托管校验

每个 Bot Home（`~/.harbor/bots/<botId>/`）下的三份规则文件承担明确职责：

| 文件 | 适用 CLI | 承载内容 |
| :--- | :--- | :--- |
| `AGENTS.md` | 跨 CLI 通用主体（Codex、Antigravity 等） | 平台协议、可选全局规则、`SOUL.md`、`./memory/*.md` 目录索引、`MEMORY.md` 快照（不含 Antigravity 专属沙箱说明） |
| `GEMINI.md` | Antigravity (`agy`) 专属增量 | 仅承载 Antigravity 专属增量规则（如 `harbor` CLI 在 workspace 沙箱中优先使用 `BypassSandbox: true` 的执行说明），不再重复主体内容，彻底解决 `AGENTS.md + GEMINI.md` 双倍注入 |
| `CLAUDE.md` | Claude Code (`claude`) 完整文件 | 完整通用主体 + Claude 专属适配说明 |

- **独立托管校验**：三份文件各自独立计算并附加尾部标记 `<!-- Harbors generated: <sha256> -->\n`。同步时逐文件检查：
  - 若文件不存在、内容与目标一致，或现有文件包含合法且自洽的 `<!-- Harbors generated: <sha256> -->` 校验尾部（兼容旧版三文件同内容格式），则平滑升级/覆写；
  - 若文件被用户手动修改（无合法 checksum 或校验不匹配），则**严格跳过覆写**保留用户内容，并将该文件名记入 `overriddenInstructionFiles` 上报给调用方。
- **原子写盘**：写入 `SOUL.md`、`MEMORY.md` 以及派生规则文件时，统一先写入同目录临时文件再 `rename` 替换目标文件，避免并发读取或异常中断导致半写文件损坏。

### 3.2 分层拼装顺序（最大化 Prefix Cache）与安全预算

提示词主体按**变更频率由低到高**严格分层，由独立的 `instruction-builder` 负责拼装，并保持清晰的 section 结构以便未来扩展（暂不写入易过期的动态项目分支列表或未就绪的 Bot 花名册）：

1. **Platform Protocol（平台协议）**：Bot 身份头（含 Bot 名称与 ID）、长期记忆协议与 `harbor` CLI 跨项目会话编排规范。
2. **Global Rules（可选 `~/.harbor/GLOBAL.md`）**：若 `~/.harbor/GLOBAL.md` 存在且去除空白后非空，则原样内联注入；文件不存在时静默跳过。
3. **Persona（`SOUL.md`）**：全量内联。
4. **Topic Notes Index（`./memory/*.md` 目录标题索引）**：
   - 仅扫描 `./memory/` 顶层非隐藏（不以 `.` 开头）的 `.md` 普通文件；
   - 每个文件仅读取前 **512 字节**，提取首个 `# ` 一级标题（无标题时回退为文件名），并对标题做单行安全清洗/转义（折叠换行与控制字符、防止破坏 Markdown 列表结构）；
   - 按 `mtime` 倒序排列，最多展示 **30 篇**，超出时附加省略数量提示。
5. **Long-Term Memory Snapshot（`MEMORY.md`）**：
   - 置于文档最末尾，节标题明确标注 `Snapshot at session start`，提醒模型会话进行期间应以磁盘最新 `./MEMORY.md` 为准；
   - 按**行**执行安全截断，默认预算为 **150 行 / 6144 字符**；
   - 截断过程中追踪 fenced code blocks（```` ``` ```` 与 `~~~`）开闭状态；若截断落在未闭合代码块内，自动补齐对应闭合围栏，防止后续归档提示与尾部 `<!-- Harbors generated: <sha256> -->` 注释被代码块吞掉；
   - 触发截断时附加明确的归档提示，引导 Bot 将冗长细节拆分沉淀至 `./memory/<topic>.md`。

### 3.3 同步闭环与并发安全（CAS 乐观锁）

1. **无环生命周期同步闭环**：
   - `IBotService` 暴露 `syncInstructions(botId: BotId, options?: { onlyIfModified?: boolean }): Promise<void>`；
   - `bot.create`、`bot.createSession`、`bot.update`（改名/改简介刷新标题）、`bot.getMemory`、`bot.setMemory` 均在 Bot 串行队列内触发同步；
   - 后续由 `server/bootstrap/` 组合根向 `AgentSupervisor` 注入 `beforeSessionSpawn` 钩子（新建与休眠唤醒前必同步）并订阅 `turn.finished` 事件调用 `syncInstructions(botId, { onlyIfModified: true })`，覆盖 Codex 逐轮 `exec resume` 场景且不引入 `core/agent-supervisor -> core/bot` 反向依赖；
   - `onlyIfModified: true` 通过比对 `SOUL.md`、`MEMORY.md`、`~/.harbor/GLOBAL.md`、`./memory/` 目录及其中顶层 `.md` 文件、规则文件以及 Bot 元数据的最近同步快照，实现未变更时的零重写快速短路。
2. **契约扩展与乐观锁（CAS）**：
   - `BotMemorySnapshot` 新增 `soulHash: string`、`memoryHash: string`（基于文件内容 SHA-256）、`overriddenInstructionFiles: readonly string[]`，并保留 `noteFiles: readonly string[]` 向后兼容（可选附带 `noteSummaries` 供界面展示）；
   - `bot.setMemory` 请求参数新增可选的 `expectedSoulHash?: string` 与 `expectedMemoryHash?: string`；提交 `soulMarkdown` 或 `memoryMarkdown` 时，若提供了对应的期望哈希且与磁盘当前哈希不一致，服务端拒绝写入并返回统一错误码 `BOT_MEMORY_CONFLICT`（附带当前哈希与冲突字段明细），避免覆盖后台 Bot 的最新记忆写入；
   - 前端按脏字段分别提交变更并携带对应基准哈希。

## 4. 影响与代价 (Consequences)

- **正向收益**：
  - 消除 Antigravity 双倍提示词注入，显著降低无效 token 消耗；
  - 静态前缀更稳定，提升长对话 Prefix Cache 命中率；
  - `MEMORY.md` 与 `./memory/*.md` 索引有严格预算与代码块安全闭合保护，彻底杜绝截断破坏托管校验标记；
  - 原子写盘与 CAS 乐观锁消除 Bot 与前端并发编辑导致的静默覆盖与半写损坏；
  - `overriddenInstructionFiles` 让用户手改规则文件的状态对上层透明可见。
- **已知代价与风险**：
  - `MEMORY.md` 超过 150 行或 6144 字符后的尾部内容不会自动内联到静态规则文件中，需要模型按提示主动读取磁盘文件或归档到 `./memory/*.md`；
  - 引入 `BOT_MEMORY_CONFLICT` 后，客户端需要处理冲突刷新与合并交互（后续前端阶段完成 UI 适配）。
- **缓解措施 / 门禁**：
  - 将 `core/bot/internal/` 拆分为 `instruction-builder.ts`、`memory-store.ts` 与 `bot-service.ts`，保持单一职责；
  - 通过 `.dependency-cruiser.cjs` 持续守护 `core/` 单向 DAG；
  - 在 `tests/unit/core/bot/` 覆盖三文件差异、旧版 checksum 升级、手改跳过上报、`GLOBAL.md` 注入、512B 标题提取与 30 篇截断、未闭合代码块自动闭合、CAS 乐观锁冲突与 `onlyIfModified` 短路等关键场景。
