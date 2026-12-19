# ADR-0003: 采用双轨 Agent 接入机制驱动原生 Agent App 体验

- **状态**: Accepted
- **日期**: 2026-12-12
- **相关文档**: [agent-event-schema.md](../protocol/agent-event-schema.md), [orca-and-tmux-benchmark.md](../research/orca-and-tmux-benchmark.md)

## 1. 背景与问题 (Context)
项目的第 3 层目标是：基于后台服务器自动识别接入的各种 Coding Agent CLI，并通过协议在前端呈现原生 Agent App 体验（流式聊天气泡、Thinking 折叠、Tool Call 卡片、行内审批弹窗、Diff 审阅）。如果所有 Agent 都运行在纯 PTY 中，仅靠抓取终端 ANSI 屏幕文本还原这些原生交互，将面临极高的脆弱性与维护成本。

## 2. 备选方案 (Options Considered)
- **方案 A：纯 PTY 终端文本解析（Screen Scraping）**
  - 优点：理论上无需关心任何 CLI 的协议差异。
  - 缺点：各 Agent CLI 的 TUI 边框、颜色、Spinner 几乎每次小版本迭代都会微调；很难精准还原结构化 Tool Call 参数与审批回调，维护成本极高。
- **方案 B：仅支持结构化协议，放弃自由终端接入**
  - 优点：前端交互最纯粹。
  - 缺点：无法覆盖新出现的小众 CLI，也无法承接开发者在终端里手动输入命令启动 Agent 的自由工作流。
- **方案 C：双轨适配（Structured Mode 优先 + Observed PTY Mode 兜底）**
  - 优点：主力 Agent 走结构化协议（`stream-json` / JSONL-RPC / ACP / SDK + Hooks）获得稳定、丝滑的原生 App 体验；任意其他或手动启动的 CLI 自动走 PTY 终端 + 进程/Hook 探测提供原生状态感知。
  - 缺点：服务端需同时维护 `StructuredAdapter` 与 `ProcessDetector / HookBridge` 两套入口，并在 `event-normalizer` 层统一映射。

## 3. 决策结论 (Decision)
采用 **方案 C（双轨制）**：
1. 在 `contracts/events/` 定义全平台唯一的标准化 `AgentEvent` 事件模型，前端只消费 `AgentEvent`，不感知任何具体 CLI 的私有输出格式。
2. 主力 Agent（如 Claude Code、Codex、支持 ACP 的 CLI）在 `agent-adapters/` 下各建独立孤岛适配器，优先以 `structured` 模式输出完整原生事件流。
3. 任何自由终端会话均由 `process-detector`（消费纯进程快照，不依赖 `pty/`）与 `hook-bridge` 提供 `pty` 感知模式，兜底覆盖全部未知 CLI 并允许随时查看原始终端。

## 4. 影响与代价 (Consequences)
- **正向收益**：彻底摆脱脆弱的 TUI 文本正则解析，兼顾主力 Agent 的原生体验与任意 CLI 的 100% 通用性。
- **已知代价**：每新增一款深度支持的主力 Agent，需要编写一个独立的 `*-adapter/` 模块。
- **缓解措施**：借助严格模块隔离与 [adding-a-module.md](../guides/contributing/adding-a-module.md) 标准模板，新增适配器的改动范围被严格收敛在单个文件夹与注册表一行配置内。
