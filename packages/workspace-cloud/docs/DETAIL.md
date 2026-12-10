# 工作区：云端承载 + 多设备目录

一个工作区不再是「一个目录」，而是**一个身份 + 若干根**。云端给它自动创建一个目录作为落脚点，
你自己再把别的设备上的目录挂进来。

设计依据：[docs/25-工作区落地.md](../../../../docs/25-工作区落地.md)、[ADR 0008](../../../../docs/adr/0008-workspace-root-preset.md)。

## 创建

```
workspace_provision { "name": "acme" }
```

做三件事：在承载根下建 `acme/`、在 DSH 里登记这个工作区、把它记成云端根（默认 `scratch/rw`）。

云端根的默认角色是 **`scratch` 而不是 `primary`**：它可以写，但**不是代码真相**。
`primary` 留给真正的仓库所在设备。

## 挂设备目录

```
workspace_root_add { "workspace": "acme", "device": "lenovo", "path": "/srv/acme", "role": "primary" }
```

`path` 必须是绝对路径。POSIX 与 Windows 盘符两种写法都接受——不过在这里判断绝对性的是**插件所在的主机**，
它可能和目录真正所在的设备不同，所以插件只做形式校验，不探测存在性。

## 看根与选根

```
workspace_roots { "workspace": "acme" }
```

返回全部根，以及读/写各自会选中哪一个。

规则是**确定性**的，不随机：先按 `mode` 过滤（写只留 `rw`），再按角色
`primary > scratch > mirror > archive`，同角色内按挂载顺序。

## 不变量

| 规则 | 违反时 |
|---|---|
| 最多一个 `primary` | 拒绝：工作区已有一个 primary |
| `(device, path)` 不重复 | 幂等：返回「已挂载」 |
| `path` 必须绝对 | 拒绝 |
| 不允许空 roots | 删除接口尚未提供 |

## 命令

```
/ws-root acme                                # 列出
/ws-root acme lenovo:/srv/acme rw primary    # 挂载
```

## 边界

- **不做同步。** 工作区不等于同步盘；同一个仓库挂两处，两处各改各的。
- **不真的在那台设备上执行。** 这里只回答「该去哪」，真正派发属于执行器（ADR 0007）。
- **不探测远程路径是否存在。** 只有那台设备上的执行器能回答。
