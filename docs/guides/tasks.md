# 任务中心

在侧栏打开「任务中心」，按项目、Bot、状态或关键词筛选。看板和列表共享数据。「等待我处理」汇总等待输入、待验收和失败的任务。

## 从目标到验收

1. 新建任务，填写目标、验收标准和优先级。项目、负责人和截止时间均可留空。手动工作可以在备注中填写结果后提交验收。
2. 选择 Bot，点击「交给 Bot」。Bot 可以自行处理，也可以调用项目 Worker，自行决定工作区隔离方案。任务界面不指定 Agent、会话或并发模式。
3. 复杂任务可先点「仅拆分」。Bot 生成的子任务保持待处理。调整负责人和前置依赖后点「启动任务组」。每个 Bot 同时处理一个任务，最多三个不同 Bot 同时工作。前置任务和子任务验收通过后，下游自动接收结果摘要。只启动父任务时，未完成的子任务需要单独安排。
4. 在执行记录中查看 Bot 对话、处理审批或输入。需要中止正在运行的工作时，在对应会话中操作。取消排队任务只影响该任务，子任务独立管理。
5. 检查交付结果后验收，或填写原因并打回。重新启动时带入反馈。任务归档保留执行历史，独立于会话归档。

## 自动化与 CLI

用实际 ID 替换以下示例值。所有命令支持 `--json`。Bot 也能用 CLI 建立、编辑、拆分和评论任务。带 Bot 身份的验收请求会被拒绝。

```sh
harbor task create --title "检查构建" --bot bot_example --priority 1 --tags ci,review
harbor task list --status todo
harbor task edit 12 --acceptance "列出失败检查和重现步骤"
harbor task plan 12
harbor task get 12
harbor task workflow 12
harbor task reject 13 --note "补充失败日志"
harbor task start 13
harbor task accept 13
```

用 `--depends 12,13` 设置验收后自动放行的前置任务。用 `--parent 12` 设置父任务。可以在界面复制任务作为模板。定时任务需要指定 Bot，限无父子关系的任务。间隔按固定分钟计算，省略间隔只执行一次。截止时间仅作提示。

```sh
harbor task schedule 20 --at 2027-01-01T09:00:00+08:00 --minutes 1440
harbor task unschedule 20
harbor task import https://github.com/OWNER/REPO/issues/42
```

定时依赖本机守护进程。周期任务每次生成独立记录，停机期间错过的多个周期只补一次。取消定时保留已生成实例。进程重启时已开始且结果未知的执行会标为失败，核对后手动重试。

GitHub 导入使用本地 `gh issue view` 权限，读取标题、正文并保留链接，每次生成一条待处理任务。不会自动执行或向 GitHub 回写。永久删除需先归档、解除引用，再执行 `harbor task delete 20 --confirm`。
