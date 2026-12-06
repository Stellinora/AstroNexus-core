import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const profileRoot = new URL("../profile-worker/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", profileRoot), "utf8")) as {
  dsh?: { profile?: { bundles?: string[] } };
};
const patch = readFileSync(new URL("cordis.patch.yml", profileRoot), "utf8");

/**
 * The worker profile is the executor's identity (ADR 0007, docs/20 §十四). These assertions are
 * cheap, and they are the only thing standing between "an executor" and "a second AstroNexus".
 */
test("the worker profile composes only the harness, never the AstroNexus bundle", () => {
  assert.deepEqual(manifest.dsh?.profile?.bundles, [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-headless",
  ]);
  // A comment may name the bundle (it explains why it is absent); a plugin row must not.
  assert.equal(
    /name:\s*'@astronexus/.test(patch),
    false,
    "an executor must not load the memory/reflect/orchestrate plugins",
  );
});

test("the worker profile states its own role and drops the harness identity line", () => {
  assert.match(patch, /includeHarnessIdentity: false/);
  assert.match(patch, /execution worker/);
  assert.equal(/You are AstroNexus/.test(patch), false, "the executor is not the assistant");
});

test("the worker profile cannot delegate and cannot ask a human", () => {
  // Delegation belongs to the cloud; a worker that spawns subagents doubles cost and hides work.
  for (const row of [
    "tool-subagent",
    "tool-subagent-fork",
    "tool-subagent-control",
    "tool-subagent-list-agents",
    "workflow-ptc",
  ]) {
    const pattern = new RegExp(`- id: ${row}\\n\\s+disabled: true`);
    assert.match(patch, pattern, `${row} must be disabled`);
  }
  // No memory upload from the executor either.
  assert.match(patch, /- id: session-log-deepseek\n\s+disabled: true/);
});
