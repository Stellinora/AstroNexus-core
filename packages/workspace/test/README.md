# 测试

```bash
node test/all.mjs
```

这个插件**不依赖任何 DSH 包**（只用 node 内置模块），所以测试不需要桩：
直接把假的 `ctx` 传进去即可。

23 项覆盖：建/重名复用、多仓库多 primary、Windows 路径、幂等挂载、cloud 被拒、
别名冲突、相对路径、按别名/设备选目录、列出、移除、删除需 confirm、
磁盘定义内容、无 .tmp 残留、`resolveRoot` 导出。
