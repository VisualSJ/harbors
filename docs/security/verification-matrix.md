# Harbors 安全验证与可追溯矩阵（Verification Matrix）

> 以下为设计验收要求。保留既有测试索引供追溯，旧里程碑的通过记录不代表新设计已实现或通过验证。

---

官方 P2P 加速的专项场景与证据缺口见[直连验收](direct-privacy.md#验收与已知差距)。

## 1. CI 安全门禁总览

| 门禁命令 | 覆盖范围 | 接入位置 | 当前状态 | 失败阻断条件 |
| :--- | :--- | :--- | :--- | :--- |
| `pnpm test:security` | `tests/security/**/*.test.{ts,tsx}`（Vitest `security` project，自动发现 + `REQUIRED_SECURITY_TEST_FILES` 冻结清单） | `pnpm check`、`.github/workflows/ci.yml` | **已落地（M0–M6）** | 任一预期安全套件未收集/未执行；执行用例数 `<= 0`；存在空套件；存在任意 `skipped` 或 `todo` 用例；存在失败用例或 JSON 报告缺失。 |
| `pnpm test:zero-egress` | 构建产物静态外链扫描（`scripts/check-zero-egress.mjs` + 8 项负向自检）与三层零外连运行时套件（`tests/security/zero-egress.test.ts`：Layer 1 Node preload、Layer 2 本地 HTTP + `happy-dom` 浏览器 DOM/Fetch/Image/WS/ServiceWorker + CSP 矩阵、Layer 3 Python PTY 子进程 `sitecustomize.py` 及四种入口连通性回归） | `package.json`、`pnpm check`、`.github/workflows/ci.yml` | **已落地（M1）** | 静态扫描检出第三方脚本/字体/样式/内联脚本或负向自检失败；冷启动/重启出现任意非回环出站；负向出站探针未被拦截记录；四种入口任一回归失败；或 SEC-12 零测试/跳过门禁不通过。 |
| `pnpm audit --audit-level=high` | 依赖供应链高危及以上已知漏洞扫描（联网标准 CI 执行，不纳入离线本地 `pnpm check`） | `.github/workflows/ci.yml` | **仅提示** | CI 允许此步骤失败，发现高危依赖不会单独导致作业失败。 |
| `generate-release-manifest` + `verify-release-integrity` 冒烟 | 构建期 SHA-384 SRI 校验、Ed25519 规范化发布清单生成与全文件 fail-closed 完整性验证（覆盖 `frontend/dist`、`cli/dist`、`server/dist`、`hub/dist`） | `.github/workflows/ci.yml`、`tests/security/release-and-plugins.test.ts` | **已落地（M6）** | SRI 缺失/失配、签名无效、公钥指纹未信任、版本降级、文件缺失/篡改或出现未登记多余文件。 |
| `pnpm check:tests` | `tests/tsconfig.json`（含 `tests/security/**/*.ts{,x}`）与 `tests/tsconfig.frontend.json` | `pnpm check`、`.github/workflows/ci.yml` | **已落地** | 安全测试目录存在任意 TypeScript 严格模式类型错误。 |
| `pnpm check:arch` | `.dependency-cruiser.cjs` 8 个包的五层单向 DAG 及 `tests/` 边界（`production-no-tests`、`harness-no-fixtures`、`helpers-no-test-cases`） | `pnpm check`、`.github/workflows/ci.yml` | **已落地** | 存在跨层越权导入、生产穿透 `internal/`、生产依赖测试、测试辅助反向依赖或循环依赖。 |

---

## 2. 安全承诺 → 测试文件 → CI 门禁追踪表（SEC-01 ~ SEC-12）

| 编号 | 对应领域 | 安全承诺 / 控制项 | 所属里程碑 | 对应测试文件 | 对应 CI 门禁 | 当前状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **SEC-01** | D1 | **默认零外连与最小暴露面**：构建产物零第三方外链与内联脚本；Daemon + Process Host + Workbench + Python PTY 冷启动与重启零非回环出站；Markdown 外链图片阻断；全端精确同源 CSP；四种入口连通性回归 | **M1** | [`tests/security/zero-egress.test.ts`](../../tests/security/zero-egress.test.ts) + [`scripts/check-zero-egress.mjs`](../../scripts/check-zero-egress.mjs) + [`tests/unit/frontend/markdown-renderer/markdown-external-image.test.tsx`](../../tests/unit/frontend/markdown-renderer/markdown-external-image.test.tsx) | `pnpm test:zero-egress`、`pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-02** | D3 | **显式声明式授权与关闭码契约冻结**：`RPC_METHOD` 100% 在 `RPC_POLICIES` 显式声明（含 `authzRule`、复合 RPC 子动作与 `NON_RPC_AUTHZ_ACTIONS`）；`WS_CLOSE_CODES` 4000–4006 唯一无冲突；在途特权请求提交前复核设备有效期与实时撤销状态；`syncNodePolicy` 移除白名单后 `4003` 主动踢除 | **M0 / M2.1 / M3 / ADR-0021** | [`tests/security/policy-completeness.test.ts`](../../tests/security/policy-completeness.test.ts) + [`tests/security/connection-state-and-revocation.test.ts`](../../tests/security/connection-state-and-revocation.test.ts) + [跨机工作台、浏览器 E2EE 与局域网 WS](../../tests/security/peer-authz-and-compat.test.ts) + [审计与提交前复核](../../tests/security/audit-logging.test.ts) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-03** | D4 | 未配对设备无法访问或自批。按[入口能力表](permission-matrix.md#入口能力表)分别验证完整工作台管理操作、隔离页面拒绝路径和可信页确认。 | 个人工作台 | [隔离策略](../../tests/unit/frontend/protocol-client/bridge-policy.test.ts)、[引导页数据](../../tests/unit/frontend/protocol-client/boot-data.test.ts)、[`tests/e2e/lan-access.test.ts`](../../tests/e2e/lan-access.test.ts)、[`tests/security/device-lifecycle.test.ts`](../../tests/security/device-lifecycle.test.ts)、[`tests/e2e/nodes.test.ts`](../../tests/e2e/nodes.test.ts) | `pnpm check`（含安全专项） | 待验手机与电脑实际管理设置、插件、自启和原厂模式的完整路径 |
| **SEC-04** | D4 | 跨机校验主机身份和对象归属。暂停或撤销时收回所有路径上的订阅、上传和终端控制，不影响其他设备。 | 个人工作台 | [`tests/security/peer-authz-and-compat.test.ts`](../../tests/security/peer-authz-and-compat.test.ts)、[`tests/security/connection-state-and-revocation.test.ts`](../../tests/security/connection-state-and-revocation.test.ts)、[`tests/e2e/lan-access.test.ts`](../../tests/e2e/lan-access.test.ts) | `pnpm check`（含安全专项） | 待验多路径同时撤权且其他设备继续工作 |
| **SEC-05** | D3 / D4 | 同引擎项目子会话继承父会话权限，换引擎按[配置表](../design/features/settings.md#会话配置的来源)验证。跨 Bot 委派和新任务使用目标 Bot 权限。拒绝为任务、规则或单次运行新增权限覆盖。 | 个人工作台 | [`tests/unit/server/rpc-dispatcher/worker-config-isolation.test.ts`](../../tests/unit/server/rpc-dispatcher/worker-config-isolation.test.ts)、[`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) | `pnpm check`（含安全专项） | 核对本机旧覆盖保留、跨机清除前拒绝、复制和改派不携带旧值 |
| **SEC-06** | D4 / D5 | 验证可选到期、历史半信任旧记录拒绝静默提权、撤销后重启不恢复。撤销手机后其创建的循环任务继续运行。 | 个人工作台 | [`tests/security/device-lifecycle.test.ts`](../../tests/security/device-lifecycle.test.ts)、[`tests/unit/server/bootstrap/personal-automation.test.ts`](../../tests/unit/server/bootstrap/personal-automation.test.ts) | `pnpm check`（含安全专项） | 已通过自动化断言，待验真实手机跨机连续执行 |
| **SEC-07** | D4 | 新账本默认共享，旧账本保留原选择。仅当双方允许且支持任务推进协议时同步。关闭同步仍可委派。停用任务仍能使用 Worker。跨机首条消息不泄露私密摘要。 | 个人工作台 | [`tests/e2e/roaming-tasks.test.ts`](../../tests/e2e/roaming-tasks.test.ts)、[`tests/e2e/bot-delegation.test.ts`](../../tests/e2e/bot-delegation.test.ts)、[`tests/unit/server/bootstrap/business-plugins.test.ts`](../../tests/unit/server/bootstrap/business-plugins.test.ts)、[`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) | `pnpm check`（含安全专项） | 待验单边开启同步与跨机首条消息的隐私边界 |
| **SEC-08** | D2 / D6 | **E2EE v2 配对、默认单服务托管 Hub / 可选 `--no-web` 纯转发与独立密钥存储**：`canonicalHubKey` 归一化、E2EE v2 transcript 防篡改、邀请类型隔离与原子消费、双向 SAS 无明文经 Hub 传输、Hub 防滥用、`secrets.json` 原子拆分（`0o600`/禁软链）与 `hub.status` 脱敏；独立 Hub 默认托管内置 `frontend/dist`（扫码零 404，浏览器信任该 Hub 首次静态分发、业务数据全程 E2EE），支持 `--no-web` / `HARBOR_HUB_NO_WEB=1` 切回纯转发拆分演进路径及内嵌 LAN Hub 可选 fail-closed 本地 TLS | **M4 / M5** | [`tests/security/pairing-secrets-and-identity.test.ts`](../../tests/security/pairing-secrets-and-identity.test.ts) + [`tests/security/hub-decouple-and-standalone.test.ts`](../../tests/security/hub-decouple-and-standalone.test.ts) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-09** | D5 / D6 | **本机 IPC 目录信任、受管会话防呆护栏、网络鉴权保留、浏览器密钥与独立前端白名单**：本机 `daemon.sock` 在 `0o700` 私有目录与非软链校验下免 Token 直连（不安全父目录 fail-closed），WebSocket / HTTP 网络入口缺省或错误 `token` 严格拒绝（`4001`/`401`）；受管会话跨树检索个人任务，管理限当前负责范围，叶子 Worker 和旁路会话不能越权；受管会话（含跨 Daemon 重启与 Codex 热重附着）基于 `HARBOR_MANAGED_AGENT` / `HARBOR_SESSION_ID` 与服务端权威会话记录执行协作式职责隔离；`process-host.sock` 信任校验与 `indeterminate` fail-closed；PTY `pipe-fallback` 显式降级与 `fencedWrite` fail-closed；WebCrypto 不可导出私钥与 PKCS#8 迁移；独立前端 Relay 白名单建连前拦截、动态精确 CSP 与跨域重配对 UI | **M2.6 / M4 / M5** | [受管会话任务授权](../../tests/security/managed-session-task-access.test.ts) + [`tests/security/managed-tokens-and-failclosed.test.ts`](../../tests/security/managed-tokens-and-failclosed.test.ts) + [`tests/security/pairing-secrets-and-identity.test.ts`](../../tests/security/pairing-secrets-and-identity.test.ts) + [`tests/security/hub-decouple-and-standalone.test.ts`](../../tests/security/hub-decouple-and-standalone.test.ts) + [`tests/security/standalone-ui-allowlist.test.tsx`](../../tests/security/standalone-ui-allowlist.test.tsx) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-10** | D7 | 日志脱敏、日志故障下原厂审批、模式切换与撤销、信任状态写入失败后的恢复 | 个人工作台 | [审计故障](../../tests/security/audit-logging.test.ts)、[消息路由](../../tests/e2e/message-routing.test.ts)、[连接与撤销](../../tests/security/connection-state-and-revocation.test.ts) | `pnpm test:security`、`pnpm check` | T-017 已通过本地回归，恢复场景见下方 |
| **SEC-11** | D1 / D2 / D5 | **本机运行面隔离、构建签名 SRI 与 Agent 插件包供应链安全**：`/api/local-image` `realpath` 与 Bearer 独占鉴权（SVG `sandbox`）、`previewPage` 动态监听屏蔽与 `redirect: manual`、`web-host` 畸形百分号 400 防护与禁非同源 `?ws=`；显式连接状态机与断连 fail-closed；构建期 `frontend/dist/index.html` SHA-384 SRI、Ed25519 `release-manifest.json` 验签/防降级/防未登记文件篡改；退役前端动态 `<script>` 热补丁后，`AgentAdaptersPage` / `HostModulesPage` 严格遵守 `SEC-01` 零启动自检；线上 `agents-index.json`（`<= 1 MiB`）与 `.harbor-agent`（`<= 2 MiB` 压缩 / `<= 16 MiB` 解压防炸弹）强制 HTTPS + `redirect: manual` 逐跳防跨协议回环/内网 SSRF 降级（仅初始显式回环测试源放行 `127.0.0.1`）、文件和包内内容 SHA-256 完整性校验（不验证发布者身份）；本地插件目录递归全树 `lstat` 禁软链越界、强制 `uid === process.getuid()` 与禁 `0o022` 写权限、外部插件拦截 `@harbor/*` 导入、`harbor agent validate` 默认纯静态零代码执行（`--exec-probe` 显式 opt-in）及受管 Agent 子进程硬拦截 | **M1 / M3 / M6 / ADR-0023** | [`tests/security/local-surface-hardening.test.ts`](../../tests/security/local-surface-hardening.test.ts) + [`tests/security/connection-state-and-revocation.test.ts`](../../tests/security/connection-state-and-revocation.test.ts) + [`tests/security/release-and-plugins.test.ts`](../../tests/security/release-and-plugins.test.ts) + [`tests/security/post-m6-live-fixes.test.ts`](../../tests/security/post-m6-live-fixes.test.ts) | `pnpm test:security`、`pnpm check`、CI（含 manifest 冒烟，`pnpm audit` 仅提示） | **已落地并通过** |
| **SEC-12** | D8 | **防漏跑自动化验证门禁与矩阵一致性**：`vitest.config.ts` & `tests/tsconfig.json` 纳入 `tests/security/`；校验器强制断言 `REQUIRED_SECURITY_TEST_FILES` 全执行、用例数 `> 0`、`skipped/todo === 0`；矩阵引用的全部 `tests/security/*.test.{ts,tsx}` 均真实存在 | **M0 / M6** | [`tests/security/security-gate.test.ts`](../../tests/security/security-gate.test.ts) + [`tests/security/release-and-plugins.test.ts`](../../tests/security/release-and-plugins.test.ts) + [`scripts/run-security-tests.mjs`](../../scripts/run-security-tests.mjs) | `pnpm test:security`、`pnpm test:zero-egress`、`pnpm check`、CI | **已落地并通过** |

---

### 个人工作台证据与差异

SEC-03～07 的文件索引依据 `0a7e9d90` 静态核对的断言，按行为对应现行编号，仅覆盖部分场景。

**SEC-09** [受管 Bot 资料](permission-matrix.md#受管-bot-资料)由[鉴权测试](../../tests/security/authz-engine.test.ts)和[真实会话测试](../../tests/e2e/bot-delegation.test.ts)验证。隔离页面的跨机设置由[桥接策略测试](../../tests/unit/frontend/protocol-client/bridge-policy.test.ts)及 `node scripts/check-workbench.mjs --peers` 验证取消与确认。

**SEC-10** 按[威胁模型 D7](threat-model.md)验收。注入 `EACCES` 和 `ENOSPC`，检查诊断脱敏、批准与拒绝、切换至 `bypass` 及降权。审计目标不可写时，跨模块用例验证每次审批决定只交付一次、模式变更已保存。重复审批、审计期间撤权和设置版本冲突仍会阻止提交。信任状态写入失败的告警、重试和重启恢复需另验。

## 3. 验证环境边界与未覆盖项（如实声明）

1. **Layer 2 浏览器零外连环境**：在无 Playwright / 无真实浏览器的 CI 及本地终端环境下，`tests/security/zero-egress.test.ts` 的 Layer 2 通过**本地回环 HTTP 服务 + `happy-dom` DOM/Fetch/Image/WebSocket/ServiceWorker 运行时拦截与 CSP 矩阵校验**执行；真实 Chromium / Safari / 移动端 PWA 浏览器引擎的原生 CSP 行为与 Subresource Integrity（SRI）强制拦截仍需真机冒烟补充验证。
2. **物理真机与移动端 PWA**：iOS/Android Safari/Chrome 跨网段蜂窝/Wi-Fi 切换、IndexedDB 不可导出 WebCrypto `CryptoKey` 跨升级留存与 HTTPS 证书链提示属于自动化测试未覆盖的真机边界。
3. **同 OS UID 进程隔离（OS 沙箱边界）**：受管会话环境变量上下文（`HARBOR_MANAGED_AGENT` / `HARBOR_SESSION_ID` 协作式业务防呆）与 `$HARBOR_HOME` `0o700` 私有目录 + 全树禁软链/写权限校验（对齐 [ADR-0022](../adr/ADR-0022-local-ipc.md) 与 [ADR-0023](../adr/ADR-0023-agent-plugin-packaging-and-hot-update.md)）提供**本机当前用户边界与受管子进程职责隔离**，不构成 Linux Namespace/cgroups 容器、macOS Sandbox 或虚拟机级操作系统权限隔离。运行不可信第三方仓库或未审阅本地插件时，仍需由用户配合容器、VM 或低权独立 OS 账号进行隔离。
4. **公网依赖漏洞扫描**：`pnpm audit --audit-level=high` 仅在联网 CI 执行，`.github/workflows/ci.yml` 对该步骤设置 `continue-on-error: true`；离线本地 `pnpm check` 不依赖公网 registry，避免离线环境误报。

---

## 4. 新增安全测试的强制登记规则

1. 任何新增在 `tests/security/**/*.test.{ts,tsx}` 下的测试文件都会被 `scripts/run-security-tests.mjs` 自动发现并纳入当次执行的必跑清单，且受 `skipped === 0` / `todo === 0` / 用例数 `> 0` 门禁保护。
2. 里程碑验收通过的核心安全套件必须同步追加到 `scripts/run-security-tests.mjs` 的 `REQUIRED_SECURITY_TEST_FILES` 冻结数组中，防止文件被意外重命名、移动或删除后逃过自动发现。
3. 同步更新本表对应 `SEC-*` 行状态，确保「八大安全领域 — 文档承诺 — 代码实现 — 自动化用例 — CI 门禁」持续一致。
