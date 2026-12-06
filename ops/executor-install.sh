#!/usr/bin/env bash
# 执行器安装：worker profile + runner + 常驻单元。
#
#   ASTRO_URL=http://100.x.x.x:3080/_astronexus/executor \
#   ASTRO_TOKEN=<云端给这台机器的 token> \
#   ASTRO_AGENT_ID=pc1 \
#     bash core/ops/executor-install.sh
#
#   ... --run      前台直接跑一次（调试用）
#   ... --uninstall 移除 profile、runner 与 unit
#
#   ASTRO_MODEL_PATCH=ops/providers/opencode-go-acp.yml   # 可选：给执行器换模型路由
#                                                          （acp 模式要用带 acp 行的那个）
#
# 前置：Node >= 24；`dsh --version` 必须是 0.2.1-rc.2（与云端冻结版本一致）。
# 执行器**不需要**装 AstroNexus bundle，也**不需要** Docker。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
SHARE="${ASTRO_SHARE:-$HOME/.local/share/astronexus}"
PROFILE="${ASTRO_DSH_PROFILE:-worker}"
ACP_PROFILE="${ASTRO_ACP_PROFILE:-worker-acp}"
MODE="${ASTRO_MODE:-acp}"
CAPS="${ASTRO_CAPS:-shell,fs.write,git}"
WORKDIR="${ASTRO_CWD:-$HOME}"
EXPECTED_DSH="${EXPECTED_DSH:-0.2.1-rc.2}"

log() { printf '\033[36m[executor]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[executor] %s\033[0m\n' "$*" >&2; exit 1; }

case "${1:-}" in
  --uninstall)
    rm -rf "$DSH_HOME_DIR/profiles/$PROFILE" "$SHARE"
    rm -f "$HOME/.config/systemd/user/astronexus-runner.service"
    log "已移除（云端那条 agent 记录需要你自己删）"
    exit 0 ;;
esac

# ---------- 1. 前置检查 ----------
command -v node >/dev/null || die "需要 Node >= 24"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 24 ] || die "Node 版本过低（$(node -v)），需要 >= 24（node:sqlite 与 .ts 类型剥离）"
command -v dsh >/dev/null || die "没有 dsh：npm i -g @deepseek-ai/dsh@$EXPECTED_DSH"
FOUND_DSH="$(dsh --version)"
[ "$FOUND_DSH" = "$EXPECTED_DSH" ] || die "dsh 版本是 $FOUND_DSH，云端冻结的是 $EXPECTED_DSH"
[ -n "${ASTRO_URL:-}" ] || die "需要 ASTRO_URL（例：http://<云端>:3080/_astronexus/executor）"
[ -n "${ASTRO_TOKEN:-}" ] || die "需要 ASTRO_TOKEN（云端 tokens 里给这台机器的值）"
[ -n "${ASTRO_AGENT_ID:-}" ] || die "需要 ASTRO_AGENT_ID（必须与云端 registry 里的 agentId 一致）"

# ---------- 2. worker profile ----------
# 两个 profile 都装：worker 用于「每任务起一次」，worker-acp 用于常驻热启动。
mkdir -p "$DSH_HOME_DIR/profiles/$PROFILE" "$DSH_HOME_DIR/profiles/$ACP_PROFILE"
cp -R "$ROOT/services/dsh/profile-worker/." "$DSH_HOME_DIR/profiles/$PROFILE/"
cp -R "$ROOT/services/dsh/profile-worker-acp/." "$DSH_HOME_DIR/profiles/$ACP_PROFILE/"
log "写入 profile $PROFILE 与 $ACP_PROFILE"

for p in "$PROFILE" "$ACP_PROFILE"; do
  WARN="$(DSH_HOME="$DSH_HOME_DIR" dsh --profile "$p" --dump-config 2>&1 >/dev/null || true)"
  if [ -n "$WARN" ]; then
    printf '%s\n' "$WARN" | head -5
    die "profile $p 组合有警告，先修再装"
  fi
done
log "两个 profile 组合均 0 警告"

# ---------- 3. runner ----------
mkdir -p "$SHARE"
cp "$ROOT/services/dsh/bundle/src/executor/device-runner/runner.mjs" "$SHARE/runner.mjs"
cat >"$SHARE/env" <<ENV
ASTRO_EXECUTOR_URL=$ASTRO_URL
ASTRO_TOKEN=$ASTRO_TOKEN
ASTRO_AGENT_ID=$ASTRO_AGENT_ID
ASTRO_CAPS=$CAPS
ASTRO_MODE=$MODE
ASTRO_DSH_PROFILE=$PROFILE
ASTRO_ACP_PROFILE=$ACP_PROFILE
ASTRO_CWD=$WORKDIR
DSH_HOME=$DSH_HOME_DIR
ENV
# 执行器的模型路由单独放一个覆盖文件，installer 只负责把它接进 ACP 宿主。
if [ -n "${ASTRO_MODEL_PATCH:-}" ]; then
  cp "$ASTRO_MODEL_PATCH" "$SHARE/model.yml"
  printf 'ASTRO_ACP_COMMAND=%s --profile %s --patch %s\n' \
    "$(command -v dsh)" "$ACP_PROFILE" "$SHARE/model.yml" >>"$SHARE/env"
  log "模型路由覆盖：$SHARE/model.yml"
fi
chmod 600 "$SHARE/env"
log "runner 与配置写入 $SHARE"

# ---------- 4. 常驻单元 ----------
if [ ! -d /run/systemd/system ]; then
  log "没有 systemd（WSL/macOS）：用这条命令前台常驻"
  log "  set -a; . $SHARE/env; set +a; node $SHARE/runner.mjs"
else
  mkdir -p "$HOME/.config/systemd/user"
  cat >"$HOME/.config/systemd/user/astronexus-runner.service" <<UNIT
[Unit]
Description=AstroNexus executor runner ($ASTRO_AGENT_ID)
After=network-online.target

[Service]
EnvironmentFile=$SHARE/env
ExecStart=$(command -v node) $SHARE/runner.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
UNIT
  log "unit 写入 ~/.config/systemd/user/astronexus-runner.service"
  log "启用：systemctl --user daemon-reload && systemctl --user enable --now astronexus-runner"
fi

# ---------- 5. 冒烟 ----------
if [ "${1:-}" = "--run" ]; then
  log "前台运行（Ctrl-C 结束）"
  set -a; . "$SHARE/env"; set +a
  exec node "$SHARE/runner.mjs"
fi

log "完成。下一步："
log "  1) 给执行器模型凭据：export DEEPSEEK_API_KEY=...   或写入 $DSH_HOME_DIR/.credentials.yaml"
log "  2) 启动：systemctl --user start astronexus-runner   （无 systemd 用上面的前台命令）"
log "  3) 云端确认：agent_list 应看到 $ASTRO_AGENT_ID 为 online"
log "  模式：$MODE（acp = 常驻热启动；dsh = 每任务起一次；capability = 只跑本机小动作）"
