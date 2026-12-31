# Harbors Repository Agent Rules

本文件定义面向本仓库所有 Coding Agent 与开发者的强制研发约束。完整知识库入口见 [`docs/README.md`](./docs/README.md)，标准开发流程细则见 [`docs/guides/contributing/development-workflow.md`](./docs/guides/contributing/development-workflow.md)，发版规范见 [`RELEASING.md`](./RELEASING.md)。

## 1. 标准研发流程（强制）

任何代码或配置改动都必须严格遵循以下规则，**禁止在未确认方案前直接修改代码，严禁直接 push 组织仓库 `upstream`**：

1. **先讨论方案**：先阅读相关代码与文档，给出清晰的改动范围、边界和验证计划，与用户对齐确认后再动手实现（纯只读调研无需切分支）。
2. **从 `upstream/main` 切分支（并行时用独立 worktree）**：每次 `git fetch upstream` 后基于最新 `upstream/main` 切出功能分支（如 `feat/<topic>`、`fix/<topic>`、`docs/<topic>`、`chore/<topic>`）。多任务并行、跨模块大改动或主工作区有未提交改动/正在运行服务时，使用 `git worktree add` 切出独立 worktree；单线小修或已处于该任务分支时无需重复嵌套 worktree。**不在本地 `main` 上直接开发提交**。
3. **验证与提交**：开发期间按目标执行 `pnpm build:hub` 或 `pnpm build:full` 及相关测试；提 PR 前统一跑通 `pnpm check`（已包含 `check:docs`、全量构建、`check:tests`、`check:arch`、`check:compat`、`check:frontend-async`、`check:resources`、`test:regression`、`test:zero-egress`、`test:security`、`test:main`、`test:sample`）。
4. **推个人 fork 并向 `upstream/main` 提 PR**：将分支推送到个人仓库 `origin/<branch>`，向组织仓库 `upstream`（`itharbors/harbors`）的 `main` 提交 PR。PR 合并后清理临时 worktree 与分支；本地 `main` 仅用于同步 `upstream/main`。

提交 commit 和创建或修改 PR 时，标题统一使用 `type(scope): 摘要` 或 `type: 摘要`，例如 `fix(nodes): 修复重连后工作台误报未授权`。类型、破坏性变更标记和本地校验命令见[开发流程](docs/guides/contributing/development-workflow.md#标题规范)。

新增测试按行为分层。原子规则放 `tests/unit/`，公开接口黑盒测试放 `tests/module/`，真实浏览器旅程放 `tests/product/journeys/`。交互变更补跑相关产品测试。行为变更按[可测试性规范](docs/guides/contributing/testability.md)和[测试策略](docs/guides/contributing/testing-strategy.md)选择验证层级。PR 写明受保护行为、能触发失败的反例、完成条件、验证环境及未覆盖风险。测试变更须核对 `pnpm review:tests --base upstream/main`，交代原保护和替代证据。

## 2. 架构与质量门禁

- **分层与依赖边界**：严守 8 个包按 L0–L4 分层隔离与单向 DAG，详见 [`docs/architecture/module-boundaries.md`](./docs/architecture/module-boundaries.md)；提交前必须通过 `pnpm check:arch`。
- **协议兼容与版本对齐**：严守 [ADR-0020](./docs/adr/ADR-0020-two-package-protocol-compatibility.md) 双发布包与永久链式兼容原则；提交前必须通过 `pnpm check:compat`。
- 新增或修改工作台功能、导航和布局时，遵循[界面框架设计规范](docs/architecture/ui-framework.md)，按其中的八条红线和验收清单评审。
- **设计系统约束**：前端业务模块禁止硬编码颜色值，必须消费 [`frontend/design-system/`](./frontend/design-system/) 中的语义 Token，详见 [`docs/design/design-system.md`](./docs/design/design-system.md)。
- **前端异步与会话导航约束**（通过 `pnpm check:frontend-async` 守护）：
  1. **跨 `await` 禁读易变渲染闭包**：`async` 事件处理器在 `await` 之后只读本次入参/局部变量、Zustand `getState()` 或最新 `ref.current`，禁止再读取渲染期 `useMemo` Map/列表或旧导航回调（`sessionsById`、`openTask`、`navigation.open` 等）。
  2. **可切换目标的异步请求必带版本戳**：依赖 `target`/`host`/`botId` 的异步读写（如设置页）必须校验递增请求序号 `seqRef`、当前目标一致性和 `mountedRef`，防止慢响应覆盖新目标。
  3. **统一会话打开入口与结构化结果**：打开/创建后打开会话统一走 `useSessionNavigation`（`requestOpenSession` / `openPageNavigation`）并显式处理 `OpenSessionOutcome`（`opened` / `pending` / `inspected` / `unavailable`），禁止在业务层裸调 `tools.openSession` 或把 `inspected`/`pending` 当成错误警告。
- **文档同步**：涉及跨层边界、协议字段或核心状态机变更时，同步更新 `docs/architecture/`、`docs/protocol/` 或补充 ADR；零散产品/技术需求与跨模块方案归档遵循 [`docs/guides/contributing/documentation-rules.md`](./docs/guides/contributing/documentation-rules.md)。

## 3. 产品设计与前端交互

涉及用户可见行为时，把以下工作并入第 1 节的方案、开发和验证步骤。

1. **先看用户路径。** 从[设计入口](docs/design/README.md)找到对应模块，读[通用交互](docs/design/interaction.md)和相关实现。跨模块改动另查[对象关系](docs/design/information-architecture.md)与[工作台](docs/design/workbench.md)。沿着“从哪里进入、操作哪个对象、结果在哪里、如何返回”描述方案，指出与既有行为的差异。
2. **保护工作现场。** 明确当前主机、Bot 或项目、会话或任务。查看对象、关闭视图、停止执行、归档与删除要分开处理。核对窄屏替代入口、草稿、键盘焦点和离线或权限不足的反馈。
3. **查证再写。** 以用户已确认的方案判断目标，以当前源码和可复现结果判断现状。发现差异时分别记录。竞品、路线图、[需求收集池](docs/roadmap/backlog.md)、未批准方案稿、历史 ADR 和[待讨论问题](docs/design/open-questions.md)不能单独作为新增功能的授权。
4. **同步并验证。** 行为变更同步对应设计页，通用规则只在归属文档维护。按[验收清单](docs/design/checklist.md)选取受影响路径，报告实际验证环境、结果及未覆盖项。明确区分模拟数据、真实服务、本地合入和上线状态。

只读讨论不修改文件。纯文档整理按用户指定范围进行，检查相对链接、索引、截图和事实依据。发现产品缺陷时先记录，未经授权不顺带改实现。
