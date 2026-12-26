# [方案标题]

- **状态**：`Draft`
- **日期**：`YYYY-MM-DD`
- **关联需求**：[需求池](../backlog.md)中的 `P-xxx` / `T-xxx`
- **基线提交**：`<git short sha>`

> 处于 `Draft` 状态时仅供讨论评审，不构成编码授权；确认对齐后改为 `Approved` 再按[标准流程](../../guides/contributing/development-workflow.md)实施，进行中标为 `In Progress`。归档时移除此提示，在页首写明 `Archived` 和现行文档相对链接，按[归档规范](../../guides/contributing/documentation-rules.md#33-第三步落地消解与原稿归档docsroadmaparchive)更新[索引](../README.md)。

---

## 1. 背景与要解决的问题

- **现状与痛点**：基于当前源码/复现路径说明真实缺口（附上对应源码文件相对链接）。
- **明确不做什么（Non-Goals）**：划清本次改动的排除范围，防止范围蔓延。

---

## 2. 产品与交互路径（纯底层技术改动可简写“无用户可见变化”）

- **用户路径**：从哪里进入 → 操作哪个对象 → 结果展示在哪里 → 如何返回原位置。
- **与既有行为的差异**：对比现行 `docs/design/` 模块页的规则变化。
- **保护工作现场**：对当前主机、项目/Bot、运行中会话、未保存草稿、窄屏抽屉、离线或权限不足时的处理。

---

## 3. 技术方案与边界影响

- **受影响分层与模块**：对照[模块边界规范](../../architecture/module-boundaries.md)列出 L0–L4 改动点，确认不破坏单向 DAG。
- **协议 / 存储 / 兼容性**：若涉及 RPC、事件或 SQLite 变更，说明新旧客户端/守护进程兼容策略、数据迁移与回退方案。
- **备选方案与取舍**：记录放弃的方案及代价（若构成长期架构决策，落地时须同步沉淀为 `docs/adr/ADR-NNNN-<topic>.md`）。

---

## 4. 验证计划与完成定义 (DoD)

- [ ] 按[可测试性规范](../../guides/contributing/testability.md)说明受影响的行为、可复现的失败反例、实际完成条件、真实与模拟依赖及未覆盖项
- [ ] 单元测试与失败路径回归用例（`tests/unit/...` 或 `tests/e2e/...`）
- [ ] `pnpm check`（含 `build:full`、`check:arch`、`check:compat`）通过
- [ ] 受影响的用户路径按[设计验收清单](../../design/checklist.md)核验（含双语、双主题、窄屏与异常反馈）

---

## 5. 落地消解清单（合入前逐项勾选回填，再归档本稿）

- [ ] 用户可见交互变更已同步至 `docs/design/` 对应页面
- [ ] 模块职责或运行时目录变更已同步至 `docs/architecture/`
- [ ] 跨层/跨端契约变更已同步至 `docs/protocol/`
- [ ] 信任与权限规则变更已同步至 `docs/security/`
- [ ] 关键技术取舍已新增或更新 `docs/adr/`
- [ ] 使用方式或开发流程变更已同步至 `docs/guides/`
- [ ] `docs/roadmap/backlog.md` 对应条目已标记 `Done` 并指向终态文档
