#!/usr/bin/env node
/**
 * Minimal Anthropic-Messages-compatible model, for demoing the delegation loop without a key.
 *
 * Turn 1: emit one `bash` tool call that writes HELLO.txt under the reported cwd.
 * Turn 2 (the request carrying the tool result): answer with a short text block.
 * That is enough for DSH's loop to finish, and it exercises tool execution on the executor.
 *
 *   node ops/demo/fake-llm.mjs            # 127.0.0.1:8077
 */
import { createServer } from "node:http";

const port = Number(process.env.FAKE_LLM_PORT ?? 8077);
// 容器里必须绑 0.0.0.0，否则只有回环可达（跨容器/跨机都连不上）。
const host = process.env.FAKE_LLM_HOST ?? "127.0.0.1";

function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return message.content
        .filter((block) => block?.type === "text")
        .map((block) => block.text)
        .join("\n");
    }
  }
  return "";
}

const server = createServer(async (req, res) => {
  if (req.method !== "POST" || !req.url?.includes("/messages")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "not_found", message: "POST /v1/messages only" } }));
    return;
  }

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body = {};
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    // Treated as an empty request.
  }

  const brief = lastUserText(body).replace(/\s+/g, " ").trim().slice(0, 200);
  const model = typeof body.model === "string" ? body.model : "fake-model";
  const alreadyRanTool = JSON.stringify(body.messages ?? []).includes('"tool_result"');
  const answer = alreadyRanTool
    ? `[fake-llm] 已执行工具并结束：${brief.slice(0, 120) || "(空)"}`
    : "";

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const send = (event, data) => {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  send("message_start", {
    type: "message_start",
    message: {
      id: "msg_fake",
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 16, output_tokens: 0 },
    },
  });
  if (alreadyRanTool) {
    send("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    send("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: answer },
    });
    send("content_block_stop", { type: "content_block_stop", index: 0 });
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 24 },
    });
  } else {
    send("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_demo_1", name: "bash", input: {} },
    });
    send("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "input_json_delta",
        partial_json: JSON.stringify({
          description: "写入演示文件",
          command: "printf 'ok\\n' > HELLO.txt && pwd && cat HELLO.txt",
        }),
      },
    });
    send("content_block_stop", { type: "content_block_stop", index: 0 });
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 32 },
    });
  }
  send("message_stop", { type: "message_stop" });
  res.end();
});

server.listen(port, host, () => {
  process.stderr.write(`[fake-llm] listening on http://${host}:${port}\n`);
});
