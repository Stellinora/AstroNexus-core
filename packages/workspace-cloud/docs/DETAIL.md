# 工作区：云端信任根 + 多设备可访问目录

工作区不是仓库，也不是目录。它是**一个身份 + 一张「能访问哪些目录」的清单**。
清单存在云端；云端那个目录是**信任根**，本身不是可访问目录之一。

设计依据：[docs/25-工作区落地.md](../../../../docs/25-工作区落地.md)、[ADR 0008](../../../../docs/adr/0008-workspace-root-preset.md)。

## 建工作区

```
workspace_create { "name": "acme" }
```

在 `storeRoot`（默认 `/workspaces`）下建 `ws-xxxx/`，写入 `workspace.json`，`roots` 初始为空。

## 挂目录

一个工作区可以横跨多个仓库，所以**多个 `primary` 是合法的**：

```
workspace_root_add { "workspace": "acme", "device": "lenovo", "path": "/srv/acme-api", "name": "api" }
workspace_root_add { "workspace": "acme", "device": "lenovo", "path": "/srv/acme-web", "name": "web" }
workspace_root_add { "workspace": "acme", "device": "polaris-pc", "path": "D:\\code\\acme-web", "name": "web-pc", "role": "mirror", "mode": "ro" }
```

- `path` 必须是绝对路径，**POSIX 与 Windows 写法都接受**。
- `name` 是别名，工作区内唯一；同名不同路径会被拒绝。
- 同一个 `(device, path)` 重复挂是幂等的。
- `device` 不能是 `cloud` —— 信任根不承载业务文件。

## 列全部工作区

```
workspace_list {}
```

返回每个工作区的目录数与是否可写。**这是发现入口**——不知道有哪些工作区时先调它。

## 删除工作区

```
workspace_delete { "workspace": "blog", "confirm": true }
```

只删信任根（那份清单），**设备上的目录一个都不动**。必须显式 `confirm: true`。

## 看清单与选目录

```
workspace_roots { "workspace": "acme", "name": "api" }
```

返回清单，以及读/写各自会选中哪个。多个候选同时匹配时返回 `arbitrary: true`：
多仓库工作区里，「随便挑一个」和「挑中的就是你要的」必须能区分。

## 命令

```
/ws-root acme
/ws-root acme add lenovo:/srv/acme-api rw primary api
```

## 边界

- **不接 DSH 会话。** 不改变 DSH 工作区的 cwd，也不按工作区切 preset——那是之后做的适配层。
- **不派发任务。** 只回答「能去哪」，真正送到设备是执行器的事。
- **不探测远程目录是否存在。** 只有那台设备自己知道。
- **不同步。** 工作区不是同步盘。
