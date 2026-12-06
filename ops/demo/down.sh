#!/usr/bin/env bash
# 收摊：停容器、停 runner、停假模型（保留 /tmp 下的日志便于排查）
set -uo pipefail
TMP="${TMPDIR:-/tmp}/astronexus-demo"
docker rm -f "${DEMO_CLOUD:-astronexus-demo}" >/dev/null 2>&1 || true
pkill -f "device-runner/runner.mjs" 2>/dev/null || true
pkill -f "ops/demo/fake-llm.mjs" 2>/dev/null || true
echo "[demo] 已停止；日志留在 $TMP"
