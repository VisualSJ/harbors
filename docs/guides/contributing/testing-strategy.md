# 测试机制与发布 QA 流程规范 (Testing Strategy & QA Workflow)

## 三层自动化测试

从[产品验收清单](../../design/checklist.md)选择受影响的模块和共用能力。以任务为例，依赖解除后能否启动属于状态规则，执行请求是否只写入一次属于接口行为，刷新后能否从任务返回原会话属于浏览器路径。分别记录实际覆盖的场景。

按要验证的行为选择入口。单元测试覆盖规则组合，模块测试检查公开契约，产品测试保留少量完整用户旅程。数量通常逐层减少，启动成本和复杂度逐层增加，不设比例配额。编写与评审见[可测试性规范](testability.md)。

| 层级 | 文件和入口 | 应验证的结果 |
| --- | --- | --- |
| L1 单元 | `tests/unit/<层>/<模块>/*.test.ts(x)` · `pnpm test:unit` | 输入边界、转换、状态机。可直接测试内部规则，例如[清单计数](../../../tests/unit/frontend/feature-task/task-view.test.ts) |
| L2 模块 | `tests/module/<层>/<模块>/*.test.ts(x)` · `pnpm test:module` | 仅从公开导出、组件事件或协议进入，检查响应、读回和失败副作用，例如[任务写入](../../../tests/module/core/task/create.test.ts) |
| L3 产品 | `tests/product/journeys/<功能>/*.spec.ts` · `pnpm test:product` | 浏览器操作真实构建的工作台，验证页面反馈和持久化，例如[创建、刷新与取消](../../../tests/product/journeys/task/create-and-reload.spec.ts) |

首次运行产品测试先执行 `pnpm build:full` 和 `pnpm exec playwright install chromium`，已有 Chrome 可改用环境变量 `CHROME_PATH` 指定可执行文件。每例通过[浏览器夹具](../../../tests/product/fixtures/harbor.ts)启动独立临时目录、随机回环端口、daemon 和工作台。浏览器使用一次性链接，另用授权 RPC 查列表。读回能证明保存结果，原始创建回包由[RPC 测试](../../../tests/module/server/rpc-dispatcher/task-create.test.ts)负责。失败日志不要写入启动票据、令牌或会话正文。

`pnpm test:product:smoke` 筛选 `@smoke`，CI 在 Node 24 的 Chrome 上单独执行全部产品旅程。浏览器套件独立于本地 `pnpm check`，涉及交互时补跑相应旅程。现有 `tests/e2e/` 保留 CLI、跨进程和多机链路，`tests/security/` 与 `tests/real-cli/` 分别维护专项验证。历史混合用例按实际观察边界拆分，迁移时核对原断言、必跑清单和执行报告。

## 线上 CI 与本地复现

- PR 和 main 推送在 Ubuntu 分别构建 Node 22、24 的产物。同一次运行内按 Node 版本复用构建目录，独立包检查始终从无前端构建产物的工作区启动。
- 两个版本都运行完整回归。每个版本以排序后的文件清单交错分成两组，分别执行 `pnpm test:regression 1/2` 和 `pnpm test:regression 2/2`。每组核对实际文件、数量、跳过和重试。本地 `pnpm test:regression` 一次跑完两组。两版本也都执行安全、零外发、主流程、乱序与签名验证。
- Node 24 集中执行文档、类型、架构、兼容、前端异步与资源检查。依赖审计按公告编号、包和版本标记[已有问题](../../../scripts/check-audit.mjs)，新增高危或严重问题、无法解析报告均失败。修复依赖后应移除对应记录。
- `CI required` 汇总构建、回归、质量、运行时、独立包和浏览器六组作业。任一组失败、取消或意外跳过都不能获得成功结论。PR 的测试和[产品文档变更摘要](documentation-rules.md#产品文档检查与变更评审)只供评审。功能页结构和索引由必跑的 `pnpm check:docs` 校验。
- 每天 UTC 18:23（北京时间次日 02:23）或手动触发时勾选 `extended`，另跑直连和三种连续性场景，以及 macOS、Windows 的协议、任务与终端基础测试。真实 Unix PTY 只在支持的平台运行。额外作业单独报告，原厂 CLI 未安装记为跳过。发布工作流在生成发布包前执行本地全量门禁与浏览器产品旅程。

## 如何维护测试保护

普通回归以自动发现为主。只固定少量一旦漏跑就会损失关键保护的文件。新增一般用例不需要登记。涉及多次执行、越权、数据丢失等高风险场景时，先看现有必跑套件能否承载。安全套件另按[安全验证矩阵](../../security/verification-matrix.md)维护。

- **新增**。确认用例进入对应运行器的实际报告，并用一个能触发错误的反例检查断言。仅创建文件不足以证明它被执行。
- **移动或合并**。若命中必跑清单，更新路径并核对原行为对应的新断言。不要通过移除清单项修复漏跑报错。
- **修改保护范围**。对照目标分支基线生成测试变更摘要。逐项检查删除、断言变更、超时、重试、跳过和覆盖率设置。摘要是线索，不能证明某条断言仍有效或已被削弱。按[评审分工](testability.md#7-谁负责保证规范执行)说明替代证据或需确认的取舍。

### 全量与定向运行

- 无筛选的 `pnpm test`、`pnpm test:regression`、`pnpm test:main` 和 `pnpm test:security` 按各自范围核对必跑文件与实际执行报告。缺失、空套件、跳过、待办、聚焦执行或重试掩盖失败均需处理。仅 Windows 下已有两条 PTY 平台例外，原厂 CLI 探测单列。
- `pnpm test <测试文件>` 用于定向复现。`pnpm test:sample` 用种子 42 乱序抽检并分开执行两个指定场景。按名称过滤时，报告中的其他用例可能显示为跳过。核对目标用例实际通过，不能用筛选结果替代全量报告。
- 回归运行器清除继承的 `HARBOR_*`，隔离 `HOME`、`HARBOR_HOME` 和 `USERPROFILE`。多主机场景每启动一台就登记清理，下一台失败时也要回收已启动实例。隔离目录不能限制任意绝对路径访问，零外发仍按专项场景报告。

### 按运行环境选入口

先执行 `pnpm build:full`。使用仓库命令，直接调用 Vitest 会绕过 HOME 隔离、禁止重试报告器及必跑清单。监听用 `pnpm test:watch`，退出后清理临时目录。原厂探测单独运行。

| 命令 | 默认分组与用途 |
| --- | --- |
| `pnpm test:unit` | 运行 tests/unit 下的用例，包括尚未拆分的历史混合场景 |
| `pnpm test:module` | 按目录运行模块黑盒用例，按实际依赖分配组件、集成或 PTY 调度组 |
| `pnpm test:component` | 前端 TSX 交互，模拟 DOM，真实服务场景单列 |
| `pnpm test:integration` | 服务、适配器、CLI、脚本、存储、工作区、会话编排、真实 PTY 与守护进程重连 |
| `pnpm test:e2e` | 多主机、跨进程等系统场景 |
| `pnpm test:regression` | unit、component、integration、pty 和 e2e 调度组，包含 tests/module，核对文件清单。先跑 PTY，最后跑 E2E，减少进程竞争 |
| `pnpm test` | 无筛选时含以上回归及安全项目。统一检查使用 regression 和单独安全门禁，避免重复运行整组安全用例 |

分组按[配置](../../../vitest.config.ts)的路径匹配，属于运行调度。混合文件按较重依赖安排，新增真实进程场景时核对分组。报告以每条断言实际观察到的边界为准。单组定向命令不能替代统一检查。零外发保留独立构建产物扫描和隔离运行，安全全量仍验证该套件。回归门禁拒绝同一文件重复收集。CI 作业摘要列出失败文件及最慢十个文件，跨次比较时按 Node 版本、同名文件和首次执行核对，并行耗时不可相加。

### 本地与 CI 验证入口

| 入口 | 用途 | 范围 |
| --- | --- | --- |
| `pnpm check:docs` | [知识库结构与记录](documentation-rules.md#5-文档健康度检查清单) | CI 和 `pnpm check` 在构建前执行。内容与实现的一致性仍需评审 |
| `pnpm check:frontend-async` | [前端异步与会话导航](development-workflow.md#前端异步与会话导航)静态检查 | CI 单列执行并已纳入 `pnpm check`；另测慢响应乱序、目标切回、组件卸载、会话未就绪与重复点击 |
| `pnpm check` | 提交前的全量构建、类型、架构、兼容、回归、零外发、安全、主流程与乱序检查 | CI 分步执行，已内置完整前后端构建，详见[开发流程](development-workflow.md) |
| `pnpm test:main` | 逐文件覆盖率和总耗时 | 已纳入本地统一检查，CI 单列，详见下节 |
| `pnpm test:sample` | 关键用例乱序和独立运行 | 本地统一检查与 CI 均抽检。复现时保留种子和首次失败，不用重跑覆盖失败结论 |
| `pnpm review:tests --base <基线提交>` | 变更摘要 | PR 提示，供评审核对。选用本次变更前的基线，避免合入后与自身比较 |

CI 作业失败与远端仓库的合并保护分别核实。原厂 CLI、真实浏览器和真机走查仍需单列。

## 主流程快速验收

安装依赖后，在仓库根目录执行 `pnpm test:main`。它直接加载工作区源码，无需先构建。运行器为本次测试创建临时 HOME 和 HARBOR_HOME，结束后清理。测试不依赖已启动的 Harbors 或真实模型。

- [主流程配置](../../../tests/vitest.main.ts) 维护完整源码文件清单和用例入口。覆盖鉴权、LAN 连接、多主机路由、项目目录、终端控制、Agent 事件解析、会话同步与交互、历史索引与恢复、Bot 指令同步、Worker 通知、任务依赖和状态记录。
- 远程访问的主流程覆盖每主机域名隔离、附件与历史编解码、合批发送前的撤权检查、直连协商与回退、主机和浏览器 WebRTC 适配、临时 mDNS、工作台资源检查、远程管理信息脱敏、可信引导、沙箱通信、审批、草稿和缓存。单测使用受控时钟、网络和文件夹具。跨设备、真实 NAT 和浏览器权限仍需单独验收。
- Istanbul 对清单内每个文件分别要求行覆盖率和分支覆盖率达到 100%。文件缺失、覆盖率不足、用例失败或运行时间达到 60 秒时命令失败。耗时包含 Vitest 启动、执行、覆盖率统计和清理。报告见 `coverage/coverage-summary.json`。
- 单测和模块黑盒用例分别放在 `tests/unit/`、`tests/module/`，保持与源码相同的目录层次。生产代码不引用测试。端到端测试及配套环境、真实 CLI 探测分别放在 `tests/e2e/` 和 `tests/real-cli/`。
- 全量回归执行 `pnpm check`，覆盖其余 UI、服务编排和真实进程。macOS 上的 TLS 用例需要 PATH 中优先使用 OpenSSL 3。

### 远程工作台浏览器回归

使用 Node 24 和本机 Chrome，默认使用工作区锁定的 Playwright。必要时用 `CHROME_PATH` 指定 Chrome。准备好依赖后在仓库根目录按顺序执行下列命令。

```sh
pnpm release:gateway
pnpm release:bootstrap
pnpm verify:bootstrap
pnpm build:full
node scripts/check-workbench.mjs
node scripts/check-workbench.mjs --direct
```

第一轮核对中继、审批、下载、重连、冻结后撤权和损坏资源拒绝。第二轮还需具备直连条件，确认 DataChannel 确实收到数据，中途断开后工作台仍能继续加载。测试使用独立临时身份和回环网关。切换标签后后台页应真实进入隐藏状态。在 macOS 和 Chrome 159 组合上，Playwright 1.66.1 的焦点模拟会使两个标签都报告可见。升级驱动时先复核这一条件，保留冻结与撤权断言。

### 实例：从产品承诺到独立回归

修改[Worker 配置继承](../../design/features/worker.md)或[派发重试](../../protocol/wire-protocol.md)时，从仓库根目录运行以下定向验证，再执行全量门禁。

```bash
pnpm test:sample
```

- 配置决策用固定输入和明确期望验证。集成场景再核对模拟 Agent 实际启动参数、会话持久化结果及续派后保留的人工修改。
- 同机重试保持父会话与 `requestId` 不变，换一个 RPC 编号再次请求。既检查返回原派发，也检查模拟 Agent 实际只收到一次对应指令。只检查派发编号会漏掉重复执行。
- 用例须能单独运行。上述场景使用真实服务与 SQLite，不能据此推断跨机并发或原厂 CLI 的表现。更名或迁移用例时同步更新命令。

## 1. 工程检查与实机验收

| 检查项 | 命令 | 覆盖目标（必须拦截什么） | 明确不测什么（防复杂度膨胀） |
| :--- | :--- | :--- | :--- |
| **编译与类型契约** | `pnpm build && pnpm check:tests` | 八个顶层包的生产代码、离线测试、端到端测试及可选 CLI 测试的严格类型和未使用变量检查 | — |
| **架构边界门禁** | `pnpm check:arch` (`depcruise`) | 按源码解析跨包及类型导入，检查未解析引用、八个顶层包的隔离、内部单向依赖和私有目录边界 | — |
| **核心不变量 & 失败路径单测** | `pnpm test` (`vitest`) | ① 协议帧编解码与上限拒绝；② 安全边界（路径防误删、Token 常量时间校验、Socket 权限）；③ 适配器**早退崩溃/缺二进制**报错捕获；④ 状态机、Reducer、**失败路径错误暴露**（`sendTurn` 报错不得静默）；⑤ **i18n 双语字典 Key 100% 对齐** | 样式像素细节、无意义 Mock 调用次数断言、脆弱的定时器精度 |
| **真实本机 CLI 探测** | `pnpm test:real-cli` | 跳过未安装项。对 agy 执行 ACP v1 初始化，对 Codex 和 Claude 仅执行 `--version` | 版本探测不能证明对话参数或会话恢复可用。禁止调用付费模型 |
| **端到端冒烟 & 实机双路径走查** | `tests/e2e/` + 浏览器走查 | 真实拉起 `server` → Unix Socket / WebSocket 鉴权 → 真实 PTY + AgentEvent 流转；UI 改动按影响范围补充专项检查，仍须走失败路径（已退出会话、未安装 CLI、报错横幅）+ 正常路径 + 双语（ZH/EN）+ 双主题（Dark/Warm） | 不把所有单元测试边界搬进笨重 E2E |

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
   - 离线单元测试按单个文件在 CI 同一 Node 版本的 Vitest 执行耗时观察，目标 `< 5s`，超过时评审慢因。集成与 E2E 按场景比较，主流程仍执行 60 秒硬门禁；
   - 一键全量门禁：`pnpm check`。

---

## 3. 标准开发与发布 QA 流程

```text
1. 需求/修复拆解 → 明确涉及的隔离层级与受影响的不变量
2. 编码实施      → 同步补齐中英双语 Key 与 1~2 条失败路径/不变量单测
3. 本地自动门禁  → 运行 `pnpm check`
4. 真机协议校验  → 若改动了 agent-adapters/，运行 `pnpm test:real-cli`
5. 实机双路径走查 → 在浏览器中依次核验：
                   [ ] 0 控制台报错
                   [ ] 正常路径（打开项目 → 启动 Agent/终端 → 发送与响应）
                   [ ] 失败路径（已退出会话状态、未安装 CLI 引导、发送失败可见错误横幅）
                   [ ] 切换 中文 ↔ EN 与 Dark ↔ Warm 无错位、无遗漏未翻译文案
```

---

样式改动重点核对窄屏和主题，文案核对双语和溢出，交互核对禁用与失败反馈，异步状态补乱序、卸载和恢复，权限与数据变更核对拒绝路径、隔离和持久化。按 PR 模板写明实际环境和未验证范围。

## 4. 大规模迭代后的专项复查清单

在跨模块重构或连续多提交合入后（历史复查样例见[迭代架构与测试复查归档](../../roadmap/archive/2026-12-iteration-review.md)），按以下步骤做一次收敛核查：

1. **全量门禁与兼容回归**：执行 `pnpm check`，确认测试源码同样通过严格类型检查，并保留旧数据库升级、旧协议协商、可信设备跨端对等与未配对设备拒绝访问的独立断言。
2. **剔除伪断言与脆弱计时**：检查测试能否区分真实执行结果与输入回显、追踪标识是否真实非空；合并重复样例，确保静态扫描类测试（如禁止原生下拉框）在空扫描时直接失败。
3. **跨端与隔离环境走查**：使用临时 SQLite 库与回环端口走查桌面端、窄屏抽屉与 CLI，覆盖草稿保留、启动失败重试、断线重连与并发抢答只落一次。
4. **热路径工作量度量**：对列表同步、大帧分片解码、外部历史文件扫描等热路径测量实际读写次数或中位数耗时，防止重连全量广播或大文件全量读入退化。

### 已建立直连的连续性实验

使用本机 Chrome、Node 24、OpenSSL 3 和独立安装的 playwright-core 1.61.1。设置 PLAYWRIGHT_CORE 指向该包目录，非默认 Chrome 路径通过 CHROME_PATH 设置。保持官方 STUN 开关关闭。依次执行以下命令，实验期间不要重建包。

```sh
pnpm build:full
pnpm release:gateway
pnpm release:bootstrap
pnpm verify:bootstrap
node scripts/check-direct.mjs
node scripts/check-direct.mjs --legacy-host
node scripts/check-direct.mjs --public-stun-loopback
node scripts/check-direct.mjs --public-stun-loopback --stun-drop
node scripts/check-workbench.mjs --continuity
node scripts/check-workbench.mjs --continuity-disable
node scripts/check-workbench.mjs --continuity-expiry
node scripts/check-workbench.mjs
node scripts/check-workbench.mjs --direct
```

| 故障 | 验收点 |
| --- | --- |
| 标准客户端与模拟旧主机 | 检查 E2EE 和 RPC hello 协商结果一致。支持续接的两端以独立控制帧确认备用路由。模拟旧主机不声明续接能力，仍可直连和回退，新增路由探测请求和应答均为零。 |
| 浏览器 WSS、主机注册分别中断，浏览器收包黑洞 | 同一子页继续读附件，出现新的备用路由应答 |
| 停止本地网关至少 90 秒 | 创建一条任务，观察原工作台收到变更事件，反复读取并比对附件正文。超过浏览器原 85 秒心跳阈值后，「当前连接」仍为 P2P 直连 |
| 同端口全新网关 | 备用恢复且 RTC 仍有业务流量，切断 RTC 后同一工作台显示官方中继，附件相同、任务只有一条、服务端业务 HELLO 未增加 |
| 双断后恢复 | 连续唤醒最多五次后暂停，网关恢复后一次手动操作重新建立业务连接 |
| 关闭与到期 | disable 先关闭加速后读取附件，再重新开启并在无网关时关闭官方接入。expiry 在临时主机的授权检查入口注入已过期的记录，观察空闲通道终止，不代表等待真实授权自然到期。 |
| 无网关撤权 | 子页销毁且引导提示核对授权 |
| 受控单测 | standby.test.ts 覆盖慢签名、取消、错误协商、后台恢复和超时。direct.test.ts 验证反射、旧应答、错会话、序号缺口、丢 ACK、超时、授权失效及清理 |

在连续性实验中，主动切断 RTC 并确认中继回退后，再次开启直连。此处等待新 DataChannel 进入 `open` 的上限为 15 秒，与单次协商期限一致。超时时核对等待阶段、是否收到路由回复和页面是否关闭。通道打开后仍须验证双向探活。

浏览器和主机都用临时身份。实验把 WSS 请求导向本地回环，主机使用临时解包副本，WebRTC 使用本机可用候选。三项连续性实验在解包副本中禁用主机 mDNS 应答器，拒绝外部 STUN。必须观察到真实数据通道和双向探活，不满足环境条件时实验失败。浏览器收包黑洞由驱动丢包模拟。此实验不覆盖生产网络、跨 NAT、移动设备或后台长期冻结。
