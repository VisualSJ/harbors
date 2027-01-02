# Changelog

All notable changes to Harbors will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- 上级 Bot 可直接推进简单子任务，复杂子任务仍可独立开聊。相关工作可串行复用项目会话，各自保留派发和验收记录。
- 未登记目录可从「无项目」打开临时对话，确认注册后保留原会话与草稿。

- 任务支持暂停、原会话返工、子任务分级验收和跨机停止回执。节点新增可选能力 `task-progression-v1`。混版期间暂停账本交换与跨机任务启动，保留普通会话及在途委派的查询和停止。

- 新建任务账本默认在可信工作台主机间全量同步。升级保留原同步关系，旧独立账本须逐台确认合并。停用任务保留会话。

- **Compatibility Baseline**: `compatTag = harbor.compat.v1`, `protocolVersion = 1` (ADR-0020)
- **Release Packaging**: Atomic per-package builds (`build:hub` / `build:full`), dual cross-platform archives (`harbor-hub` & `harbors`), Ed25519 signed manifests, and Draft Release GitHub Actions workflow.
- **Contribution Workflow**: Branch from `upstream/main` (worktree on demand for parallel tasks), push to personal fork `origin`, and open PRs to `upstream/main`.
