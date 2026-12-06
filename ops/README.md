# ops/ · 运维资产

迁移脚本、种子数据、可观测性配置。

约定：

- 迁移文件按 `NNNN-name` 命名，只前进、不修改已发布项。
- 脚本不得引用 `@deepseek-ai/*`；运维对象是记忆核心与 Worker，不是 DSH 内部。
- 部署类脚本先做端口预检：旧实例没停就明确失败并指出是谁占着（`docker ps --filter publish=<port>`），不要等到 `docker run -p` 报错才发现端口冲突。
- 与 `docker/compose.yml` 的卷布局保持一致（`DSH_HOME`、workspace、记忆存储）。
