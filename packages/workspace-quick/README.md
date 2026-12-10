# @astronexus/dsh-plugin-workspace-quick

给名字就建工作区：不需要目录选择器，目录不存在会自动创建。

- 工具 `workspace_create { name | path }`
- 命令 `/ws-new <name>`
- 配置 `root`（默认 `<home>/workspaces`）、`titleFromName`

详见 [docs/DETAIL.md](docs/DETAIL.md)。

## 安装

DSH 里 **Plugins → Add plugin** 选择本目录即可；或用 `plugin_manager` 的 `install_bundle`
（target 是本目录的绝对路径）。
