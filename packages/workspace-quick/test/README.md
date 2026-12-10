# 测试

`logic.test.mjs` 用桩替代 `@deepseek-ai/schemastery` 与 `@deepseek-ai/dsh-tools`，
只验证插件自己的逻辑：建目录、去重、拒绝路径穿越、命令解析。

直接 `node test/logic.test.mjs` 会因缺少这两个包而失败；先用桩跑：

```bash
mkdir -p /tmp/wqtest/node_modules/@deepseek-ai/{schemastery,dsh-tools}
# 见 index.js 顶部的两个 import，各写一个最小桩
```
