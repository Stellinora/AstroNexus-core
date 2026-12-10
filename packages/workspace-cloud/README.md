# @astronexus/dsh-plugin-workspace-cloud

工作区 = 身份 + 多个根。云端自动建目录承载，设备目录按需挂载，派发时确定性选根。

- 工具：`workspace_create` / `workspace_root_add` / `workspace_roots` / `workspace_root_remove` / `workspace_list` / `workspace_delete`
- 命令：`/ws-root`
- 配置：`cloudRoot`（默认 `/workspaces`）、`defaultRole`（`scratch`）、`defaultMode`（`rw`）

详见 [docs/DETAIL.md](docs/DETAIL.md) 与 [docs/25-工作区落地.md](../../../../docs/25-工作区落地.md)。

## 安装

DSH 里 **Plugins → Add plugin** 选择本目录；或 `plugin_manager` 的 `install_bundle`。
