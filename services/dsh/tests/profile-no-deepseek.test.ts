import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const profiles = ["bundle", "profile-worker", "profile-worker-acp"] as const;

/**
 * This deployment does not use DeepSeek's hosted service. Every row that logs into DeepSeek,
 * sends data to DeepSeek, or provides the `deepseek-official` route must stay disabled — an
 * upstream bundle update that re-adds one of them should fail here, not silently phone home.
 */
const FORBIDDEN_ROWS = [
  "deepseek-account", // 账号登录
  "llm-deepseek-account", // 登录态 provider
  "llm-deepseek", // deepseek-official 路由本身
  "deepseek-llm-api-extensions", // DeepSeek 私有请求字段
  "session-log-deepseek", // 会话内容上传
  "plugin-package-inventory-deepseek", // 插件清单上报
  "web-search-deepseek", // 搜索词发往 DeepSeek
  "web-deepseek-api", // 抓取经 DeepSeek 网关
  "session-telemetry-otel", // OTLP 到 dsh-otel-collector.deepseeksvc.com
];

for (const profile of profiles) {
  test(`${profile}: 所有 DeepSeek 集成行都被禁用`, () => {
    const patch = readFileSync(new URL(`../${profile}/cordis.patch.yml`, import.meta.url), "utf8");
    for (const row of FORBIDDEN_ROWS) {
      const pattern = new RegExp(`- id: ${row}\\n\\s+disabled: true`);
      assert.match(patch, pattern, `${profile} 的 ${row} 必须 disabled: true`);
    }
  });

  test(`${profile}: 默认模型不指向 DeepSeek 官方路由`, () => {
    const patch = readFileSync(new URL(`../${profile}/cordis.patch.yml`, import.meta.url), "utf8");
    const block = patch.slice(patch.indexOf("- id: agent-default-model"));
    assert.equal(
      /provider: deepseek-official/.test(block.slice(0, 200)),
      false,
      "deepseek-official 已经没有适配器了",
    );
  });
}
