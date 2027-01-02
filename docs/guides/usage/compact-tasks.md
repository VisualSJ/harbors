# 离线精简本机旧任务

本操作按主机离线执行，用于将历史版本的旧任务数据收敛为纯个人六态漫游任务账本记录，并可按需清理超期软删除墓碑与陈旧的本地合并回滚快照（默认清理超过 `90` 天且所有已配对账本节点同步水位均已越过的 `deleted_hlc` 删除墓碑及超过 `90` 天的历史 `task_merge_batches` 前像快照）。历史提问、审批、旧交付版本、运行记录和 Worker 事件会从旧版任务文档中剥离，旧交付表（`task_deliveries`、`session_deliveries`、`session_work`）与 `task-artifacts` 仅在自动生成的备份快照中保留。任务的唯一标识（存量整数编号平滑映射为 `<本机前缀>-<原编号>` 并保留 `legacy_local_id` 兼容索引）、标题、描述、完成要点、优先级、标签、计划与截止日期、定时/循环设置、归档标记、父子与前置依赖关系、单向会话活书签 `sessionIds[]` 及个人备注完整保留；完成与取消状态不变，旧等待、待验收（`review`）、执行和失败状态统一收敛为 `in_progress`，现行 `paused` 和 `pending_review` 原样保留。

用实际的 Harbor 根目录替换下列示例路径。不加 `--apply` 时仅只读预览精简报告，不会改动磁盘文件：

```sh
pnpm build
node scripts/compact-tasks.mjs "$HOME/.harbor"
harbor daemon stop --preserve
node scripts/compact-tasks.mjs "$HOME/.harbor" --apply
```

迁移脚本在写事务中核验源库、生成完整快照并核对任务数量，随后改写 `tasks` 表并清理已废弃的旧交付表，再回读校验。旧 `task-artifacts` 目录随快照转入本机 `backups/tasks-<时间戳>` 目录。会话、聊天附件、Bot 记忆与 Worker 自身表不受影响。完成后使用新版 daemon 启动并刷新工作台，核对任务总数、循环规则与个人备注。

如需跨代回退，先停止写入并另存当前数据库（含 WAL 和 SHM），再用备份快照中的 `state.db` 与 `task-artifacts` 成对恢复（切勿遗留新库的 WAL 或 SHM 文件）。备份包含本机会话与附件数据，请仅在本机受限权限下保管。
