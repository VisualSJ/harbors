# 知识库编写、需求收集与归档规范

同一条规则只在归属页维护。产品操作见[设计](../../design/README.md)，状态与测试责任见[模块职责](../../architecture/module-responsibilities.md)，通信字段见[协议](../../protocol/wire-protocol.md)。其他页面引用原文。

## 1. 文档分层与目录定位

终态文档维护现行规范，演进态文档记录需求与决策过程。设计获批、实现完成和发布验收分别说明。

| 目录 | 属性 | 定位 | 变更频率 | 核心要求 |
| :--- | :---: | :--- | :---: | :--- |
| `docs/design/` | 终态 | 产品目标、用户路径与界面规则 | 随交互变化 | 说明用户操作后看到什么、如何返回、如何验证；存量 UI 歧义单列于 [open-questions.md](../../design/open-questions.md) |
| `docs/architecture/` | 终态 | 当前系统**权威架构与模块边界** | 中低 | 说明运行机制与静态依赖边界，新增或拆分模块时在同一 PR 更新 |
| `docs/security/` | 终态 | 信任边界、权限矩阵、威胁与安全验证 | 随鉴权和权限变化 | 在这里定义谁能做什么，协议页维护字段与错误，设计页说明用户反馈；修改鉴权模型时关联 ADR |
| `docs/protocol/` | 终态 | 跨层与跨端**纯通信与持久化契约** | 中 | 与 `contracts/` 及服务端管理接口严格一致，不含面向终端用户的长篇操作教程 |
| `docs/guides/usage/` | 终态 | 面向使用者与环境维护者的**操作与运维手册** | 中 | 面向具体使用与运维动作，命令与步骤可直接照做 |
| `docs/guides/contributing/` | 终态 | 面向开发者与 Agent 的**研发 SOP 与扩展规范** | 中 | 开发流程、测试策略、新增模块/插件清单及文档规范 |
| `docs/adr/` | 决策史 | 关键技术决策的**背景与权衡** | 只增不删 | 记录“为什么这么选、放弃了什么”；推翻旧决策时新增 ADR 并标注旧文为 `Superseded` |
| `docs/research/` | 调研 | 外部工具/竞品/源码调研沉淀 | 低 | 标注调研时间与信息源，仅保留对本项目有指导意义的结论 |
| `docs/roadmap/` | 演进态 | **需求收集池、里程碑、在途方案与历史归档** | 中高 | 承载 `backlog.md`、`milestones.md`、`specs/`（在途方案）与 `archive/`（完工过程稿） |

---

## 2. 终态文档写入与更新规则

1. **单一真相源（Single Source of Truth）**
   - 架构图、层级禁止矩阵、协议字段表、通用交互规则只在一处主文档维护，其他文档一律通过 Markdown 相对路径引用，严禁多处拷贝导致漂移。
   - **终态目录严禁混写未批准提案**：未决想法一律进 `docs/roadmap/backlog.md` 或 `docs/design/open-questions.md`。
2. **何时必须新建 ADR（`docs/adr/`）**
   - 新增或合并顶层物理隔离目录；
   - 调整层间/模块间依赖方向规则；
   - 引入新的核心运行时依赖（如更换 PTY 后端、更换数据库、引入独立 Sidecar）；
   - 修改协议传输机制或安全鉴权模型。
3. **代码与文档同 PR 演进**
   - 新增逻辑模块或适配器时，同步更新 [module-boundaries.md](../../architecture/module-boundaries.md) 中的模块清单。
   - 新增或修改工作台插件边界规则时，同步更新 [plugin-boundaries.md](../../architecture/plugin-boundaries.md)。
   - 新增或修改协议消息/本机管理契约时，同步更新 `docs/protocol/` 下对应契约页。
4. **文档写作风格**
   - 统一使用中文编写（代码标识符、协议字段、CLI 命令与配置项保留英文原名并用反引号标注）。
   - 结论先行，优先使用结构化表格、清晰目录树和标准 Mermaid 图（不使用 HTML 标签，含括号的节点文案用双引号包裹）。

---

## 3. 产品需求与技术需求的收集、立项与归档

日常冒出的零散产品点子与技术改造诉求，统一遵循 **「收集进池 → 按复杂度分流立项 → 落地拆骨回填 → 原稿归档」** 四步生命周期：

### 3.1 第一步：分流与收集（避免散落与越权）

| 输入类型 | 归属入口 | 处理原则 |
| :--- | :--- | :--- |
| **零散产品想法 / 体验优化 / 技术重构与技术债** | [docs/roadmap/backlog.md](../../roadmap/backlog.md) | 产品需求按 `P-xxx`、技术需求按 `T-xxx` 顺延编号登记一行（状态设为 `Inbox`）。**登记进池不等于获准改代码** |
| **存量界面行为歧义 / 疑似交互问题** | [docs/design/open-questions.md](../../design/open-questions.md) | 先按给定条件复现；确认不改则记录条件后移除，确认为新功能/改造诉求则转入 `backlog.md` |
| **已确认要做、边界清晰的小需求或 Bug 修复** | `harbor task`（任务中心） | 直接建任务执行，无需在 `roadmap/` 写冗余方案稿；完工后若有行为变化直接更新终态文档 |

### 3.2 第二步：复杂需求立项（`docs/roadmap/specs/`）

当某条需求满足以下任一条件时，必须从 `backlog.md` 升级为独立方案稿：
- 跨越两个及以上业务模块或顶层物理层；
- 修改核心用户路径、任务/会话状态机、持久化表结构或跨端通信协议；
- 存在多种技术或交互备选方案，需多轮评审对齐。

**操作方式**：
1. 复制 [docs/roadmap/specs/TEMPLATE.md](../../roadmap/specs/TEMPLATE.md)，命名为 `docs/roadmap/specs/YYYY-MM-<topic>.md`，初始状态为 `Draft`，并将 `backlog.md` 中对应条目更新为 `Planned` 且链接至该方案。
2. 与用户讨论确认范围、边界和验证计划后，将方案状态改为 `Approved`，再按[标准开发流程](./development-workflow.md)实施。

### 3.3 第三步：落地消解与原稿归档（`docs/roadmap/archive/`）

为什么旧方案会变成负担？因为代码合入后，如果把过程方案留在主目录充当现行文档，后续读者就必须自己拼凑“哪段话还有效、哪段话已过时”。因此**方案落地时必须“拆骨入库，原稿归档”**：

1. **回填终态真相**：将已实现的交互规则写入 `docs/design/`、架构边界写入 `docs/architecture/`、协议变更写入 `docs/protocol/`、操作步骤写入 `docs/guides/`、关键技术取舍提炼为 `docs/adr/ADR-XXXX.md`。
2. **归档过程原稿**：
   - 单期方案全部交付后，在原 `specs/YYYY-MM-<topic>.md` 顶部标注归档说明与现行终态文档链接，将文件移入 `docs/roadmap/archive/`（阶段性架构/测试复查报告同理归入 `archive/`）。
   - 分多期（如 P0–P4）推进的大型在途方案，在全部阶段收官前保留在 `docs/roadmap/specs/`，每期合入时同步把已生效部分回填至终态文档；全部收官后再整体移入 `archive/`。
3. **更新需求账本**：在 [backlog.md](../../roadmap/backlog.md) 将对应条目标为 `Done`（附终态文档或 Commit 链接）；评估后决定放弃的需求标为 `Rejected` 并写明一句原因，**不直接删行**，保留决策记忆。

---

## 4. 设计文档维护细则

- 用户路径变化时，同步[设计目录](../../design/README.md)下的对应模块页。跨模块共用的导航、反馈、布局和视觉规则只在对应通用页维护。新增入口补到设计目录，新增共用验收场景补到[验收清单](../../design/checklist.md)。
- 模块页可按“用户目标 → 对象与布局 → 主流程与返回 → 空状态、异常与权限 → 窄屏变化 → 验收场景 → 依据”组织。简单页面合并相邻内容，操作命令链接到 `docs/guides/usage/`。
- 已确认目标、已实现行为和未决问题分开写。描述现状时给出源码、测试或可重复路径。
- 截图使用模拟或脱敏数据，移除凭据、个人路径和真实对话；注明数据来源和展示条件，使用相对路径与有意义的替代文字。

---

## 5. 文档健康度检查清单

在每个里程碑结束或文档整理提交前检查：
- [ ] 从 [README.md](../../../README.md) 与 [docs/README.md](../../README.md) 经各子目录 `README.md` 可到达全部文档，无孤儿文件，所有相对链接和图片路径 0 断链；
- [ ] [docs/architecture/module-boundaries.md](../../architecture/module-boundaries.md) 与源码目录及 `.dependency-cruiser.cjs` 完全一致；
- [ ] `docs/protocol/` 中的事件、管理动作与帧定义与 `contracts/` 及服务端实现一致。对照 `RPC_METHOD`、`ServerEvent`、`AgentEvent` 检查新增名称，再抽查参数、权限、返回值和失败路径；
- [ ] 所有已被推翻的 ADR 已更新状态并指向替代 ADR；所有已完结的 `specs/` 方案已回填终态文档并移入 `docs/roadmap/archive/`。
