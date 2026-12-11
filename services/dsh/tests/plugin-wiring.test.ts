import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

/**
 * Wiring check: every `inject` name in the composed profiles must be provided by one of our
 * plugins, or come from DSH itself.
 *
 * This exists because of a real bug: `executor/acp` injected `astronexus` long after that service
 * had moved, and nothing failed — a plugin whose `inject` cannot be satisfied simply never
 * activates, silently. A string in two places needs a check, or it drifts.
 */

const ROOT = new URL("../../../", import.meta.url).pathname;

/**
 * Services provided by DSH's own plugins, not by us, so they cannot be discovered from our source.
 * Extend this list when a plugin starts depending on another DSH service — the check is only as
 * good as this table.
 */
const DSH_SERVICES = [
  "agentDefaultModel", // 默认模型解析
  "approval", // 人工审批
  "commands", // 斜杠命令
  "llm", // 模型调用
  "systemPrompt", // 提示词上下文
  "tools", // 工具注册
  "webServer", // HTTP 路由（只有 Web profile 有）
];

/** The patch files that make up our profiles, most specific first. */
const PATCH_FILES = [
  "services/dsh/bundle/cordis.patch.yml",
  "services/dsh/profile/cordis.patch.yml",
  "services/dsh/profile-web/cordis.patch.yml",
  "services/dsh/profile-worker/cordis.patch.yml",
  "services/dsh/profile-worker-acp/cordis.patch.yml",
];

interface Row {
  readonly id: string;
  readonly name: string | undefined;
  readonly disabled: boolean;
  readonly file: string;
}

interface PackageInfo {
  readonly dir: string;
  readonly exports: Readonly<Record<string, string>>;
}

/**
 * Read `- id:` / `name:` / `disabled:` rows out of a Cordis patch, ignoring commented-out ones.
 * @param patch - the YAML text.
 * @param file - path, for error messages.
 * @returns the rows in file order.
 */
function parseRows(patch: string, file: string): Row[] {
  const rows: Row[] = [];
  let current: { id: string; name?: string; disabled: boolean } | undefined;
  const flush = () => {
    if (current) rows.push({ id: current.id, name: current.name, disabled: current.disabled, file });
    current = undefined;
  };
  for (const raw of patch.split("\n")) {
    const line = raw.trimEnd();
    if (line.trim().startsWith("#")) continue; // a commented row is not composed
    const id = /^\s*-\s+id:\s*(\S+)\s*$/.exec(line);
    if (id) {
      flush();
      current = { id: id[1] ?? "", disabled: false };
      continue;
    }
    if (!current) continue;
    const name = /^\s+name:\s*'?([^'\s]+)'?\s*$/.exec(line);
    if (name !== null && name[1] !== undefined) {
      current.name = name[1];
      continue;
    }
    if (/^\s+disabled:\s*true\s*$/.test(line)) current.disabled = true;
  }
  flush();
  return rows;
}

/** Every `packages/*` package plus the bundle, keyed by package name. */
function readPackages(): Map<string, PackageInfo> {
  const packages = new Map<string, PackageInfo>();
  const add = (dir: string) => {
    const manifest = join(ROOT, dir, "package.json");
    if (!existsSync(manifest)) return;
    const parsed = JSON.parse(readFileSync(manifest, "utf8")) as {
      name?: string;
      exports?: Record<string, string> | string;
    };
    if (parsed.name === undefined) return;
    const exportsMap =
      typeof parsed.exports === "string"
        ? { ".": parsed.exports }
        : (parsed.exports ?? { ".": "./index.js" });
    packages.set(parsed.name, { dir: join(ROOT, dir), exports: exportsMap });
  };
  for (const entry of readdirSync(join(ROOT, "packages"), { withFileTypes: true })) {
    if (entry.isDirectory()) add(`packages/${entry.name}`);
  }
  add("services/dsh/bundle");
  return packages;
}

/**
 * The file a patch row's `name` points at, via the package's own `exports`.
 * @param name - module specifier from the patch.
 * @param packages - package registry.
 * @returns an absolute path, or undefined when the package or subpath is unknown.
 */
function resolveEntry(name: string, packages: Map<string, PackageInfo>): string | undefined {
  const parts = name.split("/");
  const packageName = name.startsWith("@") ? `${parts[0]}/${parts[1]}` : (parts[0] ?? "");
  const subpath = name.slice(packageName.length);
  const info = packages.get(packageName);
  if (!info) return undefined;
  const key = subpath === "" ? "." : `.${subpath}`;
  const target = info.exports[key];
  return target === undefined ? undefined : join(info.dir, target);
}

/** The service names a plugin provides, read from its source (there is no static declaration). */
function providesOf(source: string, constants: ReadonlyMap<string, string>): string[] {
  const names: string[] = [];
  for (const match of source.matchAll(/ctx\.provide\(\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))/g)) {
    const literal = match[1] ?? match[2];
    if (literal !== undefined) {
      names.push(literal);
      continue;
    }
    // Provided through one of the shared constants: resolve it rather than guess.
    const constant = match[3] === undefined ? undefined : constants.get(match[3]);
    if (constant !== undefined) names.push(constant);
  }
  return names;
}

/** `export const NAME = "value";` pairs from the shared service module. */
function readServiceConstants(): Map<string, string> {
  const source = readFileSync(join(ROOT, "packages/domain/executor/services.ts"), "utf8");
  const constants = new Map<string, string>();
  for (const match of source.matchAll(/export const ([A-Z_]+) = "([^"]+)";/g)) {
    if (match[1] !== undefined && match[2] !== undefined) constants.set(match[1], match[2]);
  }
  return constants;
}

/**
 * Every plugin entry in the tree, mounted or not.
 *
 * Scanning the source rather than the patch is what makes this cover a plugin that is written
 * but not composed yet: `executor/acp` was mounted nowhere, so a composed-rows-only check would
 * never look at it — and it was exactly the plugin whose inject had gone stale.
 * @returns absolute paths of files that declare an `astronexus-` plugin name.
 */
function discoverPluginEntries(): string[] {
  const entries: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "tests" || entry.name === "test") continue;
        walk(path);
        continue;
      }
      if (entry.name !== "index.js") continue;
      const source = readFileSync(path, "utf8");
      // Both forms exist in this tree: `export const name = ...` and `const name = ...` plus a
      // trailing `export { ... name }`.
      if (/^(?:export )?const name = "astronexus[-.]/m.test(source)) entries.push(path);
    }
  };
  walk(join(ROOT, "packages"));
  walk(join(ROOT, "services/dsh/bundle/src"));
  return entries.sort();
}

/** A failing `inject` name, with the row that declares it. */
interface Violation {
  readonly row: string;
  readonly service: string;
  readonly file: string;
}

/**
 * The check itself, extracted so it can be tested against a synthetic failure.
 * @param rows - composed rows that belong to us, with the services each one injects.
 * @param provided - every service name some composed plugin provides, plus DSH's own.
 * @returns the injects nobody satisfies.
 */
function findDanglingInjects(
  rows: readonly { id: string; file: string; injects: readonly string[] }[],
  provided: ReadonlySet<string>,
): Violation[] {
  const violations: Violation[] = [];
  for (const row of rows) {
    for (const service of row.injects) {
      if (!provided.has(service)) violations.push({ row: row.id, service, file: row.file });
    }
  }
  return violations;
}

test("every plugin in the tree has satisfiable injects", async () => {
  const constants = readServiceConstants();
  const entries = discoverPluginEntries();
  assert.ok(entries.length >= 6, `只找到 ${entries.length} 个插件入口，扫描规则坏了`);

  const plugins: { id: string; file: string; injects: readonly string[]; provides: readonly string[] }[] = [];
  const provided = new Set<string>(DSH_SERVICES);
  for (const entry of entries) {
    const module = (await import(pathToFileURL(entry).href)) as {
      inject?: readonly string[];
      name?: string;
    };
    // Our provide calls go through the shared constants, so resolve identifiers instead of
    // looking only for string literals.
    const provides = providesOf(readFileSync(entry, "utf8"), constants);
    for (const name of provides) provided.add(name);
    plugins.push({
      id: module.name ?? entry.replace(ROOT, ""),
      file: entry.replace(ROOT, ""),
      injects: module.inject ?? [],
      provides,
    });
  }

  const violations = findDanglingInjects(plugins, provided);
  assert.deepEqual(
    violations.map((violation) => `${violation.file}: ${violation.row} injects "${violation.service}"`),
    [],
    "有插件 inject 了没人提供的服务——它不会激活，也不会报错",
  );
});

test("every composed row names a module that actually exists", () => {
  const packages = readPackages();
  const unresolved: string[] = [];
  let composed = 0;
  for (const file of PATCH_FILES) {
    const path = join(ROOT, file);
    if (!existsSync(path)) continue;
    for (const row of parseRows(readFileSync(path, "utf8"), file)) {
      if (row.name === undefined || !row.name.startsWith("@astronexus/")) continue;
      composed += 1;
      if (resolveEntry(row.name, packages) === undefined) {
        unresolved.push(`${file}: ${row.id} → ${row.name}`);
      }
    }
  }
  assert.ok(composed > 0, "一个我们自己的插件行都没读到，测试本身失效了");
  assert.deepEqual(unresolved, [], `组合里的行解析不到模块（拼写错了就永远不激活）：\n${unresolved.join("\n")}`);
});

test("the check actually fails on a dangling inject", () => {
  // A self-test: without this, a check that can never fail would look green forever.
  const violations = findDanglingInjects(
    [{ id: "astronexus-orphan", file: "synthetic.yml", injects: ["astronexusNobodyProvides"] }],
    new Set(["tools"]),
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.service, "astronexusNobodyProvides");
});

test("provide/consume share one name definition", () => {
  // The names live in domain, so the two sides cannot drift apart silently.
  const constants = readServiceConstants();
  assert.equal(constants.get("GATEWAY_SERVICE"), "astronexusGateway");
  assert.equal(constants.get("MEMORY_SERVICE"), "astronexusMemory");
  const gateway = readFileSync(join(ROOT, "packages/gateway/index.js"), "utf8");
  assert.match(gateway, /ctx\.provide\(GATEWAY_SERVICE, service\)/);
  const orchestrate = readFileSync(join(ROOT, "services/dsh/bundle/src/orchestrate/index.js"), "utf8");
  assert.match(orchestrate, /readGatewayService\(ctx\)/);
  const memory = readFileSync(join(ROOT, "services/dsh/bundle/src/memory/index.js"), "utf8");
  assert.match(memory, /ctx\.provide\(MEMORY_SERVICE, memoryService\)/);
});
