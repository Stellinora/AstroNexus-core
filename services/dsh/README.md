# services/dsh · DSH 宿主与插件

云端唯一长期进程。三个插件与纯 TS 内核在同一个进程内运行。

```text
services/dsh/
├─ profile/                 # headless：$DSH_HOME/profiles/astronexus
│  ├─ package.json          # dsh.profile.bundles
│  └─ cordis.patch.yml      # 用户层覆盖（空层写 []）
├─ profile-web/             # Web：$DSH_HOME/profiles/astronexus-web
│  ├─ package.json          # base + web-app + bundle
│  └─ cordis.patch.yml      # 关闭 session-log-deepseek
├─ bundle/                  # 安装为 @astronexus/dsh-bundle
│  ├─ src/domain/           # 纯 TS 内核；禁止 @deepseek-ai
│  ├─ src/memory/           # 插件入口：ingest / 检索 / MCP / sync
│  ├─ src/reflect/          # 插件入口：反思流水线
│  ├─ src/orchestrate/      # 插件入口：任务与委派
│  └─ cordis.patch.yml      # 插入三个插件行
├─ docker-entrypoint.sh     # 按 DSH_PROFILE 选择 profile 与监听参数
└─ Dockerfile
```

## 插件

插件已经按功能独立成包（docs/24），bundle 只剩界面品牌与设备端脚本：

| 插件 | 入口 | ctx 注册 |
|---|---|---|
| theme | `@astronexus/dsh-bundle`（`.`） | 只有客户端 CSS，宿主入口是空函数 |
| memory | `@astronexus/dsh-plugin-memory` | `astronexusMemory` 服务 + 12 个工具 + 2 段提示词 |
| reflect | `@astronexus/dsh-plugin-reflect` | 定时/回合结束调 LLM，只有 `inject`，没有工具 |
| gateway | `@astronexus/dsh-plugin-gateway` | `astronexusGateway` 服务 + 入站路由 + 请求等待方；出站在 `./acp` |
| orchestrate | `@astronexus/dsh-plugin-orchestrate` | 4 个 `agent_*` 工具 + 花名册 + 审批门 |
| workspace | `@astronexus/dsh-plugin-workspace` | 6 个工具 + 2 个斜杠命令（信任根） |

每个入口只做 `apply(ctx)` 注册；算法与存储在 `packages/domain`，都不 import `@deepseek-ai/*`
（依赖规则 `no-dsh-outside-dsh-host` 强制）。设备端参考实现
（`src/executor/device-runner/runner.mjs`）暂时留在 bundle 里。

## 组装顺序

1. `dsh.profile.bundles` 的 bundle patch（按列表顺序）
2. profile 自己的 `cordis.patch.yml`
3. `$DSH_HOME/cordis.patch.yml`
4. `--patch <path>`

## 命令

```bash
dsh --profile astronexus --dump-config
dsh --profile astronexus-web --dump-config
dsh plugin --profile astronexus-web add ./bundle
dsh --profile astronexus-web --no-open --port 3080
```

## 约束

- 版本由 `Dockerfile` 的 `ARG DSH_VERSION` 与 `bundle/package.json` 的 `engines.dsh` 锁定为同一精确版本。
- 升级或 patch 前先读 `docs/15-DSH依赖策略.md`。
- 插件入口不写反思、归一化、存储算法。
