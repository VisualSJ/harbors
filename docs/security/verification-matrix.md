# Harbors 安全验证与可追溯矩阵（Verification Matrix）

> 状态：M0 已建立防漏跑测试基础设施与基线门禁（SEC-12）；M1 已落地三层零外连自动化验收（SEC-01）、Markdown 自动外链图片阻断、全端 CSP 收紧、禁用非同源/非回环 `?ws=` 及基础 HTTP 安全加固（SEC-11）；M2.1 已落地统一授权契约、11 项原子设备能力模型、复合 RPC 与非 RPC 策略完整性校验及全入口 `authorizeAction` 鉴权切口；M2.2 已落地共享脱敏器与防日志注入转义、结构化 JSONL 安全审计日志（`0o700`/`0o600`、拒软链、串行锁、10MB×5/90 天轮转）、内存撤销止损保护、失败分流策略、`daemon.log` 轮转及 `evidence.ts`/引导层日志卫生加固；M2.3 已落地 `devices.db` 11 项能力持久化、`0o600` 文件权限、90 天绝对上限与存量一次性 7 天宽限期、移除设备 `legacyCompatibilityBridge`、`approval.requested` 服务端可信风险分级、`bypass` 双确认及终端 cwd 约束/Agent 覆写封堵；M2.4 已落地 `TaskExecutionGrant`（`taskContentHash` 变更失效、设备撤销暂停并标 `authorization_revoked`、最终派发前再校验）、统一安全档位裁决 `arbitrateTaskSafetyMode`（只紧不松 + 目标主机最终裁决）、`AdapterSafetyCapabilities` 适配器能力 fail-closed 验证、未配置 Antigravity Bot 收敛 `default`、4 维任务权限严格隔离及跨机 Prompt 脱敏边界；M2.5 已落地 Peer `pairingVersion: 3` 只读权限协议升级与 v2 保守兼容（SEC-05）、来源主机代理四层交集授权与彻底移除全部 `legacyCompatibilityBridge`、活跃连接实时降权与终端写控锁/订阅/附件上传即时回收（SEC-06）及只读 Peer 前端 UI 与高危授权确认框；M2.6 已落地纯内存会话级受管令牌 `HARBOR_MANAGED_TOKEN`（全 4 条受管会话创建/恢复路径覆盖、服务端权威赋值、CLI 禁回退 `daemon.token`，SEC-09）、dispatcher 受管调用漏项封堵、`process-host.sock` 父目录信任校验与 `indeterminate` fail-closed，以及 PTY `pipe-fallback` 显式降级标识与 `fencedWrite` fail-closed。

---

## 1. CI 安全门禁总览

| 门禁命令 | 覆盖范围 | 接入位置 | 当前状态 | 失败阻断条件 |
| :--- | :--- | :--- | :--- | :--- |
| `pnpm test:security` | `tests/security/**/*.test.{ts,tsx}`（Vitest `security` project） | `pnpm check`、`.github/workflows/ci.yml` | **已落地（M0/M1）** | 任一预期安全套件未收集/未执行；执行用例数 `<= 0`；存在空套件；存在任意 `skipped` 或 `todo` 用例；存在失败用例或 JSON 报告缺失。 |
| `pnpm test:zero-egress` | 构建产物静态外链扫描（`scripts/check-zero-egress.mjs` + 8 项负向自检）与三层零外连运行时套件（`tests/security/zero-egress.test.ts`：Layer 1 Node preload、Layer 2 浏览器 DOM/Fetch/Image/WS/ServiceWorker + CSP 矩阵、Layer 3 Python PTY 子进程 `sitecustomize.py` 及四种入口连通性回归） | `package.json`、`pnpm check`、`.github/workflows/ci.yml` | **M1 已落地** | 静态扫描检出第三方脚本/字体/样式/内联脚本或负向自检失败；冷启动/重启出现任意非回环出站；负向出站探针未被拦截记录；四种入口任一回归失败；或 SEC-12 零测试/跳过门禁不通过。 |
| `pnpm check:tests` | `tests/tsconfig.json`（含 `tests/security/**/*.ts{,x}`）与 `tests/tsconfig.frontend.json` | `pnpm check`、`.github/workflows/ci.yml` | **已落地** | 安全测试目录存在任意 TypeScript 严格模式类型错误。 |
| `pnpm check:arch` | `.dependency-cruiser.cjs` 8 层单向 DAG | `pnpm check`、`.github/workflows/ci.yml` | **已落地** | 存在跨层越权导入、穿透 `internal/` 或循环依赖。 |

---

## 2. 安全承诺 → 测试文件 → CI 门禁追踪表（SEC-01 ~ SEC-12）

| 编号 | 安全承诺 / 控制项 | 所属里程碑 | 对应测试文件 | 对应 CI 门禁 | 当前状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **SEC-01** | 默认零外连基线（构建产物零第三方外链与内联脚本；Daemon + Process Host + Workbench + Python PTY 冷启动与重启零非回环出站；Markdown 外链图片阻断；全端精确同源 CSP；四种入口连通性回归） | **M1** | [`tests/security/zero-egress.test.ts`](../../tests/security/zero-egress.test.ts) + [`scripts/check-zero-egress.mjs`](../../scripts/check-zero-egress.mjs) + [`tests/unit/frontend/markdown-renderer/markdown-external-image.test.tsx`](../../tests/unit/frontend/markdown-renderer/markdown-external-image.test.tsx) | `pnpm test:zero-egress`、`pnpm test:security`、`pnpm check`、CI | **M1 已落地并通过** |
| **SEC-02** | RPC 策略表完备性与关闭码契约冻结（`RPC_METHOD` 100% 在 `RPC_POLICIES` 显式声明含 `authzRule`、6 个复合 RPC 子动作与 10 项 `NON_RPC_AUTHZ_ACTIONS` 全量完备、未声明模拟项必失败；`WS_CLOSE_CODES` 4000-4006 唯一无冲突） | **M0 / M2.1** | [`tests/security/policy-completeness.test.ts`](../../tests/security/policy-completeness.test.ts) | `pnpm test:security`、`pnpm check`、CI | **M2.1 已扩展并通过** |
| **SEC-03** | 11 项设备原子能力、默认拒绝裁决与 `TaskExecutionGrant` 内容哈希变更即失效阻断派发 | **M2.1 / M2.4** | [`tests/security/authz-engine.test.ts`](../../tests/security/authz-engine.test.ts) + [`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) | `pnpm test:security`、`pnpm check`、CI | **M2.4 已落地并通过** |
| **SEC-04** | 跨机来源主机代理四层交集裁决与远程设备撤销/降权后 `single_run` 失效、`persistent_automation` 自动暂停标 `authorization_revoked`（绝不继承 `local_admin`） | **M2.1 / M2.4** | [`tests/security/authz-engine.test.ts`](../../tests/security/authz-engine.test.ts) + [`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) | `pnpm test:security`、`pnpm check`、CI | **M2.4 已落地并通过** |
| **SEC-05** | `TaskExecutionGrant` 异步执行授权与安全档位裁决（禁止静默提权、过期/撤销即中止、全入口派发前再校验）；Peer v2 ↔ v3 双向兼容与零版本差异扩权（缺失 `delegatedCapabilities` 或新字段保守钳制，彻底移除 `legacyCompatibilityBridge`） | **M2.4 / M2.5** | [`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) + [`tests/security/peer-authz-and-compat.test.ts`](../../tests/security/peer-authz-and-compat.test.ts) | `pnpm test:security`、`pnpm check`、CI | **M2.5 已落地并通过** |
| **SEC-06** | 存量设备 90 天绝对上限 + 仅限存量有效设备的一次性 7 天宽限期（宽限期收紧扩展权限、不可重置、过期断连、0o600 权限、`approval.requested` 风险分级、`bypass` 双确认、终端 cwd 限制与 Agent 覆写封堵）；Peer 活跃连接实时降权（`write -> read -> none/paused` 同连接立即失写、终端控制权锁回收、订阅/上传清理、重连保持只读、`state.json` `restore()` 保留 `read`） | **M2.3 / M2.5** | [`tests/security/device-lifecycle.test.ts`](../../tests/security/device-lifecycle.test.ts) + [`tests/security/peer-authz-and-compat.test.ts`](../../tests/security/peer-authz-and-compat.test.ts) | `pnpm test:security`、`pnpm check`、CI | **M2.5 已落地并通过** |
| **SEC-07** | 4 维任务权限严格隔离（`taskRead=false` 保留工作区/Bot/会话但过滤任务正文、数量、摘要、同步日志与任务事件；`syncTasks=false` 独立阻断账本同步）及跨机 Prompt 脱敏边界与 Peer 保守兼容 | **M2.1 / M2.4** | [`tests/security/authz-engine.test.ts`](../../tests/security/authz-engine.test.ts) + [`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) | `pnpm test:security`、`pnpm check`、CI | **M2.4 已落地并通过** |
| **SEC-08** | `canonicalHubKey` 归一化一致性与 `secrets.json` 原子拆分/崩溃恢复（禁止损坏降级为公开模式） | M2 / 后续 | `tests/security/secrets-and-hub-key.test.ts`（计划） | `pnpm test:security` | M0 已冻结规范；待后续里程碑落地 |
| **SEC-09** | 受管 Agent 会话级令牌 `HARBOR_MANAGED_TOKEN` 全 4 条创建/恢复路径协议层身份绑定（重启失效、CLI 禁回退 `daemon.token`、忽略伪造 HELLO）、dispatcher 漏项封堵、`process-host.sock` 信任校验与 `indeterminate` fail-closed、PTY `pipe-fallback` `degraded: true` 与 `fencedWrite` fail-closed；浏览器同源 WebCrypto 不可导出密钥迁移边界（M3） | **M2.6 / M3** | [`tests/security/managed-tokens-and-failclosed.test.ts`](../../tests/security/managed-tokens-and-failclosed.test.ts)（M2.6 已落地） + `tests/security/browser-webcrypto-origin.test.ts`（M3 计划） | `pnpm test:security`、`pnpm check`、CI | **M2.6 已落地并通过**（M3 浏览器 WebCrypto 迁移待后续里程碑） |
| **SEC-10** | 审计日志防篡改、统一脱敏与写入失败分流；适配器 `AdapterSafetyCapabilities` 不支持/切换失败严格 fail-closed（不发首条 Prompt、不静默放宽回 `default`）与未配置 Antigravity Bot 收敛 `default` | **M2.2 / M2.4** | [`tests/security/audit-logging.test.ts`](../../tests/security/audit-logging.test.ts) + [`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) | `pnpm test:security`、`pnpm check`、CI | **M2.4 已落地并通过** |
| **SEC-11** | 本机运行面隔离与基础 HTTP/路径/Origin/SSRF 防护（`/api/local-image` `realpath` 根目录限制、Bearer 独占鉴权与 SVG `sandbox`；`previewPage` 动态监听端口屏蔽与 `redirect: manual`；`web-host` 畸形百分号 400 DoS 防护与精确 Host CSP/HSTS；禁止非同源/非回环 `?ws=`） | **M1** | [`tests/security/local-surface-hardening.test.ts`](../../tests/security/local-surface-hardening.test.ts) + `tests/unit/server/transport-ws/*` + `tests/unit/server/bootstrap/resources.test.ts` + `tests/unit/frontend/protocol-client/endpoint-and-host.test.ts` | `pnpm test:security`、`pnpm check`、CI | **M1 已落地并通过** |
| **SEC-12** | 安全测试收集无盲区与防漏跑门禁（`vitest.config.ts` & `tests/tsconfig.json` 纳入 `tests/security/`；校验器强制断言必跑文件全执行、用例数 `> 0`、`skipped/todo === 0`） | **M0** | [`tests/security/security-gate.test.ts`](../../tests/security/security-gate.test.ts) + [`scripts/run-security-tests.mjs`](../../scripts/run-security-tests.mjs) | `pnpm test:security`、`pnpm test:zero-egress`、`pnpm check`、CI | **M0/M1 已落地并通过** |

---

## 3. 新增安全测试的强制登记规则

1. 任何新增在 `tests/security/**/*.test.{ts,tsx}` 下的测试文件都会被 `scripts/run-security-tests.mjs` 自动发现并纳入当次执行的必跑清单，且受 `skipped === 0` / `todo === 0` / 用例数 `> 0` 门禁保护。
2. 里程碑验收通过的核心安全套件还必须同步追加到 `scripts/run-security-tests.mjs` 的 `REQUIRED_SECURITY_TEST_FILES` 冻结数组中，防止文件被意外重命名、移动或删除后逃过自动发现。
3. 同步更新本表对应 `SEC-*` 行状态，确保「文档承诺 — 代码实现 — 自动化用例 — CI 门禁」四者持续一致。
