import assert from "node:assert/strict";
import { test } from "node:test";

import { apply } from "@astronexus/dsh-plugin-communicator";

/**
 * A stand-in for the two services. That is the whole point of this plugin: it owns no transport
 * and no storage, so a fake gateway plus a fake trust root is a complete test of it.
 */
function boot({ resolution, answer } = {}) {
  const tools = new Map();
  const asked = [];
  const disposers = [];
  const ctx = {
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => {};
      },
    },
    astronexusGateway: {
      tasks: {},
      agents: {},
      leaseTtlMs: 1000,
      staleAfterMs: 1000,
      inbound: true,
      async request(request) {
        asked.push(request);
        return answer?.(request) ?? { ok: true, value: { exists: true }, summary: "ok", taskId: "t1" };
      },
    },
    astronexusWorkspaces: {
      async resolve(reference, options) {
        return resolution?.(reference, options) ?? {
          ok: true,
          intent: "read",
          root: { device: "lenovo", path: "/srv/acme-api", name: "api", role: "primary", mode: "rw" },
          workspaceId: "ws-1",
          workspaceName: "acme",
          ambiguous: false,
          candidates: ["api (lenovo:/srv/acme-api)"],
        };
      },
      async list() {
        return [];
      },
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") disposers.push(disposer);
    },
    get(service) {
      return this[service];
    },
  };
  apply(ctx, {});
  return { tools, asked, ctx };
}

test("registers device_probe and device_list", () => {
  const { tools } = boot();
  assert.deepEqual([...tools.keys()].sort(), ["device_list", "device_probe"]);
});

test("device_probe asks the device that owns the directory", async () => {
  const { tools, asked } = boot();
  const answer = await tools.get("device_probe").execute({ workspace: "acme", name: "api" });
  assert.equal(answer.ok, true);
  assert.equal(answer.target, "lenovo:/srv/acme-api");
  assert.deepEqual(answer.value, { exists: true });
  assert.equal(asked.length, 1);
  // The address is the workspace's declaration, and the device is the one that owns it.
  assert.equal(asked[0].agentId, "lenovo");
  assert.deepEqual(asked[0].root, { device: "lenovo", path: "/srv/acme-api" });
  assert.equal(asked[0].op, "probe");
});

test("a target the trust root cannot resolve never reaches a device", async () => {
  const { tools, asked } = boot({
    resolution: () => ({ ok: false, intent: "read", reason: "nothing matched the filters", candidates: [] }),
  });
  const answer = await tools.get("device_probe").execute({ workspace: "acme", name: "nope" });
  assert.equal(answer.ok, false);
  assert.equal(answer.reason, "no-root");
  assert.match(answer.detail, /nothing matched/);
  // Nothing was asked: no device round trip for a directory this workspace never declared.
  assert.equal(asked.length, 0);
});

test("a failing trust root is reported as no-root, not thrown at the model", async () => {
  const { tools } = boot({
    resolution: () => {
      throw new Error('no workspace matches "ghost"');
    },
  });
  const answer = await tools.get("device_probe").execute({ workspace: "ghost" });
  assert.equal(answer.ok, false);
  assert.equal(answer.reason, "no-root");
  assert.match(answer.detail, /no workspace matches/);
});

test("device reasons are passed through unchanged", async () => {
  for (const reason of ["offline", "denied", "unsupported", "device-error", "timeout"]) {
    const { tools } = boot({
      answer: () => ({ ok: false, reason, error: `because ${reason}` }),
    });
    const answer = await tools.get("device_list").execute({ workspace: "acme" });
    assert.equal(answer.ok, false);
    assert.equal(answer.reason, reason);
    assert.equal(answer.detail, `because ${reason}`);
    assert.equal(answer.target, "lenovo:/srv/acme-api");
  }
});

test("device_list forwards path and depth, and drops them when absent", async () => {
  const { tools, asked } = boot();
  await tools.get("device_list").execute({ workspace: "acme", path: "src", depth: 2 });
  assert.deepEqual(asked[0].args, { path: "src", depth: 2 });
  await tools.get("device_list").execute({ workspace: "acme" });
  assert.deepEqual(asked[1].args, {});
  assert.equal(asked[1].op, "list");
});

test("an ambiguous pick still answers, and says so", async () => {
  const { tools } = boot({
    resolution: () => ({
      ok: true,
      intent: "read",
      root: { device: "lenovo", path: "/srv/acme-api", role: "primary", mode: "rw" },
      workspaceId: "ws-1",
      workspaceName: "acme",
      ambiguous: true,
      candidates: ["api (lenovo:/srv/acme-api)", "api (pc:/srv/acme-api)"],
    }),
  });
  const answer = await tools.get("device_probe").execute({ workspace: "acme", name: "api" });
  assert.equal(answer.ok, true);
  // The rule is deterministic, so the answer is usable — but the caller deserves to know.
  assert.match(answer.detail, /ambiguous: .*lenovo/);
});

test("a non-object value from a device still fits the output schema", async () => {
  const { tools } = boot({ answer: () => ({ ok: true, value: ["a", "b"], summary: "ok", taskId: "t1" }) });
  const answer = await tools.get("device_probe").execute({ workspace: "acme" });
  assert.deepEqual(answer.value, { value: ["a", "b"] });
});

test("both tools declare the output shape DSH requires (schema + render)", () => {
  const { tools } = boot();
  for (const tool of tools.values()) {
    // Activation fails without `render`; this is the assertion that makes that a test failure
    // instead of a "1 entry did not activate" line in a container log.
    assert.equal(typeof tool.output?.schema, "object", `${tool.name} needs output.schema`);
    assert.equal(typeof tool.output?.render, "function", `${tool.name} needs output.render`);
    const blocks = tool.output.render({}, { ok: false, reason: "offline", target: "lenovo:/srv/x" });
    assert.deepEqual(blocks, [{ type: "text", text: "lenovo:/srv/x: offline" }]);
  }
});

test("render keeps the answer readable, not a JSON dump", () => {
  const { tools } = boot();
  const probe = tools.get("device_probe").output.render({}, {
    ok: true,
    target: "lenovo:/srv/acme-api",
    value: { exists: true, isDirectory: true, readable: true, writable: false, realpath: "/srv/acme-api" },
  });
  assert.match(probe[0].text, /exists, directory, read-only/);

  const list = tools.get("device_list").output.render({}, {
    ok: true,
    target: "lenovo:/srv/acme-api",
    value: { entries: [{ name: "src", type: "directory" }, { name: "README.md", type: "file" }], truncated: true },
  });
  assert.match(list[0].text, /2 entries \(truncated\): src, README\.md/);
});
