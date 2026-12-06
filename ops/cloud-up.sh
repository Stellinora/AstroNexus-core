#!/usr/bin/env bash
# 云端安装/启动：镜像、持久化卷、执行器登记。
#
#   AGENTS="pc1:<token1> phone:<token2>" DEEPSEEK_API_KEY=sk-... \
#     bash core/ops/cloud-up.sh
#
#   bash core/ops/cloud-up.sh --token      # 打印 Web 访问 URL（含 token）
#   bash core/ops/cloud-up.sh --logs
#   bash core/ops/cloud-up.sh --down
#
# token 建议 openssl rand -hex 16 生成；一个执行器一个 token。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONF_DIR="${ASTRO_CONF_DIR:-$HOME/.config/astronexus}"
IMAGE="${IMAGE:-astronexus/dsh:dev}"
CONTAINER="${CONTAINER:-astronexus-cloud}"
VOLUME="${VOLUME:-astronexus-home}"
PORT="${PORT:-3080}"
AGENTS="${AGENTS:-}"

log() { printf '\033[36m[cloud]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[cloud] %s\033[0m\n' "$*" >&2; exit 1; }

case "${1:-}" in
  --down) docker rm -f "$CONTAINER" >/dev/null 2>&1 || true; log "已停止（卷 $VOLUME 保留）"; exit 0 ;;
  --logs) docker logs "$CONTAINER" 2>&1 | tail -20; exit 0 ;;
  --token)
    docker logs "$CONTAINER" 2>&1 | grep -o "http://[^ ]*token=[A-Za-z0-9_-]*" | tail -1 \
      || die "还没启动过，或日志里没有 token"
    exit 0 ;;
esac

command -v docker >/dev/null || die "需要 docker"
mkdir -p "$CONF_DIR"

# ---------- 1. 镜像 ----------
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  log "构建镜像 $IMAGE（首次几分钟；从 vendor/dsh 安装并断言版本）"
  docker build -f "$ROOT/services/dsh/Dockerfile" -t "$IMAGE" "$ROOT" >"$CONF_DIR/build.log" 2>&1 \
    || { tail -20 "$CONF_DIR/build.log"; die "构建失败，见 $CONF_DIR/build.log"; }
fi

# ---------- 2. 持久卷：首次从镜像里“播种” ----------
# 直接把空卷挂到 /home/dsh/.dsh 会盖掉镜像里已经装好的 profile，必须先把镜像里的内容拷进去。
if ! docker volume inspect "$VOLUME" >/dev/null 2>&1; then
  docker volume create "$VOLUME" >/dev/null
  log "初始化卷 $VOLUME"
fi
# 探针和播种都必须 --entrypoint sh（否则镜像的 entrypoint 会把它们当 dsh 参数），
# 并且要 --user root：镜像以 uid 10001 运行，新卷的根属于 root。
if [ -z "$(docker run --rm --user root --entrypoint sh -v "$VOLUME:/data" "$IMAGE" -c 'ls -A /data 2>/dev/null | head -1')" ]; then
  log "从镜像播种 profile 到卷（否则 patch 会报 entry not found）"
  docker run --rm --user root --entrypoint sh -v "$VOLUME:/data" "$IMAGE" \
    -c 'cp -a /home/dsh/.dsh/. /data/ && chown -R 10001:10001 /data'
fi

# ---------- 3. 执行器登记 ----------
if [ -z "$AGENTS" ]; then
  log "未提供 AGENTS，沿用 $CONF_DIR/executors.json（没有则没有任何执行器）"
else
  printf '%s' "$AGENTS" >"$CONF_DIR/executors.txt"
fi

python3 - "$CONF_DIR" <<'PY'
import json, pathlib, sys
conf = pathlib.Path(sys.argv[1])
raw = (conf / "executors.txt").read_text().strip() if (conf / "executors.txt").exists() else ""
entries = [item.split(":", 1) for item in raw.split() if ":" in item]
agents = [{"agentId": a, "kind": "dsh", "label": a,
           "declared": ["shell", "fs.write", "git"],
           "allow": ["shell", "fs.write", "git"],
           "leaseTtlMs": 120000} for a, _ in entries]
tokens = {t: a for a, t in entries}
patch = {"agents": agents, "tokens": tokens}
(conf / "executors.json").write_text(json.dumps(patch, indent=2, ensure_ascii=False))
yaml = ["- id: astronexus-orchestrate", "  config:", "    agents:"]
for a in agents:
    yaml += [f"      - agentId: {a['agentId']}", "        kind: dsh",
             f"        label: {a['label']}",
             f"        declared: [{', '.join(a['declared'])}]",
             f"        allow: [{', '.join(a['allow'])}]",
             f"        leaseTtlMs: {a['leaseTtlMs']}"]
yaml += ["- id: astronexus-executor-gateway", "  config:", "    tokens:"]
for token, agent in tokens.items():
    yaml.append(f"      {token}: {agent}")
yaml += ["    pullTimeoutMs: 15000"]
(conf / "cloud-extra.yml").write_text("\n".join(yaml) + "\n")
PY

# ---------- 4. 起容器 ----------
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
docker run -d --name "$CONTAINER" \
  -p "$PORT:3080" \
  -v "$VOLUME:/home/dsh/.dsh" \
  -v "$CONF_DIR/cloud-extra.yml:/home/dsh/.dsh/cordis.patch.yml:ro" \
  -e DEEPSEEK_API_KEY="${DEEPSEEK_API_KEY:-}" \
  --restart unless-stopped \
  "$IMAGE" >/dev/null

for _ in $(seq 1 60); do
  curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/" 2>/dev/null && break
  sleep 1
done
curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/" || die "没起来：docker logs $CONTAINER"

log "运行中：$CONTAINER，端口 $PORT，卷 $VOLUME，配置 $CONF_DIR/cloud-extra.yml"
if [ -n "$AGENTS" ]; then
  for entry in $AGENTS; do
    agent="${entry%%:*}"; token="${entry#*:}"
    code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/_astronexus/executor/hello" \
      -H 'content-type: application/json' -H "authorization: Bearer $token" \
      -d "{\"agentId\":\"$agent\",\"kind\":\"dsh\",\"declared\":[\"shell\"]}")
    log "自检 $agent hello -> HTTP $code"
  done
fi
log "Web: $(docker logs "$CONTAINER" 2>&1 | grep -o 'http://[^ ]*token=[A-Za-z0-9_-]*' | tail -1 | sed "s#http://[^/]*#http://127.0.0.1:$PORT#")"
