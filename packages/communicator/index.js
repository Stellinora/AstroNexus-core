/**
 * Communicator: the tools that turn "is that directory still there?" into a device round trip.
 *
 * Everything below this layer already exists — the workspace trust root knows which directory
 * belongs to which device, and the gateway knows how to ask one device one bounded question and
 * wait for the answer (docs/26 §六, docs/27 §五). This plugin is only the surface: two tools,
 * one vocabulary of reasons, no transport logic of its own.
 *
 * It deliberately imports nothing from DSH: tools are registered with a plain JSON Schema, and
 * the services arrive through `inject`. That is what lets the same file load from
 * `/opt/astronexus/communicator` in the image, where DSH's packages are not resolvable.
 *
 * @module @astronexus/dsh-plugin-communicator
 */
import {
  GATEWAY_SERVICE,
  WORKSPACE_SERVICE,
  readGatewayService,
  readWorkspaceService,
} from "@astronexus/dsh-domain/executor/services.ts";

/** Stable Loader identity. */
const name = "astronexus-communicator";

/**
 * Services this plugin reads. Naming them in `inject` makes the mount order DSH's problem: the
 * gateway must exist before there is anything to ask, and the trust root before there is anything
 * to ask *about*.
 */
const inject = ["tools", GATEWAY_SERVICE, WORKSPACE_SERVICE];

/** Where the caller points: a workspace, optionally narrowed to one directory alias or device. */
const TARGET_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["workspace"],
  properties: {
    workspace: { type: "string", description: "Workspace id, name, or a unique id prefix." },
    name: { type: "string", description: "Directory alias inside the workspace, e.g. \"api\"." },
    device: { type: "string", description: "Restrict to one device, e.g. \"lenovo\"." },
  },
};

/**
 * One answer shape for both tools.
 *
 * `reason` is the point: "the device is offline", "no such directory exists in this workspace",
 * "the device refused that path" and "it did not answer in time" need four different fixes, so
 * they are never collapsed into a generic failure (docs/26 §六).
 */
const ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ok"],
  properties: {
    ok: { type: "boolean" },
    value: { type: "object", description: "What the device answered, when ok is true." },
    summary: { type: "string" },
    reason: {
      type: "string",
      description:
        "no-root | offline | denied | unsupported | device-error | timeout | cancelled",
    },
    detail: { type: "string" },
    target: { type: "string", description: "The resolved directory, as device:path." },
  },
};

/**
 * Register the two tools.
 * @param ctx - plugin context carrying tools and the two services.
 */
function apply(ctx) {
  const gateway = readGatewayService(ctx);
  const workspaces = readWorkspaceService(ctx);

  /**
   * Resolve the caller's target to one (device, path).
   *
   * The resolution happens in the trust root, not here: that is where the "mode → name → device →
   * declaration order" rule lives (docs/25), and duplicating it would let the two disagree.
   * @param args - the tool's arguments.
   * @returns the resolution, or a finished answer when it failed.
   */
  async function locate(args) {
    try {
      const resolution = await workspaces.resolve(String(args.workspace), {
        ...(typeof args.name === "string" ? { name: args.name } : {}),
        ...(typeof args.device === "string" ? { device: args.device } : {}),
        intent: "read",
      });
      if (!resolution.ok) {
        // `no-root` is a trust-root verdict, not a device one: nothing was asked, nothing moved.
        return { ok: false, reason: "no-root", detail: resolution.reason };
      }
      return resolution;
    } catch (error) {
      return { ok: false, reason: "no-root", detail: messageOf(error) };
    }
  }

  /**
   * Ask the device one question and normalise the answer for the model.
   * @param resolution - where to look.
   * @param op - which request op.
   * @param args - op arguments.
   */
  async function ask(resolution, op, args) {
    const { root } = resolution;
    const target = `${root.device}:${root.path}`;
    const answer = await gateway.request({
      agentId: root.device,
      op,
      root: { device: root.device, path: root.path },
      args,
    });
    if (answer.ok) {
      return {
        ok: true,
        value: asRecord(answer.value),
        summary: answer.summary,
        target,
        ...(resolution.ambiguous ? { detail: `ambiguous: ${resolution.candidates.join(", ")}` } : {}),
      };
    }
    return {
      ok: false,
      reason: answer.reason,
      ...(answer.error === undefined ? {} : { detail: answer.error }),
      target,
    };
  }

  ctx.tools.register({
    name: "device_probe",
    description:
      "Ask one device whether a workspace directory exists right now, and whether it is readable and writable. " +
      "The trust root keeps declarations; this is the only way to learn the current truth on that machine. " +
      "Returns {ok:true,value:{exists,isDirectory,readable,writable,realpath}} or {ok:false,reason}.",
    parameters: TARGET_SCHEMA,
    // DSH requires { schema, render }: schema validates the value, render is what the model
    // reads. A tool that declares only a schema fails to activate (learned the hard way).
    output: { schema: ANSWER_SCHEMA, render: (_args, value) => renderAnswer(value) },
    execute: async (args) => {
      const resolution = await locate(args);
      if (resolution.ok !== true) return resolution;
      return ask(resolution, "probe", {});
    },
  });

  ctx.tools.register({
    name: "device_list",
    description:
      "List the entries of a workspace directory on the device that owns it. Use device_probe first when " +
      "you are not sure the directory still exists. Returns {ok:true,value:{entries:[{name,type}],truncated}} " +
      "or {ok:false,reason}.",
    parameters: {
      ...TARGET_SCHEMA,
      properties: {
        ...TARGET_SCHEMA.properties,
        path: { type: "string", description: "Subpath inside that directory; omit to list the root." },
        depth: { type: "number", description: "How deep to go. 1 lists the directory itself." },
      },
    },
    output: { schema: ANSWER_SCHEMA, render: (_args, value) => renderAnswer(value) },
    execute: async (args) => {
      const resolution = await locate(args);
      if (resolution.ok !== true) return resolution;
      const requestArgs = {
        ...(typeof args.path === "string" ? { path: args.path } : {}),
        ...(typeof args.depth === "number" ? { depth: args.depth } : {}),
      };
      return ask(resolution, "list", requestArgs);
    },
  });
}

/**
 * Turn one answer into the text the model actually sees.
 *
 * Short and factual: the model needs "exists, directory, writable" or "offline", not a JSON dump
 * of the envelope. The structured value is still in the tool result if a renderer wants it.
 * @param value - the answer produced by `execute`.
 * @returns content blocks.
 */
function renderAnswer(value) {
  const where = typeof value.target === "string" ? value.target : "target";
  if (value.ok !== true) {
    const detail = typeof value.detail === "string" && value.detail !== "" ? ` — ${value.detail}` : "";
    return [{ type: "text", text: `${where}: ${value.reason}${detail}` }];
  }
  const value_ = value.value ?? {};
  if (typeof value_.exists === "boolean") {
    const state = [
      value_.exists ? "exists" : "missing",
      ...(value_.isDirectory === true ? ["directory"] : []),
      ...(value_.readable === false ? ["unreadable"] : []),
      ...(value_.writable === true ? ["writable"] : value_.writable === false ? ["read-only"] : []),
    ].join(", ");
    const realpath = typeof value_.realpath === "string" ? ` (${value_.realpath})` : "";
    return [{ type: "text", text: `${where}: ${state}${realpath}` }];
  }
  if (Array.isArray(value_.entries)) {
    const names = value_.entries
      .slice(0, 20)
      .map((entry) => (entry !== null && typeof entry === "object" ? String(entry.name ?? "?") : String(entry)))
      .join(", ");
    const more = value_.entries.length > 20 ? `, … ${value_.entries.length - 20} more` : "";
    const truncated = value_.truncated === true ? " (truncated)" : "";
    return [{ type: "text", text: `${where}: ${value_.entries.length} entries${truncated}: ${names}${more}` }];
  }
  return [{ type: "text", text: `${where}: ${JSON.stringify(value_)}` }];
}

/** Values must be plain objects for the output schema; a device can answer with anything. */
function asRecord(value) {
  return value !== null && typeof value === "object" && Array.isArray(value) === false
    ? value
    : { value };
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

export { apply, inject, name };
