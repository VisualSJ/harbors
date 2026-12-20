# Harbors 安全验证与可追溯矩阵（Verification Matrix）

> 状态：M0–M6 全阶段已闭环落地。本文建立「八大安全领域（D1–D8）— 安全承诺（SEC-01 ~ SEC-12）— 自动化测试文件 — CI 门禁」完整可追溯矩阵，零悬空承诺，并明确记录当前验证环境边界与未覆盖项。

---

## 1. CI 安全门禁总览

| 门禁命令 | 覆盖范围 | 接入位置 | 当前状态 | 失败阻断条件 |
| :--- | :--- | :--- | :--- | :--- |
| `pnpm test:security` | `tests/security/**/*.test.{ts,tsx}`（Vitest `security` project，自动发现 + `REQUIRED_SECURITY_TEST_FILES` 冻结清单） | `pnpm check`、`.github/workflows/ci.yml` | **已落地（M0–M6）** | 任一预期安全套件未收集/未执行；执行用例数 `<= 0`；存在空套件；存在任意 `skipped` 或 `todo` 用例；存在失败用例或 JSON 报告缺失。 |
| `pnpm test:zero-egress` | 构建产物静态外链扫描（`scripts/check-zero-egress.mjs` + 8 项负向自检）与三层零外连运行时套件（`tests/security/zero-egress.test.ts`：Layer 1 Node preload、Layer 2 本地 HTTP + `happy-dom` 浏览器 DOM/Fetch/Image/WS/ServiceWorker + CSP 矩阵、Layer 3 Python PTY 子进程 `sitecustomize.py` 及四种入口连通性回归） | `package.json`、`pnpm check`、`.github/workflows/ci.yml` | **已落地（M1）** | 静态扫描检出第三方脚本/字体/样式/内联脚本或负向自检失败；冷启动/重启出现任意非回环出站；负向出站探针未被拦截记录；四种入口任一回归失败；或 SEC-12 零测试/跳过门禁不通过。 |
| `pnpm audit --audit-level=high` | 依赖供应链高危及以上已知漏洞扫描（联网标准 CI 执行，不纳入离线本地 `pnpm check`） | `.github/workflows/ci.yml` | **已落地（M6）** | 检出 high/critical 级已知依赖漏洞。 |
| `generate-release-manifest` + `verify-release-integrity` 冒烟 | 构建期 SHA-384 SRI 校验、Ed25519 规范化发布清单生成与全文件 fail-closed 完整性验证（覆盖 `frontend/dist`、`cli/dist`、`server/dist`、`hub/dist`） | `.github/workflows/ci.yml`、`tests/security/release-and-plugins.test.ts` | **已落地（M6）** | SRI 缺失/失配、签名无效、公钥指纹未信任、版本降级、文件缺失/篡改或出现未登记多余文件。 |
| `pnpm check:tests` | `tests/tsconfig.json`（含 `tests/security/**/*.ts{,x}`）与 `tests/tsconfig.frontend.json` | `pnpm check`、`.github/workflows/ci.yml` | **已落地** | 安全测试目录存在任意 TypeScript 严格模式类型错误。 |
| `pnpm check:arch` | `.dependency-cruiser.cjs` 8 层单向 DAG | `pnpm check`、`.github/workflows/ci.yml` | **已落地** | 存在跨层越权导入、穿透 `internal/` 或循环依赖。 |

---

## 2. 安全承诺 → 测试文件 → CI 门禁追踪表（SEC-01 ~ SEC-12）

| 编号 | 对应领域 | 安全承诺 / 控制项 | 所属里程碑 | 对应测试文件 | 对应 CI 门禁 | 当前状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **SEC-01** | D1 | **默认零外连与最小暴露面**：构建产物零第三方外链与内联脚本；Daemon + Process Host + Workbench + Python PTY 冷启动与重启零非回环出站；Markdown 外链图片阻断；全端精确同源 CSP；四种入口连通性回归 | **M1** | [`tests/security/zero-egress.test.ts`](../../tests/security/zero-egress.test.ts) + [`scripts/check-zero-egress.mjs`](../../scripts/check-zero-egress.mjs) + [`tests/unit/frontend/markdown-renderer/markdown-external-image.test.tsx`](../../tests/unit/frontend/markdown-renderer/markdown-external-image.test.tsx) | `pnpm test:zero-egress`、`pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-02** | D3 | **显式声明式授权与关闭码契约冻结**：`RPC_METHOD` 100% 在 `RPC_POLICIES` 显式声明（含 `authzRule`、6 个复合 RPC 子动作与 10 项 `NON_RPC_AUTHZ_ACTIONS`）；`WS_CLOSE_CODES` 4000–4006 唯一无冲突；在途受限请求提交前二次复核实时权限；`syncNodePolicy` 移除白名单后 `4003` 主动踢除 | **M0 / M2.1 / M3** | [`tests/security/policy-completeness.test.ts`](../../tests/security/policy-completeness.test.ts) + [`tests/security/connection-state-and-revocation.test.ts`](../../tests/security/connection-state-and-revocation.test.ts) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-03** | D4 | **11 项设备原子能力与默认拒绝裁决**：未授权默认拒绝；`TaskExecutionGrant` 绑定 `taskContentHash`，任务内容变更即失效阻断派发 | **M2.1 / M2.4** | [`tests/security/authz-engine.test.ts`](../../tests/security/authz-engine.test.ts) + [`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-04** | D4 | **跨机四层交集授权与撤销止损**：来源主机代理请求受四层交集约束，绝不继承 `local_admin`；远程设备撤销/降权后 `single_run` 失效、`persistent_automation` 自动暂停并标记 `authorization_revoked` | **M2.1 / M2.4** | [`tests/security/authz-engine.test.ts`](../../tests/security/authz-engine.test.ts) + [`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-05** | D3 / D4 | **异步执行授权与 Peer 协议向后兼容**：`arbitrateTaskSafetyMode` 只紧不松与目标主机最终裁决；Peer `pairingVersion: 3` 只读权限协议与 v2 保守兼容（缺失字段保守钳制，彻底移除 `legacyCompatibilityBridge`） | **M2.4 / M2.5** | [`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) + [`tests/security/peer-authz-and-compat.test.ts`](../../tests/security/peer-authz-and-compat.test.ts) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-06** | D4 / D5 | **设备生命周期与实时降权回收**：90 天绝对上限 + 存量一次性 7 天宽限期、`devices.db` `0o600`、`approval.requested` 风险分级、`bypass` 双确认、终端 `cwd` 限制；Peer 活跃连接实时降权（`write -> read -> none/paused` 同连接失写、终端写控锁/订阅/上传即时回收、`restore()` 保留 `read`） | **M2.3 / M2.5** | [`tests/security/device-lifecycle.test.ts`](../../tests/security/device-lifecycle.test.ts) + [`tests/security/peer-authz-and-compat.test.ts`](../../tests/security/peer-authz-and-compat.test.ts) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-07** | D4 | **4 维任务权限隔离与跨机 Prompt 脱敏**：`taskRead=false` 保留工作区/Bot/会话但过滤任务正文、数量、摘要与任务事件；`syncTasks=false` 独立阻断账本同步；跨机 Prompt 脱敏边界 | **M2.1 / M2.4** | [`tests/security/authz-engine.test.ts`](../../tests/security/authz-engine.test.ts) + [`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-08** | D2 / D6 | **E2EE v2 配对、默认单服务托管 Hub / 可选 `--no-web` 纯转发与独立密钥存储**：`canonicalHubKey` 归一化、E2EE v2 transcript 防篡改、邀请类型隔离与原子消费、双向 SAS 无明文经 Hub 传输、Hub 防滥用、`secrets.json` 原子拆分（`0o600`/禁软链）与 `hub.status` 脱敏；独立 Hub 默认托管内置 `frontend/dist`（扫码零 404，浏览器信任该 Hub 首次静态分发、业务数据全程 E2EE），支持 `--no-web` / `HARBOR_HUB_NO_WEB=1` 切回纯转发拆分演进路径及内嵌 LAN Hub 可选 fail-closed 本地 TLS | **M4 / M5** | [`tests/security/pairing-secrets-and-identity.test.ts`](../../tests/security/pairing-secrets-and-identity.test.ts) + [`tests/security/hub-decouple-and-standalone.test.ts`](../../tests/security/hub-decouple-and-standalone.test.ts) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-09** | D5 / D6 | **受管令牌、浏览器密钥与独立前端白名单**：纯内存 `HARBOR_MANAGED_TOKEN` 全 4 条创建/恢复路径协议层身份绑定（禁回退 `daemon.token`、忽略伪造 HELLO）、dispatcher 漏项封堵、`process-host.sock` 信任校验与 `indeterminate` fail-closed、PTY `pipe-fallback` 显式降级与 `fencedWrite` fail-closed；WebCrypto 不可导出私钥与 PKCS#8 迁移；独立前端 Relay 白名单建连前拦截、动态精确 CSP 与跨域重配对 UI | **M2.6 / M4 / M5** | [`tests/security/managed-tokens-and-failclosed.test.ts`](../../tests/security/managed-tokens-and-failclosed.test.ts) + [`tests/security/pairing-secrets-and-identity.test.ts`](../../tests/security/pairing-secrets-and-identity.test.ts) + [`tests/security/hub-decouple-and-standalone.test.ts`](../../tests/security/hub-decouple-and-standalone.test.ts) + [`tests/security/standalone-ui-allowlist.test.tsx`](../../tests/security/standalone-ui-allowlist.test.tsx) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-10** | D7 | **安全审计、统一脱敏、失败分流与适配器能力 fail-closed**：`security-audit.jsonl`（`0o700`/`0o600`、拒软链、串行锁、10MB×5/90 天轮转）、共享脱敏与防日志注入、增权 fail-closed vs 撤销立即内存生效；`AdapterSafetyCapabilities` 不支持/切换失败不发首条 Prompt 且不静默放宽；业务插件验签/哈希/吊销失败写高优先级审计事件并显式告警 | **M2.2 / M2.4 / M6** | [`tests/security/audit-logging.test.ts`](../../tests/security/audit-logging.test.ts) + [`tests/security/task-grants-and-safety.test.ts`](../../tests/security/task-grants-and-safety.test.ts) + [`tests/security/release-and-plugins.test.ts`](../../tests/security/release-and-plugins.test.ts) | `pnpm test:security`、`pnpm check`、CI | **已落地并通过** |
| **SEC-11** | D1 / D2 / D5 | **本机运行面隔离、构建签名 SRI 与插件供应链安全**：`/api/local-image` `realpath` 与 Bearer 独占鉴权（SVG `sandbox`）、`previewPage` 动态监听屏蔽与 `redirect: manual`、`web-host` 畸形百分号 400 防护与禁非同源 `?ws=`；显式连接状态机与断连 fail-closed；构建期 `frontend/dist/index.html` SHA-384 SRI、Ed25519 `release-manifest.json` 验签/防降级/防未登记文件篡改；业务插件防降级/重放、签名吊销列表全路径阻断、保留合法回滚、插件 CSS SHA-256 校验、多公钥轮换与 `publisher.pem` 安全校验、`/api/plugins/<id>/<uuid>.js` 鉴权（未授权 `401`）；Agent 适配器 `trusted-plugins.json` 显式信任门禁（未授权 `custom`/单文件插件 0 代码执行）、篡改哈希拒载与 `harbor agent validate` 默认纯静态校验（`--exec-probe` 显式 opt-in） | **M1 / M3 / M6** | [`tests/security/local-surface-hardening.test.ts`](../../tests/security/local-surface-hardening.test.ts) + [`tests/security/connection-state-and-revocation.test.ts`](../../tests/security/connection-state-and-revocation.test.ts) + [`tests/security/release-and-plugins.test.ts`](../../tests/security/release-and-plugins.test.ts) | `pnpm test:security`、`pnpm check`、CI（含 manifest 冒烟与 `pnpm audit`） | **已落地并通过** |
| **SEC-12** | D8 | **防漏跑自动化验证门禁与矩阵一致性**：`vitest.config.ts` & `tests/tsconfig.json` 纳入 `tests/security/`；校验器强制断言 `REQUIRED_SECURITY_TEST_FILES` 全执行、用例数 `> 0`、`skipped/todo === 0`；矩阵引用的全部 `tests/security/*.test.{ts,tsx}` 均真实存在 | **M0 / M6** | [`tests/security/security-gate.test.ts`](../../tests/security/security-gate.test.ts) + [`tests/security/release-and-plugins.test.ts`](../../tests/security/release-and-plugins.test.ts) + [`scripts/run-security-tests.mjs`](../../scripts/run-security-tests.mjs) | `pnpm test:security`、`pnpm test:zero-egress`、`pnpm check`、CI | **已落地并通过** |

---

## 3. 验证环境边界与未覆盖项（如实声明）

1. **Layer 2 浏览器零外连环境**：在无 Playwright / 无真实浏览器的 CI 及本地终端环境下，`tests/security/zero-egress.test.ts` 的 Layer 2 通过**本地回环 HTTP 服务 + `happy-dom` DOM/Fetch/Image/WebSocket/ServiceWorker 运行时拦截与 CSP 矩阵校验**执行；真实 Chromium / Safari / 移动端 PWA 浏览器引擎的原生 CSP 行为与 Subresource Integrity（SRI）强制拦截仍需真机冒烟补充验证。
2. **物理真机与移动端 PWA**：iOS/Android Safari/Chrome 跨网段蜂窝/Wi-Fi 切换、IndexedDB 不可导出 WebCrypto `CryptoKey` 跨升级留存与 HTTPS 证书链提示属于自动化测试未覆盖的真机边界。
3. **同 OS UID 进程隔离（OS 沙箱边界）**：`HARBOR_MANAGED_TOKEN` 与 `trusted-plugins.json` 提供**协议层身份绑定与加载前显式信任校验**，不构成 Linux Namespace/cgroups 容器、macOS Sandbox 或虚拟机级操作系统权限隔离。运行不可信第三方仓库或未审阅插件时，仍需由用户配合容器、VM 或低权独立 OS 账号进行隔离。
4. **公网依赖漏洞扫描**：`pnpm audit --audit-level=high` 仅在联网 `.github/workflows/ci.yml` 中阻断执行；离线本地 `pnpm check` 不依赖公网 registry，避免离线环境误报。

---

## 4. 新增安全测试的强制登记规则

1. 任何新增在 `tests/security/**/*.test.{ts,tsx}` 下的测试文件都会被 `scripts/run-security-tests.mjs` 自动发现并纳入当次执行的必跑清单，且受 `skipped === 0` / `todo === 0` / 用例数 `> 0` 门禁保护。
2. 里程碑验收通过的核心安全套件必须同步追加到 `scripts/run-security-tests.mjs` 的 `REQUIRED_SECURITY_TEST_FILES` 冻结数组中，防止文件被意外重命名、移动或删除后逃过自动发现。
3. 同步更新本表对应 `SEC-*` 行状态，确保「八大安全领域 — 文档承诺 — 代码实现 — 自动化用例 — CI 门禁」持续一致。
