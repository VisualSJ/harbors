# 标准开发流程（Worktree 隔离协作规范）

为保证主工作区始终处于干净、可运行、可随时切换的状态，避免多任务或多 Agent 并行开发时互相干扰，本仓库统一采用 **「先讨论 → 独立 worktree 开发 → 测试通过提交 → 主工作区更新」** 的标准研发流程。

---

## 流程总览

```text
1. 讨论并确认方案
        │
        ▼
2. 切出独立 worktree（独立分支，不污染主工作区）
        │
        ▼
3. 在 worktree 内开发、通过全部测试门禁并提交 commit
        │
        ▼
4. 回到主工作区，更新到最新 commit，清理已合入的临时 worktree
```

---

## 1. 先讨论方案

- 动手修改代码前，先完成必要的代码与文档只读调研（只读调研直接在主工作区进行，无需切 worktree）。
- 明确说明：
  - 目标与改动范围（涉及哪些层/模块）；
  - 关键设计取舍与边界影响；
  - 验证方式（单元测试、架构检查、前后端构建等）。
- 对行为变更和缺陷修复，按[可测试性规范](testability.md)列出关键行为、失败反例和可观察的完成条件。
- 与需求方确认方案后，再进入下一步实施。

---

## 2. 切出独立 Worktree

方案确认后，从主工作区最新提交切出独立 worktree 与分支，**不在主工作区直接改代码**。

### 分支命名建议
- 功能开发：`feat/<topic>`
- 问题修复：`fix/<topic>`
- 重构优化：`refactor/<topic>`
- 文档规范：`docs/<topic>`

### 创建临时工作区

```bash
# 临时目录由 Git 管理
git worktree add -b feat/<topic> ../harbors-wt-<topic> main

# 在 Bot 会话中派发时使用原项目 ID 和临时目录的绝对路径
harbor worker start --workspace <原项目ID> --cwd <工作区绝对路径> --prompt "<任务说明>"
```

进入新 worktree 后，如依赖未链接或有锁文件变动，先执行 `pnpm install`。

---

## 3. 在 Worktree 内独立开发、测试与提交

1. 所有编码、构建和调试均在该 worktree 目录内完成。
2. 提交前必须通过仓库验证门禁：
   ```bash
   pnpm check
   # 涉及前端改动时额外验证生产构建
   pnpm build:frontend
   ```
3. 改动测试、运行配置或门禁时，按[测试策略](testing-strategy.md)查看测试变更摘要，说明受影响的保护和替代证据。提交前按[变更与评审](testability.md#6-变更与评审)记录行为依据、用例入口、断言与实际验证边界。按[规范保障分工](testability.md#7-谁负责保证规范执行)核对自动检查、评审结论及待人工决策项。
4. 确认 `git status` 仅包含本次任务相关改动后，在 worktree 分支提交清晰的 commit：
   ```bash
   git add -A
   git commit -m "<type>: <concise summary>"
   ```

---

## 4. 回到主工作区更新并清理

1. 切回主工作区，确认主工作区干净后，将主分支更新到刚验证通过的最新 commit（优先 fast-forward）：
   ```bash
   git status -sb
   git merge --ff-only feat/<topic>
   ```
   > 若期间主分支已有新提交，先在 worktree 内 `git rebase main` 并重新执行 `pnpm check`，再回到主工作区 fast-forward 更新。
2. 更新完成后，清理不再需要的临时 worktree 与分支：
   ```bash
   git worktree remove ../harbors-wt-<topic>
   git branch -d feat/<topic>
   ```
   （若通过 `harbor ws create` 创建，可执行 `harbor ws rm <id> --destroy --delete-branch`。）

---

## 相关规范

- [仓库 Agent 规则](../../../AGENTS.md)
- [五层测试体系与回归验收](./testing-strategy.md)
- [知识库维护细则](./documentation-rules.md)
