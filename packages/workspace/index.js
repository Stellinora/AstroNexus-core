/**
 * Workspaces: a cloud trust root listing the directories each workspace may reach.
 *
 * A workspace is not a repository and not a directory. It is a logical identity
 * plus the list of directories that identity may reach on each device. The cloud
 * keeps that list — a *trust root* — under `<storeRoot>/<workspaceId>/workspace.json`.
 * That directory holds the definition only; it is never itself an accessible root.
 *
 * This plugin deliberately imports nothing from DSH: it is a standalone package that
 * must load from `/opt/astronexus/workspace` in the cloud image and from any other
 * path in a desktop profile, where DSH's own packages are not resolvable.
 *
 * @module @astronexus/dsh-plugin-workspace
 */
import { readFile, readdir, rename, rm, mkdir, writeFile } from "node:fs/promises";
import { join, posix, resolve, win32 } from "node:path";

import { WORKSPACE_SERVICE } from "@astronexus/dsh-domain/executor/services.ts";

/** Stable Loader identity. */
const name = "astronexus-workspace";

/** Services this plugin reads. */
const inject = ["tools", "commands"];

const ROLES = ["primary", "mirror", "archive", "scratch"];
const MODES = ["ro", "rw"];

const DEFAULTS = { storeRoot: "/workspaces", tenant: "", preset: "" };

/**
 * Validate the row's raw configuration without a schema library.
 * @param raw - whatever the Loader passed.
 * @returns the effective configuration.
 */
function readConfig(raw) {
  const source = raw !== null && typeof raw === "object" ? raw : {};
  const config = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") throw new Error(`workspace config "${key}" must be a string`);
    config[key] = value.trim();
  }
  if (config.storeRoot === "") config.storeRoot = DEFAULTS.storeRoot;
  return config;
}

/** A single path segment usable as a workspace name. */
function checkedName(value) {
  const trimmed = String(value ?? "").trim();
  if (trimmed === "") throw new Error("a workspace name is required");
  if (trimmed.length > 120) throw new Error("the workspace name is too long");
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed === "." || trimmed === "..")
    throw new Error(`"${trimmed}" is not a folder name; use a single path segment`);
  return trimmed;
}

/** A path is absolute if either the POSIX or the Windows convention says so. */
function isAbsoluteOnSomeDevice(path) {
  return posix.isAbsolute(path) || win32.isAbsolute(path);
}

/** @returns the store root, created on first use. */
async function storeRoot(config) {
  const root = resolve(config.storeRoot);
  await mkdir(root, { recursive: true });
  return root;
}

/** @returns the directory holding one workspace's trust root. */
function workspaceDir(root, workspaceId) {
  return join(root, workspaceId);
}

/** @returns the definition file inside a workspace's trust root. */
function definitionFile(root, workspaceId) {
  return join(workspaceDir(root, workspaceId), "workspace.json");
}

/** @returns the definition, or undefined when absent. */
async function readDefinition(root, workspaceId) {
  try {
    return JSON.parse(await readFile(definitionFile(root, workspaceId), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error(`workspace "${workspaceId}" is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** @returns every stored definition. */
async function readAll(root) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const definition = await readDefinition(root, entry.name);
      if (definition !== undefined) found.push(definition);
    } catch {
      // A broken trust root must not hide the healthy ones.
    }
  }
  return found;
}

/** Find one definition by id, name, or a unique id prefix. */
async function requireDefinition(root, reference) {
  const wanted = String(reference ?? "").trim();
  if (wanted === "") throw new Error("pass a workspace id or name");
  const direct = await readDefinition(root, wanted);
  if (direct !== undefined) return direct;
  const all = await readAll(root);
  const byName = all.filter((entry) => entry.name === wanted);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new Error(`more than one workspace is named "${wanted}"; pass its id`);
  const byPrefix = all.filter((entry) => entry.workspaceId.startsWith(wanted));
  if (byPrefix.length === 1) return byPrefix[0];
  if (byPrefix.length > 1) throw new Error(`"${wanted}" matches several workspaces; pass more of the id`);
  const known = all.map((entry) => `${entry.name} (${entry.workspaceId.slice(0, 8)})`).join(", ");
  throw new Error(`no workspace matches "${wanted}"${known === "" ? "" : `; known: ${known}`}`);
}

/** Write one definition back to its trust root, atomically. */
async function writeDefinition(root, definition) {
  definition.updatedAt = new Date().toISOString();
  const dir = workspaceDir(root, definition.workspaceId);
  await mkdir(dir, { recursive: true });
  // Write beside the target and rename: a crash mid-write must not leave a
  // half-parsed trust root, because that file is the only record of what the
  // workspace may reach.
  const temporary = join(dir, `.workspace.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(definition, null, 2)}\n`, "utf8");
  await rename(temporary, definitionFile(root, definition.workspaceId));
  return definition;
}

/** Normalize and validate one accessible directory. */
function normalizeRoot(input) {
  const device = String(input.device ?? "").trim();
  if (device === "") throw new Error("a device is required, such as an executor id");
  if (device === "cloud")
    throw new Error("the cloud is the trust root, not an accessible directory; list the device that holds the files");
  const path = String(input.path ?? "").trim();
  if (path === "") throw new Error("a path is required");
  if (!isAbsoluteOnSomeDevice(path))
    throw new Error(`"${path}" is not an absolute path; relative paths mean different things per device`);
  const role = String(input.role ?? "primary").trim();
  if (!ROLES.includes(role)) throw new Error(`unknown role "${role}"; use one of ${ROLES.join(", ")}`);
  const mode = String(input.mode ?? "rw").trim();
  if (!MODES.includes(mode)) throw new Error(`unknown access mode "${mode}"; use ro or rw`);
  const alias = String(input.name ?? "").trim();
  if (alias !== "" && !/^[A-Za-z0-9._-]{1,64}$/.test(alias))
    throw new Error(`"${alias}" is not usable as a root name; use letters, digits, dot, dash, or underscore`);
  return { device, path, role, mode, ...(alias === "" ? {} : { name: alias }) };
}

/** Attach a root; identical (device, path) is idempotent, a reused name is a conflict. */
function attachRoot(definition, root) {
  const samePath = definition.roots.find((entry) => entry.device === root.device && entry.path === root.path);
  if (samePath !== undefined) return { changed: false, duplicate: samePath };
  if (root.name !== undefined) {
    const sameName = definition.roots.find((entry) => entry.name === root.name);
    if (sameName !== undefined)
      throw new Error(`root name "${root.name}" is already used by ${sameName.device}:${sameName.path}`);
  }
  definition.roots.push(root);
  return { changed: true, duplicate: undefined };
}

/**
 * Choose a root deterministically.
 *
 * A workspace may span several repositories, so several roots can be `primary`.
 * The caller narrows by root name, device, and access intent; when more than one
 * still matches, the first in declaration order wins and the result says so.
 */
function resolveRoot(definition, options = {}) {
  const intent = options.intent === "write" ? "write" : "read";
  const roots = definition.roots.map((root, index) => ({ root, index }));
  const byIntent = roots.filter(({ root }) => (intent === "write" ? root.mode === "rw" : true));
  const byDevice = options.device === undefined ? byIntent : byIntent.filter(({ root }) => root.device === options.device);
  const byName = options.name === undefined ? byDevice : byDevice.filter(({ root }) => root.name === options.name);
  if (byName.length === 0) {
    const reason = byIntent.length === 0 ? (intent === "write" ? "no writable root" : "no roots") : "nothing matched the filters";
    return { ok: false, reason, intent, root: undefined, candidates: [] };
  }
  byName.sort((a, b) => a.index - b.index);
  const candidates = byName.map(({ root }) => `${root.name ?? root.path} (${root.device}:${root.path})`);
  return { ok: true, intent, root: byName[0].root, ambiguous: byName.length > 1, candidates };
}

/** @returns a compact view of a root for tool output. */
function publicRoot(root) {
  return {
    device: root.device,
    path: root.path,
    role: root.role,
    mode: root.mode,
    ...(root.name === undefined ? {} : { name: root.name }),
  };
}

/** Build a filesystem-safe, stable-looking workspace id. */
function newWorkspaceId() {
  return `ws-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** JSON Schema for one root entry. */
const ROOT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["device", "path", "role", "mode"],
  properties: {
    device: { type: "string" },
    path: { type: "string" },
    role: { type: "string" },
    mode: { type: "string" },
    name: { type: "string" },
  },
};

/** JSON Schema for an array of roots. */
const ROOTS_SCHEMA = { type: "array", items: ROOT_SCHEMA };

/**
 * Register the tools and the commands.
 * @param ctx - context carrying tools and commands.
 * @param rawConfig - the row's configuration, validated here.
 */
function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig);

  /**
   * Read-only handle for sibling plugins (the communicator asks "which directory is this
   * workspace pointing at, on which device").
   *
   * Deliberately read-only: writing the trust root stays behind the `workspace_*` tools, so a
   * sibling cannot change what a workspace may reach as a side effect of asking about it.
   */
  const service = {
    resolve: async (reference, options = {}) => {
      const root = await storeRoot(config);
      const definition = await requireDefinition(root, reference);
      const intent = options.intent === "write" ? "write" : "read";
      const picked = resolveRoot(definition, {
        intent,
        ...(options.device === undefined ? {} : { device: options.device }),
        ...(options.name === undefined ? {} : { name: options.name }),
      });
      if (!picked.ok) {
        return { ok: false, intent, reason: picked.reason, candidates: picked.candidates };
      }
      return {
        ok: true,
        intent,
        root: publicRoot(picked.root),
        workspaceId: definition.workspaceId,
        workspaceName: definition.name,
        ambiguous: picked.ambiguous,
        candidates: picked.candidates,
      };
    },
    list: async () => {
      const root = await storeRoot(config);
      const all = await readAll(root);
      return all.map((definition) => ({
        workspaceId: definition.workspaceId,
        name: definition.name,
        rootCount: definition.roots.length,
      }));
    },
  };
  // A minimal host (a test harness, or an embedder) may have no service registry; the tools
  // still work, only siblings lose the read handle.
  if (typeof ctx.provide === "function") {
    ctx.effect(() => ctx.provide(WORKSPACE_SERVICE, service));
  }

  ctx.tools.register({
    name: "workspace_create",
    description:
      "Create a workspace trust root. A workspace is an identity plus the directories it may reach on each device; the cloud directory stores that list and is not itself an accessible directory. Add reachable directories with workspace_root_add.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        name: { type: "string", description: "Workspace name, a single path segment such as \"acme\"." },
        tenant: { type: "string", description: "Owner of the workspace. Defaults to the plugin's tenant." },
        preset: { type: "string", description: "Tool preset for sessions opened in this workspace." },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["workspaceId", "name", "trustRoot", "created", "roots"],
        properties: {
          workspaceId: { type: "string" },
          name: { type: "string" },
          trustRoot: { type: "string" },
          created: { type: "boolean" },
          roots: ROOTS_SCHEMA,
        },
      },
      render: (_args, value) => [
        { type: "text", text: `${value.created ? "Created" : "Reused"} workspace ${value.name}; trust root ${value.trustRoot}` },
      ],
    },
    async execute(args, exec) {
      exec.signal?.throwIfAborted?.();
      const label = checkedName(args.name);
      const root = await storeRoot(config);
      const all = await readAll(root);
      const existing = all.find((entry) => entry.name === label);
      if (existing !== undefined) {
        return {
          workspaceId: existing.workspaceId,
          name: existing.name,
          trustRoot: workspaceDir(root, existing.workspaceId),
          created: false,
          roots: existing.roots.map(publicRoot),
        };
      }
      const definition = {
        version: 1,
        workspaceId: newWorkspaceId(),
        name: label,
        tenant: (args.tenant ?? config.tenant).trim(),
        preset: (args.preset ?? config.preset).trim(),
        roots: [],
        createdAt: new Date().toISOString(),
      };
      await writeDefinition(root, definition);
      return {
        workspaceId: definition.workspaceId,
        name: definition.name,
        trustRoot: workspaceDir(root, definition.workspaceId),
        created: true,
        roots: [],
      };
    },
  });

  ctx.tools.register({
    name: "workspace_root_add",
    description:
      "Record a directory that a workspace may reach on a device. The directory stays where it is; this only adds it to the workspace's trusted list. The same directory added twice is a no-op; reusing a root name for a different directory is rejected.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["workspace", "device", "path"],
      properties: {
        workspace: { type: "string", description: "Workspace id, name, or unique id prefix." },
        device: { type: "string", description: "Device id that holds the directory." },
        path: { type: "string", description: "Absolute path on that device; POSIX or Windows form." },
        name: { type: "string", description: "Root alias, unique within the workspace, such as \"api\" or \"web\"." },
        role: { type: "string", description: "primary (default), mirror, archive, or scratch." },
        mode: { type: "string", description: "rw (default) or ro." },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["workspaceId", "changed", "rootCount"],
        properties: {
          workspaceId: { type: "string" },
          changed: { type: "boolean" },
          rootCount: { type: "integer" },
        },
      },
      render: (_args, value) => [
        { type: "text", text: `${value.changed ? "Added" : "Already recorded"}; the workspace now reaches ${value.rootCount} directories` },
      ],
    },
    async execute(args, exec) {
      exec.signal?.throwIfAborted?.();
      const root = await storeRoot(config);
      const definition = await requireDefinition(root, args.workspace);
      const entry = normalizeRoot(args);
      const { changed } = attachRoot(definition, entry);
      if (changed) await writeDefinition(root, definition);
      return { workspaceId: definition.workspaceId, changed, rootCount: definition.roots.length };
    },
  });

  ctx.tools.register({
    name: "workspace_roots",
    description:
      "Show a workspace: its trust root, the directories it may reach, and which directory would be chosen for reading and for writing under the given filters. When several match, the choice is flagged as arbitrary.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["workspace"],
      properties: {
        workspace: { type: "string", description: "Workspace id, name, or unique id prefix." },
        name: { type: "string", description: "Restrict selection to this root alias." },
        device: { type: "string", description: "Restrict selection to this device." },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["workspaceId", "name", "trustRoot", "roots", "arbitrary"],
        properties: {
          workspaceId: { type: "string" },
          name: { type: "string" },
          tenant: { type: "string" },
          preset: { type: "string" },
          trustRoot: { type: "string" },
          roots: ROOTS_SCHEMA,
          readTarget: { type: "string" },
          writeTarget: { type: "string" },
          arbitrary: { type: "boolean" },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text:
            `${value.name} — ${value.roots.length} reachable directories\n` +
            value.roots.map((entry) => `  ${entry.name ?? "-"}  ${entry.role}/${entry.mode}  ${entry.device}:${entry.path}`).join("\n"),
        },
      ],
    },
    async execute(args, exec) {
      exec.signal?.throwIfAborted?.();
      const root = await storeRoot(config);
      const definition = await requireDefinition(root, args.workspace);
      const filter = { name: args.name, device: args.device };
      const read = resolveRoot(definition, { intent: "read", ...filter });
      const write = resolveRoot(definition, { intent: "write", ...filter });
      const target = (result) => (result.ok ? `${result.root.device}:${result.root.path}` : undefined);
      return {
        workspaceId: definition.workspaceId,
        name: definition.name,
        ...(definition.tenant === "" ? {} : { tenant: definition.tenant }),
        ...(definition.preset === "" ? {} : { preset: definition.preset }),
        trustRoot: workspaceDir(root, definition.workspaceId),
        roots: definition.roots.map(publicRoot),
        ...(target(read) === undefined ? {} : { readTarget: target(read) }),
        ...(target(write) === undefined ? {} : { writeTarget: target(write) }),
        arbitrary: Boolean(read.ambiguous || write.ambiguous),
      };
    },
  });

  ctx.tools.register({
    name: "workspace_root_remove",
    description: "Remove one directory from a workspace's reachable list, by root name or by device and path.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["workspace"],
      properties: {
        workspace: { type: "string", description: "Workspace id, name, or unique id prefix." },
        name: { type: "string", description: "Root alias to remove." },
        device: { type: "string", description: "Device of the root to remove; use together with path." },
        path: { type: "string", description: "Path of the root to remove; use together with device." },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["workspaceId", "removed", "rootCount"],
        properties: {
          workspaceId: { type: "string" },
          removed: { type: "boolean" },
          rootCount: { type: "integer" },
        },
      },
      render: (_args, value) => [
        { type: "text", text: `${value.removed ? "Removed" : "No such root"}; ${value.rootCount} directories remain` },
      ],
    },
    async execute(args, exec) {
      exec.signal?.throwIfAborted?.();
      const root = await storeRoot(config);
      const definition = await requireDefinition(root, args.workspace);
      const before = definition.roots.length;
      definition.roots = definition.roots.filter((entry) => {
        if (args.name !== undefined && entry.name === args.name) return false;
        if (args.device !== undefined && args.path !== undefined && entry.device === args.device && entry.path === args.path) return false;
        return true;
      });
      const removed = definition.roots.length !== before;
      if (removed) await writeDefinition(root, definition);
      return { workspaceId: definition.workspaceId, removed, rootCount: definition.roots.length };
    },
  });

  ctx.tools.register({
    name: "workspace_list",
    description:
      "List every workspace in the trust store with its directory count and whether it has a writable directory. Use it before asking the user which workspace to work in.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["storeRoot", "workspaces"],
        properties: {
          storeRoot: { type: "string" },
          workspaces: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["workspaceId", "name", "rootCount", "writable"],
              properties: {
                workspaceId: { type: "string" },
                name: { type: "string" },
                tenant: { type: "string" },
                rootCount: { type: "integer" },
                writable: { type: "boolean" },
              },
            },
          },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text:
            value.workspaces.length === 0
              ? "No workspaces yet."
              : value.workspaces.map((entry) => `${entry.name}  ${entry.rootCount} dirs  ${entry.writable ? "writable" : "read-only"}`).join("\n"),
        },
      ],
    },
    async execute(_args, exec) {
      exec.signal?.throwIfAborted?.();
      const root = await storeRoot(config);
      const all = await readAll(root);
      return {
        storeRoot: root,
        workspaces: all
          .map((definition) => ({
            workspaceId: definition.workspaceId,
            name: definition.name,
            ...(definition.tenant === "" ? {} : { tenant: definition.tenant }),
            rootCount: definition.roots.length,
            writable: definition.roots.some((entry) => entry.mode === "rw"),
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    },
  });

  ctx.tools.register({
    name: "workspace_delete",
    description:
      "Delete a workspace's trust root. This removes the record of which directories it may reach; it never touches the directories on the devices. Requires confirm: true.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["workspace", "confirm"],
      properties: {
        workspace: { type: "string", description: "Workspace id, name, or unique id prefix." },
        confirm: { type: "boolean", description: "Must be true; deletion is not reversible." },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["workspaceId", "name", "trustRoot", "deleted"],
        properties: {
          workspaceId: { type: "string" },
          name: { type: "string" },
          trustRoot: { type: "string" },
          deleted: { type: "boolean" },
        },
      },
      render: (_args, value) => [
        { type: "text", text: `${value.deleted ? "Deleted" : "Not deleted"} ${value.name}; device directories were left untouched` },
      ],
    },
    async execute(args, exec) {
      exec.signal?.throwIfAborted?.();
      if (args.confirm !== true) throw new Error("pass confirm: true to delete a workspace");
      const root = await storeRoot(config);
      const definition = await requireDefinition(root, args.workspace);
      const dir = workspaceDir(root, definition.workspaceId);
      await rm(dir, { recursive: true, force: true });
      return { workspaceId: definition.workspaceId, name: definition.name, trustRoot: dir, deleted: true };
    },
  });

  ctx.effect(
    () =>
      ctx.commands.register({
        name: "ws-new",
        description: "Create a workspace trust root from a name: /ws-new <name>",
        handler: async (invocation) => {
          const label = invocation.rawInput.trim();
          if (label === "") return { kind: "error", text: "Usage: /ws-new <name>" };
          try {
            const root = await storeRoot(config);
            const existing = (await readAll(root)).find((entry) => entry.name === label);
            if (existing !== undefined) {
              return {
                kind: "success",
                text: `Workspace ${existing.name} already exists (${existing.workspaceId}); ${existing.roots.length} directories`,
              };
            }
            const definition = {
              version: 1,
              workspaceId: newWorkspaceId(),
              name: checkedName(label),
              tenant: config.tenant,
              preset: config.preset,
              roots: [],
              createdAt: new Date().toISOString(),
            };
            await writeDefinition(root, definition);
            return {
              kind: "success",
              text: `Created workspace ${definition.name} (${definition.workspaceId}); add directories with /ws-root ${definition.name} add <device>:<path>`,
            };
          } catch (error) {
            return { kind: "error", text: `${error instanceof Error ? error.message : String(error)}` };
          }
        },
      }),
    "workspace /ws-new",
  );

  ctx.effect(
    () =>
      ctx.commands.register({
        name: "ws-root",
        description: "Workspace reachable directories: /ws-root <workspace> | /ws-root <workspace> add <device>:<path> [rw|ro] [role] [name]",
        handler: async (invocation) => {
          const parts = invocation.rawInput.trim().split(/\s+/).filter(Boolean);
          try {
            const root = await storeRoot(config);
            if (parts.length === 0) throw new Error("Usage: /ws-root <workspace> [add <device>:<path> [rw|ro] [role] [name]]");
            const definition = await requireDefinition(root, parts[0]);
            if (parts.length === 1) {
              if (definition.roots.length === 0) return { kind: "success", text: `${definition.name}: no reachable directories yet` };
              const list = definition.roots
                .map((entry) => `  ${entry.name ?? "-"}  ${entry.role}/${entry.mode}  ${entry.device}:${entry.path}`)
                .join("\n");
              return { kind: "success", text: `${definition.name} (${definition.roots.length})\n${list}` };
            }
            if (parts[1] !== "add") throw new Error("Usage: /ws-root <workspace> add <device>:<path> [rw|ro] [role] [name]");
            const location = parts[2] ?? "";
            const separator = location.indexOf(":");
            if (separator <= 0) throw new Error("expect device:path, for example lenovo:/srv/acme-api");
            const entry = normalizeRoot({
              device: location.slice(0, separator),
              path: location.slice(separator + 1),
              mode: parts[3],
              role: parts[4],
              name: parts[5],
            });
            const { changed } = attachRoot(definition, entry);
            if (changed) await writeDefinition(root, definition);
            return {
              kind: "success",
              text: `${changed ? "Added" : "Already recorded"} ${entry.device}:${entry.path}; ${definition.roots.length} directories`,
            };
          } catch (error) {
            return { kind: "error", text: `${error instanceof Error ? error.message : String(error)}` };
          }
        },
      }),
    "workspace /ws-root",
  );
}

export { apply, inject, name, resolveRoot, readConfig };
