# 工作区快捷创建

DSH 自带的「添加工作区」会打开目录选择器，它从 `$HOME` 起步，而且只能选**已存在**的目录
（`WorkspaceRegistry.create()` 要 realpath，目录不在就直接 `ENOENT`）。
容器里的 `$HOME` 是空的，所以那个弹窗是一片空白。

这个插件把同一件事换个入口：**给个名字就行**。

## 工具 `workspace_create`

```json
{ "name": "payments-api" }
```

目录不存在就 `mkdir -p` 建出来，然后登记成工作区。返回：

```json
{ "workspaceId": "...", "path": "/home/you/workspaces/payments-api", "title": "payments-api", "created": true }
```

同一个路径已经存在工作区时，直接返回它，`created` 为 `false`。

需要指定位置时传 `path`（绝对路径；相对路径按 `root` 解析）。

## 命令 `/ws-new`

```
/ws-new payments-api
```

行为相同，结果以一行文本回到会话里。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `root` | `<home>/workspaces` | 新目录建在哪里 |
| `titleFromName` | `true` | 用目录名当工作区标题 |

## 边界

- 名字只能是**单个路径段**：带 `/` 或 `\` 会被拒绝，避免意外创建到 root 之外；要指定路径请用 `path`。
- 不启动会话，也不切换当前工作区——只负责创建工作区。
- 不删除、不重命名工作区。
