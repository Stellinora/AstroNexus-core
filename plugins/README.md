# plugins/ · 本地 Agent 薄插件（冻结，out of scope）

**状态：不做。** 见 [ADR 0005](../docs/adr/0005-freeze-dsh-and-couple.md) 与 [15-DSH依赖策略](../docs/15-DSH依赖策略.md) §2。

## 为什么

原计划是给 OpenCode / Claude Code / Codex / 手机端各写一个薄适配器，只上报会话、调用检索、接收委派。
冻结策略下这条路线被取消：

- 会话唯一来源是 **DSH 原生事件**，不再做跨框架归一化（`framework_tag` + 解析适配器）。
- 本地 Agent 只作为 **ACP 委派目标**，由 DSH 的 subagent / ACP 能力直接承载，不需要自研上报插件。
- 便宜的部分（检索、工具）已经由 DSH 插件里的 `memory_*` / `experience_*` 工具提供。

## 如果将来要恢复

先过 ADR 0005 的重审条件：需要接入第二种会话来源，且 DSH 事件模型无法承载。
恢复时优先做成 `services/dsh/` 下的 bundle 插件，而不是独立的 Agent 侧进程。
