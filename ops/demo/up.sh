#!/usr/bin/env bash
# 一键起「云端容器 + 本机执行器 + 假模型」的最小可用栈，用来验证反连委派链路。
#
#   bash core/ops/demo/up.sh          # 起栈并跑一条演示任务
#   bash core/ops/demo/down.sh        # 收摊
#
# 它不需要任何模型密钥：worker 会把模型请求打到 ops/demo/fake-llm.mjs。
# 换成真模型：把 CLOUD_ENV 里的 DEEPSEEK_API_KEY 换成真 key，并去掉 --patch。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="${TMPDIR:-/tmp}/astronexus-demo"
PORT="${DEMO_PORT:-3090}"
TOKEN="${DEMO_TOKEN:-demo-token}"
AGENT="${DEMO_AGENT:-wsl-demo}"
IMAGE="${DEMO_IMAGE:-astronexus/dsh:dev}"
FAKE_PORT="${FAKE_LLM_PORT:-8077}"
CLOUD="${DEMO_CLOUD:-astronexus-demo}"
EXEC_HOME="$TMP/exec-home"
WORK="$TMP/work"

log() { printf '\033[36m[demo]\033[0m %s\n' "$*"; }
fail() { printf '\033[31m[demo] %s\033[0m\n' "$*" >&2; exit 1; }

command -v docker >/dev/null || fail "需要 docker"
mkdir -p "$TMP" "$WORK" "$EXEC_HOME/profiles"

# ---------- 1. 假模型 ----------
pkill -f "ops/demo/fake-llm.mjs" 2>/dev/null || true
FAKE_LLM_PORT="$FAKE_PORT" setsid node "$ROOT/ops/demo/fake-llm.mjs" >"$TMP/fake-llm.log" 2>&1 < /dev/null &
sleep 0.5
log "假模型 http://127.0.0.1:$FAKE_PORT"

# ---------- 2. 云端：镜像 + 配置 + 容器 ----------
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  log "镜像不存在，开始构建（首次几分钟）"
  docker build -f "$ROOT/services/dsh/Dockerfile" -t "$IMAGE" "$ROOT" >"$TMP/build.log" 2>&1 \
    || { tail -20 "$TMP/build.log"; fail "镜像构建失败"; }
fi

cat >"$TMP/cloud-extra.yml" <<YAML
- id: astronexus-orchestrate
  config:
    agents:
      - agentId: $AGENT
        kind: dsh
        label: 本机执行器
        declared: [shell, fs.write, git]
        allow: [shell, fs.write, git]
        leaseTtlMs: 120000
- id: astronexus-executor-gateway
  config:
    tokens:
      $TOKEN: $AGENT
    pullTimeoutMs: 3000
YAML

docker rm -f "$CLOUD" >/dev/null 2>&1 || true
docker run -d --name "$CLOUD" -p "$PORT:3080" \
  -v "$TMP/cloud-extra.yml:/home/dsh/.dsh/cordis.patch.yml:ro" \
  -e DEEPSEEK_API_KEY="sk-demo-not-a-real-key" \
  "$IMAGE" >/dev/null
log "云端容器 $CLOUD 发布在 http://127.0.0.1:$PORT"

for _ in $(seq 1 40); do
  if curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/" 2>/dev/null; then break; fi
  sleep 0.5
done
curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/" || fail "云端没起来，看 docker logs $CLOUD"

# ---------- 3. 执行器：worker profile + 假模型补丁 + runner ----------
rm -rf "$EXEC_HOME/profiles/worker"
cp -R "$ROOT/services/dsh/profile-worker" "$EXEC_HOME/profiles/worker"

cat >"$TMP/llm-patch.yml" <<YAML
# 让 worker 的模型请求打到本地假模型，免密钥
- id: llm-deepseek
  config:
    baseURL: http://127.0.0.1:$FAKE_PORT
YAML

pkill -f "device-runner/runner.mjs" 2>/dev/null || true
sleep 0.3
DSH_HOME="$EXEC_HOME" \
ASTRO_EXECUTOR_URL="http://127.0.0.1:$PORT/_astronexus/executor" \
ASTRO_TOKEN="$TOKEN" \
ASTRO_AGENT_ID="$AGENT" \
ASTRO_CAPS="shell,fs.write,git" \
ASTRO_MODE=dsh \
ASTRO_DSH_PROFILE=worker \
ASTRO_DSH_ARGS="--patch $TMP/llm-patch.yml" \
ASTRO_CWD="$WORK" \
DEEPSEEK_API_KEY="sk-demo-not-a-real-key" \
setsid node "$ROOT/services/dsh/bundle/src/executor/device-runner/runner.mjs" \
  >"$TMP/runner.out" 2>"$TMP/runner.log" < /dev/null &
sleep 2
grep -q "registered as" "$TMP/runner.log" || { tail -5 "$TMP/runner.log"; fail "执行器没注册上"; }
log "$(grep 'registered as' "$TMP/runner.log" | tail -1)"

# ---------- 4. 投放一条任务并等结果 ----------
TASK="demo-$(date +%s)"
docker exec "$CLOUD" node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/home/dsh/.dsh/memory/memory.db");
db.prepare("INSERT INTO task (task_id, agent_id, project_id, objective, requires_json, state, attempts, max_attempts, dedupe_key, origin, deadline_at, created_at, updated_at, started_at, ended_at, outcome_json) VALUES (?, ?, NULL, ?, ?, ?, 0, 3, NULL, ?, NULL, ?, ?, NULL, NULL, NULL)")
  .run(process.argv[1], process.argv[2], process.argv[3], "[\"shell\"]", "pending", "agent", Date.now(), Date.now());
db.close();
' "$TASK" "$AGENT" "在 $WORK 里写一个 HELLO.txt，内容是 ok"
log "投放任务 $TASK"

for _ in $(seq 1 60); do
  STATE=$(docker exec "$CLOUD" node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/home/dsh/.dsh/memory/memory.db");
const row = db.prepare("SELECT state, attempts, outcome_json FROM task WHERE task_id = ?").get(process.argv[1]);
db.close();
process.stdout.write(row ? `${row.state}|${row.attempts}|${row.outcome_json ?? ""}` : "missing||");
' "$TASK")
  case "$STATE" in
    done*|failed*|cancelled*) break ;;
  esac
  sleep 1
done

echo
log "任务结果：$STATE"
[ -f "$WORK/HELLO.txt" ] && log "执行器产物：$WORK/HELLO.txt = $(cat "$WORK/HELLO.txt")"
echo
log "云端 Web: http://127.0.0.1:$PORT/"
log "执行器日志: $TMP/runner.log"
log "收摊: bash $ROOT/ops/demo/down.sh"
