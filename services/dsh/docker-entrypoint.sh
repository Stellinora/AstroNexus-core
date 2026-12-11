#!/usr/bin/env bash
set -euo pipefail

profile="${DSH_PROFILE:-astronexus-web}"
args=(--profile "$profile")

# $DSH_HOME 是卷。卷是构建时从镜像拷过去的副本，所以：
#   1. 镜像里改了 profile 的 patch（增删插件行），卷上还是旧的；
#   2. 镜像里新增的插件包，卷上的 profile 不认识。
# 这里每次启动都把「我们自己的」profile 配置从镜像同步回卷，再补挂包。
# 只同步我们烘焙的这两份配置，用户数据（会话、凭据、记忆库）一概不动。
image_profile="/opt/astronexus/profile"
[[ "$profile" == *-web ]] && image_profile="/opt/astronexus/profile-web"
user_profile="${DSH_HOME:-$HOME/.dsh}/profiles/$profile"
if [[ -d "$image_profile" && -d "$user_profile" ]]; then
  for file in cordis.yml cordis.patch.yml; do
    [[ -f "$image_profile/$file" ]] && cp "$image_profile/$file" "$user_profile/$file"
  done
fi

for bundle in /opt/astronexus/bundle /opt/astronexus/workspace /opt/astronexus/gateway /opt/astronexus/reflect /opt/astronexus/memory /opt/astronexus/orchestrate /opt/astronexus/communicator; do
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
