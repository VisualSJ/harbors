# 业务插件独立发布与回滚

## 适用范围

首次启用需要构建并更新宿主，在可中断时重启旧 daemon 和本地工作台，重新打开页面。后续兼容更新可只发一个签名包。没有信任公钥或未安装包时使用内置实现。工作台指通过 `harbor start` 打开的本地页面。独立开发服务器、预览和 LAN 页面继续使用自身的前端构建。

| 插件 ID | 可发布前端 | 可发布后端 | 在线切换边界 |
| --- | --- | --- | --- |
| task | 任务看板、侧栏入口 | 任务仓库工厂 | 与会话和 Bot 解耦；目标主机的启停选择控制定时与外部对话启动 `scheduler` 作业 |
| bot | 资料、侧栏、弹窗和操作 | Bot 服务 | 沿用存储、会话和每个 Bot 的串行操作队列 |
| chat | 会话面板 | 无 | 消息流和连接留在宿主 |
| codex、claude、acp、antigravity | 无 | 对应适配器 | 新创建的适配器会话使用新版，已运行实例保留原对象 |

宿主负责 PTY、连接、数据库、RPC、共享状态、设计系统和插件槽位。新增槽位、变更宿主能力或不兼容协议需先更新宿主。禁止通过热更新修改表结构或执行数据迁移。需要迁移时先说明影响、备份与回退方案。

## 个人任务看板协议兼容边界

Task 前后端签名清单使用 `protocol: 3`，其他插件保持 `protocol: 1`，SDK 仍为 `1`。首次升级同步更新 daemon 和工作台宿主，刷新旧页面。安装、恢复、重启和回滚均检查清单。Task 后端签名包只导出 `createTaskRepository` 仓库工厂，不接收会话执行器。启动恢复遇到不兼容的当前包时尝试上一组，仍不兼容则使用内置实现。在线切换失败保留当前版本。

升级写入新版四态任务文档后不要直接降级到旧 daemon。需要跨代回退时应在升级前备份数据，并评估恢复备份会丢失的后续写入。同协议插件回滚无需恢复数据库。

## 签名与发布

在仓库根目录执行。示例使用单独的试点实例。私钥仅保存在可信构建机，部署端只接收经独立核验的公钥和签名包。生产环境按实例设置目标目录。首次构建需安装锁定依赖。

```sh
pnpm install --frozen-lockfile
pnpm build
KEY="$HOME/harbors-release-key"
PILOT="$HOME/.harbors-pilot"
pnpm run plugin keygen "$KEY"
pnpm run plugin trust "$KEY.pub" --home "$PILOT"
pnpm run plugin build task 1.0.0 both --key "$KEY"
pnpm run plugin install dist/task-1.0.0-both.harbor --home "$PILOT"
pnpm run plugin status --home "$PILOT"
```

密钥只需生成一次，每个实例只需信任一次。命令拒绝覆盖现有密钥或信任配置。管理命令使用本机 CLI 连接，可能启动目标 daemon。不要在试点时漏掉 `--home`。先在试点验证任务草稿、运行任务、终端和会话，再把同一文件逐个安装到其他实例。当前按实例手动灰度，逐台选择目标主机，不自动向其他主机分发。

```sh
pnpm run plugin build task 1.0.1 frontend --key "$KEY"
pnpm run plugin install dist/task-1.0.1-frontend.harbor --home "$PILOT"
pnpm run plugin build task 1.0.2 backend --key "$KEY"
pnpm run plugin install dist/task-1.0.2-backend.harbor --home "$PILOT"
pnpm run plugin restart task backend --home "$PILOT"
pnpm run plugin restart task frontend --home "$PILOT"
pnpm run plugin rollback task --home "$PILOT"
pnpm run plugin uninstall task --home "$PILOT"
```

- 单端包只替换该端。增量粒度是一个插件的一端。安装成功即切换，重复安装相同包不会重启。省略重启端时重启该插件全部已安装部分。
- 上例回滚恢复到前端 1.0.1、后端 1.0.0。仅保留一组可直接回滚的前后端指针，再次回滚会交换两组。卸载恢复内置实现，历史包留在磁盘。回滚不撤销业务写入。
- 在任一可信工作台打开「设置 → 插件版本」，选择目标主机后可查看版本、重启或回滚插件，也可单独启停任务和 Bot。远端管理仅获取版本状态，目标主机的脚本不会加载到当前浏览器。本机浏览器约每 3 秒检查一次，在对话框关闭且任务提交完成后加载。两端切换有时间差，应测试新旧版本交叉组合。前端使用宿主内存保留显式声明的草稿，刷新或关闭页面会丢失未保存状态。
- 签名、SDK、协议、脚本语法或后端预检失败时原版本继续工作。前端导出缺失或渲染异常时客户端尝试按原 revision 回滚，若期间又有更新则拒绝旧请求。网络错误先检查连接和版本。启动时重验文件，损坏时尝试上组或内置版本。

## 开发与验收

遵守[插件边界](../../architecture/plugin-boundaries.md)和[本地管理协议](../../protocol/wire-protocol.md)。SDK 1 只接受固定入口。构建入口见 `scripts/plugins.mjs`。浏览器复用宿主 React、状态仓库和设计系统，视图用 `useReleaseState` 声明显式、稳定且按会话隔离的草稿键。插件不得自行启动全局轮询或第二个调度器。Task 后端包只提供 `createTaskRepository` 仓库工厂，不触碰会话、Bot 或 Worker。后端预检和构造阶段禁止业务写入，激活阶段只切换已检查的实例。

签名表示信任发布者。插件具备对应宿主权限。后端在 daemon 内运行，重启会重建服务或适配器，模块缓存可能留到进程退出。不得安装不受信任的代码。

每次修改运行 `pnpm check` 和 `pnpm build:frontend`。在隔离实例用真实包验证单端更新、双端更新、旧客户端、回滚、错误包、原有会话和任务不重复执行。适配器还需按发布环境验证真实模型和 CLI。

## 目标主机业务启停与降级

在任一可信工作台选择在线目标主机，或在该主机使用人工 CLI。普通 status 保留旧返回值。以下命令只用于指定的隔离实例。

```sh
pnpm run plugin status --business --home "$PILOT"
pnpm run plugin disable bot --home "$PILOT"
pnpm run plugin enable bot --home "$PILOT"
```

支持 task 和 bot。启停先读取有效状态，不自动拉起离线服务。遇到冲突、超时或持久化不确定时重新读取状态，核对所有者和磁盘后再决定下一步。若拒绝停用，保留原执行并等待安全交接。手机与电脑均可查看和切换目标主机的启停状态。仅在版本不支持或主机离线时禁用切换并说明原因。签名包回滚、卸载和启停互相独立。

宿主降级前，先停止变更并备份配置和数据库，在新版检出运行
`pnpm run plugin check-downgrade --home "$PILOT"`。失败时保留新版，不删除选择文件，不自动启用插件。
新版启动器在重启前和启动时检查目标入口的构建标记，任何停用选择都要求支持 v1 的完整匹配构建。标记只是版本识别，不代替可信构建与权限检查。
旧 CLI 配旧服务、绕过启动器直接运行旧二进制或混装构建无法由新版拦截。禁止用这些方式回退有停用选择的实例。
