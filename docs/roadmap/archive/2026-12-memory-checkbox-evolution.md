# 极简 Markdown Checkbox 单机制 Bot 记忆自优化

- **状态**：`Archived`（阶段验证记录，现行规则见[Bot 长期记忆](../../guides/usage/bot-memory.md)）
- **日期**：`2026-12-19`
- **关联需求**：[backlog.md](../backlog.md) 中的 `P-013`
- **基线提交**：`80dd3239`

---

## 1. 背景与要解决的问题

- **现状与痛点**：Harbors 的 Bot 长期记忆（`SOUL.md` / `MEMORY.md` / `memory/*.md`）完全依赖人工手写或对话中由 Bot 自行改写，运行中反复踩坑或试错成功积累的经验无法被自动提炼；且直接自动写入生效记忆存在幻觉、凭据泄露和污染上下文的风险。
- **明确不做什么（Non-Goals）**：
  - 0 新 SQLite 表、0 新 API Key、0 新顶级页面、0 弹窗/顶栏打扰；
  - 坚持单项目会话 100% 零提示词/零记忆注入，不恢复平台自管项目记忆；
  - 不允许后台流程直接覆写已生效的 `- [x]` 或普通条目，也不引入重型多 Agent 评估编排器。

---

## 2. 产品与交互路径

- **用户路径**：设置中心 →「Bot 主题记忆」（[MemoryPage.tsx](../../../frontend/feature-settings/internal/MemoryPage.tsx)）默认展示「清单」视图（可一键切至「源码」视图）→ 查看带「待确认」标识的 `- [ ]` 候选条目 → 点击复选框一键勾选生效（带 `replaces:<anchor>` 的条目在同一次 CAS 保存中自动移除对应旧行并刷新规则文件），或点击「来源会话」关闭设置弹窗直达对应会话/Worker，或点击 `✕` 忽略移除并记入反例防止复推。
- **异常与保护**：未保存源码草稿时锁定文件切换与手动扫描；若连续提取失败 3 次，自动熔断暂停并在页面内展示弱告警条与「恢复并扫描」按钮。

---

## 3. 技术方案与边界影响

- **L0 契约层**：
  - [memory-checkbox.ts](../../../contracts/primitives/internal/memory-checkbox.ts)：纯函数解析/过滤/勾选替换/移除与稳定行锚点（严格追踪 fenced code block，浏览器/Node 零外部依赖）。
  - [agent-port.ts](../../../contracts/ports/internal/agent-port.ts)：`StructuredAgentSpawnOptions` 新增 `replyOnly?: boolean`。
  - [rpc-schema.ts](../../../contracts/wire/internal/rpc-schema.ts) / [policies.ts](../../../contracts/wire/internal/policies.ts) / [nodes.ts](../../../contracts/wire/internal/nodes.ts)：仅增 `evolution.status`、`evolution.dismiss`、`evolution.run` 三个最小必要 RPC 并纳入跨机白名单，勾选/编辑完全复用现有 `memory.manage` / `bot.setMemory`。
- **L1-B 适配层**：`claude` / `codex` / `antigravity` / `acp` 四适配器实现 `replyOnly: true` 无工具隔离启动，收到工具或权限请求一律硬拒绝并终止。
- **L2 核心层**：
  - [instruction-builder.ts](../../../core/bot/internal/instruction-builder.ts)：截断前调用 `filterActiveMemoryMarkdown`，未勾选 `- [ ]` 不注入且不占 150 行 / 6144 字预算，并剥离行尾 `<!-- ev:... -->` 元数据注释。
  - [core/evolution/](../../../core/evolution/index.ts)：独立可选业务插件（参照 `core/task` 与 `ADR-0017` 隔离），全局单串行队列、0 Token 信号筛选与去噪、24h 签名冷却、30 天 dismissed 反例、3 次失败熔断、180s 临时空目录 `replyOnly` 提取、硬校验证据引用与危险内容拦截、CAS 写入与 10 条未勾选项上限。
- **L3/L4 装配与前端**：由 [bootstrap.ts](../../../server/bootstrap/internal/bootstrap.ts) 组合根注入并受 `bot` 插件开关控制；[MemoryPage.tsx](../../../frontend/feature-settings/internal/MemoryPage.tsx) 全量使用设计系统语义 Token 零硬编码色值。

---

## 4. 验证计划与完成定义 (DoD)

- [x] Checkbox 解析/过滤/替换与代码块隔离单元测试
- [x] `instruction-builder` 过滤与预算保护回归用例
- [x] 四适配器 `replyOnly: true` 参数与强拒绝测试
- [x] `core/evolution` 信号去噪、证据校验、冷却/熔断与 CAS 写入测试
- [x] 前端 `MemoryPage` 清单勾选/替换、忽略反例与来源跳转交互测试
- [x] `pnpm build`、`pnpm build:frontend`、`pnpm check:arch`、`pnpm check:tests`、`pnpm test` 全部通过
