# 离线精简本机旧任务

本操作按主机执行。先构建对应版本，检查是否有尚未处理的工作、待决事项和验收。升级不会自动重发请求。历史问题、审批、交付、运行和 Worker 事件从任务里删除，旧的交付版本与附件只在备份中保留。任务的作者、编号、版本、定时设置、归档标记、父子关系、留言和关联保留。完成与取消状态保持，旧等待、执行和失败状态归入进行中。

用实际的 Harbor 根目录替换下列示例路径。无参数开关时只预览。应用前保存当前启动参数，停用可能写回旧格式的客户端与插件。先在隔离副本演练。

```sh
pnpm build
node scripts/compact-tasks.mjs "$HOME/.harbor"
harbor daemon stop --preserve
node scripts/compact-tasks.mjs "$HOME/.harbor" --apply
```

迁移脚本在写事务中核验源库、生成完整快照并核对任务，随后改写 tasks，删除 task_deliveries 表，回读校验。旧 task-artifacts 目录随快照转入本机 backups/tasks-时间戳 目录。会话、聊天附件、Worker 自身表不清理。核对后用新版 daemon 和原启动参数启动，刷新工作台。检查关注、全部、循环、历史会话跳转、留言和任务总数。

回退时停止写入，先另存当前库（含 WAL 和 SHM）及新附件。用快照中的 state.db 与 task-artifacts 成对恢复，避免留下新库的 WAL 或 SHM，再启动旧版本。若升级后已有新工作，先核对增量，直接回滚整库会丢失快照后的变更。备份包含完整会话和附件，只在本机限制访问。
