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

> 官方 5 个 Agent 适配器（`antigravity`、`codex`、`claude`、`acp`、`generic`）的独立免重启热更新包（`<id>-<version>.harbor-agent` + SHA-256 索引 `agents-index.json`）与宿主双包发版解耦，按需通过 `.github/workflows/plugin-release.yml` 与 `pnpm pack:agents`（`scripts/pack-online-agents.mjs`）单独发布，详见第 6 节与 [ADR-0023](./docs/adr/ADR-0023-agent-plugin-packaging-and-hot-update.md)。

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
   对照[功能地图](./docs/design/information-architecture.md)与[产品验收清单](./docs/design/checklist.md)核对本版受影响的入口、跨模块路径和未覆盖项。双包冒烟检查验证安装包，浏览器旅程另按[测试策略](./docs/guides/contributing/testing-strategy.md#三层自动化测试)验证。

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
   - [发布工作流](./.github/workflows/release.yml)的 `verify` 作业先运行 `pnpm check`（已含 `pnpm test:main`），再用 Chrome 单独运行 `pnpm test:product`。
   - 通过后在受保护 `release` Environment 中构建、签名、冒烟验证 A 和 B；
   - 自动创建 **GitHub Draft Release** 并挂齐压缩包、`*.manifest.json`、`.sig` 与 `SHA256SUMS`；
   - Maintainer 核对资产列表、版本号和 Release Notes 无误后点击 **Publish release**。

> 如需单独验证打包（不出 Release），可在 `upstream` Actions 手动触发 `Release` workflow 并选择 `target = hub | full | all`。

---

## 4. 版本与兼容规则速查

- **产品版本（`version`）**：根包、8 个子包、`HARBOR_VERSION`、`CLI_VERSION` 必须通过 `pnpm bump <X.Y.Z>` 同步一致（`pnpm check:compat` 自动校验防漂移）。5 个官方 Agent 插件（`agent-adapters/*/adapter.json`）各自维护独立的 SemVer 版本号，不随宿主 `pnpm bump` 强绑锁定，支持单插件按需独立发版热更。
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

## 6. 官方 Agent 插件独立热更发布（`plugin-*` / `Agent Plugin Release`）

当上游 CLI（如 Codex、Claude Code、Antigravity）协议变更需要紧急热修适配器，而无需发布完整宿主双包时：

1. **本地打包**。运行 `pnpm pack:agents --plugin all --out-dir dist-plugins` 生成各插件的压缩包和 `agents-index.json`。索引按版本记录下载地址、文件大小和 SHA-256。可通过 `--plugin codex --existing-index <path>` 单独更新一个条目，合并前检查索引格式。只从可信来源获取旧索引。
2. **初始化索引**。首次合入 `scripts/plugin-registry-seed.json` 时，Agent Plugin Release 在 `main` 上通过全量检查和 release 环境审批后，核对 0.1.1 快照摘要及五个已发布安装包，创建只含 `agents-index.json` 的独立 `plugin-registry` 分支。分支存在时跳过。首次初始化失败可在 main 手动指定 `sync_tag=bootstrap`。后续若分支被删除，先从最后一次可信提交恢复，避免回退至初始化版本。
3. **发布与演练**。单插件标签 `plugin-<id>-vX.Y.Z` 必须匹配清单。全量标签 `plugin-vX.Y.Z` 只标识批次，各包沿用独立版本。稳定版发布前从 Git 读取当前索引，拒绝降级及同版本不同内容。预发布不写稳定索引。手动运行留空 `sync_tag` 仅生成演练产物。
4. **同步与恢复**。发布后从版本化 Release 重新下载本次插件包，验证 URL、大小及 SHA-256。只合并本次条目，用普通快进推送写入索引，冲突时重新读取并合并，最多尝试四次。若 Release 已成功而同步失败，在 main 手动填写 `sync_tag=plugin-codex-v0.1.1`（替换为实际稳定标签），无需重发包。相同版本和摘要重复同步不会产生提交。不要覆写旧 Release 附件。
5. **兼容性**。旧 `agent-plugins` Release 保持不变。支持 SHA-256 的旧宿主可在分支就绪后指定 `harbor agent update --check --registry https://raw.githubusercontent.com/itharbors/harbors/plugin-registry/agents-index.json`。要求 Ed25519 签名的宿主需要升级。宿主发布清单的签名流程保持不变。
6. **验证**。等待缓存刷新后，在 Agents 的「安装 Agent」中在线查找，或执行 `harbor agent update --check`。确认版本和下载地址符合预期，再安装并验证热加载。

## 官方网关、引导与主机工作台

保留 ADR-0020 的 hub 和 full 发布目标。网关是 hub 的无网页构建配置，引导作为独立静态站点交付，不增加业务 RPC 发布目标。

1. `pnpm release:gateway` 仅构建 contracts 和 Hub，通过干净解包启动验证，输出 `dist-release/harbor-gateway-v<version>.tar.gz`。使用原网关 CLI 的 `--public --host-domain relay.itharbors.com --no-web`。保留公共 /healthz、守护端 /ws 和各专属来源 /ws。不要把整个前端目录放到网关。
2. `pnpm release:bootstrap` 生成 `dist-release/harbor-bootstrap.tar.gz`。只将 index.html 和 boot.js 作为原子版本提供给主机专属 HTTPS 来源，设置正确 MIME、禁止缓存过期入口、禁止被其他站点嵌入。保留 HTML 中的 SRI、CSP 和 no-referrer。公共介绍页不承载配对片段或密钥。独立静态归档需要通过可信渠道核验来源，SRI 无法保护已被篡改的 HTML。
3. `pnpm build:full && pnpm pack:full` 生成完整主机归档。按原有签名流程发布。工作台内联业务模块及样式，随主机更新。自建使用原 `pnpm release:hub`。切换前先部署支持分发的主机，在隔离环境验收网关和引导，再切换专属静态入口。旧版用户需保留可用的原部署或 LAN 入口。
4. 设置 PLAYWRIGHT_CORE 指向本机 playwright-core，运行 `node scripts/check-workbench.mjs`、`node scripts/check-workbench.mjs --peers` 和 `node scripts/check-workbench.mjs --direct`。第二项验证已配对双机经可信页的窄屏操作，第三项要求可用的本机 ICE 路径。测试仅在临时解包副本替换 WebSocket 拨号地址，使用本机 Chrome、测试身份与离线 Agent。禁止指向生产。
5. 回滚主机时重新认证并校验旧清单。网关和引导分别回滚到已验证归档，必要时由发布人员显式恢复原 Hub 静态入口。不得在浏览器校验失败后自动加载旧代码。

混版回归可在独立临时目录解出 `git archive e5630e0f`，在该目录执行 `pnpm install --frozen-lockfile --offline && pnpm build:full && pnpm pack:full`，将生成的完整归档绝对路径作为 `LEGACY_FULL` 传给当前仓库的 `node scripts/check-workbench.mjs`。只使用可信本地构建。新引导应提示升级旧主机。测试随后显式加载旧入口，检查旧前端连接旧主机和新主机。脚本使用临时 Chrome 用户目录及本机 CDP，须使用支持 noDefaults 的 playwright-core，非默认安装路径可设置 CHROME_PATH。不要指定个人配置目录。独立网关可在另一份干净源码解包目录安装依赖后直接执行 `pnpm release:gateway`，核对没有生成 frontend/dist。

### 独立引导归档验收

在干净输出目录运行 `pnpm release:bootstrap` 后运行 `pnpm verify:bootstrap`。与网关顺序发布时，每次构建后再次验证。检查器要求引导包及目录内每份 tar.gz 都有唯一匹配的 SHA256SUMS 记录。主机或网关重新打包时发现引导归档和原记录不一致将失败。

发布前从独立可信的签发记录取得本次引导归档的 SHA-256，设置环境变量 `HARBOR_BOOTSTRAP_SHA256` 后运行同一验证命令。未提供该变量时只能检查文件一致性。没有可信摘要或正式发布授权应停止切换。不要从同一下载目录提取信任依据，也不要用重新生成摘要的方式修复来源不明的归档。
