# Harbors Repository Agent Rules

本文件定义面向本仓库所有 Coding Agent 与开发者的强制研发约束。完整知识库入口见 [`docs/README.md`](./docs/README.md)，标准开发流程细则见 [`docs/guides/development-workflow.md`](./docs/guides/development-workflow.md)。

## 1. 标准研发流程（强制）

任何代码或配置改动都必须严格遵循以下四步，**禁止在未确认方案前直接修改主工作区代码**：

1. **先讨论方案**：先阅读相关代码与文档，给出清晰的改动范围、边界和验证计划，与用户对齐确认后再动手实现（纯只读调研无需切 worktree）。
2. **切出独立 worktree**：方案确定后，基于当前主分支最新提交切出独立的 Git worktree 与功能分支（如 `git worktree add` 或 `harbor ws create`），所有修改均在独立 worktree 中进行，保持主工作区干净。
3. **独立开发、测试与提交**：在 worktree 内完成编码，并至少跑通对应验证门禁（常规改动执行 `pnpm check`，涉及前端时额外执行 `pnpm build:frontend`）。全部通过后在 worktree 分支提交清晰的 `git commit`。
4. **回到主工作区更新**：确认提交完成后，切回主工作区，将主分支快进或合并更新到最新 commit，并按需清理已合入的临时 worktree。

## 2. 架构与质量门禁

- **分层与依赖边界**：严守 7 层物理隔离与单向 DAG，详见 [`docs/architecture/module-boundaries.md`](./docs/architecture/module-boundaries.md)；提交前必须通过 `pnpm check:arch`。
- **设计系统约束**：前端业务模块禁止硬编码颜色值，必须消费 [`frontend/design-system/`](./frontend/design-system/) 中的语义 Token，详见 [`docs/design/design-system.md`](./docs/design/design-system.md)。
- **文档同步**：涉及跨层边界、协议字段或核心状态机变更时，同步更新 `docs/architecture/`、`docs/protocol/` 或补充 ADR，详见 [`docs/guides/documentation-rules.md`](./docs/guides/documentation-rules.md)。
