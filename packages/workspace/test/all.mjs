import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, resolveRoot } from "../index.js";

const store = await mkdtemp(join(tmpdir(), "ws-"));
const tools = {}, cmds = {}, provided = {};
apply({
  tools: { register: (t) => { tools[t.name] = t; return () => {}; } },
  commands: { register: (c) => { cmds[c.name] = c; return () => {}; } },
  effect: (fn) => fn() ?? (() => {}),
  provide: (name, value) => { provided[name] = value; },
}, { storeRoot: store, tenant: "polaris", preset: "standard" });
const exec = { signal: { throwIfAborted() {} } };
let failures = 0;
const check = (label, cond, detail = "") => { if (!cond) { failures++; console.log("✗", label, detail); } else console.log("✓", label); };

const w = await tools.workspace_create.execute({ name: "acme" }, exec);
check("建工作区", w.created && w.roots.length === 0, JSON.stringify(w.trustRoot));
const w2 = await tools.workspace_create.execute({ name: "acme" }, exec);
check("重名复用", w2.created === false && w2.workspaceId === w.workspaceId);

const a = await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/acme-api", name: "api" }, exec);
const b = await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/acme-web", name: "web" }, exec);
check("同设备两个仓库目录都是 primary", a.changed && b.changed && b.rootCount === 2);
check("Windows 路径可挂", (await tools.workspace_root_add.execute({ workspace: "acme", device: "pc", path: "D:\\code\\w", name: "w-pc", role: "mirror", mode: "ro" }, exec)).changed);
check("同路径重复挂幂等", (await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/acme-api" }, exec)).changed === false);

let denied = "";
try { await tools.workspace_root_add.execute({ workspace: "acme", device: "cloud", path: "/workspaces/acme" }, exec); } catch (e) { denied = e.message; }
check("云端不能当可访问目录", denied.includes("trust root"));
let conflict = "";
try { await tools.workspace_root_add.execute({ workspace: "acme", device: "lenovo", path: "/srv/other", name: "api" }, exec); } catch (e) { conflict = e.message; }
check("别名冲突被拒", conflict.includes("already used"));
let relative = "";
try { await tools.workspace_root_add.execute({ workspace: "acme", device: "pc", path: "rel/x" }, exec); } catch (e) { relative = e.message; }
check("相对路径被拒", relative.includes("not an absolute path"));

const r = await tools.workspace_roots.execute({ workspace: "acme" }, exec);
check("全量选目录", r.roots.length === 3 && r.arbitrary === true, `read=${r.readTarget}`);
const rApi = await tools.workspace_roots.execute({ workspace: "acme", name: "api" }, exec);
check("按别名选中且不任意", rApi.readTarget === "lenovo:/srv/acme-api" && rApi.arbitrary === false);
const rPc = await tools.workspace_roots.execute({ workspace: "acme", device: "pc" }, exec);
check("ro 设备无写目标", rPc.writeTarget === undefined);

const list = await tools.workspace_list.execute({}, exec);
check("列出全部", list.workspaces.length === 1 && list.workspaces[0].rootCount === 3);

const removed = await tools.workspace_root_remove.execute({ workspace: "acme", name: "w-pc" }, exec);
check("移除一个", removed.removed && removed.rootCount === 2);

check("命令注册", Object.keys(cmds).sort().join(",") === "ws-new,ws-root", Object.keys(cmds).join(","));
check("/ws-new 建包", (await cmds["ws-new"].handler({ rawInput: "blog" })).kind === "success");
check("/ws-new 重名", (await cmds["ws-new"].handler({ rawInput: "blog" })).text.includes("already exists"));
check("/ws-root 列目录", (await cmds["ws-root"].handler({ rawInput: "acme" })).text.includes("api"));
check("/ws-root 无参报用法", (await cmds["ws-root"].handler({ rawInput: "" })).kind === "error");

const del = await tools.workspace_delete.execute({ workspace: "blog", confirm: true }, exec);
check("删除工作区", del.deleted);
let noConfirm = "";
try { await tools.workspace_delete.execute({ workspace: "acme" }, exec); } catch (e) { noConfirm = e.message; }
check("删除需 confirm", noConfirm.includes("confirm"));

const def = JSON.parse(await readFile(join(store, w.workspaceId, "workspace.json"), "utf8"));
check("磁盘定义正确", def.roots.length === 2 && def.tenant === "polaris");
const leftovers = (await readdir(join(store, w.workspaceId))).filter((f) => f.endsWith(".tmp"));
check("无临时文件残留", leftovers.length === 0);

check("resolveRoot 导出可用", resolveRoot(def, { intent: "write" }).ok === true);

// 兄弟插件用的只读服务：communicator 靠它把「工作区 + 别名」翻译成 (device, path)
const svc = provided.astronexusWorkspaces;
check("提供 astronexusWorkspaces 服务", svc !== undefined && typeof svc.resolve === "function");
const picked = await svc.resolve("acme", { name: "api" });
check("服务能按别名选中设备目录",
  picked.ok === true && picked.root.device === "lenovo" && picked.root.path === "/srv/acme-api",
  JSON.stringify(picked));
const missing = await svc.resolve("acme", { name: "nope" });
check("服务对不存在的别名报 no-root 而不是抛错",
  missing.ok === false && typeof missing.reason === "string", JSON.stringify(missing));
const listed = await svc.list();
check("服务能列出工作区", listed.length === 1 && listed[0].name === "acme" && listed[0].rootCount === 2, JSON.stringify(listed));

await rm(store, { recursive: true, force: true });
console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
