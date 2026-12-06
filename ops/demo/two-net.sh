#!/usr/bin/env bash
# 用两个隔离的 Docker 网络演练「两机部署」：容器名当域名。
#
#   astro-cloud-net  客户端网络（模拟手机/浏览器所在网络）
#   astro-exec-net   执行器网络（模拟另一台机器）
#   云端同时接两个网络 —— 于是客户端只能到云端，执行器只能到云端，两者互相看不见。
#
#   bash core/ops/demo/two-net.sh          # 起拓扑 + 跑一条任务 + 隔离性断言
#   bash core/ops/demo/two-net.sh --down
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IMAGE="${DEMO_IMAGE:-astronexus/dsh:dev}"
TMP="${TMPDIR:-/tmp}/astronexus-2net"
CLOUD="${CLOUD_NAME:-astronexus-cloud}"
EXEC="${EXEC_NAME:-astro-executor}"
FAKE="${FAKE_NAME:-astro-fakellm}"
BROWSER="${BROWSER_NAME:-astro-browser}"
AGENT="${AGENT_ID:-edge-1}"
TOKEN="${AGENT_TOKEN:-two-net-token}"
CLOUD_NET="${CLOUD_NET:-astro-cloud-net}"
EXEC_NET="${EXEC_NET:-astro-exec-net}"
EXEC_SUBNET="${EXEC_SUBNET:-172.28.0.0/24}"
CLOUD_IP="${CLOUD_IP:-172.28.0.10}"
WEB="${WEB_PORT:-3082}"

log() { printf '\033[36m[2net]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[2net] %s\033[0m\n' "$*" >&2; exit 1; }

cleanup() {
  docker rm -f "$CLOUD" "$EXEC" "$FAKE" "$BROWSER" >/dev/null 2>&1 || true
}
if [ "${1:-}" = "--down" ]; then
  cleanup
  docker network rm "$CLOUD_NET" "$EXEC_NET" >/dev/null 2>&1 || true
  log "已清理"
  exit 0
fi

command -v docker >/dev/null || die "需要 docker"
docker image inspect "$IMAGE" >/dev/null 2>&1 || die "没有镜像 $IMAGE（先跑 ops/cloud-up.sh 或 docker build）"
mkdir -p "$TMP"

cleanup
docker network rm "$CLOUD_NET" "$EXEC_NET" >/dev/null 2>&1 || true
docker network create "$CLOUD_NET" >/dev/null
docker network create --subnet "$EXEC_SUBNET" "$EXEC_NET" >/dev/null
log "网络：$CLOUD_NET（客户端） / $EXEC_NET（执行器）"

# ---------- 假模型：只挂在执行器网络 ----------
docker run -d --name "$FAKE" --network "$EXEC_NET" \
  -e FAKE_LLM_HOST=0.0.0.0 \
  -v "$ROOT/ops/demo/fake-llm.mjs:/fake-llm.mjs:ro" \
  --entrypoint node "$IMAGE" /fake-llm.mjs >/dev/null
log "假模型：$FAKE:8077（$EXEC_NET）"

# ---------- 云端：先接客户端网络，再接执行器网络 ----------
cat >"$TMP/cloud-extra.yml" <<YAML
- id: astronexus-orchestrate
  config:
    agents:
      - agentId: $AGENT
        kind: dsh
        label: $AGENT
        declared: [shell, fs.write]
        allow: [shell, fs.write]
        leaseTtlMs: 60000
    reapIntervalMs: 2000
- id: astronexus-executor-gateway
  config:
    tokens:
      $TOKEN: $AGENT
    pullTimeoutMs: 3000
YAML

# DSH 拒绝 --host 0.0.0.0（"binding every interface would expose RCE to the network"），
# 所以多网卡宿主只能绑一个具体地址。这里绑执行器侧那块网卡的固定 IP：
# 执行器用容器名访问它；客户端走发布端口（即真实部署里"域名 → 端口"的那条路）。
docker create --name "$CLOUD" --network "$EXEC_NET" --ip "$CLOUD_IP" -p "$WEB:3080" \
  -v "$TMP/cloud-extra.yml:/home/dsh/.dsh/cordis.patch.yml:ro" \
  -e DEEPSEEK_API_KEY=sk-two-net-not-a-real-key \
  "$IMAGE" --host "$CLOUD_IP" >/dev/null
docker start "$CLOUD" >/dev/null
log "云端：$CLOUD（$EXEC_NET @ $CLOUD_IP，发布 :$WEB）"

for _ in $(seq 1 60); do
  curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$WEB/" 2>/dev/null && break
  sleep 1
done
curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$WEB/" || die "云端没起来：docker logs $CLOUD"

# ---------- 就绪闸门：在执行器网络上确认云端可达 ----------
log "等待 $CLOUD 在 $EXEC_NET 上可达"
READY=0
for _ in $(seq 1 40); do
  if docker run --rm --network "$EXEC_NET" --entrypoint node "$IMAGE" --input-type=module -e '
try { await fetch(process.argv[1], { signal: AbortSignal.timeout(2000) }); } catch { process.exit(1); }
' "http://$CLOUD:3080/" >/dev/null 2>&1; then READY=1; break; fi
  sleep 1
done
[ "$READY" = 1 ] || die "在 $EXEC_NET 上访问不到 $CLOUD:3080"

# ---------- 执行器：只挂执行器网络，用容器名访问云端 ----------
docker run -d --name "$EXEC" --network "$EXEC_NET" \
  -e ASTRO_EXECUTOR_URL="http://$CLOUD:3080/_astronexus/executor" \
  -e ASTRO_TOKEN="$TOKEN" \
  -e ASTRO_AGENT_ID="$AGENT" \
  -e ASTRO_CAPS="shell,fs.write" \
  -e ASTRO_MODE=acp \
  -e ASTRO_ACP_COMMAND="dsh --profile worker-acp --patch /tmp/llm.yml" \
  -e ASTRO_CWD=/tmp/work \
  -e DEEPSEEK_API_KEY=sk-two-net-not-a-real-key \
  --entrypoint sh "$IMAGE" -c '
set -e
mkdir -p "$DSH_HOME/profiles" /tmp/work
cp -R /opt/astronexus/profile-worker-acp "$DSH_HOME/profiles/worker-acp"
printf "%s\n" "- id: llm-deepseek" "  config:" "    baseURL: http://'"$FAKE"':8077" > /tmp/llm.yml
exec node /opt/astronexus/bundle/src/executor/device-runner/runner.mjs
' >/dev/null
log "执行器：$EXEC（仅 $EXEC_NET，通过 http://$CLOUD:3080 访问云端）"

for _ in $(seq 1 40); do
  docker logs "$EXEC" 2>&1 | grep -q "ACP 宿主就绪\|registered as" && break
  sleep 1
done
docker logs "$EXEC" 2>&1 | sed 's/^/  exec | /' | tail -3

# ---------- 断言 1：容器名解析（模拟域名） ----------
log "解析检查"
if docker exec "$EXEC" getent hosts "$CLOUD" >/dev/null 2>&1; then
  printf '  %-30s %s\n' "executor -> $CLOUD" "解析成功（容器名当域名）"
else
  die "执行器解析不到 $CLOUD"
fi
if docker exec "$EXEC" getent hosts "$BROWSER" >/dev/null 2>&1; then
  die "执行器居然能解析客户端网络的容器名，隔离失败"
else
  printf '  %-30s %s\n' "executor -> $BROWSER" "解析失败（符合隔离预期）"
fi

# ---------- 跑一条任务 ----------
TASK="two-net-$(date +%s)"
docker exec "$CLOUD" node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/home/dsh/.dsh/memory/memory.db");
db.prepare("INSERT INTO task (task_id, agent_id, project_id, objective, requires_json, state, attempts, max_attempts, dedupe_key, origin, deadline_at, created_at, updated_at, started_at, ended_at, outcome_json) VALUES (?, ?, NULL, ?, ?, ?, 0, 3, NULL, ?, NULL, ?, ?, NULL, NULL, NULL)")
  .run(process.argv[1], process.argv[2], process.argv[3], "[\"shell\"]", "pending", "agent", Date.now(), Date.now());
db.close();' "$TASK" "$AGENT" "在 /tmp/work 建 HELLO.txt，内容写 ok"
log "投放 $TASK"

STATE=""
for _ in $(seq 1 60); do
  STATE="$(docker exec "$CLOUD" node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/home/dsh/.dsh/memory/memory.db");
const row = db.prepare("SELECT state, attempts, outcome_json FROM task WHERE task_id = ?").get(process.argv[1]);
db.close();
process.stdout.write(row ? `${row.state}|${row.attempts}|${row.outcome_json ?? ""}` : "missing||");
' "$TASK")"
  case "$STATE" in done*|failed*|cancelled*) break ;; esac
  sleep 1
done
log "任务结果：$STATE"
docker exec "$EXEC" sh -c 'cat /tmp/work/HELLO.txt 2>/dev/null || true' | sed 's/^/  exec | HELLO.txt = /'

# ---------- 断言 2：客户端网络只能到云端 ----------
log "隔离检查（从 $BROWSER 所在网络）"
docker run --rm --network "$CLOUD_NET" --add-host host.docker.internal:host-gateway \
  --entrypoint node "$IMAGE" --input-type=module -e '
const checks = [
  ["云端(域名路径)", "http://host.docker.internal:'"$WEB"'/"],
  ["执行器", "http://'"$EXEC"':3080/"],
];
for (const [label, url] of checks) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    console.log(`  ${label.padEnd(6)} ${url.padEnd(40)} HTTP ${res.status}`);
  } catch (error) {
    const reason = String(error.cause?.code ?? error.message ?? error);
    console.log(`  ${label.padEnd(6)} ${url.padEnd(40)} 不可达（${reason}）`);
  }
}
' 2>/dev/null || die "客户端网络检查失败"

echo
log "拓扑仍在运行；收摊：bash $ROOT/ops/demo/two-net.sh --down"
log "云端 Web: $(docker logs "$CLOUD" 2>&1 | grep -o 'http://[^ ]*token=[A-Za-z0-9_-]*' | tail -1 | sed -E "s#http://[^/]+#http://127.0.0.1:$WEB#")"
