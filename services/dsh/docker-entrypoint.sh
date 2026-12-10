#!/usr/bin/env bash
set -euo pipefail

profile="${DSH_PROFILE:-astronexus-web}"
args=(--profile "$profile")

# $DSH_HOME 是卷。卷会遮住镜像里构建期写好的 profile，所以镜像里新增的插件
# 在已有卷上不会自动出现——必须每次启动时补挂一次。add 对已存在的包是幂等的。
for bundle in /opt/astronexus/bundle /opt/astronexus/workspace; do
  [[ -d "$bundle" ]] || continue
  dsh plugin --profile "$profile" add "$bundle" >/dev/null 2>&1 || true
done

if [[ "$profile" == *-web ]]; then
  args+=(--no-open --host "$(hostname -i | awk '{print $1}')")
  if [[ -n "${DSH_PUBLIC_URL:-}" ]]; then
    args+=(--public-url "$DSH_PUBLIC_URL")
  fi
  if [[ -n "${DSH_TRUSTED_HOST:-}" ]]; then
    args+=(--trusted-host "$DSH_TRUSTED_HOST")
  fi
fi

exec dsh "${args[@]}" "$@"
