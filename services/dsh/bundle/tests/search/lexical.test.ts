import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compactText,
  escapeLike,
  looseMatchScore,
  matchQuery,
  planQuery,
  planSituation,
  sampleTrigrams,
} from "@astronexus/dsh-domain/search/lexical.ts";

test("planQuery joins every usable word with AND so word order stops mattering", () => {
  const plan = planQuery("pnpm TypeScript");
  assert.equal(plan.kind, "fts");
  assert.equal(plan.kind === "fts" ? plan.expression : "", '"pnpm" AND "typescript"');

  assert.equal(matchQuery("user prefers typescript and pnpm", "pnpm TypeScript"), 2);
  assert.equal(matchQuery("user prefers typescript", "pnpm TypeScript"), 0);
});

test("planQuery drops words the trigram index cannot match", () => {
  const plan = planQuery("a typo of TypeScript");
  assert.equal(plan.kind, "fts");
  // "a" and "of" are shorter than one trigram, so they must not reach the expression.
  assert.equal(plan.kind === "fts" ? plan.expression : "", '"typo" AND "typescript"');
});

test("planQuery falls back to a compact substring for short input", () => {
  const plan = planQuery("记忆");
  assert.equal(plan.kind, "like");
  assert.equal(plan.kind === "like" ? plan.pattern : "", "%记忆%");
  // Separators are dropped, so a spaced two-word query still matches the joined text.
  const spaced = planQuery("记忆 工厂");
  assert.equal(spaced.kind, "like");
  assert.equal(spaced.kind === "like" ? spaced.pattern : "", "%记忆工厂%");
  assert.equal(matchQuery("云端记忆工厂", "记忆 工厂"), 1);
  // A four-character run is long enough for the trigram index, so it stays a phrase.
  const run = planQuery("记忆工厂");
  assert.equal(run.kind, "fts");
  assert.equal(matchQuery("云端记忆工厂", "记忆工厂"), 1);
});

test("compactText keeps letters and digits only", () => {
  assert.equal(compactText("  deploy: port=3080!! "), "deployport3080");
  assert.equal(compactText("记忆 工厂 / 存储"), "记忆工厂存储");
  assert.equal(compactText("   "), "");
});

test("escapeLike neutralizes SQL LIKE wildcards", () => {
  assert.equal(escapeLike("100%"), "100\\%");
  assert.equal(escapeLike("a_b"), "a\\_b");
  assert.equal(escapeLike("c\\d"), "c\\\\d");
});

test("planSituation stays exact for short input and goes loose for real messages", () => {
  const short = planSituation("3080");
  assert.equal(short.kind, "like");

  const long = planSituation("部署到 3080 端口以后启动就失败了");
  assert.equal(long.kind, "fts");
  assert.match(long.kind === "fts" ? long.expression : "", / OR /);
});

test("looseMatchScore does not let 3080 and 8080 overlap", () => {
  assert.equal(looseMatchScore("先看端口 8080", "3080"), 0);
  assert.equal(looseMatchScore("先看端口 3080", "3080"), 1);
  assert.equal(looseMatchScore("部署到 3080 端口以后启动就失败了", "部署端口启动失败"), 0);
  assert.equal(
    looseMatchScore("部署到 3080 端口以后启动就失败了", "部署 3080 端口启动失败") > 0,
    true,
  );
});

test("sampleTrigrams covers the tail and stays bounded", () => {
  assert.deepEqual(sampleTrigrams("abcd"), ["abc", "bcd"]);
  assert.deepEqual(sampleTrigrams("ab"), []);

  const long = "abcdefghijklmnopqrstuvwxyz0123456789";
  const terms = sampleTrigrams(long);
  assert.equal(terms.length <= 24, true);
  assert.equal(terms.includes("789"), true, "the final trigram must be sampled");
});
