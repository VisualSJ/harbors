# 任务中心

在侧栏打开「任务中心」，按项目、Bot、状态或关键词筛选。看板和列表共享数据。任务统一收敛为 5 个主状态：**待开始（`todo`）**、**进行中（`in_progress`，附阶段 `phase`: `queued` 排队中 / `running` 执行中 / `tracking` 跟进中 / `discussing` 讨论中）**、**待我处理（`needs_me`，附原因 `attention`: `approval` 待审批 / `decision` 待决策 / `review` 待验收 / `failed` 执行失败）**、**已完成（`done`）** 与 **已取消（`cancelled`）**。顶部「待我处理」统一聚合所有需要人工介入的任务，打开详情页时顶部置顶对应操作卡片。

## 如何验收

询问进度、Bot 自检和会话结束均不授予合入权限。打开处于 `needs_me(review)` 状态的任务详情，在顶部「交付已提交 · 待你验收」卡片内核对交付摘要（`summary`）、验收步骤（`reviewGuide`）、已知限制（`limitations`）、附件预览和每条验收标准。Git 交付另有本地提交的 Diff 和首份 Markdown 或文本文件预览。若需修改，可直接点「打回修改」填写原因。验收时再次确认提交号，只快进本地 main，不推送、不清理分支。历史报告只有一个完整提交号且能从 main 核实时可回看，需自行核对它是否对应本次交付。

### 由负责人选择验收材料

Worker 向负责人返回成果。负责人明确调用 `harbor task submit` 后，任务才会进入 `needs_me(review)` 待验收。普通回复即使包含完整报告也只会回到 `in_progress(tracking)` 跟进中。执行异常进入 `needs_me(failed)`。交付结构统一为 `TaskDelivery`：简单工作填写 `summary` 即可（手动纯文本提交直接映射为 `{ summary }`），复杂工作可附 `reviewGuide`、`limitations`、`artifacts` 与 `commit`。以下示例中的附件路径相对于 CLI 当前目录。

```sh
harbor task submit 12 --delivery '{"summary":"完成任务中心改版","reviewGuide":["打开预览并切换看板"],"limitations":["仅验证桌面布局"],"artifacts":[{"type":"browser","title":"体验新版","url":"http://localhost:5174"},{"type":"comparison","title":"前后对比","before":"before.png","after":"after.png"},{"type":"markdown","title":"设计说明","ref":"design.md"}]}'
```

browser 允许点选后嵌入，link 仅提供外链，二者仅接受 HTTP(S)。不允许嵌入时可直接打开链接。localhost 指浏览器所在设备。请让负责人保持预览进程运行，避免验收前删除工作区。报告、截图与下载附件分别使用 markdown、image、file 和本机路径 ref。单件最多 4 MiB，每次提交合计最多 8 MiB，支持 PNG、JPEG、WebP、GIF。交付版本独立保存，打回后仍可查看上版。若需将 Git 成果合入 main，在交付对象中附 commit 字段，值为完整 40 位提交号。未提供提交号的验收不执行 Git 操作。


## 把讨论转为长期目标

在 Bot 会话顶部选择「转为任务」，填写目标，从已经加载的历史轮次中逐条加入相关讨论。确认前可删减无关内容、补充调研结论和决策。只保存最终确认的文本，不收集思考过程或工具输出。普通问答、单次操作和 Worker 不会自动建任务。Bot 提议时可选「暂不」，当前工作照常继续。

例如先调研 RAG，决定建设知识库后，把调研结论加入同一个目标。后续设计、索引和前端 Worker、验证、交付分别记入该目标的动态。通过任务栏打开详情，查看阶段、待决问题、来源会话和 Worker。要在另一个会话继续，打开同一负责人的会话，选「关联任务」并选择已有目标。也可切换或解除关联。关联本身不发送消息。下一次讨论时，Bot 按指令用以下命令读取上下文并主动记录相关里程碑。

```sh
harbor task current --json
harbor task suggest --title "建设知识库" --note "调研结论与备选方案"
harbor task update 12 --event stage --note "检索设计"
harbor task update 12 --event decision --note "采用混合检索"
harbor task update 12 --event execution --worker sess_example --note "索引已构建"
harbor task update 12 --event question --note "请确认部署位置"
harbor task decision.list 12 --json
harbor task update 12 --event deliverable --note "使用文档见 docs/search.md"
harbor task submit 12 --delivery '{"summary":"完成检索验证","reviewGuide":["查看样本 A 首条匹配结果"],"limitations":["未覆盖并发"]}'
```

用户也可用 CLI 执行 `task track --session ID --bot BOT --title TITLE`、`task link 12 --session ID` 和 `task unlink 12 --session ID`。会话归档不归档目标。跟踪中只表示持续关注，没有自动运行的含义。手动创建的待处理任务仍可按下面的方式显式启动。

## 从目标到验收

1. 新建任务，填写目标、验收标准和优先级。项目、负责人和截止时间均可留空。手动工作可以在备注中填写结果后提交验收。
2. 选择 Bot，点击「交给 Bot」。Bot 可以自行处理，也可以调用项目 Worker，自行决定工作区隔离方案。任务界面不指定 Agent、会话或并发模式。
3. 复杂任务可先点「仅拆分」。Bot 生成的子任务保持待处理。调整负责人和前置依赖后点「启动任务组」。每个 Bot 同时处理一个任务，最多三个不同 Bot 同时工作。前置任务和子任务验收通过后，下游自动接收结果摘要。只启动父任务时，未完成的子任务需要单独安排。
4. 在执行记录中查看 Bot 对话、处理审批或输入。需要中止正在运行的工作时，在对应会话中操作。取消排队任务只影响该任务，子任务独立管理。
5. 检查交付结果后验收，或填写原因并打回。重新启动时带入反馈。任务归档保留执行历史，独立于会话归档。

## 自动化与 CLI

用实际 ID 替换以下示例值。所有命令支持 `--json`。Bot 可在获授权的会话中更新目标、评论和提交验收。创建、关联和验收由用户确认。

```sh
harbor task create --title "检查构建" --bot bot_example --priority 1 --tags ci,review
harbor task list --status todo
harbor task list --status needs_me --attention review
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

### 确认方案并继续

在「待我处理」中打开 `needs_me(decision)` 待决策任务，详情页顶部直接置顶方案确认卡片，可查看原对话、选择方案或填写决定，再点击「确认方案并继续」。原 Bot 在提问会话继续工作（任务进入 `in_progress(running)`）。评论只记入历史。权限审批（`needs_me(approval)`）仍在会话中完成，交付后单独验收（`needs_me(review)`）。

负责人可在同一轮一次列出多个需要用户选择的问题，每题第一项为推荐方案。发出提问后结束本轮，等待用户决定。

```sh
harbor task update 12 --event question --note '请选择界面布局' --choices '[{"question":"项目如何展示？","options":["按主机分组","按主机切换"],"reason":"分组可以同时看到多台主机。"}]'
```

发送失败后先核对原会话再重试。会话已归档或解绑时先恢复并重新关联原会话。

### 在原会话回答

直接说明你决定了哪些事项。例如「部署用本地，界面布局再讨论」。负责 Bot 应只同步部署这一项，并在当前轮继续可做的工作。任务动态会留下决定，布局仍待确认。询问进度、讨论备选方案或中断会话都不表示同意。旧版纯文本提问整体算一项，需明确回答全部内容。

在原会话点「继续讨论」，或在有待决项时成功停止本轮，任务中心会撤下确认卡片并显示「讨论中」。仅打开会话不会取消等待。问题和历史仍在，任务没有取消，方案也没有通过。需要重新征询时，Bot 可用 decision.revise 修改一项，重新显示确认卡片。

准备开工前，Bot 应使用 decision.list 核对未决项，逐项调用 decision.resolve 记录最终决定。被打断后可以引用同一会话、同一版本中较早的明确答复。quote 必须摘自对应消息，后续有修改或歧义时需先澄清。若补写失败，先刷新清单并修正，不能声称已确认或继续派发 Worker。同步成功后在当前轮继续，不会重发指令或重复创建任务。

用户也可以在会话中点「同步决定」手动补记。此操作不唤醒 Bot。需要唤醒时在会话里发言，或在仍有待确认卡片时使用任务中心的「确认方案并继续」。上述操作均不代表验收、工具授权或合入。

```sh
harbor task decision.revise 12 --decision D1 --revision 1 --note "部署到哪台主机？"
harbor task decision.resolve 12 --decision D1 --revision 2 --message "$MESSAGE" --quote "部署用本地" --note "本地部署"
```

### Worker 返回结果

Bot 在项目中异步派发结构化 Worker 后，可以结束当前轮。Worker 完成本轮、失败或等待输入时，Harbors 会在原 Bot 会话显示系统通知并让 Bot 读取结果。忙碌时排队，可恢复的休眠会话自动唤醒。多个 Worker 同时返回时按会话串行处理。等待工具授权仍由用户处理，Worker 完成本轮不代表任务验收。

原 Bot 使用 harbor session read 读过本轮结果，或使用 --wait 成功取得结果，就不会重复收到对应通知。等待超时不会取消 Worker，也无需重新派发。用户中断对应轮次、归档会话或切换任务后不会用旧结果唤醒会话。普通终端和未由 Bot 派发的会话不触发通知。
