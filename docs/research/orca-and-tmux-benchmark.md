# 外部技术对标：Orca (`stablyai/orca`) 源码拆解与 `tmux` 架构参考

- **调研日期**: 2026-12-12
- **调研对象**: [`stablyai/orca`](https://github.com/stablyai/orca)（MIT 开源多 Agent 开发环境，`main` 分支源码快照）与 `tmux` 终端复用器架构
- **调研目的**: 为 Harbors 的底层后台守护进程、终端引擎、Worktree 生命周期及多 Agent 原生体验提炼经生产验证的工程模式与避坑清单。

---

## 1. `tmux` vs Orca 架构路线对比

| 维度 | `tmux`（及基于其构建的 Claude Squad） | Orca (`stablyai/orca`) | Harbors 的吸收与取舍 |
| :--- | :--- | :--- | :--- |
| **会话持久化** | 独立 `tmux server` 持有 PTY，`detach/attach` 不断连 | TypeScript `DaemonServer` + 独立 Rust `orca-terminal-host` 双层持久化 | 采用类 `tmux` 独立后台守护进程；前期用 `node-pty` 抽象端口，后期可平滑下沉独立 Rust PTY 宿主 |
| **服务端终端状态** | Server 内置完整 VT 仿真，支持多端同步挂载 | Daemon 内置 `@xterm/headless` + `SerializeAddon` 做屏幕快照序列化 | 吸收 Orca 方案：服务端内置 `@xterm/headless`，与前端 `xterm.js` 行为 100% 一致 |
| **跨平台能力** | 仅原生 Unix/macOS/Linux（Windows 需 WSL） | 原生支持 macOS / Linux / Windows (ConPTY) | 协议与端口从第一天保留跨平台抽象（Unix Socket / Windows Named Pipe） |
| **Agent 原生体验** | 无原生 Agent 感知，依赖人工盯多个 Pane | 结构化协议（ACP / JSONL-RPC / Native Chat）+ Agent Hooks + TUI 快照探测双轨并用 | 吸收双轨制：主力走结构化适配器，通用终端走进程/Hook 探测兜底（[ADR-0003](../adr/ADR-0003-dual-track-agent-runtime.md)） |
| **工作区隔离** | 外部脚本配合 `git worktree` | 内置 Worktree 一等公民状态机、Hook 执行与四重防误删围栏 | 吸收完整 Worktree 安全生命周期设计 |

---

## 2. 从 `stablyai/orca` 源码提炼的 6 个核心工程模式

### 2.1 双层 PTY 架构与无损热交接（`native/orca-terminal-host`）
- **做法**：用极薄 Rust 二进制仅持有活的 OS PTY master FD / Windows ConPTY 与 Job Object，严禁包含 VT 仿真或业务概念；协议为 `[u32 BE len][u8 kind][payload]`（上限 16 MiB）。
- **无损升级**：绕开不跨 Windows 的 `SCM_RIGHTS` FD 传递，通过 `prepareHandover` 冻结并按 4 MiB/PTY 缓冲输出，新 JS Daemon 以 `hello { claimController: true, startBuffered: true }` 原子接管并 `resumeStream` 排空。
- **对 Harbors 的启发**：我们的 `wire-protocol.md` 直接采用定长二进制帧封装数据面，并在 `pty/process-spawn/` 后抽象端口，未来可直接演进到同款架构。

### 2.2 前台进程组围栏写入（`CMD_FENCED_WRITE`）
- **做法**：写入帧携带 `expected_fg_pgid`，只有当前终端前台进程组 ID 匹配时才允许注入字节；输出帧 `EVT_DATA` 同时捎带最新 `fg_pgid`。
- **对 Harbors 的启发**：从协议层根治自动化指令误打进 `vim`/`less` 或子交互程序的经典痛点。

### 2.3 Unix Socket 零间隙原子发布（`src/main/daemon/AGENTS.md`）
- **教训**：传统的“先检查 PID/文件再 `unlink` 重绑”在并发启动或旧进程退出时极易误删新进程正在服务的 Socket（Orca 团队历经 7 轮评审、23 个并发缺陷才彻底收敛）。
- **铁律**：绑定私有 `.p<hex>` → 尝试排他 `link` → 遇 `EEXIST` 时仅凭实际 `connect` 返回 `refused`/`missing` 证明死亡（绝不把超时/`EPERM` 当死亡，不依赖 `birthtimeMs`，不设外部 sweeper）→ 单次 `rename` 原子替换 → 退出时永不主动 `unlink`。

### 2.4 Headless VT 快照的两个隐蔽细节（`headless-emulator.ts`）
- `SerializeAddon.serialize()` 不会保留解析器半截转义序列，需额外观测 `partialEscapeTail`；
- 回放历史快照时**禁止**将仿真器自动产生的终端查询应答写回 PTY，仅对实时 live chunk 显式开启 `forwardQueryReplies`。

### 2.5 Worktree 四重防误删围栏与两阶段销毁（`workspaces/removal/`）
- 删除前强制校验：已注册身份、非主工作树、非根/主仓/主仓祖先/Home 目录、无嵌套注册 worktree。
- 先将删除记录持久化落盘，再原子重命名至 `.trash/` 后台异步删除；应用重启恢复会话前先对未完成删除目录加 Gate 围栏，避免重新挂载半删目录。

### 2.6 严格区分“确认退出”与“失联/不可验证”
- 在多 Agent 编排中，沉默、超时或连接断开绝不等于底层 Agent 进程已停止；禁止基于超时做盲目自动重试，防止出现“幽灵并发 Agent”同时改坏同一分支。

---

## 3. 避坑提醒（竞品共性痛点）
1. **避免过早引入重型壳体**：Electron 多进程 + 多 Worktree 依赖复制会显著拉高内存与磁盘开销，Harbors 前期应保持“纯轻量化 Headless Daemon + 浏览器 Web 前端”，待核心协议稳定后再评估 Tauri/Electron 套壳。
2. **避免依赖纯 TUI 文本正则解析**：CLI 版本迭代极快，纯靠解析终端 ANSI 画面做原生 Chat UI 会陷入无休止的兼容修补泥潭。
3. **避免多 Worktree 重复安装依赖**：文档与 Hook 模板应默认引导用户使用 `pnpm` 内容寻址硬链接或共享缓存目录。
