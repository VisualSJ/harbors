# 知识库编写与维护规范

为防止项目知识库随着迭代变成“过期文档堆场”，所有贡献者（包括人工与 AI Coding Agent）必须遵循以下维护原则。

---

## 1. 文档分层与定位

| 目录 | 定位 | 变更频率 | 核心要求 |
| :--- | :--- | :--- | :--- |
| `docs/architecture/` | 当前系统**现状与权威架构** | 中低 | 描述“现在系统怎么工作”，代码重构后必须同步更新 |
| `docs/protocol/` | 跨层与跨端**通信契约规范** | 中 | 与 `contracts/` 源码严格保持字段一致，变更需记录版本/兼容性 |
| `docs/adr/` | 关键技术决策的**历史与权衡** | 只增不删 | 记录“为什么这么选、放弃了什么”；决策变更时新增新 ADR 并标注旧 ADR 为 `Superseded` |
| `docs/research/` | 外部工具/竞品/源码调研沉淀 | 低 | 标注调研时间与信息源，仅保留对本项目有指导意义的结论 |
| `docs/guides/` | 可执行 SOP 与开发 Checklist | 中 | 面向动作，步骤明确、可直接对照执行 |
| `docs/roadmap/` | 阶段性目标与验收标准 | 中 | 清晰定义阶段边界与完成定义（DoD） |

---

## 2. 写入与更新规则

1. **单一真相源（Single Source of Truth）**
   - 架构图、层级禁止矩阵、事件字段表只在一处主文档维护，其他文档一律通过 Markdown 相对路径引用，严禁多处拷贝导致漂移。
2. **何时必须新建 ADR**
   - 新增或合并顶层物理隔离目录；
   - 调整层间/模块间依赖方向规则；
   - 引入新的核心运行时依赖（如更换 PTY 后端、更换数据库、引入 Rust Sidecar）；
   - 修改协议传输机制或安全鉴权模型。
3. **代码与文档同 PR 演进**
   - 新增一个逻辑模块或 Agent 适配器时，同步更新 `docs/architecture/module-boundaries.md` 中的模块清单。
   - 新增或修改协议消息类型时，同步更新 `docs/protocol/wire-protocol.md` 或 `docs/protocol/agent-event-schema.md`。
4. **文档写作风格**
   - 优先使用结构化表格、清晰目录树和标准 Mermaid 图（不使用 HTML 标签，带括号的节点名使用双引号包裹）。
   - 结论先行，避免空泛背景铺垫；所有路径、接口名、命令使用反引号标注。

---

## 3. 文档健康度检查清单

在每个里程碑结束前检查：
- [ ] `docs/README.md` 导航树与实际文件列表完全一致，无死链；
- [ ] `docs/architecture/module-boundaries.md` 与 `.dependency-cruiser.cjs` / `pnpm-workspace.yaml` 一致；
- [ ] `docs/protocol/` 中的事件与帧定义与 `contracts/` 源码一致；
- [ ] 所有已被推翻的 ADR 已更新状态并指向替代 ADR。
