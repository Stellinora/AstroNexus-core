import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, Config } from "../index.js";

const root = await mkdtemp(join(tmpdir(), "wq-"));
const created = [];
const registry = {
  list: () => created,
  create: async (path, title) => {
    const w = { workspaceId: "ws-" + created.length, path, title: title ?? "default", sessionIds: [] };
    created.push(w);
    return w;
  },
};
let tool, command;
const ctx = {
  tools: { register: (t) => { tool = t; return () => {}; } },
  commands: { register: (c) => { command = c; return () => {}; } },
  effect: (fn) => { const d = typeof fn === "function" ? fn() : undefined; return d ?? (() => {}); },
  workspaceRegistry: registry,
};
// Config 需要一个最小校验：直接给默认值
apply(ctx, { root, titleFromName: true });

const exec = { signal: { throwIfAborted() {} } };
const r1 = await tool.execute({ name: "payments-api" }, exec);
console.log("1) 新建:", JSON.stringify(r1));
const r2 = await tool.execute({ name: "payments-api" }, exec);
console.log("2) 重复:", JSON.stringify(r2), "（created 应为 false）");
try { await tool.execute({ name: "../escape" }, exec); } catch (e) { console.log("3) 拒绝穿越:", e.message); }
try { await tool.execute({ name: "  " }, exec); } catch (e) { console.log("4) 拒绝空名:", e.message); }
const cmd = await command.handler({ rawInput: " demo-x " });
console.log("5) 命令:", JSON.stringify(cmd));
const cmd2 = await command.handler({ rawInput: "" });
console.log("6) 命令无参:", JSON.stringify(cmd2));
await rm(root, { recursive: true, force: true });
