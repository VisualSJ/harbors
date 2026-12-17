# 项目记忆

在本机工作台设置的「项目记忆」或「Bot 主题记忆」中选择目标，直接查看、创建、修改和删除主题。保存冲突时先复制草稿，再重新加载。项目开关只控制自动学习，关闭后仍会读取已有 Markdown。

在注册项目目录中可运行以下命令。其他目录可传 `--project <workspaceId>`，Bot 笔记传 `--bot <botId>`。

```sh
harbor memory list
harbor memory show bits
harbor memory edit bits
harbor memory open
harbor memory disable
harbor memory enable
harbor memory forget bits --confirm
```

编辑器取 VISUAL、EDITOR 或 vi，使用单个可执行文件名。保存失败时保留临时草稿。查看索引可以省略主题名。工作台和 CLI 与直接编辑磁盘文件共享正文。

- Bot 的身份、习惯和偏好留在 `~/.harbor/bots/<botId>/`。移除 Bot 后默认保留在同级 archived-<botId>，请按需自行清理。
- 共享经验在 `~/.harbor/projects/<name>-<hash>/`。同仓库 worktree 和重新注册共享。独立克隆默认分开，新目录为空且远端相同，可用 `harbor memory associate <list 返回的候选目录名>` 关联。无 origin 时仅靠路径识别，原路径换仓库前请先移走旧记忆。
- 项目规则与授权优先。每轮按标题和关键词检索，索引上限 2000 字符，主题合计 4000 字符。手工笔记由用户维护，勿写入凭据。自动经验依赖相关配置指纹，过期只提示核查。
- 本地提取器只接受可辨认的成功业务状态。创建操作要求明确的非演练证据；unknown 不代表失败，重试前先核验是否已生效。不会保存完整命令、工具输出或聊天记录。用户可以在工作台项目对话中单独发送「项目纠正：具体经验」。没有可靠证据的自然语言推断请手动记录。不会向模型额外发送历史数据，也不回填旧会话。

## 会话主动维护

Worker 和项目会话使用所属项目。Bot 在 Bot Home 中不会因关联任务自动获得项目记忆，需要时由对应项目的 Worker 核对和维护。不同 Worktree 共用项目经验。Bot 自身偏好仍写在 Bot Home，不为 Worker 建立私有长期记忆。没有项目绑定时不会猜测目标。以下命令在 Harbors 会话内使用。

```sh
harbor memory search "构建" --json
harbor memory save build --text "构建前确认 Node 版本，使用 pnpm build"
harbor memory update build --revision <version> --text "本地构建使用 pnpm build:frontend"
harbor memory feedback build --revision <version> --text failure
harbor memory forget build --revision <version>
```

保存已验证且可复用的经验，不保存凭据、授权、完整命令输出或聊天记录。先复用已有上下文，必要时再检索。每次更新后使用最新 version。反馈失败后，自动注入只提示复核。重新验证成功可反馈 success，配置已变化时需更新正文以刷新指纹。自动提取器仍按原有证据规则学习。

用户在设置的项目记忆页可锁定、解锁和恢复主题。人工保存或恢复后默认锁定。旧版本放在项目记忆目录的 `.history/<主题文件名>/` 中，已移除的主题可从文件下拉框选取并恢复。关闭自动总结后仍可读取已有经验，暂停会话写入及自动提取。
