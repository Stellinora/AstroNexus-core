import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../index.js";

const store = await mkdtemp(join(tmpdir(), "ws-"));
const tools = {};
apply({
  tools: { register: (t) => { tools[t.name] = t; return () => {}; } },
  commands: { register: () => () => {} },
  effect: (fn) => fn() ?? (() => {}),
}, { storeRoot: store, tenant: "polaris", preset: "" });
const exec = { signal: { throwIfAborted() {} } };

await tools.workspace_create.execute({ name: "acme" }, exec);
await tools.workspace_create.execute({ name: "blog" }, exec);
await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/acme-api", name: "api" }, exec);
await tools.workspace_root_add.execute({ workspace: "blog", device: "pc", path: "/data/blog", name: "src", mode: "ro" }, exec);

const list = await tools.workspace_list.execute({}, exec);
console.log("1) 列出全部:", list.workspaces.map(w => `${w.name}(${w.rootCount},${w.writable ? "rw" : "ro"})`).join(" "));

const del = await tools.workspace_delete.execute({ workspace: "blog", confirm: true }, exec);
console.log("2) 删除 blog:", del.deleted, "| 目录还在设备上（这里只删信任根）");

try { await tools.workspace_delete.execute({ workspace: "acme" }, exec); }
catch (e) { console.log("3) 没给 confirm:", e.message.slice(0, 40)); }

const list2 = await tools.workspace_list.execute({}, exec);
console.log("4) 删除后:", list2.workspaces.map(w => w.name).join(" ") || "(空)");

// 原子写：目录里不应留下临时文件
const dirs = await readdir(store);
const acmeDir = dirs.find(d => d.startsWith("ws-"));
const files = await readdir(join(store, acmeDir));
console.log("5) 信任根里的文件:", files.join(", "), "| 无 .tmp 残留:", files.every(f => !f.endsWith(".tmp")));

const def = JSON.parse(await readFile(join(store, acmeDir, "workspace.json"), "utf8"));
console.log("6) 定义仍合法:", def.name, def.roots.length, "根");
await rm(store, { recursive: true, force: true });
