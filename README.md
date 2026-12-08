# AstroNexus Core · 云端 Docker 实现

> 状态：**结构已切换为 DSH 宿主形态**（代码待写）。
> 技术栈：TypeScript + Node >= 22（ESM / NodeNext）+ pnpm。
> 架构依据 `docs/14-云端记忆与多Agent编排.md`，依赖边界见 `docs/15-DSH依赖策略.md`。

## 工程形态

云端只跑一个长期进程：**DSH**。记忆、反思、编排不再是独立服务，而是同一个进程里的插件，共享 `ctx` 与一个 SQLite 连接。

```text
DSH 进程（profile: astronexus）
├─ memory       插件：ingest / 归一化 / 存储 / 检索 / sync / MCP 工具
├─ reflect      插件：异步反思流水线（租约、评分、去重、摘要、晋升、衰减）
├─ orchestrate  插件：任务状态 / 委派 / 记忆注入 / 结果汇总
└─ domain       纯 TS 内核：SQLite + schema + 检索 + 流水线算法（禁止 DSH 依赖）
```

**分层规则**：`domain/` 不 import `@deepseek-ai/*`；插件入口只做注册与适配，不写业务算法。这样 DSH 预览版 API 变更时，内核不用改。

## 组件与职责

| 组件 | 位置 | 负责 | 不负责 |
|---|---|---|---|
| **memory 插件** | `src/memory/` | 会话上报、幂等、归一化调度、存储、知识/经验检索、可见性、sync、MCP 工具 | 反思、对话、委派 |
| **reflect 插件** | `src/reflect/` | 领租约、评分、去重、矛盾检测、摘要、偏好提取、晋升、衰减 | 在线请求、改 schema |
| **orchestrate 插件** | `src/orchestrate/` | 对话入口、检索注入、任务拆解、ACP 委派、任务状态 | 记忆整理、归一化 |
| **domain 内核** | `src/domain/` | 存储实现、schema、FTS 检索、流水线算法 | DSH 上下文、HTTP 传输 |
| **契约层** | `packages/protocol` | 类型、JSON Schema、错误码、版本 | 任何运行时依赖 |
| **会话 Schema** | `packages/schema` | 框架无关事件模型 + 各框架解析器 | 存储、检索 |
| **薄插件** | `plugins/` | Agent 侧上报 / 检索 / 收委派（本地运行） | 反思、归一化、冲突解决 |
| **MCP 能力层** | `mcp/` | 文档搜索、Word 处理等挂载配置 | 能力实现 |
| **运维 / 打包** | `ops/`、`docker/` | 迁移、种子、可观测性、镜像与卷 | 业务逻辑 |

合并说明：原 `services/memory` 与 `services/worker` 已并入 DSH 插件；知识库与经验库共用一套存储与检索入口，sync 状态归 memory，任务状态归 orchestrate。

## 目录

```text
core/
├─ services/dsh/
│  ├─ bundle/
│  │  ├─ src/domain/        # 纯 TS 内核（禁止 @deepseek-ai）
│  │  ├─ src/memory/        # DSH 插件入口
│  │  ├─ src/reflect/       # DSH 插件入口
│  │  ├─ src/orchestrate/   # DSH 插件入口
│  │  ├─ lib/client.js       # 浏览器主题（只覆盖 --dsw-* token）
│  │  └─ cordis.patch.yml   # 挂载插件与主题
│  ├─ profile/              # headless：$DSH_HOME/profiles/astronexus
│  ├─ profile-web/          # Web：$DSH_HOME/profiles/astronexus-web
│  └─ Dockerfile
├─ packages/{protocol,schema}/
├─ vendor/dsh/              # 冻结的 DSH tarball + SHA256SUMS + 依赖快照
├─ plugins/                 # 冻结（out of scope，见 ADR 0005）
├─ mcp/ ops/ docker/
└─ patches/
```

## DSH

- 版本：`@deepseek-ai/dsh@0.2.1-rc.2`（**冻结**；产物在 `vendor/dsh/`，镜像校验 sha256 后安装）。
- Profile：`base + headless + @astronexus/dsh-bundle`；对外 API 阶段换 `sdk` 或追加 `acp`。
- 连动：插件直接用 DSH 的 `ctx` 服务、生命周期事件、client 槽位、preset patch、subagent/ACP。
- 边界：`services/dsh/**` 可以引用 `@deepseek-ai/*`；`domain/`、`packages/`、`plugins/`、`mcp/` 禁止。
- 升级、patch、fork 门槛：`docs/15-DSH依赖策略.md`、`docs/adr/0005-freeze-dsh-and-couple.md`。

## Web

- Profile：`astronexus-web` = `base + web-app + bundle`，监听 3080；`astronexus` 仍用于 headless/CLI。
- 隐私：`profile-web/cordis.patch.yml` 关闭 `session-log-deepseek`；compose 设置
  `DSH_TELEMETRY_MODE=DISABLED`、`DSH_TELEMETRY_DISABLED=1`。
- 对外由 Caddy 终结 TLS（`docker/Caddyfile`）；**先单用户**，token URL 不公开分发。
- 多用户、APK/PC 客户端、gateway 不在 core 范围，见 `docs/16-Web界面.md`。

## 落地顺序

1. `domain`：SQLite store + FTS 检索 + 幂等 ingest（纯 TS，可单测）
2. `memory` 插件：`ctx` 服务 + 工具 + MCP 暴露
3. `reflect` 插件：规则版流水线，再接模型做摘要/经验提取
4. `orchestrate` 插件：任务状态与 ACP 委派
5. profile 切 `sdk`/`acp`，端到端联调
6. 手机 App / 无头 QQ / MCP 能力层 / 多 Agent 扩展

## 硬约束

- DSH 版本冻结：升级必须走 `docs/15` §4 的 checklist，不允许顺手 `pnpm update`。
- 反思异步执行，**不进对话热路径**；写入路径不做 LLM、不做 embedding。
- 知识库（事实类、主动注入）与经验库（过程类、按需检索）分开建模。
- 委派只面对统一 `agent_id`；ACP / SSH / HTTP 差异由适配层封装。
- 任务状态统一为 `pending / running / done / failed`。
- 权限按 `visibility: private | project | global` 隔离。
- `domain/` 不依赖 DSH；插件入口不写业务算法。

## 当前状态

- [x] DSH 宿主形态与目录骨架
- [x] profile / bundle / Dockerfile / compose / CI / 依赖守卫
- [x] `astronexus-web` profile、Caddy 示例、隐私开关
- [x] 本地验证：`dsh plugin add` + `--dump-config` 组合成立
- [ ] `domain` 内核（SQLite、FTS、ingest）
- [x] `memory` / `reflect` 插件入口与 `cordis.patch.yml` 挂载行
- [x] `orchestrate` 插件入口与挂载行：`ctx.astronexus` 服务、`agent_delegate/status/cancel/list`
      四工具、执行器花名册注入、租约回收定时器、高危能力审批闸门（缺审批服务即 fail-closed）
- [x] `executor-gateway`：手机出站长轮询（同一监听、无新端口），token→agentId、`hello/pull/report/event/log`
- [x] `executor-acp`（**已卸载**）：每台机器一条受监督 ACP 会话；已对真 `dsh --profile acp` 验证握手。
      只做反连后不再默认挂载，代码保留在 `src/executor/acp/`
- [x] 反连覆盖电脑：runner 的 `ASTRO_MODE=dsh` 在本机起 `dsh --profile headless`，把答案回推
- [x] `profile-worker`：执行器专属 profile（无品牌人格、无记忆/反思、无委派工具、无 `ask_user`），
      真启动验证工具目录 19 个；3 个用例守住它不会被改回「第二个 AstroNexus」
- [x] 两机联调（Lenovo 当云端 + WSL 当执行器）已跑通：hello → 投放 → 领取 → 本地起 worker →
      真调一次 `bash` → 上报 `done`；见 `docs/22-两机联调.md`
- [x] 一键 demo：`bash core/ops/demo/up.sh`（内含假模型，无需任何密钥即可跑通全链路）
- [x] 安装脚本：`ops/cloud-up.sh`（镜像 + 播种卷 + 执行器登记 + hello 自检）、
      `ops/executor-install.sh`（两个 worker profile + runner + systemd unit），见 `docs/23-各端安装.md`
- [x] **去 DeepSeek 化**：登录、会话上传、插件清单上报、OTLP 遥测、搜索网关、
      官方 provider 共 9 个插件行全部禁用；默认模型改指自有 provider，开箱可用；
      6 个断言防止上游更新把它们加回来
- [x] 真实模型端到端已验：云端真模型决策 → `agent_delegate` → 执行器 `dsh --profile worker-acp`
      真推理 + 真工具调用 → 文件真的落在执行器机器上 → 事件/日志回传 → 反思蒸馏出知识
- [x] runner 三种模式：`capability` / `dsh`（每任务起一次）/ `acp`（常驻宿主、热启动；
      已实测两个任务共用同一份 `dsh --profile worker-acp`）
- [x] 设备默认离线、`staleAfterMs` 自动转 offline；`event(progress)` 自动落成工作日志
- [x] 记忆工具 `projectId` 收敛到部署白名单（`allowedProjects` 显式放开）
- [x] episode 保留期：`episodeRetentionMs`（默认 0 = 全留），只清理已反思的转写
- [x] 参考设备执行器 `src/executor/device-runner/runner.mjs`：任何有 Node 的机器都能当 `device`，
      以真实子进程验证「委派 → 领取 → 执行 → 上报」
- [x] 镜像改为只从 `vendor/dsh` 安装：`sha256sum -c` + `dsh --version` 断言（ADR 0005 §1）
- [x] 执行器框架契约：`domain/executor/`（`agentId` / 能力声明与风险 / 任务状态机 / 租约 /
      `TaskStore` 与 `ExecutorClient` 接口）+ 设计见 `docs/20-执行器与任务编排框架.md`
- [x] `SqliteTaskStore`：单活跃租约、去重重放、领取/续约/上报/取消/回收/deadline，
      `TaskEvent` 与 `TaskLog` 分两层；12 个用例覆盖并发不变量
- [x] 基础镜像 digest 固定（`node:24-bookworm-slim@sha256:c86ecead…`）
- [x] DSH 0.2.1-rc.2 产物冻结：`vendor/dsh/` tarball + sha256 + 依赖快照
- [x] 首次 `docker build` 与容器 3080 验证（WSL + Docker Desktop）
- [x] 主题调色（两轮视觉审查：对比度 / 暗色分层 / 侧栏与输入框）
- [x] 侧栏品牌槽位：AstroNexus 文字 + 轨道标记（禁用 `ui-brand-official`）
- [x] favicon / 页面标题 / manifest / 插件显示名
- [x] hero “预览版”徽章隐藏
- [x] 系统提示自述改为 AstroNexus（已实机验证）：`includeHarnessIdentity: false` 去掉内置 harness
      身份行；四个 preset 的 `persona.prefix` 改为**整段重述 `config`** 覆盖——旧的 `preset:`
      字段不在 Loader 补丁方言里，会被静默忽略（预设 persona 还会遮蔽部署级 `personaPrefix`）。
      升级 DSH 时按 `--dump-config` 重新生成这四段，见 `bundle/cordis.patch.yml` 顶部说明。
- [x] `domain/memory` 契约 + SQLite 最小闭环（ingest/retrieve/boot/correct/export）
- [x] `memory` 插件：`session/event` 入库 + `systemPrompt.context` 注入
- [x] `memory_search` / `remember` / `correct` / `list` / `forget` / `export` / `stats` 工具
- [x] 访问频次统计 + 90 天半衰期 + boot 同 kind 内高频优先
- [x] 检索策略统一到 `domain/search/lexical.ts`：知识点查询按「每词短语 AND」（词序无关，
      但每个词必须出现，`8080` 不会命中 `3080`），经验情境按三元组 OR + bm25 排序；
      两个 store 家族与其内存实现共用同一套判定
- [x] LLM 反思 Worker：蒸馏 fact/preference/decision/workflow/blocker
- [x] 反思失败不吞 episode：空输出/不可解析 → `attempts + 1` 且保持未反思，
      连续 `maxReflectionAttempts`（默认 5）次仍失败才放弃，并在 tick 里 warning
- [x] 经验层 `experience_event` + 反馈闭环 + `experience_*` 工具
- [x] turn 级 episode + 反思双输出；assistant 原文不再进知识层
- [x] 经验当轮自动注入（pre-step + runtime-context，2 条/400 字）
- [x] 经验项目/可见性过滤 + 跨轮重新注入配置
- [x] 知识层 project/visibility；SQLite busy_timeout + `node:sqlite` 依赖守卫
- [x] 经验 JSONL 导出、ADR 文档
- [x] DSH 端到端（mock provider）：episode → 知识 + 经验 → 当轮注入 + boot 只注入知识
- [ ] 真实供应商验证（当前网关模型组上游不可用）
- [x] 自动入库过滤（短消息、`/` 命令、空白归一化）
- [x] `astronexus-reflect`：去重、衰减、归档（纯规则）
- [ ] LLM 反思：摘要、偏好提取、晋升

## 校验

```bash
pnpm install --frozen-lockfile
pnpm run check                                   # typecheck + 依赖守卫
docker compose -f docker/compose.yml config

# DSH 组合（不启动、不调模型）
DSH_HOME=<临时目录> dsh --profile astronexus --dump-config
DSH_HOME=<临时目录> dsh --profile astronexus-web --dump-config

# 本机 Web
DSH_HOME=<临时目录> dsh --profile astronexus-web --no-open --port 3080
```
