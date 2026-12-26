# UI 本地验证快照

来自 itharbors/ui 的 fix/input-commit-6，提交 7c069b34267b389ed41e6b3692832b175be6caf4，基于 df892b374af7644d01ef5409aec2dd47992f63b7。两个原始 npm tarball 未修改，均未正式发布。仅限本分支本地验证。本次配套更新表单标签激活逻辑与复选框、开关的运行时，业务侧继续使用显式标签关联和单次事件绑定。

| 包 | 版本 | 作者 | 包声明的许可证 | 运行时依赖 |
|---|---|---|---|---|
| @itharbors/ui-core | 1.2.2 | VisualSJ | MIT | 无 |
| @itharbors/ui-primitives | 0.3.1 | VisualSJ | MIT | ui-core ^1.2.2 |

在本目录执行 `shasum -a 256 -c SHA256SUMS`，在仓库根执行 `pnpm install --frozen-lockfile`。工作区锁记录两个文件的 SHA-512 及唯一的 core 解析。两包内的 MIT 原文与 [LICENSE](LICENSE) 逐字节相同，来自 itharbors/ui 的 64d6ae16baf32a526b53badaed4cd4c2b51a5cbf，Git blob 为 400a6ed1beb6e502cf24f5e0f3dab353cb48d1f4。发布前另行确认正式分发来源。核验新包内容及事件契约后切换 frontend 直接依赖，重新生成锁并移除快照，重新完成离线构建与浏览器回归。不能按同版本号直接认定内容一致。

## 冻结锁与切源

前端两个直接依赖均使用相对文件路径，primitives 的传递依赖由仓库锁的 snapshots 解析到同一个 core 文件。没有跨仓引用或版本覆盖。修改第三方依赖后若需要完全重算锁，pnpm 会尝试为上游声明的 semver 范围查询注册表，未发布阶段不能用其结果替换本地构建。可在独立副本中仅解析其他依赖，保留此快照的两个 importer、packages 和 snapshots 条目，检查摘要并在全新目录执行冻结安装。普通构建无需重新解析。
