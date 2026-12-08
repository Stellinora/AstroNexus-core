# 模型路由覆盖（参考示例）

`services/dsh/*/cordis.patch.yml` 里已经**内置**了 `llm-pi-ai` 的 provider 注册与默认模型，
所以正常部署**不需要**这里的文件。它们留下是为了两件事：

1. 当你要换 provider 时，有个可复制的最小示例；
2. 排查「为什么模型路由没生效」时，可以拿它对照。

## 两个文件的区别

| 文件 | 适用 | 差别 |
|---|---|---|
| `opencode-go.yml` | `dsh`（每任务起一次）/ 纯 headless | 只改 `agent-default-model` |
| `opencode-go-acp.yml` | `acp`（常驻宿主） | 多一条 `acp` 行 |

**为什么要两份**：`acp` 插件自带 `provider`/`model` 默认值（`deepseek-official`），
只改 `agent-default-model` 不够，ACP 宿主仍会走默认路由，表现为
`no API key for provider route "deepseek-official"`。而 headless profile 里没有 `acp` 行，
合并成一个文件会报 `patch: entry "acp" not found`。

## 用法

```bash
# 执行器安装时可选地叠加（不传则用 profile 内置的）
ASTRO_MODEL_PATCH=core/ops/providers/opencode-go-acp.yml \
  bash core/ops/executor-install.sh
```

密钥始终只从环境变量读，不落盘：`export OPENCODE_API_KEY=...`
