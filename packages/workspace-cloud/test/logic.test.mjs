import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, resolveRoot } from "../index.js";

const root = await mkdtemp(join(tmpdir(), "wc-"));
const created = [];
const registry = {
  list: () => created,
  create: async (path, title) => {
    const w = { workspaceId: "ws-" + (created.length + 1), path, title, sessionIds: [] };
    created.push(w);
    return w;
  },
};
const tools = {}; let command;
const ctx = {
  tools: { register: (t) => { tools[t.name] = t; return () => {}; } },
  commands: { register: (c) => { command = c; return () => {}; } },
  effect: (fn) => { const d = typeof fn === "function" ? fn() : undefined; return d ?? (() => {}); },
  workspaceRegistry: registry,
};
apply(ctx, { cloudRoot: root, defaultRole: "scratch", defaultMode: "rw" });
const exec = { signal: { throwIfAborted() {} } };

const p1 = await tools.workspace_provision.execute({ name: "acme" }, exec);
console.log("1) provision:", p1.name, p1.cloudPath.replace(root, "<root>"), "created:", p1.created, "roots:", p1.roots.length);

const p2 = await tools.workspace_provision.execute({ name: "acme" }, exec);
console.log("2) 再 provision:", "created:", p2.created, "roots 仍为", p2.roots.length);

const a1 = await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/acme", role: "primary", mode: "rw" }, exec);
console.log("3) 挂 lenovo primary:", a1.changed, "共", a1.rootCount, "根");

const a2 = await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/acme", role: "primary" }, exec);
console.log("4) 重复挂载:", "changed:", a2.changed, "(应为 false)");

try { await tools.workspace_root_add.execute({ workspace: "acme", device: "pc", path: "C:\\x", role: "primary" }, exec); }
catch (e) { console.log("5) 第二个 primary:", e.message.slice(0, 70)); }

try { await tools.workspace_root_add.execute({ workspace: "acme", device: "pc", path: "rel/path" }, exec); }
catch (e) { console.log("6) 相对路径:", e.message.slice(0, 50)); }

await tools.workspace_root_add.execute({ workspace: "acme", device: "pc", path: "/home/polaris/acme", role: "mirror", mode: "ro" }, exec);
const r = await tools.workspace_roots.execute({ workspace: "acme" }, exec);
console.log("7) 选根:", "read =", r.readRoot, "| write =", r.writeRoot);

const onlyRo = await tools.workspace_roots.execute({ workspace: "acme", devices: ["pc"] }, exec);
console.log("8) 限定 pc:", "read =", onlyRo.readRoot, "| write =", onlyRo.writeRoot ?? "(无，因为 ro)");

const cmd1 = await command.handler({ rawInput: "acme" });
console.log("9) 命令列根:\n" + cmd1.text);
const cmd2 = await command.handler({ rawInput: "acme gpu-box:/data/acme ro archive" });
console.log("10) 命令挂载:", cmd2.text);
const cmd3 = await command.handler({ rawInput: "" });
console.log("11) 命令无参:", cmd3.kind, cmd3.text.slice(0, 40));

const file = await readFile(join(root, "ws-1.json"), "utf8");
const def = JSON.parse(file);
console.log("12) 定义文件 roots:", def.roots.map(x => `${x.device}:${x.role}/${x.mode}`).join(", "));
await rm(root, { recursive: true, force: true });
