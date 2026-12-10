import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, resolveRoot } from "../index.js";

const store = await mkdtemp(join(tmpdir(), "ws-"));
const tools = {}; let command;
apply({
  tools: { register: (t) => { tools[t.name] = t; return () => {}; } },
  commands: { register: (c) => { command = c; return () => {}; } },
  effect: (fn) => fn() ?? (() => {}),
}, { storeRoot: store, tenant: "polaris", preset: "" });
const exec = { signal: { throwIfAborted() {} } };

const w = await tools.workspace_create.execute({ name: "acme" }, exec);
console.log("1) 建工作区:", w.name, "| 信任根:", w.trustRoot.replace(store, "<store>"), "| roots:", w.roots.length);

const w2 = await tools.workspace_create.execute({ name: "acme" }, exec);
console.log("2) 重名再建:", "created:", w2.created, "同一个 id:", w2.workspaceId === w.workspaceId);

// 一个工作区横跨两个仓库：同设备的两个目录都可以是 primary
const a = await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/acme-api", name: "api", role: "primary" }, exec);
const b = await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/acme-web", name: "web", role: "primary" }, exec);
console.log("3) 两个仓库目录都记为 primary:", a.changed, b.changed, "共", b.rootCount);

const c = await tools.workspace_root_add.execute({ workspace: "acme", device: "polaris-pc", path: "D:\\code\\acme-web", name: "web-pc", role: "mirror", mode: "ro" }, exec);
console.log("4) Windows 路径可以挂:", c.changed);

const d = await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/acme-api", name: "api" }, exec);
console.log("5) 同一目录重复挂:", "changed:", d.changed, "(应为 false)");

try { await tools.workspace_root_add.execute({ workspace: "acme", device: "cloud", path: "/workspaces/acme" }, exec); }
catch (e) { console.log("6) 云端不能当可访问目录:", e.message.slice(0, 46)); }

try { await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/other", name: "api" }, exec); }
catch (e) { console.log("7) 别名冲突:", e.message.slice(0, 50)); }

const r = await tools.workspace_roots.execute({ workspace: "acme" }, exec);
console.log("8) 全量:", "roots:", r.roots.length, "| read:", r.readTarget, "| 任意选择:", r.arbitrary);

const rApi = await tools.workspace_roots.execute({ workspace: "acme", name: "api" }, exec);
console.log("9) 按别名 api:", rApi.readTarget, "| 任意:", rApi.arbitrary);

const rPc = await tools.workspace_roots.execute({ workspace: "acme", device: "polaris-pc" }, exec);
console.log("10) 按设备 ro:", "read:", rPc.writeTarget ?? rPc.readTarget, "| write:", rPc.writeTarget ?? "(无)");

const rm1 = await tools.workspace_root_remove.execute({ workspace: "acme", name: "web-pc" }, exec);
console.log("11) 删一个:", rm1.removed, "剩", rm1.rootCount);

const cmd = await command.handler({ rawInput: "acme" });
console.log("12) 命令列目录:\n" + cmd.text);

const def = JSON.parse(await readFile(join(store, w.workspaceId, "workspace.json"), "utf8"));
console.log("13) 磁盘上的定义:", def.roots.map(x => `${x.name ?? "-"}:${x.role}/${x.mode}`).join(", "), "| tenant:", def.tenant);
await rm(store, { recursive: true, force: true });
