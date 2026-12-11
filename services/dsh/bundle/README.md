# services/dsh/bundle/ · 界面品牌 + 设备参考脚本（归档冻结）

**状态：归档，不再开发。**（2026-12-11 用户决定）

这个包曾经是「所有插件挤在一起」的那一个。六个插件已经按功能搬进 `packages/*`
（见 [docs/24](../../docs/24-插件拆分.md)），现在只剩两样东西，**都冻结**：

| 内容 | 位置 | 为什么留着 | 不做什么 |
|---|---|---|---|
| 界面品牌 | `lib/`（`client.js` 注入 CSS 变量）、`locale/`、`services/dsh/brand/` | 云端镜像要它来改标题与配色；宿主入口 `lib/index.js` 是空函数 | **不单独拆成主题插件包**。只有客户端资源，拆出去只是把一份 CSS 换个 package.json |
| 设备端参考脚本 | `src/executor/device-runner/runner.mjs` | 它是一份能跑通的设备侧实现，也是 `device-runner.test.js` 的被测对象 | **不打包、不搬进 `packages/*`**。设备端由用户自己写，这份只作参考 |

## 装配仍然在这里

`cordis.patch.yml`（736 行）仍是本部署的装配清单：它插入我们自己的插件行
（现在指向 `packages/*` 里的独立包），也负责关掉上游那些会登录/上报 DeepSeek 的行。
**新增插件行请改这里**，但插件代码不要写回这个目录。

## 明确的边界

- 不要往 `src/` 里加插件。插件是 `packages/*` 里独立成包、自带 `tests/` 的东西。
- 不要把 `lib/` 或 `src/executor/` 拆成新包。用户在 2026-12-11 明确说过这两项不做。
- 打包成 `@astronexus/dsh-profile` 那种「只提供 profile 与 patch 的包」也不做，
  profile 仍是 `services/dsh/profile*/` 四个目录 + 这个 patch。

## 相关

- 拆包进度与已完成清单：[docs/24](../../docs/24-插件拆分.md)
- 为什么插件必须零 DSH 依赖：[docs/15](../../docs/15-DSH依赖策略.md)
