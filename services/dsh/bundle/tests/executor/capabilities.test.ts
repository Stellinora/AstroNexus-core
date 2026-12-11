import assert from "node:assert/strict";
import { test } from "node:test";

import {
  capabilityRisk,
  effectiveCapabilities,
  highRiskCapabilities,
  satisfies,
  unknownCapabilities,
} from "@astronexus/dsh-domain/executor/capabilities.ts";

test("effective capabilities are the deployment allow list intersected with the declaration", () => {
  const granted = effectiveCapabilities(
    ["shell", "fs.read", "notify"],
    ["fs.read", "notify", "battery"],
  );
  assert.deepEqual(granted, ["fs.read", "notify"]);
});

test("an empty allow list grants everything declared", () => {
  assert.deepEqual(effectiveCapabilities(["shell", "notify"], []), ["shell", "notify"]);
});

test("an executor cannot gain a capability the allow list never mentioned", () => {
  const granted = effectiveCapabilities(["shizuku"], ["notify"]);
  assert.deepEqual(granted, []);
  assert.equal(satisfies(granted, ["shizuku"]), false);
});

test("routing requires every declared need", () => {
  const held = effectiveCapabilities(["shell", "fs.read"], []);
  assert.equal(satisfies(held, ["fs.read"]), true);
  assert.equal(satisfies(held, ["fs.read", "git"]), false);
  assert.equal(satisfies(held, []), true);
});

test("shell-class capabilities are high risk and unknown ones default to high", () => {
  assert.equal(capabilityRisk("notify"), "low");
  assert.equal(capabilityRisk("shell"), "high");
  assert.equal(capabilityRisk("accessibility"), "high");
  assert.equal(capabilityRisk("x-vendor-secret"), "high");

  assert.deepEqual(highRiskCapabilities(["notify", "shell", "x-vendor-secret", "battery"]), [
    "shell",
    "x-vendor-secret",
  ]);
});

test("unknown capabilities are reported, never silently granted", () => {
  assert.deepEqual(unknownCapabilities(["shell", "x-vendor-secret", "x-future-thing"]), [
    "x-future-thing",
    "x-vendor-secret",
  ]);
});
