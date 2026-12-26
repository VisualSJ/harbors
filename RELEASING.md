# Harbors 版本发布规范（Releasing）

本文定义 Harbors 的统一版本发布产物、构建打包命令、Ed25519 签名机制及正式发版步骤（协议兼容原则见 [ADR-0020](./docs/adr/ADR-0020-two-package-protocol-compatibility.md)）。

---

## 1. 对外发布产物（统一 tag：`v<X.Y.Z>`）

每次正式发版从同一提交构建两个**跨平台纯 JS 归档包**（零原生 C++ addon，要求运行环境 `Node.js >= 22.5.0`）：

| 产物 | 内含组件 | 适用场景 |
| :--- | :--- | :--- |
| **`harbor-hub-vX.Y.Z.tar.gz`**（A · Hub 包） | `frontend/dist` + `hub/dist` + `contracts/dist` + 精简生产 `node_modules` + `bin/harbor-hub` | 官方/自建公网或内网中继；默认自带网页（`--no-web` 可切换纯 WS 盲中继） |
| **`harbors-vX.Y.Z.tar.gz`**（B · 完整包） | 全部 8 个包 `dist/`（含 A 全部内容、`server/dist/process-host.js`、`cli/dist`）+ 精简生产 `node_modules` + `bin/harbor` / `bin/harbor-hub` | 个人开发机 / 本机工作台 / 离线运行 / 内嵌 LAN Hub（也是未来桌面端 App 的直接载荷） |

每次发布同时产出：
- `harbor-hub-vX.Y.Z.manifest.json` + `.sig`（Ed25519 签名清单，含 SHA-256 文件哈希与 `frontend/dist` SHA-384 SRI）
- `harbors-vX.Y.Z.manifest.json` + `.sig`
- `SHA256SUMS`

> 内置 5 大 Agent 适配器（`antigravity`、`codex`、`claude`、`acp`、`generic`）的独立免重启热更新包（`<id>-<version>.harbor-agent` + 签名索引 `agents-index.json`）与宿主双包发版解耦，按需通过 `.github/workflows/plugin-release.yml` 与 `pnpm pack:agents`（`scripts/pack-online-agents.mjs`）单独发布，详见第 6 节与 [ADR-0023](./docs/adr/ADR-0023-agent-plugin-packaging-and-hot-update.md)。

---

## 2. 一次性仓库配置（仅首次）

在组织仓库 `itharbors/harbors` 的 **Settings → Environments** 中创建受保护环境 **`release`**：
1. 建议配置 Required reviewers（仅 maintainer 可放行私钥读取）并限制 Deployment branches/tags 为 `v*`（及手动演练时的 `main`）。
2. 添加 Environment Secret：
   - **`HARBOR_RELEASE_ED25519_KEY`**：Ed25519 发布签名私钥（支持 PKCS#8 PEM 原文或 base64 编码）。
   - **`HARBOR_RELEASE_KEY_ID`**（可选）：发布密钥标识（留空时自动取公钥 SHA-256 前 16 位）。

生成密钥对参考：
```bash
node -e "
  const { generateKeyPairSync } = require('node:crypto');
  const { writeFileSync } = require('node:fs');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync('harbor-release-pub.pem', publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync('harbor-release-priv.pem', privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
"
```
私钥严禁提交至仓库；务必离线备份私钥并公开对应的 `harbor-release-pub.pem` 供用户验签。

---

## 3. 正式发版 4 步流程

> 协作红线：**严禁直接 push `upstream`**；所有改动先推个人 fork `origin`，再提 PR 合入 `upstream/main`。

1. **准备版本分支**
   ```bash
   git fetch upstream
   git worktree add -b release/vX.Y.Z ../harbors-wt-release-vX.Y.Z upstream/main
   cd ../harbors-wt-release-vX.Y.Z
   pnpm install --frozen-lockfile
   pnpm bump X.Y.Z
   ```
   更新 [CHANGELOG.md](./CHANGELOG.md)，明确标注：
   - `protocolVersion` 是否变更（`1` 为当前基线 `harbor.compat.v1`）；
   - 是否存在安全例外拒绝旧协议或需要数据迁移。

2. **本地门禁与双包冒烟验证**
   ```bash
   pnpm check
   pnpm release:all
   ```
   `pnpm release:all` 会在干净临时目录解压 `dist-release/*.tar.gz`，验证 `harbor-hub` `/healthz`（含 `buildId` 与 `compatTag`）、首页 SRI、以及 `harbors` 完整包 `harbor --version` 与隔离 `daemon start/status/stop`。

3. **提交 PR 并合入 `upstream/main`**
   ```bash
   git add -A
   git commit -m "chore(release): prepare vX.Y.Z"
   git push -u origin release/vX.Y.Z
   ```
   向 `itharbors/harbors` 的 `main` 提交 Release PR，待 CI 全绿并审阅合入后，清理临时 worktree 与分支。

4. **在 `upstream` 打标并发布**
   在 `itharbors/harbors` 上对合入提交创建统一 tag `vX.Y.Z`（预发布用 `vX.Y.Z-rc.1`）：
   - `.github/workflows/release.yml` 自动跑 `pnpm check` 与 `pnpm test:main`；
   - 通过后在受保护 `release` Environment 中构建、签名、冒烟验证 A 和 B；
   - 自动创建 **GitHub Draft Release** 并挂齐压缩包、`*.manifest.json`、`.sig` 与 `SHA256SUMS`；
   - Maintainer 核对资产列表、版本号和 Release Notes 无误后点击 **Publish release**。

> 如需单独验证打包（不出 Release），可在 `upstream` Actions 手动触发 `Release` workflow 并选择 `target = hub | full | all`。

---

## 4. 版本与兼容规则速查

- **产品版本（`version`）**：根包、8 个子包、`HARBOR_VERSION`、`CLI_VERSION` 必须通过 `pnpm bump <X.Y.Z>` 同步一致（`pnpm check:compat` 自动校验防漂移）。5 个内置 Agent 插件（`agent-adapters/*/adapter.json`）各自维护独立的 SemVer 版本号，不随宿主 `pnpm bump` 强绑锁定，支持单插件按需独立发版热更。
- **构建标识（`buildId`）**：发版打包自动写入 `<version>@<shortSha>` 至 `release-meta.json`，仅用于同源部署检测页面刷新或 CLI/Daemon 偏差，跨部署 `A ↔ B` / `B ↔ B` 不比较 `buildId`。
- **协议代号（`protocolVersion`）**：普通功能发版无需升代；一旦升代，必须在 `contracts/compat/` 补充相邻 `CompatStep` 并在 `tests/fixtures/compat/` 归档新代样本，`pnpm check:compat` 会强制校验 `1..N` 连续性。

---

## 5. 产物校验与回滚

用户或运维下载后可通过以下命令校验完整性与防降级：
```bash
shasum -a 256 -c SHA256SUMS
tar -xzf harbors-vX.Y.Z.tar.gz
node scripts/verify-release-integrity.mjs \
  --public-key harbor-release-pub.pem \
  --root harbors-vX.Y.Z \
  --manifest harbors-vX.Y.Z.manifest.json \
  --sig harbors-vX.Y.Z.manifest.json.sig \
  --expected-version X.Y.Z
```
- **发布有问题时**：优先发布更高补丁版本（如 `vX.Y.(Z+1)`）修复，不要强删或覆盖已公开的 `vX.Y.Z` tag。
- **密钥轮换时**：在 keyring 中并存新旧公钥并逐步废弃旧钥，确保过渡期可正常验签。

---

## 6. 内置 Agent 插件独立热更发布（`plugin-*` / `Agent Plugin Release`）

当上游 CLI（如 Codex、Claude Code、Antigravity）协议变更需要紧急热修适配器，而无需发布完整宿主双包时：

1. **本地打包与签名验证**：
   ```bash
   pnpm --filter @harbor/agent-adapters... build
   node scripts/pack-online-agents.mjs \
     --plugin all \
     --version X.Y.Z \
     --base-url https://itharbors.github.io/plugins \
     --private-key harbor-release-priv.pem \
     --out-dir dist-plugins
   ```
   产出 `<id>-<version>.harbor-agent`（单文件 Gzip JSON，压缩上限 `2 MiB` + Ed25519 签名）与经 `HARBOR_RELEASE_ED25519_KEY` 签名的 `agents-index.json`（公钥指纹须匹配 `contracts/wire` 内置官方公钥环 `OFFICIAL_AGENT_PLUGIN_PUBLIC_KEY_PEM`）。单引擎增量打包传入 `--existing-index <prev-agents-index.json>` 时，脚本会强制先校验 `AgentsIndexV1Schema` 与旧索引的官方 Ed25519 数字签名，验签通过后才会合并其它引擎条目并重签新索引。
2. **CI 发布与滚动索引同步（`.github/workflows/plugin-release.yml`）**：
   - **Tag 触发**：在 `upstream` 推送 `plugin-vX.Y.Z`（全部 5 个内置引擎，首次初始化索引必用 `all`）或 `plugin-<id>-vX.Y.Z`（单个引擎热修，如 `plugin-codex-v0.1.2`）：
     - 自动跑通 `pnpm check` 门禁；
     - 当 `PLUGIN != 'all'` 时自动从固定滚动 Release tag `agent-plugins`（或现网静态站 `https://itharbors.github.io/plugins/agents-index.json`）拉取旧 `agents-index.json` 并经 `--existing-index` 验签合并，杜绝单引擎发布覆盖丢失其余引擎条目；
     - 发布不可变版本 Release `$TAG`，同时（非预发布版本）将合并后的 `agents-index.json` 与 `.harbor-agent` 自动同步至滚动 Release tag `agent-plugins`（若使用 `itharbors.github.io/plugins` 静态站托管默认源，将 `agent-plugins` 资产同步至静态站目录即可）。
   - **手动演练（`workflow_dispatch`）**：在 Actions 选择 `Agent Plugin Release`，指定 `plugin`（`all` 或单个引擎 ID）、可选 `version`（留空且指定单插件时自动读取该插件 `adapter.json` 的 `version`；`all` 留空时各自读取对应 `adapter.json` 版本）、`base_url` 及可选 `existing_index_url` 生成签名 Artifact。
3. **双源索引自动回退与客户端按需零重启升级**：客户端默认优先请求 `https://itharbors.github.io/plugins/agents-index.json`，不可用时自动回退至同仓滚动 Release 资产 `https://github.com/itharbors/harbors/releases/download/agent-plugins/agents-index.json`（无需跨仓 PAT 即可开箱上线，双源统一强制校验官方 Ed25519 公钥环签名）。用户在「设置 → Agent → Agent 适配器」点击 `[检查线上更新]` → `[热更至 vX.Y.Z]`，或执行 `harbor agent update [id]`，即可免重启平滑升级（空闲会话即刻休眠切新版，运行中会话答完当前轮次后自动排空切换；随时可一键恢复编译期内置基线）。
