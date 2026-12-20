# Harbors 安全验证与可追溯矩阵（Verification Matrix）

> 状态：M0 已建立防漏跑测试基础设施与基线门禁（SEC-12），并登记完整 `SEC-01` ~ `SEC-12` 追踪表。后续里程碑（M1+）每落地一项安全能力，必须同步补齐对应的 `tests/security/` 自动化验证与本表映射。

---

## 1. CI 安全门禁总览

| 门禁命令 | 覆盖范围 | 接入位置 | M0 状态 | 失败阻断条件 |
| :--- | :--- | :--- | :--- | :--- |
| `pnpm test:security` | `tests/security/**/*.test.{ts,tsx}`（Vitest `security` project） | `pnpm check`、`.github/workflows/ci.yml` | **已落地** | 任一预期安全套件未收集/未执行；执行用例数 `<= 0`；存在空套件；存在任意 `skipped` 或 `todo` 用例；存在失败用例或 JSON 报告缺失。 |
| `pnpm test:zero-egress` | 零外连专项验收入口 | `package.json`（M1 接入 CI 独立步骤） | **M0 预注册**（当前指向基础安全门禁并具备非零失败保护，M1 接入三层零外连套件） | 同上；M1 扩展为进程出站阻断、前端零第三方外链与默认配置零连接断言失败。 |
| `pnpm check:tests` | `tests/tsconfig.json`（含 `tests/security/**/*.ts{,x}`）与 `tests/tsconfig.frontend.json` | `pnpm check`、`.github/workflows/ci.yml` | **已落地** | 安全测试目录存在任意 TypeScript 严格模式类型错误。 |
| `pnpm check:arch` | `.dependency-cruiser.cjs` 8 层单向 DAG | `pnpm check`、`.github/workflows/ci.yml` | **已落地** | 存在跨层越权导入、穿透 `internal/` 或循环依赖。 |

---

## 2. 安全承诺 → 测试文件 → CI 门禁追踪表（SEC-01 ~ SEC-12）

| 编号 | 安全承诺 / 控制项 | 所属里程碑 | 对应测试文件 | 对应 CI 门禁 | 当前状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **SEC-01** | 默认零外连基线（Daemon 启动零外部出站、`allowOfficial=false`、`allowLan=false`、前端构建零第三方外链） | M1 | `tests/security/zero-egress.test.ts`（计划） | `pnpm test:zero-egress`、`pnpm test:security` | M0 已预注册 `test:zero-egress` 入口；M1 落地三层验证 |
| **SEC-02** | RPC 策略表完备性与关闭码契约冻结（`RPC_METHOD` 100% 在 `RPC_POLICIES` 显式声明、未声明模拟方法必失败；`WS_CLOSE_CODES` 4000-4006 唯一无冲突） | **M0**（M2 扩展细粒度能力字段） | [`tests/security/policy-completeness.test.ts`](../../tests/security/policy-completeness.test.ts) | `pnpm test:security`、`pnpm check`、CI | **M0 已落地并通过** |
| **SEC-03** | 11 项设备原子能力与默认拒绝裁决（含 `bypass` 显式隔离与非 RPC 入口校验：`browser-e2ee` 附件/PTY 帧、`dispatcher` 推送、HTTP） | M2 | `tests/security/device-capabilities.test.ts`（计划） | `pnpm test:security` | M0 已冻结矩阵规格；M2 实现与验证 |
| **SEC-04** | 跨机来源主机代理四层交集裁决与 `viaPhone` 强制标记（防二次代理越权） | M2 | `tests/security/cross-host-intersection.test.ts`（计划） | `pnpm test:security` | M0 已冻结四层交集公式；M2 实现与验证 |
| **SEC-05** | `TaskExecutionGrant` 异步执行授权与安全档位裁决（禁止静默提权、过期/撤销即中止） | M3 | `tests/security/task-execution-grant.test.ts`（计划） | `pnpm test:security` | M0 已冻结裁决规范；M3 实现与验证 |
| **SEC-06** | 存量设备 90 天绝对上限 + 仅限存量有效设备的一次性 7 天宽限期（不可重置、过期断连） | M2 | `tests/security/device-lifetime-migration.test.ts`（计划） | `pnpm test:security` | M0 已冻结迁移策略；M2 实现与验证 |
| **SEC-07** | Peer v2/v3 混合兼容且严禁版本差异扩权（$P_{\text{v2-compat}} \subseteq P_{\text{v3-explicit}}$） | M2 | `tests/security/peer-version-compat.test.ts`（计划） | `pnpm test:security` | M0 已冻结兼容约束；M2 实现与验证 |
| **SEC-08** | `canonicalHubKey` 归一化一致性与 `secrets.json` 原子拆分/崩溃恢复（禁止损坏降级为公开模式） | M1 | `tests/security/secrets-and-hub-key.test.ts`（计划） | `pnpm test:security` | M0 已冻结规范；M1 实现与验证 |
| **SEC-09** | 浏览器同源 WebCrypto 不可导出密钥无感迁移与跨域重授权隔离边界 | M3 | `tests/security/browser-webcrypto-origin.test.ts`（计划） | `pnpm test:security` | M0 已冻结迁移边界；M3 实现与验证 |
| **SEC-10** | 审计日志防篡改与写入失败分流（增权 Fail-Closed 拒绝；撤销/降权立即内存生效并断连 `4003`/`4004`） | M1 / M4 | `tests/security/audit-fail-mode.test.ts`（计划） | `pnpm test:security` | M0 已冻结分流规则；M1/M4 实现与验证 |
| **SEC-11** | 本机运行面隔离与路径/Origin 防护（`0o700`/`0o600` 属主校验、Host/Origin 严校验、敏感文件读取拦截） | M1（既有基础单测位于 `tests/unit/server/auth/`） | `tests/security/local-surface-hardening.test.ts`（计划）+ `tests/unit/server/auth/*` | `pnpm test:security`、`pnpm test:main` | 已有基础覆盖；M1 纳管至安全门禁 |
| **SEC-12** | 安全测试收集无盲区与防漏跑门禁（`vitest.config.ts` & `tests/tsconfig.json` 纳入 `tests/security/`；校验器强制断言必跑文件全执行、用例数 `> 0`、`skipped/todo === 0`） | **M0** | [`tests/security/security-gate.test.ts`](../../tests/security/security-gate.test.ts) + [`scripts/run-security-tests.mjs`](../../scripts/run-security-tests.mjs) | `pnpm test:security`、`pnpm check`、CI | **M0 已落地并通过** |

---

## 3. 新增安全测试的强制登记规则

1. 任何新增在 `tests/security/**/*.test.{ts,tsx}` 下的测试文件都会被 `scripts/run-security-tests.mjs` 自动发现并纳入当次执行的必跑清单，且受 `skipped === 0` / `todo === 0` / 用例数 `> 0` 门禁保护。
2. 里程碑验收通过的核心安全套件还必须同步追加到 `scripts/run-security-tests.mjs` 的 `REQUIRED_SECURITY_TEST_FILES` 冻结数组中，防止文件被意外重命名、移动或删除后逃过自动发现。
3. 同步更新本表对应 `SEC-*` 行状态，确保「文档承诺 — 代码实现 — 自动化用例 — CI 门禁」四者持续一致。
