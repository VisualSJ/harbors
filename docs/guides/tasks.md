# 任务中心

任务中心默认显示全部任务，也可切换到关注或循环任务。泳道按待处理、进行中、已结束排列。需要关注的任务置顶在进行中。已完成与已取消都进入已结束。筛选面板保留归档、一次性定时和细分状态。

待处理任务可选「自己处理」或「交给 Bot」。人工处理过程中仍可转交同一主机的 Bot。会话顶部没有任务操作栏，执行时由系统关联工作会话，历史关联和任务动态仍可查阅。

## 接单与验收标准

Bot 接单先弄清要交付什么、怎样算完成、拿什么验证。优先核对任务描述、已有验收标准和用户最新约定，参考相关偏好。涉及项目时，由 Worker 核对项目说明、技能、工作流和项目记忆。已有结论直接沿用，只有影响交付的关键分歧才发起决策。项目经验和偏好不授予执行权限。

要求缺失或有变化时，负责 Bot 可以在执行中或待推进时补充同一份验收标准。例如在已约定需要对比效果的任务中运行以下命令。

```sh
harbor task update 12 --event criteria --note "用相同输入展示修改前后的效果"
```

每次只传 Bot 的完整补充内容，保留用户写的部分。用户可在任务可编辑时从「编辑任务」调整验收标准。用户修改后的整段文字都会保留。待决、只读讨论和待验收期间，Bot 不能改标准。

交付前按最新要求和返工意见逐项核对结果，在摘要或验收步骤中写明验证依据。还有缺口时继续推进或说明阻塞。每次提交保存当时的验收标准。没有统一的业务清单，也无需逐单人工确认标准。反复出现且已验证的项目经验可由 Worker 在授权范围内记入项目记忆。

## 进度与阶段审核

简单修复可直接执行并提交验收。复杂工作由 Bot 根据目标和项目规则安排阶段。产品方案和 UI 原型可分别审核，任务详情的「进度」显示当前阶段、已确认阶段和后续计划。Bot 可调整尚未开始的阶段，必须保留已声明的审核项。

在「待我关注」打开方案，点「通过并继续」后 Bot 在原会话继续。若需改动，填写意见并点「提出修改意见」，Bot 留在当前阶段修改并再次提交。阶段通过只确认这份方案。工具授权和最终验收仍需分别确认。

例如，用户要求分阶段审核时，负责人可在执行会话中记录计划并提交产品方案。

```sh
harbor task update 12 --event stage --note 产品方案 --steps '[{"title":"产品方案","review":true},{"title":"UI 原型","review":true},{"title":"实施"},{"title":"验证"}]'
harbor task update 12 --event checkpoint --note '建议保留五个任务视图，循环规则移到侧栏。请确认范围。'
```

收到通过决定后，使用 `harbor task update 12 --event stage --note "UI 原型"` 推进。通过 checkpoint 提交可查看的原型和说明，等待下一次确认。全部阶段完成后再提交最终交付。

## 循环任务

在任务中心的「循环」页选择「新建循环任务」，填写名称、执行指令、Bot、下次执行时间和分钟间隔。可以编辑规则、暂停或恢复。暂停只停止后续触发，恢复时跳过暂停期间错过的周期。执行记录可以按规则或待我关注筛选，点击记录可查看运行结果、处理问题和验收。一次性定时仍在普通任务详情设置。

规则和每次触发生成的记录沿用原有存储，普通任务列表不展示它们。CLI 的 task list 仍可查询全部记录。巡检无发现时，Bot 可记录简短进展并结束当轮。需要跟进的事项可以独立建任务。

## 如何验收

在「待你验收」卡片核对交付摘要、验收步骤、已知限制、附件和验收标准。需要返工时点「打回修改」并填写原因。验收通过只完成任务。

### 由负责人选择验收材料

Worker 向负责人返回成果。负责人明确调用 `harbor task submit` 后，任务才会进入 `needs_me(review)` 待验收。普通回复即使包含完整报告也只会回到 `in_progress(tracking)` 跟进中。执行异常进入 `needs_me(failed)`。交付结构统一为 `TaskDelivery`：简单工作填写 `summary` 即可（手动纯文本提交直接映射为 `{ summary }`），复杂工作可附 `reviewGuide`、`limitations` 与 `artifacts`。以下示例中的附件路径相对于 CLI 当前目录。

```sh
harbor task submit 12 --delivery '{"summary":"完成任务中心改版","reviewGuide":["打开预览并切换看板"],"limitations":["仅验证桌面布局"],"artifacts":[{"type":"browser","title":"体验新版","url":"http://localhost:5174"},{"type":"comparison","title":"前后对比","before":"before.png","after":"after.png"},{"type":"markdown","title":"设计说明","ref":"design.md"}]}'
```

browser 允许点选后嵌入，link 仅提供外链，二者仅接受 HTTP(S)。不允许嵌入时可直接打开链接。localhost 指浏览器所在设备。请让负责人保持预览进程运行，避免验收前删除工作区。报告、截图与下载附件分别使用 markdown、image、file 和本机路径 ref。单件最多 4 MiB，每次提交合计最多 8 MiB，支持 PNG、JPEG、WebP、GIF。交付版本独立保存，打回后仍可查看上版。研发成果可以在摘要里说明提交号，也可附上评审链接。具体流程由用户授权和项目规则决定。


## 已关联会话与命令行

在 Bot 对话里要求创建任务时，Bot 先用 `harbor task suggest --title "检查构建" --note "检查失败的步骤" --acceptance "提供构建结果"` 提出建议。Bot 环境中的 `task create` 也会走此流程。核对卡片上的机器、负责人和任务内容，选择「确认创建」后才写入该机器的任务中心，初始状态为待处理。创建不启动执行，不改变原会话关联。可在任务中心另行交给 Bot。每个会话只保留最新一条待确认建议，后台重启后需重新提出。

普通对话和 Worker 不自动建任务。已有会话关联继续生效，负责人可在执行会话中读取上下文并记录里程碑。

```sh
harbor task current --json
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

1. 新建任务只需填写标题。标签、父任务和前置任务在「更多属性」中设置。创建后不会自动执行。「自己处理」后可单独提交验收，评论不触发验收。「更多」菜单中的「直接完成」需要确认，会跳过验收。
2. 点击「交给 Bot」，选择任务所在主机的 Bot，可补充要求。涉及项目根据实际 Worker 派发汇总，确认后排队执行。需要先指定 Bot 用于定时或拆分时，可在编辑任务的「更多属性」中设置执行人。
3. 复杂任务可先点「仅拆分」。Bot 生成的子任务保持待处理。调整负责人和前置依赖后点「启动任务组」。每个 Bot 同时处理一个任务，最多三个不同 Bot 同时工作。前置任务和子任务验收通过后，下游自动接收结果摘要。只启动父任务时，未完成的子任务需要单独安排。
4. 在执行记录中查看 Bot 对话、处理审批或输入。需要中止正在运行的工作时，在对应会话中操作。取消排队任务只影响该任务，子任务独立管理。
5. 检查交付结果后验收，或填写原因并打回。打回后，系统会将修改要求排入原提交会话，等待当前轮次结束后发送。同一交付只请求一次。自己处理的任务打回后可按修改要求继续处理并重新提交。任务归档保留执行历史，独立于会话归档。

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
harbor task get 13 --json
harbor task reject 13 --task-version 8 --note "补充失败日志"
# 再次提交后重新查看 version，示例为 15
harbor task get 13 --json
harbor task accept 13 --task-version 15
```

用 `--depends 12,13` 设置验收后自动放行的前置任务。用 `--parent 12` 设置父任务。可以在界面复制任务作为模板。定时任务需要指定 Bot，限无父子关系的任务。间隔按固定分钟计算，省略间隔只执行一次。截止时间仅作提示。

```sh
harbor task schedule 20 --at 2027-01-01T09:00:00+08:00 --minutes 1440
harbor task unschedule 20
harbor task import https://github.com/OWNER/REPO/issues/42
```

定时依赖本机守护进程。周期任务每次生成独立记录，停机期间错过的多个周期只补一次。取消定时保留已生成实例。重启时先接回存活进程，再核对 Worker 派发和通知，最后恢复任务。原轮次已完成时直接读取结果。确认原会话因重启中断且记录完整时，Bot 会在原会话核对进度后继续一次。待审批、待决策、待验收、已手动停止的任务不会因此自动启动。

### Bot 结束一轮但没有交付

明确启动的工作在本轮结束 15 秒后，如果会话已经闲置、没有待处理的回报、审批或异常，系统会在原会话跟进。每次启动最多跟进两次，之后提示你核对进度。你发起新一轮对话后，系统不会再按旧轮次催办。仅跟踪的会话和循环巡检不会因此自动开始工作。

### 任务为什么还在等待

「进行中」包含排队、发送、执行、跟进和讨论。点击任务查看未完成的前置任务、关联会话或 Worker 的等待原因。启动任务组时，若子任务仅在跟进，需要先单独确认是否启动。普通评论不会触发执行。

对已确认失败的工作，重试优先使用原会话。原会话或 Worker 还在执行时会等待。选择新会话前请先检查旧会话。发送超时、轮次不匹配或重启后结果不明时，系统不会自动重发。看到「执行中断」时先查看对话，检查提交和外部操作记录。若提示「核对 Worker」，在详情确认对应派发已经停止。确认安全后选择「继续执行」。无需重做时在更多菜单里选「已核对，结束等待」，仍需另行验收。选择「在新会话继续」会另开会话。CLI 使用刚查看的任务 version，例如：

```sh
harbor task reconcile 13 --checked --task-version 17
# 或核对后重试，另加 --fresh 可新建会话
harbor task start 13 --checked --task-version 17
```

待验收时可以询问和核对成果。需要修改请先打回。讨论及待验收期间，标准 Codex 使用只读沙箱，其他适配器能否阻止直接写入取决于执行环境。遇到阻塞中的工具授权，请拒绝该请求并返回卡片处理。

GitHub 导入使用本地 `gh issue view` 权限，读取标题、正文并保留链接，每次生成一条待处理任务。不会自动执行或向 GitHub 回写。永久删除需先归档、解除引用，再执行 `harbor task delete 20 --confirm`。

### 确认方案并继续

在「待我关注」中打开 `needs_me(decision)` 待决策任务，详情页顶部直接置顶方案确认卡片，可查看原对话、选择方案或填写决定，再点击「确认方案并继续」。原 Bot 在提问会话继续工作（任务先进入 `in_progress(queued)`，轮到原会话时再执行）。评论只记入历史。权限审批（`needs_me(approval)`）仍在会话中完成，交付后单独验收（`needs_me(review)`）。

负责人可在同一轮一次列出多个需要用户选择的问题，每题第一项为推荐方案。发出提问后结束本轮，等待用户决定。

```sh
harbor task update 12 --event question --note '请选择界面布局' --choices '[{"question":"项目如何展示？","options":["按主机分组","按主机切换"],"reason":"分组可以同时看到多台主机。"}]'
```

决定一经确认就会保存。发送失败后先核对原会话再重试，无需重复回答。会话已归档或解绑时先恢复并重新关联原会话。

### 在原会话回答

在原会话发送「请先查清楚为什么带 collectionKey 表现不同」，发送成功后任务显示「处理中」。这一轮结束后如果还有未决项，任务显示「讨论中」。只打开页面、普通聊天、追问、停止或中断都不会确认问题。讨论期间仍能查看和回答同一张卡片。重新征询或修订问题才重新显示「待决策」。

在卡片上明确选择所有剩余选项并确认，可以让 Bot 在原会话续跑。也可以在原会话中按下面的格式逐行作答。每条消息只写决定，有选项时需使用选项原文。只答 D1 时 D2 仍阻塞执行。跳过会记录授权原话和原因。阶段审核必须在任务中心通过或提出修改意见。

```text
D1 确认 本地部署
D2 授权跳过 沿用现有布局
```

Bot 用当前轮次的消息编号逐项提交，不能引用以前的答复。若工具调用失败或中断，可重新明确作答或使用任务卡片。最后一项在会话中解决后，本轮仍只读。正常结束后系统自动请求原会话继续工作，无需再发一条消息。主动中断会撤销等待中的自动继续。

```sh
harbor task decision.list 12 --json
harbor task decision.discuss 12 --decision D1 --revision 1 --note "先调查部署环境"
harbor task decision.request 12 --decision D1 --revision 1 --note "请确认部署方式"
harbor task decision.revise 12 --decision D1 --revision 1 --note "部署到哪台主机？"
harbor task decision.resolve 12 --decision D1 --revision 2 --message "$MESSAGE" --quote "D1 确认 本地部署" --note "本地部署"
harbor task decision.skip 12 --decision D2 --revision 1 --message "$MESSAGE" --quote "D2 授权跳过 沿用现有布局" --note "沿用现有布局"
```

### Worker 返回结果

Bot 在项目中异步派发结构化 Worker 后，可以结束当前轮。Worker 完成本轮、失败或等待输入时，Harbors 会在原 Bot 会话显示系统通知并让 Bot 读取结果。忙碌时排队，可恢复的休眠会话自动唤醒。多个 Worker 同时返回时按会话串行处理。等待工具授权仍由用户处理，Worker 完成本轮不代表任务验收。负责人收到结果后启动的轮次也会显示执行、审批和失败状态。处理失败时使用具体的派发编号，例如 `harbor task update 13 --event execution --worker sess_example --dispatch dispatch_example --note "已核对并修复"`。其他派发成功不会清除该失败。

原 Bot 使用 harbor session read 读过本轮结果，或使用 --wait 成功取得结果，就不会重复收到对应通知。等待超时不会取消 Worker，也无需重新派发。用户中断对应轮次、归档会话或切换任务后不会用旧结果唤醒会话。普通终端和未由 Bot 派发的会话不触发通知。

### 执行中补充消息

在执行中的会话按 Enter 排队，Shift+Enter 换行。支持中断时，⌘+Enter（Windows/Linux 用 Ctrl+Enter）会「中断并继续」，在原会话优先发送新消息。已执行的操作不会回滚。需要审批、决策或验收时，先处理对应卡片。

点击停止会暂停队列。普通执行任务在确认手动中断后显示「待推进」，可以在原会话继续沟通。需要发送剩余消息时点「继续队列」。未发送的文字草稿只保存在当前浏览器。


### 完成后继续沟通

在原 Bot 会话首次发送消息时，可以继续原任务、创建后续任务或仅聊天。仅聊天保留已完成状态，之后仍能点「继续任务」。继续原任务会重建执行关联，旧交付可在历史交付中查看。后续任务单独验收，详情可跳转到原任务。

任务详情的「状态」按当前情况提供可用操作。已完成任务可以重新打开到待处理，或选择继续原会话。切换状态本身不会发送聊天消息。已有下游依赖时请创建后续任务。正在执行、审批、决策和验收的工作仍由相应的会话或卡片处理。
