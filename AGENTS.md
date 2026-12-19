# Harbors Repository Agent Rules

本文件定义面向本仓库所有 Coding Agent 与开发者的强制研发约束。完整知识库入口见 [`docs/README.md`](./docs/README.md)，标准开发流程细则见 [`docs/guides/contributing/development-workflow.md`](./docs/guides/contributing/development-workflow.md)。

## 1. 标准研发流程（强制）

任何代码或配置改动都必须严格遵循以下四步，**禁止在未确认方案前直接修改主工作区代码**：

1. **先讨论方案**：先阅读相关代码与文档，给出清晰的改动范围、边界和验证计划，与用户对齐确认后再动手实现（纯只读调研无需切 worktree）。
2. **切出独立 worktree**：方案确定后，基于当前主分支最新提交切出独立的 Git worktree 与功能分支（如 `git worktree add` 或 `harbor ws create`），所有修改均在独立 worktree 中进行，保持主工作区干净。
3. **独立开发、测试与提交**：在 worktree 内完成编码，并至少跑通对应验证门禁（常规改动执行 `pnpm check`，涉及前端时额外执行 `pnpm build:frontend`）。全部通过后在 worktree 分支提交清晰的 `git commit`。
4. **回到主工作区更新**：确认提交完成后，切回主工作区，将主分支快进或合并更新到最新 commit，并按需清理已合入的临时 worktree。

## 2. 架构与质量门禁

- **分层与依赖边界**：严守 7 层物理隔离与单向 DAG，详见 [`docs/architecture/module-boundaries.md`](./docs/architecture/module-boundaries.md)；提交前必须通过 `pnpm check:arch`。
- **设计系统约束**：前端业务模块禁止硬编码颜色值，必须消费 [`frontend/design-system/`](./frontend/design-system/) 中的语义 Token，详见 [`docs/design/design-system.md`](./docs/design/design-system.md)。
- **文档同步**：涉及跨层边界、协议字段或核心状态机变更时，同步更新 `docs/architecture/`、`docs/protocol/` 或补充 ADR；零散产品/技术需求与跨模块方案归档遵循 [`docs/guides/contributing/documentation-rules.md`](./docs/guides/contributing/documentation-rules.md)。

## 3. 产品设计与前端交互

涉及用户可见行为时，把以下工作并入第 1 节的方案、开发和验证步骤。

1. **先看用户路径。** 从[设计入口](docs/design/README.md)找到对应模块，读[通用交互](docs/design/interaction.md)和相关实现。跨模块改动另查[对象关系](docs/design/information-architecture.md)与[工作台](docs/design/workbench.md)。沿着“从哪里进入、操作哪个对象、结果在哪里、如何返回”描述方案，指出与既有行为的差异。
2. **保护工作现场。** 明确当前主机、Bot 或项目、会话或任务。查看对象、关闭视图、停止执行、归档与删除要分开处理。核对窄屏替代入口、草稿、键盘焦点和离线或权限不足的反馈。
3. **查证再写。** 以用户已确认的方案判断目标，以当前源码和可复现结果判断现状。发现差异时分别记录。竞品、路线图、[需求收集池](docs/roadmap/backlog.md)、未批准方案稿、历史 ADR 和[待讨论问题](docs/design/open-questions.md)不能单独作为新增功能的授权。
4. **同步并验证。** 行为变更同步对应设计页，通用规则只在归属文档维护。按[验收清单](docs/design/checklist.md)选取受影响路径，报告实际验证环境、结果及未覆盖项。明确区分模拟数据、真实服务、本地合入和上线状态。

只读讨论不修改文件。纯文档整理按用户指定范围进行，检查相对链接、索引、截图和事实依据。发现产品缺陷时先记录，未经授权不顺带改实现。
