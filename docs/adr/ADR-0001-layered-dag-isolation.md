# ADR-0001: 采用 7 层物理目录隔离、单向模块 DAG 与机器门禁

- **状态**: Accepted（部分条款由 [ADR-0019](./ADR-0019-unified-multi-hub-e2ee-gateway.md) 取代）
- **演进**: 原七层记录保留，新增 Hub 后的八层边界见下方关联文档。
- **日期**: 2026-12-12
- **相关文档**: [module-boundaries.md](../architecture/module-boundaries.md)

## 1. 背景与问题 (Context)
多 Agent 开发平台横跨底层 OS PTY、Git Worktree、异构 CLI 适配、后台守护进程、CLI 客户端与富交互前端。若缺乏强制边界，底层终端细节、特定 Agent 解析逻辑与前端组件极易迅速耦合，导致：
- 更换 PTY 实现（如从 `node-pty` 切换到 Rust 原生 PTY）时牵一发动全身；
- 某个 Agent CLI 改版破坏其他 Agent 或前端状态管理；
- 多人或多 AI Agent 并行开发时频繁发生合并冲突与隐式循环依赖。

## 2. 备选方案 (Options Considered)
- **方案 A：传统单包按技术类型分目录**（`src/services/`, `src/utils/`, `src/components/`）
  - 优点：初期样板代码最少。
  - 缺点：随着模块增长必然产生网状互引，难以阻断 `pty` / `agent-adapters` / `frontend` 越界调用。
- **方案 B：7 个物理隔离顶层包 + 零依赖 `contracts/` + 唯一组合根 `server/bootstrap/` + 机器门禁**
  - 优点：编译期和依赖图层面物理锁死隔离边界，天然支持独立测试、按模块替换与多 Agent 并行研发。
  - 缺点：前期需多写一层 `contracts/ports` 接口与少量依赖注入装配代码。

## 3. 决策结论 (Decision)
采用 **方案 B**：
1. 顶层物理划分为 `contracts/`, `pty/`, `agent-adapters/`, `core/`, `server/`, `cli/`, `frontend/` 7 个独立 Workspace 包。
2. `pty/`, `agent-adapters/`, `core/`, `cli/`, `frontend/` 彼此严禁静态引用，均只依赖 `contracts/`；仅 `server/bootstrap/` 作为唯一组合根装配具体实现。
3. 每层内部严格执行“一个文件夹 = 一个逻辑模块”、单 `index.ts` 出口 + 私有 `internal/`、严格单向 DAG，并通过 pnpm 严格依赖、TS Project References 与 `dependency-cruiser` 三层门禁在 CI 中强制拦截违规。

## 4. 影响与代价 (Consequences)
- **正向收益**：模块可插拔性极强；每个 `*-adapter/`、前端 `feature-*` 和 `pty/` 原子模块均可独立演进、独立测试与并行开发。
- **已知代价**：跨模块协同必须通过 `contracts/` 中的纯数据接口或事件契约定义，初期需更审慎地设计契约。
- **缓解措施**：所有契约集中在 `contracts/` 并配合 `docs/protocol/` 同步维护，保持接口小而稳定。
