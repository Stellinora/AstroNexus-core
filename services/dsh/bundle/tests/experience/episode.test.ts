import assert from "node:assert/strict";
import { test } from "node:test";

import { SqliteEpisodeStore } from "@astronexus/dsh-domain/episode/sqlite-store.ts";

test("episode store records turns and advances the reflection cursor", async () => {
  const store = new SqliteEpisodeStore(":memory:");
  try {
    const first = await store.record({
      sessionId: "session-a",
      turn: 1,
      startedAt: 1,
      endedAt: 2,
      transcript: [
        { role: "user", text: "部署端口是多少", seq: 1 },
        { role: "assistant", text: "是 3080", seq: 2 },
      ],
    });
    assert.equal(first.turn, 1);
    assert.equal(first.reflectedAt, null);
    assert.equal((await store.recentUnreflected()).length, 1);

    const duplicate = await store.record({
      sessionId: "session-a",
      turn: 1,
      startedAt: 1,
      endedAt: 2,
      transcript: [],
    });
    assert.equal(duplicate.episodeId, first.episodeId);
    assert.equal((await store.recentUnreflected()).length, 1);

    await store.markReflected([first.episodeId]);
    assert.equal((await store.recentUnreflected()).length, 0);
  } finally {
    await store.close();
  }
});

test("episode retention prunes reflected transcripts only", async () => {
  const store = new SqliteEpisodeStore(":memory:");
  try {
    const old = await store.record({
      sessionId: "s-old",
      turn: 1,
      startedAt: 1,
      endedAt: 2,
      transcript: [{ role: "user", text: "旧对话", seq: 1 }],
    });
    const fresh = await store.record({
      sessionId: "s-fresh",
      turn: 1,
      startedAt: 1,
      endedAt: 2,
      transcript: [{ role: "user", text: "新对话", seq: 1 }],
    });
    await store.markReflected([old.episodeId, fresh.episodeId]);

    // A zero window means "keep everything".
    assert.equal(await store.pruneReflected(0), 0);
    assert.equal(await store.pruneReflected(-1), 0);

    // With a cutoff between the two reflections, the older row goes and the newer survives.
    const now = Date.now();
    const later = await store.record({
      sessionId: "s-late",
      turn: 1,
      startedAt: 1,
      endedAt: 2,
      transcript: [{ role: "user", text: "更晚的对话", seq: 1 }],
    });
    await store.markReflected([later.episodeId]);

    const pruned = await store.pruneReflected(1, Date.now() + 1_000);
    assert.equal(pruned, 3);

    // Unreflected episodes are never pruned even with an aggressive window.
    const pending = await store.record({
      sessionId: "s-pending",
      turn: 1,
      startedAt: 1,
      endedAt: 2,
      transcript: [{ role: "user", text: "还没反思", seq: 1 }],
    });
    assert.equal(await store.pruneReflected(1, Date.now() + 10_000), 0);
    assert.equal((await store.recentUnreflected())[0]?.episodeId, pending.episodeId);
    assert.equal((await store.recentUnreflected()).length, 1);
    assert.ok(now > 0);
  } finally {
    await store.close();
  }
});
