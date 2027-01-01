# 标准开发流程（Fork / PR 并行协作规范）

为支持多任务、多 Agent 真并行开发，同时保护组织仓库 `upstream`（`itharbors/harbors`），本仓库统一采用 **「先讨论 → 从 `upstream/main` 切分支（并行用 worktree）→ 验证并提交 → 推个人 `origin` 提 PR 到 `upstream/main`」** 的研发流程。

> [!IMPORTANT]
> - 本流程适用于所有开发者和 Coding Agent。修改代码或配置前须确认方案。只读讨论不修改文件，纯文档整理限于指定范围，发现实现缺陷先记录。
> - **严禁直接 push 或修改组织仓库 `upstream`**。
> - **不在本地 `main` 上直接写代码或合并任务分支**；本地 `main` 仅作为 `upstream/main` 的干净镜像同步使用。

---

## 流程总览

```text
1. 讨论并确认方案
        │
        ▼
2. git fetch upstream → 从 upstream/main 切功能分支
   （并行多任务 / 主工作区忙时，使用独立 git worktree）
        │
        ▼
3. 开发 → 局部快速验证 → 提 PR 前跑通 pnpm check → 提交 commit
        │
        ▼
4. push origin/<branch> → 向 upstream/main 提交 PR
        │
        ▼
5. PR 合入后清理分支与临时 worktree；本地 main 仅同步 upstream/main
```

---

## 1. 先讨论方案

- 动手修改代码前，先完成必要的代码与文档只读调研（只读调研无需切分支或 worktree）。
- 明确说明：
  - 目标与改动范围（涉及哪些层/模块）；
  - 关键设计取舍与边界影响；
  - 验证方式（单元测试、架构检查、兼容检查、前后端构建等）。
- 涉及用户可见行为时，从[功能地图](../../design/information-architecture.md)定位入口和执行对象，对照[设计索引](../../design/README.md)中对应页面的流程、权限和验收标准，明确需要同步的文档。
- 对行为变更和缺陷修复，按[可测试性规范](testability.md)列出关键行为、失败反例和可观察的完成条件。
- 与需求方确认方案后，再进入下一步实施。

---

### 产品与工程约束

- 按确认的目标和可复现的现状分别记录差异。路线图、竞品、历史 ADR 与未决问题不能单独授权实现。说明当前主机、对象、入口、操作结果和返回路径，区分关闭视图、停止、归档和删除。核对窄屏入口、草稿、焦点、离线与权限反馈。
- 工作台变更按[界面框架八条红线](../../architecture/ui-framework.md#八条设计红线)评审。业务视图使用[语义 Token](../../design/design-system.md)，禁止硬编码颜色。异步目标和会话跳转遵循[导航约束](#前端异步与会话导航)。
- 遵守[八个包的单向分层](../../architecture/module-boundaries.md)与[双包协议兼容链](../../adr/ADR-0020-two-package-protocol-compatibility.md)。跨层边界、协议字段或核心状态机变化同步架构、协议或 ADR。提交前通过 `pnpm check:arch` 和 `pnpm check:compat`。

## 2. 从 `upstream/main` 切分支（并行用独立 Worktree）

### 分支命名建议
- 功能开发：`feat/<topic>`
- 问题修复：`fix/<topic>`
- 重构优化：`refactor/<topic>`
- 文档规范：`docs/<topic>`
- 工程/发版：`chore/<topic>`、`release/vX.Y.Z`

### 何时必须切独立 Worktree
- 同时推进两个及以上并行任务（或多 Agent 并行派发）；
- 跨模块大改动，不想打断主工作区；
- 主工作区存在未提交改动或正在运行本地服务。

（单线小改动，或当前会话已处于该任务自己的独立分支中，可直接在分支内工作，无需重复嵌套 worktree。）

```bash
git fetch upstream
# 并行场景推荐：独立 worktree（加 --no-track 避免误把 upstream/main 设为 push 目标）
git worktree add --no-track -b feat/<topic> ../harbors-wt-<topic> upstream/main
cd ../harbors-wt-<topic>
pnpm install --frozen-lockfile
```

> 在 Bot 会话中派发时，使用原项目 ID 和临时 worktree 的绝对路径：
> `harbor worker start --workspace <原项目ID> --cwd <worktree绝对路径> --prompt "<任务说明>"`

---

## 3. 原子构建、验证门禁与提交

### 常用原子与组合命令
| 命令 | 用途 |
| :--- | :--- |
| `pnpm --filter @harbor/<pkg> build` | 单独构建任意子包（8 个子包均独立具备 `build` / `clean`） |
| `pnpm build:hub` | 仅构建 A（`harbor-hub`：`contracts` + `hub` + `frontend`） |
| `pnpm build:full`（或 `pnpm build`） | 构建 B（`harbors` 完整包：全部 8 个子包） |
| `pnpm pack:hub` / `pnpm pack:full` / `pnpm pack:all` | 组装 `dist-release/*.tar.gz` 与 `SHA256SUMS` |
| `pnpm release:hub` / `pnpm release:full` / `pnpm release:all` | 一键构建、打包并在隔离目录执行冒烟测试 |
| `pnpm check:compat` | 校验版本号对齐、`COMPAT_STEPS` 连续性与 V1 样本 |
| `pnpm check:frontend-async` | 校验前端异步闭包、目标切换版本戳与统一会话打开约束，见[检查脚本](../../../scripts/check-frontend-async.mjs) |
| `pnpm test:product` | 单独运行浏览器产品旅程，涉及交互时按[测试策略](testing-strategy.md#三层自动化测试)准备构建与浏览器并验证相关路径 |
| `pnpm check:docs` | 离线检查本地链接、图片、锚点、索引和归档记录，见[维护规范](documentation-rules.md#5-文档健康度检查清单) |
| `pnpm check` | 提 PR 前统一门禁（含 `check:docs`、`build:full`、`check:tests`、`check:arch`、`check:compat`、`check:frontend-async`、`check:resources`、`test:regression`、`test:zero-egress`、`test:security`、`test:main`、`test:sample`） |
| `pnpm test:main` / `pnpm test:sample` | 主流程 100% 覆盖率校验 / 关键用例乱序与独立抽检 |
| `pnpm review:docs --base <ref>` | 根据代码变更列出需要核对的设计页，可用 `--head <ref>` 指定比较终点，见[维护规则](documentation-rules.md#5-文档健康度检查清单) |
| `pnpm review:tests --base <ref>` | 生成测试与门禁变更摘要，供评审核对 |

### 前端异步与会话导航

1. 跨 `await` 后只使用本次入参、局部值、最新 `ref.current` 或 Store 的 `getState()`。需要查找刚创建的会话时重新取状态，避免复用旧渲染中的 `sessionsById` 或导航回调。
2. 主机、Bot 等目标可变时，为请求分配递增序号。写回前检查组件仍挂载、目标一致且序号最新。即使用户从 A 切到 B 再回到 A，也不能让最早的 A 响应覆盖新结果。
3. 创建后打开与直接打开统一使用 `useSessionNavigation` 的 `requestOpenSession` 或 `openPageNavigation`。按 `OpenSessionOutcome` 处理结果。`opened` 表示已打开，`pending` 等待就绪，`inspected` 已进入查看路径，后二者无需报错。对 `unavailable` 提示不可用原因。业务层不要直接调用 `tools.openSession`。

### 标题规范

Commit 和 PR 标题统一使用 `type(scope): 摘要`，也可省略范围写成 `type: 摘要`。PR 标题应概括整个变更，Squash 合并时默认沿用该标题。

- 类型使用小写的 `feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`build`、`ci`、`chore` 或 `revert`。
- 范围标明受影响的模块，括号内不能为空，不能含空白或嵌套括号。破坏性变更可在英文冒号前加 `!`。
- 英文冒号后加一个空格，再写非空的单行摘要。支持中文和英文。

例如 `feat: 支持批量归档会话`、`fix(nodes): 修复同 Hub 重连后工作台误报未授权`、`refactor(api)!: remove obsolete fields`。

本地可运行 `node scripts/check-pr-title.mjs 'fix(nodes): 修复同 Hub 重连后工作台误报未授权'`。向 `main` 提交 PR 时，GitHub Actions 的 `Conventional PR title` 检查只校验 PR 标题。失败时直接编辑标题即可重新检查，无需追加提交或改写分支历史。

### 提交前检查

按 [PR 模板](../../../.github/pull_request_template.md)记录受影响行为、失败反例、完成条件与验证环境。运行 `pnpm review:docs --base upstream/main` 核对涉及的设计页。用户路径发生变化时，按[设计文档维护细则](documentation-rules.md#4-设计文档维护细则)更新对应页面。对照[验收清单](../../design/checklist.md)记录实际结果，区分模拟和真实服务、自动化覆盖和人工检查、本地合入和上线状态，注明未验证项。交互改动补跑相关产品旅程。

1. `pnpm check` 全部通过（已内置完整前后端构建，无需重复执行额外前端构建）。
2. 改动测试、运行配置或门禁时，按[测试策略](testing-strategy.md)运行 `pnpm review:tests --base upstream/main` 并查看测试变更摘要，说明受影响的保护和替代证据。提交前按[变更与评审](testability.md#6-变更与评审)记录行为依据、用例入口、断言与实际验证边界。按[规范保障分工](testability.md#7-谁负责保证规范执行)核对自动检查、评审结论及待人工决策项。
3. 确认 `git status` 仅包含本次任务相关改动后提交：
   ```bash
   git add -A
   git commit -m "fix(nodes): 修复重连后工作台误报未授权"
   ```

---

## 4. 推个人 `origin` 并提 PR 到 `upstream/main`

```bash
git push -u origin feat/<topic>
```
在 GitHub 向 **`itharbors/harbors:main`** 创建 Pull Request，等待 CI（`.github/workflows/ci.yml`）全绿并审阅合入。

- 多个并行分支互不抢占本地 `main`；若先合入的 PR 造成冲突，只需在自己分支执行 `git fetch upstream && git rebase upstream/main`，重跑 `pnpm check` 后强推个人分支（`git push --force-with-lease origin feat/<topic>`）。
- PR 合入后清理临时工作区与分支，并同步本地 `main`：
  ```bash
  git worktree remove ../harbors-wt-<topic>
  git branch -d feat/<topic>
  git fetch upstream && git checkout main && git merge --ff-only upstream/main
  ```

---

## 相关规范

- [仓库研发索引](../../../AGENTS.md)
- [版本发布规范](../../../RELEASING.md)
- [模块可测试性与自动化测试规范](./testability.md)
- [五层测试体系与回归验收](./testing-strategy.md)
- [知识库维护细则](./documentation-rules.md)
