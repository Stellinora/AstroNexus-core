/**
 * Cloud-hosted workspaces with multiple device roots.
 *
 * A workspace is a logical identity. The cloud gives it an automatically created
 * directory as its default root, and the user attaches directories from other
 * devices as additional accessible roots. See docs/25-工作区落地.md.
 *
 * @module @astronexus/dsh-plugin-workspace-cloud
 */
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve, win32 } from "node:path";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";

/** Stable Loader identity. */
const name = "astronexus-workspace-cloud";

/** Services this plugin reads. */
const inject = ["tools", "commands", "workspaceRegistry"];

const ROLES = ["primary", "mirror", "scratch", "archive"];
const MODES = ["ro", "rw"];

const Config = z.object({
  cloudRoot: z
    .string()
    .description("Directory that hosts every workspace. Created when missing; falls back to <home>/workspaces when the preferred path is not writable.")
    .default("/workspaces"),
  defaultRole: z
    .string()
    .description("Role of the cloud root created with a new workspace: primary, mirror, scratch, or archive.")
    .default("scratch"),
  defaultMode: z
    .string()
    .description("Access mode of the cloud root created with a new workspace: ro or rw.")
    .default("rw"),
});

/**
 * One path segment usable as a directory name.
 * @param value - caller-supplied name.
 * @returns the trimmed name.
 */
function checkedName(value) {
  const trimmed = String(value ?? "").trim();
  if (trimmed === "") throw new Error("a workspace name is required");
  if (trimmed.length > 120) throw new Error("the workspace name is too long");
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed === "." || trimmed === "..")
    throw new Error(`"${trimmed}" is not a folder name; use a single path segment`);
  return trimmed;
}

/**
 * Resolve the directory that hosts workspaces, creating it on first use.
 * @param config - row configuration.
 * @returns the absolute hosting root.
 */
async function hostingRoot(config) {
  const preferred = resolve(config.cloudRoot.trim() === "" ? "/workspaces" : config.cloudRoot);
  try {
    await mkdir(preferred, { recursive: true });
    return preferred;
  } catch (error) {
    if (preferred === resolve("/workspaces")) {
      const fallback = join(homedir(), "workspaces");
      await mkdir(fallback, { recursive: true });
      return fallback;
    }
    throw new Error(`cannot use "${preferred}" as the workspace root: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** @returns the definition path for a workspace id. */
function definitionPath(root, workspaceId) {
  return join(root, `${workspaceId}.json`);
}

/**
 * Read one definition.
 * @returns the definition, or undefined when absent.
 */
async function readDefinition(root, workspaceId) {
  try {
    return JSON.parse(await readFile(definitionPath(root, workspaceId), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error(`workspace definition for "${workspaceId}" is unreadable: ${error instanceof Error ? error.message : String(error)}`);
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
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      found.push(JSON.parse(await readFile(join(root, entry.name), "utf8")));
    } catch {
      // A hand-edited or partial file must not take the whole listing down.
    }
  }
  return found;
}

/**
 * Find one definition by workspace id or by name.
 * @param root - hosting root.
 * @param reference - workspace id or name.
 * @returns the definition.
 */
async function requireDefinition(root, reference) {
  const wanted = String(reference ?? "").trim();
  if (wanted === "") throw new Error("pass a workspace id or name");
  const direct = await readDefinition(root, wanted);
  if (direct !== undefined) return direct;
  const all = await readAll(root);
  const byName = all.find((entry) => entry.name === wanted);
  if (byName !== undefined) return byName;
  const byPrefix = all.filter((entry) => entry.workspaceId.startsWith(wanted));
  if (byPrefix.length === 1) return byPrefix[0];
  throw new Error(`no workspace matches "${wanted}"`);
}

/** @returns the definition written to disk. */
async function writeDefinition(root, definition) {
  definition.updatedAt = new Date().toISOString();
  await writeFile(definitionPath(root, definition.workspaceId), `${JSON.stringify(definition, null, 2)}\n`, "utf8");
  return definition;
}

/**
 * Validate and normalize a root entry.
 * @param input - role/mode/device/path as supplied.
 * @param defaults - fallback role and mode.
 * @returns the normalized root.
 */
function normalizeRoot(input, defaults) {
  const device = String(input.device ?? "").trim();
  if (device === "") throw new Error("a device is required, such as cloud or an executor id");
  const path = String(input.path ?? "").trim();
  if (path === "") throw new Error("a path is required");
  // Roots live on different devices, so a POSIX-absolute path and a Windows drive path
  // are both valid — and `path` here is the plugin's own host, which may disagree with
  // the device that owns the directory.
  const absolute = isAbsolute(path) || posix.isAbsolute(path) || win32.isAbsolute(path);
  if (!absolute) throw new Error(`"${path}" is not an absolute path; relative paths mean different things per device`);
  const role = String(input.role ?? defaults.role).trim();
  if (!ROLES.includes(role)) throw new Error(`unknown role "${role}"; use one of ${ROLES.join(", ")}`);
  const mode = String(input.mode ?? defaults.mode).trim();
  if (!MODES.includes(mode)) throw new Error(`unknown access mode "${mode}"; use ro or rw`);
  return { device, path, role, mode, addedAt: new Date().toISOString() };
}

/**
 * Attach a root, enforcing the invariants in docs/25 §不变量.
 * @returns the updated definition and whether anything changed.
 */
function attachRoot(definition, root, { allowDuplicate = false } = {}) {
  const duplicate = definition.roots.find((entry) => entry.device === root.device && entry.path === root.path);
  if (duplicate !== undefined) {
    if (!allowDuplicate) return { definition, changed: false, duplicate: duplicate };
    return { definition, changed: false, duplicate };
  }
  if (root.role === "primary") {
    const existing = definition.roots.find((entry) => entry.role === "primary");
    if (existing !== undefined)
      throw new Error(`this workspace already has a primary root (${existing.device}:${existing.path}); exactly one is allowed`);
  }
  definition.roots.push(root);
  return { definition, changed: true, duplicate: undefined };
}

/**
 * Pick a root deterministically, per docs/25 §选择根.
 * @param definition - workspace definition.
 * @param options - write intent and an optional device allowlist.
 * @returns the chosen root plus the candidates that were considered.
 */
function resolveRoot(definition, options = {}) {
  const intent = options.intent === "write" ? "write" : "read";
  const devices = Array.isArray(options.devices) && options.devices.length > 0 ? new Set(options.devices) : undefined;
  const considered = definition.roots
    .map((root, index) => ({ root, index }))
    .filter(({ root }) => (intent === "write" ? root.mode === "rw" : true))
    .filter(({ root }) => (devices === undefined ? true : devices.has(root.device)));
  if (considered.length === 0) {
    const reason = intent === "write" ? "no writable root" : "no root";
    return { ok: false, reason, intent, root: undefined };
  }
  const rank = (root) => {
    if (root.role === "primary") return 0;
    if (root.role === "scratch") return 1;
    if (root.role === "mirror") return 2;
    return 3;
  };
  considered.sort((a, b) => rank(a.root) - rank(b.root) || a.index - b.index);
  return { ok: true, intent, root: considered[0].root };
}

/**
 * Register the tools and the slash command.
 * @param ctx - context carrying tools, commands, and the workspace registry.
 * @param config - validated row configuration.
 */
function apply(ctx, config) {
  const defaults = { role: config.defaultRole, mode: config.defaultMode };

  ctx.tools.register(
    defineTool({
      name: "workspace_provision",
      description:
        "Create a workspace with a cloud-hosted directory. The directory is created when missing, the workspace is registered, and the directory is recorded as its cloud root. Attach directories from other devices afterwards with workspace_root_add.",
      parameters: {
        name: {
          type: "string",
          description: "Folder name for the workspace, a single path segment such as \"acme\".",
        },
        role: {
          type: "string",
          description: "Role of the cloud root: scratch (default), primary, mirror, or archive.",
        },
        mode: {
          type: "string",
          description: "Access mode of the cloud root: rw (default) or ro.",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            workspaceId: { type: "string", required: true },
            name: { type: "string", required: true },
            cloudPath: { type: "string", required: true },
            created: { type: "boolean", required: true },
            roots: {
              type: "array",
              required: true,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  device: { type: "string", required: true },
                  path: { type: "string", required: true },
                  role: { type: "string", required: true },
                  mode: { type: "string", required: true },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => [
        { type: "text", text: `${value.created ? "Created" : "Reused"} workspace ${value.name} at ${value.cloudPath}` },
      ],
      async execute(args, exec) {
        exec.signal?.throwIfAborted?.();
        const label = checkedName(args.name);
        const root = await hostingRoot(config);
        const cloudPath = join(root, label);
        await mkdir(cloudPath, { recursive: true });

        const known = ctx.workspaceRegistry.list();
        const existing = known.find((workspace) => workspace.path === cloudPath);
        const workspace = existing ?? (await ctx.workspaceRegistry.create(cloudPath, label));

        const stored = (await readDefinition(root, workspace.workspaceId)) ?? {
          version: 1,
          workspaceId: workspace.workspaceId,
          name: label,
          cloudPath,
          roots: [],
          createdAt: new Date().toISOString(),
        };
        const cloudRoot = normalizeRoot(
          { device: "cloud", path: cloudPath, role: args.role ?? defaults.role, mode: args.mode ?? defaults.mode },
          defaults,
        );
        attachRoot(stored, cloudRoot);
        await writeDefinition(root, stored);
        return {
          workspaceId: stored.workspaceId,
          name: stored.name,
          cloudPath: stored.cloudPath,
          created: existing === undefined,
          roots: stored.roots.map(({ device, path, role, mode }) => ({ device, path, role, mode })),
        };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "workspace_root_add",
      description:
        "Attach a directory from a device to a workspace as an accessible root. Paths must be absolute and are not checked for existence on the remote device. A workspace allows exactly one primary root.",
      parameters: {
        workspace: { type: "string", required: true, description: "Workspace id, name, or unique id prefix." },
        device: { type: "string", required: true, description: "Device id, or \"cloud\"." },
        path: { type: "string", required: true, description: "Absolute path on that device." },
        role: { type: "string", description: "primary, mirror, scratch, or archive. Defaults to the plugin's defaultRole." },
        mode: { type: "string", description: "rw or ro. Defaults to the plugin's defaultMode." },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            workspaceId: { type: "string", required: true },
            changed: { type: "boolean", required: true },
            rootCount: { type: "integer", required: true },
          },
        },
      },
      render: (_args, value) => [
        { type: "text", text: `${value.changed ? "Attached" : "Already attached"} — the workspace now has ${value.rootCount} roots` },
      ],
      async execute(args, exec) {
        exec.signal?.throwIfAborted?.();
        const root = await hostingRoot(config);
        const definition = await requireDefinition(root, args.workspace);
        const entry = normalizeRoot(args, defaults);
        const { changed } = attachRoot(definition, entry);
        if (changed) await writeDefinition(root, definition);
        return { workspaceId: definition.workspaceId, changed, rootCount: definition.roots.length };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "workspace_roots",
      description:
        "List a workspace's roots together with the root that would be selected for a read and for a write. Unknown workspaces fail with the list of known names.",
      parameters: {
        workspace: { type: "string", required: true, description: "Workspace id, name, or unique id prefix." },
        devices: {
          type: "array",
          description: "Restrict selection to these device ids.",
          items: { type: "string" },
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            workspaceId: { type: "string", required: true },
            name: { type: "string", required: true },
            cloudPath: { type: "string", required: true },
            roots: {
              type: "array",
              required: true,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  device: { type: "string", required: true },
                  path: { type: "string", required: true },
                  role: { type: "string", required: true },
                  mode: { type: "string", required: true },
                },
              },
            },
            readRoot: { type: "string", description: "\"device:path\" chosen for reading, absent when there is none." },
            writeRoot: { type: "string", description: "\"device:path\" chosen for writing, absent when there is none." },
          },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: value.roots.map((root) => `${root.role}/${root.mode} ${root.device}:${root.path}`).join("\n"),
        },
      ],
      async execute(args, exec) {
        exec.signal?.throwIfAborted?.();
        const root = await hostingRoot(config);
        const definition = await requireDefinition(root, args.workspace);
        const pick = (intent) => {
          const result = resolveRoot(definition, { intent, devices: args.devices });
          return result.ok ? `${result.root.device}:${result.root.path}` : undefined;
        };
        return {
          workspaceId: definition.workspaceId,
          name: definition.name,
          cloudPath: definition.cloudPath,
          roots: definition.roots.map(({ device, path, role, mode }) => ({ device, path, role, mode })),
          readRoot: pick("read"),
          writeRoot: pick("write"),
        };
      },
    }),
  );

  ctx.effect(
    () =>
      ctx.commands.register({
        name: "ws-root",
        description: "Attach or list workspace roots: /ws-root <workspace> [device:path [rw|ro] [role]]",
        handler: async (invocation) => {
          const parts = invocation.rawInput.trim().split(/\s+/).filter(Boolean);
          try {
            const root = await hostingRoot(config);
            if (parts.length === 0) throw new Error("Usage: /ws-root <workspace> [device:path [rw|ro] [role]]");
            const definition = await requireDefinition(root, parts[0]);
            if (parts.length === 1) {
              const read = resolveRoot(definition, { intent: "read" });
              const lines = definition.roots.map((entry) => `  ${entry.role}/${entry.mode}  ${entry.device}:${entry.path}`);
              const target = read.ok ? `\nread target: ${read.root.device}:${read.root.path}` : "\nno readable root";
              return { kind: "success", text: `${definition.name}\n${lines.join("\n")}${target}` };
            }
            const [, location, mode, role] = parts;
            const separator = location.indexOf(":");
            if (separator <= 0) throw new Error("expect device:path, for example lenovo:/srv/acme");
            const entry = normalizeRoot(
              { device: location.slice(0, separator), path: location.slice(separator + 1), mode, role },
              defaults,
            );
            const { changed } = attachRoot(definition, entry);
            if (changed) await writeDefinition(root, definition);
            return {
              kind: "success",
              text: `${changed ? "Attached" : "Already attached"} ${entry.device}:${entry.path} (${entry.role}/${entry.mode}); ${definition.roots.length} roots`,
            };
          } catch (error) {
            return { kind: "error", text: `${error instanceof Error ? error.message : String(error)}` };
          }
        },
      }),
    "workspace-cloud /ws-root",
  );
}

export { Config, apply, inject, name, resolveRoot };
