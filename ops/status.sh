#!/usr/bin/env bash
# 一眼看清「云端在不在、队列里有什么、执行器连着没」。
#
#   bash core/ops/status.sh                 # 默认看 astronexus-cloud
#   CONTAINER=astronexus-demo bash core/ops/status.sh
#   bash core/ops/status.sh --tasks         # 附最近 10 条任务明细
set -uo pipefail

CONTAINER="${CONTAINER:-astronexus-cloud}"
PORT="${PORT:-3080}"
LIMIT="${LIMIT:-5}"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
dim() { printf '\033[2m%s\033[0m\n' "$*"; }

bold "云端容器"
if ! docker inspect "$CONTAINER" >/dev/null 2>&1; then
  dim "  没有容器 $CONTAINER（CONTAINER=... 指定，或先跑 ops/cloud-up.sh）"
else
  STATE="$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null)"
  PORTS="$(docker port "$CONTAINER" 2>/dev/null | tr '\n' ' ')"
  printf '  %-22s %s\n' "$CONTAINER" "$STATE"
  printf '  %-22s %s\n' "端口" "${PORTS:-（未发布）}"
  TOKEN_URL="$(docker logs "$CONTAINER" 2>&1 | grep -o 'http://[^ ]*token=[A-Za-z0-9_-]*' | tail -1)"
  if [ -n "$TOKEN_URL" ]; then
    printf '  %-22s %s\n' "Web" "$(printf '%s' "$TOKEN_URL" | sed -E "s#http://[^/]+#http://127.0.0.1:$PORT#")"
  fi
fi

bold ""
bold "本地执行器进程"
for pattern in "device-runner/runner.mjs" "profile worker-acp"; do
  pids="$(pgrep -f "$pattern" 2>/dev/null | tr '\n' ' ')"
  printf '  %-22s %s\n' "$pattern" "${pids:-（未运行）}"
done

bold ""
bold "任务队列"
if docker inspect "$CONTAINER" >/dev/null 2>&1; then
  docker exec "$CONTAINER" node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/home/dsh/.dsh/memory/memory.db");
const by = db.prepare("SELECT state, COUNT(*) AS n FROM task GROUP BY state").all();
const order = ["pending", "running", "done", "failed", "cancelled"];
const map = Object.fromEntries(by.map((row) => [row.state, row.n]));
console.log("  " + order.map((s) => `${s}=${map[s] ?? 0}`).join("  "));
const rows = db.prepare("SELECT task_id, agent_id, state, attempts, outcome_json FROM task ORDER BY created_at DESC LIMIT ?").all(Number(process.argv[1]));
if (rows.length === 0) console.log("  （还没有任务）");
for (const row of rows) {
  const tail = row.outcome_json ? String(row.outcome_json).replace(/\s+/g, " ").slice(0, 70) : "";
  console.log(`  ${row.task_id.slice(0, 18).padEnd(18)} ${String(row.agent_id).padEnd(10)} ${row.state.padEnd(9)} try=${row.attempts} ${tail}`);
}
const stuck = db.prepare("SELECT COUNT(*) AS n FROM task WHERE state = \"running\"").get().n;
if (stuck > 0) console.log(`  ⚠ ${stuck} 条 running —— 执行器若已断开，会在租约到期后被回收`);
db.close();
' "$LIMIT"
else
  dim "  云端不在，无法读队列"
fi

if [ "${1:-}" = "--tasks" ]; then
  bold ""
  bold "最近事件（每任务最后 3 条）"
  docker exec "$CONTAINER" node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/home/dsh/.dsh/memory/memory.db");
for (const task of db.prepare("SELECT task_id FROM task ORDER BY created_at DESC LIMIT 5").all()) {
  const events = db.prepare("SELECT seq, kind, at FROM task_event WHERE task_id = ? ORDER BY seq DESC LIMIT 3").all(task.task_id);
  const logs = db.prepare("SELECT kind, text FROM task_log WHERE task_id = ? ORDER BY id DESC LIMIT 2").all(task.task_id);
  console.log(`  ${task.task_id}`);
  for (const event of events.reverse()) console.log(`    event#${event.seq} ${event.kind}`);
  for (const log of logs.reverse()) console.log(`    log ${log.kind}: ${String(log.text).slice(0, 60)}`);
}
db.close();
' 2>/dev/null || dim "  读不到事件"
fi
