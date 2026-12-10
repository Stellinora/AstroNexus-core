/**
 * Workspace quick create.
 *
 * The stock "add workspace" flow opens a folder picker that starts at $HOME and
 * only lets you choose an *existing* directory — `WorkspaceRegistry.create()`
 * calls realpath and fails with ENOENT otherwise. In a container $HOME is empty,
 * so the picker shows nothing at all.
 *
 * This plugin offers the same capability without the picker: give it a name,
 * it creates the directory (mkdir -p) and registers the workspace.
 *
 * @module @astronexus/dsh-plugin-workspace-quick
 */
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";

/** Stable Loader identity. */
const name = "astronexus-workspace-quick";

/** Services this plugin reads; the Loader withholds the plugin until all exist. */
const inject = ["tools", "commands", "workspaceRegistry"];

const Config = z.object({
  root: z
    .string()
    .description("Directory that new workspace folders are created under. Empty means <home>/workspaces.")
    .default(""),
  titleFromName: z
    .boolean()
    .description("Use the folder name as the workspace title. Turn off to let the workspace keep its default title.")
    .default(true),
});

/**
 * Reject names that would escape the root or produce an unusable folder.
 * @param value - the caller-supplied name.
 * @returns the trimmed name.
 */
function checkedName(value) {
  if (typeof value !== "string") throw new Error("a workspace name is required");
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error("a workspace name is required");
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed === "." || trimmed === "..")
    throw new Error(`"${trimmed}" is not a folder name; use a single path segment or pass an absolute path`);
  if (trimmed.length > 120) throw new Error("the workspace name is too long");
  return trimmed;
}

/**
 * Create the directory if needed and register it as a workspace.
 * Idempotent: an existing workspace at the same path is returned instead of failing.
 * @param ctx - context carrying the workspace registry.
 * @param config - the plugin row's configuration.
 * @param request - name and optional explicit path.
 * @returns the resolved workspace.
 */
async function createWorkspace(ctx, config, request) {
  const root = config.root.trim() === "" ? join(homedir(), "workspaces") : resolve(config.root);
  const explicit = request.path?.trim();
  const label = request.name?.trim() ?? "";
  if (label === "" && explicit === undefined) throw new Error("pass a name, or an absolute path");

  const target = explicit !== undefined
    ? (isAbsolute(explicit) ? explicit : resolve(root, explicit))
    : join(root, checkedName(label));

  await mkdir(target, { recursive: true });

  const existing = ctx.workspaceRegistry.list().find((workspace) => workspace.path === target);
  if (existing !== undefined) return { workspace: existing, created: false };

  const title = config.titleFromName ? (label === "" ? undefined : checkedName(label)) : undefined;
  const workspace = await ctx.workspaceRegistry.create(target, title);
  return { workspace, created: true };
}

/**
 * Register the tool and the slash command.
 * @param ctx - context carrying tools, commands, and the workspace registry.
 * @param config - validated row configuration.
 */
function apply(ctx, config) {
  ctx.tools.register(
    defineTool({
      name: "workspace_create",
      description:
        "Create a workspace from a name instead of a folder picker. Creates the directory under the configured root when it does not exist, then registers the workspace. Returns the workspace and the absolute path; an existing workspace at that path is reused.",
      parameters: {
        name: {
          type: "string",
          description: "Folder name for the new workspace, a single path segment such as \"payments-api\".",
        },
        path: {
          type: "string",
          description: "Absolute path to use instead of placing the folder under the root. The directory is created if missing.",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            workspaceId: { type: "string", required: true },
            path: { type: "string", required: true },
            title: { type: "string" },
            created: { type: "boolean", required: true },
          },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: `${value.created ? "Created" : "Already exists"}: ${value.path}`,
        },
      ],
      async execute(args, exec) {
        exec.signal?.throwIfAborted?.();
        const { workspace, created } = await createWorkspace(ctx, config, args);
        return {
          workspaceId: workspace.workspaceId,
          path: workspace.path,
          title: workspace.title,
          created,
        };
      },
    }),
  );

  ctx.effect(
    () =>
      ctx.commands.register({
      name: "ws-new",
      description: "Create a workspace from a name (creates the folder if missing)",
      handler: async (invocation) => {
        const name_ = invocation.rawInput.trim();
        if (name_ === "") return { kind: "error", text: "Usage: /ws-new <name>" };
        try {
          const { workspace, created } = await createWorkspace(ctx, config, { name: name_ });
          return {
            kind: "success",
            text: `${created ? "Created workspace" : "Workspace already existed"}: ${workspace.title ?? name_} — ${workspace.path}`,
          };
        } catch (error) {
          return { kind: "error", text: `Could not create the workspace: ${error instanceof Error ? error.message : String(error)}` };
        }
        },
      }),
    "workspace-quick /ws-new",
  );
}

export { Config, apply, inject, name };
