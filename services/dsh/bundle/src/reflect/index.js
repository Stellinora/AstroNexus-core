import { homedir } from "node:os";
import { join } from "node:path";

import { SqliteEpisodeStore } from "@astronexus/dsh-domain/episode/sqlite-store.ts";
import { SqliteExperienceStore } from "@astronexus/dsh-domain/experience/sqlite-store.ts";
import { normalizeMemoryText } from "@astronexus/dsh-domain/memory/maintenance.ts";
import { SqliteMemoryStore } from "@astronexus/dsh-domain/memory/sqlite-store.ts";

export const name = "astronexus-reflect";
export const inject = ["agentDefaultModel", "llm"];

const HOUR_MS = 60 * 60 * 1000;
const KNOWLEDGE_KINDS = new Set([
  "fact",
  "preference",
  "decision",
  "workflow",
  "blocker",
]);

const REFLECTION_PROMPT = `You are a memory distiller for a long-lived assistant.
You receive turn-level transcripts. Extract two things:

1. Durable knowledge: stable facts, user preferences, decisions.
2. Experience: reusable lessons from how a situation was handled.

Return ONLY JSON, no prose and no code fences:
{"knowledge":[{"kind":"fact|preference|decision","text":"..."}],
 "experience":[{"situation":"...","action":"...","outcome":"...","lesson":"...","conditions":["..."],"tags":["..."]}]}

Rules:
- Ignore greetings, transient task details, code dumps, and speculation.
- "situation" is the trigger or problem pattern; "lesson" is the reusable takeaway.
- Use the user's language. Keep each text under 200 characters.
- At most 20 items total. Empty arrays are allowed.`;

export function apply(ctx, config = {}) {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  const dbPath = config.dbPath || join(home, "memory", "memory.db");
  const intervalMs = config.intervalMs ?? HOUR_MS;
  // Retention for already-distilled transcripts. Off by default: the retention policy for raw
  // conversations is still an open question (docs/11 #3), so keeping everything is the safe side.
  const episodeRetentionMs = Number(config.episodeRetentionMs ?? 0);
  const debug = config.debug === true;
  const log = (...args) => {
    if (debug) console.error("[astronexus-reflect]", ...args);
  };

  const memory = new SqliteMemoryStore(dbPath);
  const experience = new SqliteExperienceStore(dbPath);
  const episodes = new SqliteEpisodeStore(dbPath);

  const memoryMaintenance = {
    ...(config.decayAfterMs ? { decayAfterMs: config.decayAfterMs } : {}),
    ...(config.archiveAfterMs ? { archiveAfterMs: config.archiveAfterMs } : {}),
  };
  const experienceMaintenance = {
    ...(config.minFeedback ? { minFeedback: config.minFeedback } : {}),
    ...(config.minConfidence ? { minConfidence: config.minConfidence } : {}),
    ...(config.experienceArchiveAfterMs
      ? { archiveAfterMs: config.experienceArchiveAfterMs }
      : {}),
  };
  const reflection = {
    ...(config.provider ? { provider: config.provider } : {}),
    ...(config.model ? { model: config.model } : {}),
    ...(config.batchSize ? { batchSize: config.batchSize } : {}),
    ...(config.maxInputChars ? { maxInputChars: config.maxInputChars } : {}),
    ...(config.maxOutputTokens ? { maxOutputTokens: config.maxOutputTokens } : {}),
    ...(config.maxReflectionAttempts
      ? { maxAttempts: Number(config.maxReflectionAttempts) }
      : {}),
    ...(config.projectId ? { projectId: config.projectId } : {}),
    ...(config.visibility ? { visibility: config.visibility } : {}),
    ...(debug ? { debug } : {}),
  };

  let busy = false;
  let lastAbandoned = 0;
  const tick = async () => {
    if (busy) return;
    busy = true;
    log("tick start");
    try {
      await memory.maintenance(memoryMaintenance);
      await experience.maintenance(experienceMaintenance);
      if (episodeRetentionMs > 0) {
        const pruned = await episodes.pruneReflected(episodeRetentionMs);
        if (pruned > 0) log("pruned episodes", pruned);
      }
      log("maintenance done");
      if (config.reflection !== false) {
        const result = await reflectOnce(ctx, { memory, experience, episodes }, reflection);
        log("reflection", result);
        if (result.abandoned > lastAbandoned) {
          // Not a debug-only signal: abandoned episodes are transcripts that will never be
          // distilled unless the cap is raised, so it has to be visible in normal operation.
          console.warn(
            `[astronexus-reflect] ${result.abandoned} episode(s) hit the attempt cap and will not be retried; ` +
              "transcripts are still in the episode table (raise maxReflectionAttempts to resume)",
          );
        }
        lastAbandoned = result.abandoned ?? 0;
      }
    } catch (error) {
      log("tick error", error && error.message ? error.message : error);
    } finally {
      busy = false;
    }
  };

  const prime = setTimeout(() => {
    void tick();
  }, config.primeDelayMs ?? 5000);
  if (typeof prime.unref === "function") prime.unref();

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();

  // 一次性会话（dsh headless / CLI）在回合结束后就退出，不会等到 prime 与 interval，
  // episode 会永远停在 reflected_at = null。两个钩子都不够用：headless 不触发 beforeExit，
  // 也不发 agent/disposed，而是让事件循环自然耗尽——纯 promise 撑不住进程。
  // 所以：(a) 回合结束时立刻冲刷，(b) 冲刷期间挂一个真实的 keep-alive 句柄，
  // 让进程活到这一批真正跑完；跑完立刻清掉，绝不拖住正常退出。
  let flushing = null;
  let keepAlive = null;
  // memory 插件在同一个 turn/end 上是 fire-and-forget 落库，所以「等一个固定延迟」永远在赌：
  // 赌短了读到空批次，赌长了进程已经退出。改成轮询到 episode 真的出现为止，再冲刷。
  const waitForPending = async (budgetMs) => {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      const pending = await episodes.recentUnreflected(1, 1).catch(() => []);
      if (pending.length > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  };
  const hasPending = async () =>
    (await episodes.recentUnreflected(1, 1).catch(() => [])).length > 0;
  const flush = () => {
    if (flushing) return flushing;
    keepAlive = setInterval(() => {}, 1000);
    flushing = (async () => {
      if (await waitForPending(Number(config.settleMs ?? 2000))) {
        // 一次 tick 只处理一批：多轮会话里后到的 episode 会剩下来，而进程马上就要退出。
        // 所以循环到没有待处理为止（有上限，避免模型一直产出新的可反思内容）。
        const budget = Number(config.flushRounds ?? 4);
        for (let round = 0; round < budget; round += 1) {
          await tick();
          // 同一回合的 episode 是异步落库的，紧接着查会看不到；给一个短窗口再决定收工。
          if (!(await waitForPending(300))) break;
        }
        // 冲刷成功就收工：prime 定时器（默认 5s）会在 dispose 之后触发，
        // 那时 llm 适配器已销毁，只会白跑一次 NO_ADAPTER。
        clearTimeout(prime);
        clearInterval(timer);
      }
    })()
      .catch((error) => log("flush error", error && error.message ? error.message : error))
      .finally(() => {
        if (keepAlive) clearInterval(keepAlive);
        keepAlive = null;
        flushing = null;
      });
    return flushing;
  };
  // memory 插件在同一个 turn/end 上是 fire-and-forget 落库，我们如果立刻 tick 会读到空批次；
  // 而拖到 dispose 再冲刷时，llm 适配器已经被销毁（NO_ADAPTER）。所以在回合结束后等落库再冲刷。
  const onTurnEnd = (_session, event) => {
    if (config.shutdownFlush === false) return;
    if (!event || event.type !== "turn/end") return;
    const kick = setTimeout(() => void flush(), 0);
    if (typeof kick.unref === "function") kick.unref();
  };
  if (config.shutdownFlush !== false) {
    ctx.effect(() => ctx.on("session/event", onTurnEnd));
  }

  ctx.effect(() => () => {
    clearTimeout(prime);
    clearInterval(timer);
    if (keepAlive) clearInterval(keepAlive);
  });
  // 只等已经开始的冲刷，绝不在这里新起一个：dispose 阶段 llm 适配器可能已经销毁，
  // 新起的 tick 会撞上 NO_ADAPTER。等它结束是为了避免 "database is not open"。
  ctx.effect(() => async () => {
    if (flushing) await flushing.catch(() => {});
    memory.close().catch(() => {});
    experience.close().catch(() => {});
    episodes.close().catch(() => {});
  });
}

export const DEFAULT_MAX_ATTEMPTS = 5;

export async function reflectOnce(ctx, stores, options = {}) {
  const batchSize = options.batchSize ?? 5;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const batch = await stores.episodes.recentUnreflected(batchSize, maxAttempts);
  if (batch.length === 0) {
    return { episodes: 0, knowledge: 0, experience: 0 };
  }

  const selection =
    options.provider && options.model
      ? { provider: options.provider, model: options.model }
      : ctx.agentDefaultModel && typeof ctx.agentDefaultModel.currentSelection === "function"
        ? ctx.agentDefaultModel.currentSelection()
        : undefined;
  if (!selection || !selection.provider || !selection.model) {
    return { episodes: batch.length, knowledge: 0, experience: 0, skipped: "no-model" };
  }

  const transcript = batch
    .map((episode) => {
      const lines = episode.transcript.map((message) => `${message.role}: ${message.text}`);
      return `--- episode ${episode.episodeId} (turn ${episode.turn})\n${lines.join("\n")}`;
    })
    .join("\n\n")
    .slice(0, options.maxInputChars ?? 8000);

  let output = "";
  try {
    const stream = ctx.llm.stream({
      provider: selection.provider,
      model: selection.model,
      system: REFLECTION_PROMPT,
      messages: [{ role: "user", content: [{ type: "text", text: transcript }] }],
      // 有些路由（opencode-go）要求按会话路由，缺这个头会直接 400 MissingSessionID。
      // 反思不是某个会话的一部分，但复用被反思会话的 id 最贴近语义，也便于排障。
      sessionId: batch[0]?.sessionId ?? `astronexus-reflect-${Date.now()}`,
      ...(options.temperature === null ? {} : { temperature: options.temperature ?? 0.2 }),
      maxTokens: options.maxOutputTokens ?? 1000,
    });
    const seen = new Set();
    let providerError = null;
    for await (const chunk of stream) {
      // 适配器把传输/路由错误放在 finish 块里而不是抛出：那是 provider 级失败，
      // 不是「模型吐了空」，绝不能因此消耗 episode 的重试次数。
      if (chunk && chunk.type === "finish" && chunk.reason && chunk.reason.kind === "error") {
        providerError = chunk.reason.failure ?? { message: "unknown provider error" };
      }
      if (chunk && typeof chunk.type === "string") seen.add(chunk.type);
      if (chunk && chunk.type === "text-delta" && typeof chunk.text === "string") {
        output += chunk.text;
      }
    }
    if (providerError) {
      if (options.debug) {
        console.error("[astronexus-reflect] provider error:", providerError.message ?? providerError);
      }
      return { episodes: batch.length, knowledge: 0, experience: 0, skipped: "llm-error" };
    }
    if (options.debug && output.trim() === "") {
      // 空输出最常见的两种原因：模型只吐了 reasoning（被 maxTokens 截断），或适配器换了块名。
      console.error("[astronexus-reflect] empty output; chunk types =", [...seen].join(", ") || "(none)");
    }
  } catch (error) {
    if (options.debug) {
      console.error("[astronexus-reflect] llm error", error && error.message ? error.message : error);
    }
    // A transport failure is provider-wide, not episode-specific: do not spend an attempt on it.
    return { episodes: batch.length, knowledge: 0, experience: 0, skipped: "llm-error" };
  }

  const episodeIds = batch.map((episode) => episode.episodeId);
  const parsed = parseReflectionResult(output);
  if (!parsed.ok) {
    // Unusable model output must never consume the episode. Keeping it unreflected is the only
    // recoverable state; marking it reflected throws the transcript away for good. Retry until
    // the attempt cap, then leave it for countAbandoned() to report.
    const skipped = output.trim() === "" ? "empty-output" : "unparseable";
    await stores.episodes.markAttempt(episodeIds);
    if (options.debug) {
      console.error(
        `[astronexus-reflect] ${skipped}; ${episodeIds.length} episode(s) kept for retry`,
        output.slice(0, 200),
      );
    }
    return {
      episodes: batch.length,
      knowledge: 0,
      experience: 0,
      skipped,
      abandoned: await stores.episodes.countAbandoned(maxAttempts),
    };
  }

  const projectId = options.projectId ?? null;
  const visibility = options.visibility ?? (projectId ? "project" : "private");

  const existingKnowledge = await stores.memory.list({
    limit: 500,
    ...(projectId ? { projectId } : {}),
  });
  const knowledgeSeen = new Set(
    existingKnowledge.map((item) => `${item.kind}:${normalizeMemoryText(item.searchText)}`),
  );
  let knowledgeWritten = 0;
  for (const item of parsed.knowledge) {
    const key = `${item.kind}:${normalizeMemoryText(item.text)}`;
    if (knowledgeSeen.has(key)) continue;
    knowledgeSeen.add(key);
    await stores.memory.ingest({
      kind: item.kind,
      payload: { text: item.text },
      searchText: item.text,
      sourceRef: `episode:${episodeIds.join(",")}`,
      projectId,
      visibility,
    });
    knowledgeWritten += 1;
  }

  const existingExperience = await stores.experience.list({
    limit: 500,
    ...(projectId ? { projectId } : {}),
  });
  const experienceSeen = new Set(
    existingExperience.map(
      (item) =>
        `${normalizeMemoryText(item.situation)}::${normalizeMemoryText(item.lesson)}`,
    ),
  );
  let experienceWritten = 0;
  for (const item of parsed.experience) {
    const key = `${normalizeMemoryText(item.situation)}::${normalizeMemoryText(item.lesson)}`;
    if (experienceSeen.has(key)) continue;
    experienceSeen.add(key);
    await stores.experience.remember({
      situation: item.situation,
      action: item.action,
      outcome: item.outcome,
      lesson: item.lesson,
      conditions: item.conditions,
      tags: item.tags,
      projectId: options.projectId ?? null,
      visibility: options.visibility ?? (options.projectId ? "project" : "private"),
      sourceRefs: episodeIds.map((id) => `episode:${id}`),
    });
    experienceWritten += 1;
  }

  await stores.episodes.markReflected(episodeIds);
  return {
    episodes: batch.length,
    knowledge: knowledgeWritten,
    experience: experienceWritten,
    abandoned: await stores.episodes.countAbandoned(maxAttempts),
  };
}

/**
 * Parse one distillate, keeping success apart from failure.
 * `ok: false` means the text held no usable payload — the caller must retry the episodes,
 * because a well-formed `{"knowledge":[],"experience":[]}` (ok: true, nothing to keep) is a
 * legitimate answer while a truncated or reasoning-only response is not.
 * @param text - raw model output.
 * @returns parsed items and whether the payload was well formed.
 */
export function parseReflectionResult(text) {
  const failed = { ok: false, knowledge: [], experience: [] };
  if (typeof text !== "string") return failed;

  const objectStart = text.indexOf("{");
  const objectEnd = text.lastIndexOf("}");
  const arrayStart = text.indexOf("[");
  const arrayEnd = text.lastIndexOf("]");
  if (
    objectStart !== -1 &&
    (arrayStart === -1 || objectStart < arrayStart) &&
    objectEnd > objectStart
  ) {
    try {
      const value = JSON.parse(text.slice(objectStart, objectEnd + 1));
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return {
          ok: true,
          knowledge: normalizeKnowledge(value.knowledge),
          experience: normalizeExperience(value.experience),
        };
      }
    } catch {
      // Fall through to the legacy array form.
    }
  }

  if (arrayStart !== -1 && arrayEnd > arrayStart) {
    try {
      const value = JSON.parse(text.slice(arrayStart, arrayEnd + 1));
      if (Array.isArray(value)) {
        return { ok: true, knowledge: normalizeKnowledge(value), experience: [] };
      }
    } catch {
      return failed;
    }
  }
  return failed;
}

/**
 * Legacy shape: items only, whether or not the payload parsed.
 * @param text - raw model output.
 * @returns the parsed items, empty when nothing usable was found.
 */
export function parseReflectionOutput(text) {
  const { knowledge, experience } = parseReflectionResult(text);
  return { knowledge, experience };
}

function normalizeKnowledge(value) {
  if (!Array.isArray(value)) return [];
  const items = [];
  const seen = new Set();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const kind = String(entry.kind ?? "");
    const text = String(entry.text ?? "").trim();
    if (!KNOWLEDGE_KINDS.has(kind) || text === "") continue;
    const key = `${kind}:${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ kind, text: text.slice(0, 200) });
    if (items.length >= 20) break;
  }
  return items;
}

function normalizeExperience(value) {
  if (!Array.isArray(value)) return [];
  const items = [];
  const seen = new Set();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const situation = String(entry.situation ?? "").trim();
    const lesson = String(entry.lesson ?? "").trim();
    if (situation === "" || lesson === "") continue;
    const key = `${situation}::${lesson}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      situation: situation.slice(0, 200),
      action: String(entry.action ?? "").trim().slice(0, 200),
      outcome: String(entry.outcome ?? "").trim().slice(0, 200),
      lesson: lesson.slice(0, 200),
      conditions: normalizeStringList(entry.conditions),
      tags: normalizeStringList(entry.tags),
    });
    if (items.length >= 20) break;
  }
  return items;
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item !== "")
    .slice(0, 10);
}
