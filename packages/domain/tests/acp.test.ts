import assert from "node:assert/strict";
import { test } from "node:test";

import {
  condenseUpdate,
  decodeMessage,
  encodeNotification,
  encodeRequest,
  mapSessionUpdate,
  objectivePrompt,
  promptText,
  summarizePrompt,
  takeLines,
} from "@astronexus/dsh-domain/executor/acp.ts";

test("requests and notifications are newline-delimited JSON-RPC", () => {
  const request = encodeRequest(7, "session/new", { cwd: "/w" });
  assert.equal(request.endsWith("\n"), true);
  assert.deepEqual(JSON.parse(request), {
    jsonrpc: "2.0",
    id: 7,
    method: "session/new",
    params: { cwd: "/w" },
  });

  const notification = encodeNotification("session/cancel", { sessionId: "s1" });
  assert.equal("id" in JSON.parse(notification), false);
});

test("decoding ignores blank and non-JSON lines instead of throwing", () => {
  assert.equal(decodeMessage(""), undefined);
  assert.equal(decodeMessage("   "), undefined);
  assert.equal(decodeMessage("not json"), undefined);
  assert.equal(decodeMessage('{"jsonrpc":"2.0","method":"session/update"}')?.method, "session/update");
});

test("buffered output is split into complete lines with a remainder", () => {
  const first = takeLines('{"a":1}\n{"b":2}\n{"partial"');
  assert.deepEqual(first.lines, ['{"a":1}', '{"b":2}']);
  assert.equal(first.rest, '{"partial"');

  const second = takeLines(`${first.rest}:true}\n`);
  assert.deepEqual(second.lines, ['{"partial":true}']);
  assert.equal(second.rest, "");
});

test("session updates map onto task events and skip noise", () => {
  const toolCall = mapSessionUpdate(
    { sessionId: "s1", update: { sessionUpdate: "tool_call", title: "fs.read" } },
    "l1",
    "t1",
    3,
    99,
  );
  assert.equal(toolCall?.kind, "tool-call");
  assert.equal(toolCall?.seq, 3);
  assert.equal(toolCall?.payload.title, "fs.read");

  const message = mapSessionUpdate(
    { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } },
    "l1",
    "t1",
    4,
    100,
  );
  assert.equal(message?.kind, "message");

  assert.equal(
    mapSessionUpdate({ update: { sessionUpdate: "some_future_update" } }, "l1", "t1", 5, 1),
    undefined,
  );
  assert.equal(mapSessionUpdate({}, "l1", "t1", 5, 1), undefined);
});

test("only meaningful updates become rolling-log lines", () => {
  assert.equal(
    condenseUpdate({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "短" } } }),
    undefined,
  );
  const long = condenseUpdate({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "我已经定位到 SQLite store 里的租约分支，正在补一个回收用例。" },
    },
  });
  assert.equal(long?.kind, "progress");

  const tool = condenseUpdate({ update: { sessionUpdate: "tool_call", title: "bash" } });
  assert.equal(tool?.text, "调用 bash");

  assert.deepEqual(condenseUpdate({ update: { sessionUpdate: "plan" } }), {
    kind: "plan",
    text: "已给出执行计划",
  });
});

test("prompt text and outcome summaries are derived from the protocol shapes", () => {
  assert.equal(
    promptText([
      { type: "text", text: "第一段" },
      { type: "image", data: "..." },
      { type: "text", text: "第二段" },
    ]),
    "第一段\n第二段",
  );
  assert.equal(promptText("plain"), "plain");
  assert.equal(promptText(undefined), "");
  assert.deepEqual(objectivePrompt("做事"), [{ type: "text", text: "做事" }]);

  assert.equal(summarizePrompt({ stopReason: "end_turn" }), "stop: end_turn");
  assert.equal(summarizePrompt({}), "stop: end_turn");
  assert.equal(summarizePrompt(undefined), "stop: end_turn");
});
