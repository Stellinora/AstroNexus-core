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

# 端口是否可绑定（不看 docker 状态：TIME_WAIT 的套接字不算占用，真监听才算）。
port_free() {
  python3 - "$PORT" <<'PY'
import socket, sys
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    sock.bind(("0.0.0.0", int(sys.argv[1])))
except OSError:
    sys.exit(1)
finally:
    sock.close()
PY
}

# 占用该端口的容器名（空格分隔）；为空表示不是 docker 容器占的。
port_holders() {
  docker ps --filter "publish=$PORT" --format '{{.Names}}' 2>/dev/null | paste -sd' ' -
}

# ---------- 0. 端口预检：先确认旧实例已停 ----------
# 踩过的坑：旧实例还活着（换了名字或换了 compose 项目）时，docker run -p 直接失败，
# 报错淹在构建日志后面，很难看出是端口问题。所以部署一开始就查，且只在构建前查。
if ! port_free; then
  holders="$(port_holders)"
  [ -n "$holders" ] || die "端口 $PORT 被非 docker 进程占用，先停掉它再部署：
  ss -ltnp 'sport = :$PORT'   或   lsof -i :$PORT
  或换端口：PORT=3081 bash core/ops/cloud-up.sh"
  others=""
  for h in $holders; do [ "$h" = "$CONTAINER" ] || others="$others $h"; done
  if [ -n "$others" ]; then
    die "端口 $PORT 被其它实例占用：${others# }（cloud-up 只会替换 $CONTAINER）。先停掉它们再部署：
  docker ps --filter publish=$PORT          # 看是谁占着
  docker rm -f <name>                       # 停掉，或
  docker compose -f $ROOT/docker/compose.yml down
  或换端口：PORT=3081 bash core/ops/cloud-up.sh"
  fi
  log "端口 $PORT 由旧实例 $CONTAINER 占用，起新容器前会先停掉"
fi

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

# ---------- 4. 起容器（先确认旧实例真的停了） ----------
if docker container inspect "$CONTAINER" >/dev/null 2>&1; then
  log "停止旧实例 $CONTAINER"
fi
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
for _ in $(seq 1 30); do
  if port_free; then break; fi
  sleep 1
done
if ! port_free; then
  holders="$(port_holders)"
  die "停掉 $CONTAINER 后端口 $PORT 仍被占用（${holders:-非 docker 进程}），未起新容器"
fi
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
