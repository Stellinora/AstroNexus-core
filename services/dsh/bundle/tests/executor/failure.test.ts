import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyFailure } from "@astronexus/dsh-domain/executor/failure.ts";

test("missing credentials are neither retryable nor recoverable by the executor", () => {
  const missing = classifyFailure(
    'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"',
  );
  assert.equal(missing.retryable, false);
  assert.equal(missing.fatal, true);

  assert.equal(classifyFailure("AUTH: Authentication Fails, Your api key is invalid").fatal, true);
  assert.equal(classifyFailure("MISSING_CREDENTIAL: store DEEPSEEK_API_KEY").retryable, false);
});

test("a broken environment stops the transport instead of cycling forever", () => {
  assert.equal(classifyFailure("spawn dsh ENOENT").fatal, true);
  assert.equal(classifyFailure("bash: dsh: command not found").retryable, false);
  assert.equal(classifyFailure("EACCES: permission denied").fatal, true);
});

test("transient failures stay retryable", () => {
  const timeout = classifyFailure("request timed out after 30000ms");
  assert.equal(timeout.retryable, true);
  assert.equal(timeout.fatal, false);

  assert.equal(classifyFailure("ECONNRESET").retryable, true);
  assert.equal(classifyFailure("acp process exited with 1").retryable, true);
});

test("messages are trimmed and capped, and an empty message still classifies", () => {
  const long = classifyFailure(`${"x".repeat(2000)}boom`);
  assert.equal(long.error.length, 900);
  assert.equal(long.retryable, true);

  const empty = classifyFailure("");
  assert.equal(empty.error, "unknown failure");
  assert.equal(empty.retryable, true);
});
