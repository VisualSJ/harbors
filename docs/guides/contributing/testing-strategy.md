# 测试机制与发布 QA 流程规范 (Testing Strategy & QA Workflow)

Harbors 遵循**“高信噪比、低维护成本、拒绝过度测试、严堵真实盲区”**原则。本文基于我们实机踩过的真实问题（如真机 CLI 参数不匹配导致早退、前端静默吞错导致点击发送无反应），建立一套**不膨胀复杂度、但能拦截真实线上 Bug** 的五层精简测试与验收流程。

---

设计与评审遵循[自动化测试与模块可测试性规范](testability.md)。本页维护执行门禁。下文五层包含工程检查和实机验收，报告时分别列出各类证据。

## 主流程快速验收

安装依赖后，在仓库根目录执行 `pnpm test:main`。它直接加载工作区源码，无需先构建。运行器为本次测试创建临时 HOME 和 HARBOR_HOME，结束后清理。测试不依赖已启动的 Harbors 或真实模型。

- [主流程配置](../../../tests/vitest.main.ts) 维护完整源码文件清单和用例入口。覆盖鉴权、LAN 连接、多主机路由、项目目录、终端控制、Agent 事件解析、会话同步与交互、历史索引与恢复、Bot 指令同步、Worker 通知、任务依赖和状态记录。
- Istanbul 对清单内每个文件分别要求行覆盖率和分支覆盖率达到 100%。文件缺失、覆盖率不足、用例失败或运行时间达到 60 秒时命令失败。耗时包含 Vitest 启动、执行、覆盖率统计和清理。报告见 `coverage/coverage-summary.json`。
- 所有单测和夹具放在 `tests/unit/<层>/<模块>/`，保持与源码相同的目录层次。生产代码不引用测试。端到端测试和真实 CLI 探测分别放在 `tests/e2e/` 和 `tests/real-cli/`。
- 全量回归执行 `pnpm check`，覆盖其余 UI、服务编排和真实进程。macOS 上的 TLS 用例需要 PATH 中优先使用 OpenSSL 3。

### 实例：从产品承诺到独立回归

修改[Worker 配置继承](../../design/features/worker.md)或[派发重试](../../protocol/wire-protocol.md)时，从仓库根目录运行以下定向验证，再执行全量门禁。

```bash
pnpm exec vitest run worker-config-isolation worker-model live-worker-config --sequence.shuffle.tests --sequence.seed=42
pnpm exec vitest run worker-config-isolation -t 'executes a repeated local Worker request only once'
pnpm exec vitest run worker-config-isolation -t 'inherits live settings and resumes with Worker edits on follow-up'
```

- 配置决策用固定输入和明确期望验证。集成场景再核对模拟 Agent 实际启动参数、会话持久化结果及续派后保留的人工修改。
- 同机重试保持父会话与 `requestId` 不变，换一个 RPC 编号再次请求。既检查返回原派发，也检查模拟 Agent 实际只收到一次对应指令。只检查派发编号会漏掉重复执行。
- 用例须能单独运行。上述场景使用真实服务与 SQLite，不能据此推断跨机并发或原厂 CLI 的表现。更名或迁移用例时同步更新命令。

## 1. 五层精简测试金字塔

| 层级 | 命令 | 覆盖目标（必须拦截什么） | 明确不测什么（防复杂度膨胀） |
| :--- | :--- | :--- | :--- |
| **L1. 编译与类型契约** | `pnpm build && pnpm check:tests` | 八个顶层包的生产代码、离线测试、端到端测试及可选 CLI 测试的严格类型和未使用变量检查 | — |
| **L2. 架构边界门禁** | `pnpm check:arch` (`depcruise`) | 按源码解析跨包及类型导入，检查未解析引用、八个顶层包的隔离、内部单向依赖和私有目录边界 | — |
| **L3. 核心不变量 & 失败路径单测** | `pnpm test` (`vitest`) | ① 协议帧编解码与上限拒绝；② 安全边界（路径防误删、Token 常量时间校验、Socket 权限）；③ 适配器**早退崩溃/缺二进制**报错捕获；④ 状态机、Reducer、**失败路径错误暴露**（`sendTurn` 报错不得静默）；⑤ **i18n 双语字典 Key 100% 对齐** | 样式像素细节、无意义 Mock 调用次数断言、脆弱的定时器精度 |
| **L4. 真实本机 CLI 探测** | `pnpm test:real-cli` | 跳过未安装项。对 agy 执行 ACP v1 初始化，对 Codex 和 Claude 仅执行 `--version` | 版本探测不能证明对话参数或会话恢复可用。禁止调用付费模型 |
| **L5. 端到端冒烟 & 实机双路径走查** | `tests/e2e/` + 浏览器走查 | 真实拉起 `server` → Unix Socket / WebSocket 鉴权 → 真实 PTY + AgentEvent 流转；UI 改动后**必走失败路径（已退出会话、未安装 CLI、报错横幅）+ 正常路径 + 双语（ZH/EN）+ 双主题（Dark/Warm）** | 不把所有单元测试边界搬进笨重 E2E |

---

## 2. 强制测试准入与防退化规则

1. **每一个实机 Bug 必须沉淀一条最小回归测试**：
   - 修复“点击发送静默无反应” → 必须有单测断言 `sendTurn` 失败时 `errorBySession[sessionId]` 非空且保留错误原文；
   - 修复“适配器进程早退导致后续 `agent not found`” → 必须有单测拉起立即 `exit(2)` 的子进程，断言 `spawnStructured` 捕获 `stderr` 并直接返回错误，绝不产出僵尸会话；
   - 新增任何 i18n 文案 → 必须通过 `i18n.test.ts` 的 `zh` / `en` 全量 Key 对齐校验。
2. **真假分离原则**：
   - 历史、事务和分页用自动关闭的内存 SQLite 或隔离临时库。适配器可用离线子进程模拟协议。PTY 断言应区分输入回显和命令执行结果。
   - 汇报时分别列明版本探测、真实握手和模拟对话。针对套接字和流式消息的断言应检查实际业务 ID 与非空追踪字段，避免两个缺失值相等也通过。
3. **四条编写约束**：
   - 调用真实代码，最小化 Mock；
   - 用 1～2 条核心不变量替代 10 条重复样例；
   - 单元测试离线秒级完成（目标 `< 5s`）；
   - 一键全量门禁：`pnpm check && pnpm build:frontend`。

---

## 3. 标准开发与发布 QA 流程

```text
1. 需求/修复拆解 → 明确涉及的隔离层级与受影响的不变量
2. 编码实施      → 同步补齐中英双语 Key 与 1~2 条失败路径/不变量单测
3. 本地自动门禁  → 运行 `pnpm check && pnpm build:frontend`
4. 真机协议校验  → 若改动了 agent-adapters/，运行 `pnpm test:real-cli`
5. 实机双路径走查 → 在浏览器中依次核验：
                   [ ] 0 控制台报错
                   [ ] 正常路径（打开项目 → 启动 Agent/终端 → 发送与响应）
                   [ ] 失败路径（已退出会话状态、未安装 CLI 引导、发送失败可见错误横幅）
                   [ ] 切换 中文 ↔ EN 与 Dark ↔ Warm 无错位、无遗漏未翻译文案
```

---

## 4. 大规模迭代后的专项复查清单

在跨模块重构或连续多提交合入后（历史复查样例见[迭代架构与测试复查归档](../../roadmap/archive/2026-12-iteration-review.md)），按以下步骤做一次收敛核查：

1. **全量门禁与兼容回归**：执行 `pnpm check && pnpm build:frontend`，确认测试源码同样通过严格类型检查，并保留旧数据库升级、旧协议协商、可信设备跨端对等与未配对设备拒绝访问的独立断言。
2. **剔除伪断言与脆弱计时**：检查测试能否区分真实执行结果与输入回显、追踪标识是否真实非空；合并重复样例，确保静态扫描类测试（如禁止原生下拉框）在空扫描时直接失败。
3. **跨端与隔离环境走查**：使用临时 SQLite 库与回环端口走查桌面端、窄屏抽屉与 CLI，覆盖草稿保留、启动失败重试、断线重连与并发抢答只落一次。
4. **热路径工作量度量**：对列表同步、大帧分片解码、外部历史文件扫描等热路径测量实际读写次数或中位数耗时，防止重连全量广播或大文件全量读入退化。
