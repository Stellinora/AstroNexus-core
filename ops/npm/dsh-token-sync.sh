#!/usr/bin/env bash
# 把 DSH 的 launch token 同步进 NPM 的反代配置。
#
# 为什么需要：DSH 每次进程启动都会 mint 一个新的 launch token，而 `?token=` 只在
# `GET /` 上被接受一次，用来换一个 30 天的签名 cookie。cookie 的签名密钥存在
# $DSH_HOME/.credentials.yaml 里（卷内），所以重启不影响已发的 cookie；
# 但「新设备第一次访问」时，nginx 需要拿到**当前**这个 token 才能替用户完成兑换。
#
# 用法：
#   bash dsh-token-sync.sh <容器名> <站点域名:端口> [NPM 容器名] [proxy_host id]
#   bash dsh-token-sync.sh astronexus-cloud dsh.example.com:10000
#
# 建议挂在 cron 上（每 5 分钟），容器重建后自动跟上。
set -euo pipefail

CONTAINER="${1:?需要 DSH 容器名}"
AUTHORITY="${2:?需要站点域名:端口}"
NPM="${3:-nginx-proxy-manager-app-1}"
HOST_ID="${4:-19}"

TOKEN="$(docker logs "$CONTAINER" 2>&1 | grep -o 'token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)"
if [ -z "${TOKEN:-}" ]; then
  echo "取不到 $CONTAINER 的 launch token" >&2
  exit 1
fi

CONF="/data/nginx/proxy_host/${HOST_ID}.conf"

docker exec "$NPM" sh -c "grep -q 'token=' $CONF" || {
  echo "$CONF 里没有 token 注入块，先按 docs/23 §二点五 的模板生成一次" >&2
  exit 1
}

CURRENT="$(docker exec "$NPM" sh -c "grep -o 'token=[A-Za-z0-9_-]*' $CONF | head -1 | cut -d= -f2")"
if [ "$CURRENT" = "$TOKEN" ]; then
  echo "token 已是最新（$AUTHORITY），无需改动"
  exit 0
fi

docker exec "$NPM" sh -c "sed -i 's/token=[A-Za-z0-9_-]*/token=$TOKEN/g' $CONF"
docker exec "$NPM" nginx -t >/dev/null 2>&1 || {
  echo "改完后语法出错，回滚" >&2
  docker exec "$NPM" sh -c "sed -i 's/token=[A-Za-z0-9_-]*/token=$CURRENT/g' $CONF"
  exit 1
}
docker exec "$NPM" nginx -s reload
echo "已更新 $AUTHORITY 的 launch token 并重载 nginx"
