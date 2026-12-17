# Harbors 项目知识库

欢迎来到 **Harbors** 项目知识库。本目录是项目架构设计、协议契约、关键技术决策（ADR）、外部调研与开发规范的**唯一权威文档源（Single Source of Truth）**。

> Harbors 是一个借鉴 `tmux` 后台持久化控制面与 `Orca` 多 Agent 原生体验的本地多 Agent 开发与终端编排平台：
> 1. 底层以无界面后台守护服务器（`server`）统一托管多终端 PTY 与工作区隔离；
> 2. 前端通过统一通讯协议渲染多终端会话并支持断线无损恢复；
> 3. 服务端自动识别并双轨适配主流 Coding Agent CLI，向上层协议输出标准事件流，驱动原生 Agent App 体验。

---

两台 daemon 互联请阅读[节点配对、授权与协议](protocol/nodes.md)。

独立更新前后端请阅读[业务插件独立发布与回滚](guides/plugin-releases.md)。新增插件或调整模块边界前，先阅读[插件与模块边界规范](guides/plugin-boundaries.md)。
为业务插件添加设置时，参见[设置中心插件化设计与验收](roadmap/settings-plugins.md)。

## 知识库目录导航

```text
docs/
├── README.md                                  # 本文件：知识库总入口与导航
├── architecture/                              # 系统架构规范
│   ├── system-overview.md                     # 四层逻辑架构与核心运行时序
│   ├── module-boundaries.md                   # 7 层物理隔离、单模块目录规范、内部单向 DAG 与门禁规则
│   └── runtime-layout.md                      # 运行时磁盘目录结构、Socket/Token 安全边界
├── protocol/                                  # 通信协议与数据契约
│   ├── wire-protocol.md                       # 控制面 JSON-RPC + 数据面 Binary Frame 规范
│   └── agent-event-schema.md                  # 统一 AgentEvent 模型与双轨接入协议
├── design/                                    # 视觉语言与前端设计规范
│   ├── design-system.md                       # Harbors 设计系统、双主题（Dark / Warm）Token 与终端 ANSI 标定
│   ├── component-library.md                   # 全项目可复用 UI 组件库（14 个标准原语）使用与约束规范
│   └── agent-chat-ux.md                       # 对齐 Orca Native Chat 的 Agent UI 与交互规范
├── adr/                                       # 架构决策记录 (Architecture Decision Records)
│   ├── README.md                              # ADR 索引与状态说明
│   ├── TEMPLATE.md                            # 新建 ADR 标准模板
│   ├── ADR-0001-layered-dag-isolation.md      # 7 层物理隔离 + 单向模块 DAG + 机器门禁
│   ├── ADR-0002-headless-pty-daemon.md        # 独立后台 PTY 守护服务 + Headless VT 快照
│   ├── ADR-0003-dual-track-agent-runtime.md   # 双轨 Agent 适配（结构化协议优先 + PTY 兜底）
│   ├── ADR-0004-session-process-decoupling.md
│   ├── ADR-0005-multi-bot-memory-and-session-orchestration.md
│   ├── ADR-0006-workbench-plugins.md   # 内置工作台插件
│   ├── ADR-0007-panel-lifecycle.md     # 面板生命周期与动态布局
│   ├── ADR-0008-session-lifecycle.md   # 会话归档与运行时所有权
│   ├── ADR-0009-lan-access.md         # 手机局域网访问
│   ├── ADR-0010-agent-history.md      # 工作历史按需读取和恢复
│   ├── ADR-0011-messages-and-diagnostics.md   # 定向请求、事实通知与诊断
│   ├── ADR-0012-bot-conversations.md          # Bot 多会话和项目 Worker 的归属
│   ├── ADR-0013-bot-instruction-assembly-and-memory-sync.md # Bot 分层提示词拼装、差异化规则文件与记忆同步机制
│   └── ADR-0016-worker-dispatch.md # Worker 派发、结果与回收
├── research/                                  # 外部调研与技术对标
│   └── orca-and-tmux-benchmark.md             # stablyai/orca 源码架构拆解与 tmux 方案对标
├── guides/                                    # 工程实践与维护规范
│   ├── development-workflow.md                # 标准研发流程（先讨论、独立 worktree 开发测试提交、主工作区更新）
│   ├── adding-a-module.md                     # 新增逻辑模块 / Agent 适配器的标准流程
│   ├── messages-and-diagnostics.md           # 请求、订阅与开发者工具接入
│   ├── agent-plugin-system.md                 # 动态可插拔 Agent Adapter 插件契约与自动发现指南
│   ├── lan-access.md                         # 局域网配对、证书核对与撤销
│   ├── documentation-rules.md                 # 知识库分层、编写与同步更新规则
│   ├── iteration-review.md                    # 迭代后的架构与测试复查记录
│   └── testing-strategy.md                    # 五层测试体系与回归验收
└── roadmap/                                   # 演进规划
    ├── bot-session-worker.md                  # 角色、会话和委派的设计讨论
    ├── business-plugins-implementation.md     # 业务插件实施记录
    ├── milestones.md                          # Phase 1 ~ Phase 3 里程碑与验收标准
    └── settings-plugins.md                    # 设置中心插件化设计与验收
```

---

## 按角色快速阅读路径

- **首次加入项目 / 启动新任务前**：先读 [AGENTS.md](../AGENTS.md) → [development-workflow.md](./guides/development-workflow.md) → [system-overview.md](./architecture/system-overview.md) → [module-boundaries.md](./architecture/module-boundaries.md) → [ADR-0001](./adr/ADR-0001-layered-dag-isolation.md)。
- **开发底层 PTY / Daemon / 通信协议**：重点看 [runtime-layout.md](./architecture/runtime-layout.md)、[wire-protocol.md](./protocol/wire-protocol.md)、[ADR-0002](./adr/ADR-0002-headless-pty-daemon.md)。
- **接入新的 AI Agent CLI 或开发原生 Agent UI**：重点看 [agent-event-schema.md](./protocol/agent-event-schema.md)、[ADR-0003](./adr/ADR-0003-dual-track-agent-runtime.md)、[adding-a-module.md](./guides/adding-a-module.md)。
- **开发前端界面与主题组件**：重点看 [design-system.md](./design/design-system.md) 与 [module-boundaries.md](./architecture/module-boundaries.md)。
- **规划排期与拆分任务**：查看 [角色、会话和委派的设计讨论](./roadmap/bot-session-worker.md)、[milestones.md](./roadmap/milestones.md) 和 [业务插件实施记录](./roadmap/business-plugins-implementation.md)。

---

## 核心维护约定

1. **架构改动先更新文档/ADR**：涉及跨层边界、协议字段或核心状态机的变更，需同步更新 `docs/protocol/`、`docs/architecture/` 并补充对应 `ADR`。
2. **一处权威、相互链接**：不在多个文档里复制粘贴同一张协议表或边界规则，统一通过相对链接引用规范源文档。
3. **详见维护细则**：[documentation-rules.md](./guides/documentation-rules.md)。

- [项目记忆与 Bot 主题管理](guides/project-memory.md)
