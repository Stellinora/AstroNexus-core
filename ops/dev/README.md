# 用真浏览器驱动 DSH Web

API 层看不出 UI 问题。两个例子：目录选择器硬编码从 `os.homedir()` 起步，
而容器的 home 是空的；WebSocket 通了但 mux 还没就绪。这些只有真点一遍才知道。

这里用 Docker 里的 Playwright + Chromium，**不依赖宿主机的浏览器**，
也就不需要在你自己的 Chrome/Edge 上开调试端口。

## 构建

```bash
# 基础镜像用本项目已有的 dsh 镜像（自带 node 24）
cat > /tmp/Dockerfile.browser <<'DOCKER'
FROM astronexus/dsh:dev
USER root
RUN sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/*.sources \
 && apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      libnspr4 libnss3 libasound2 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
      libgbm1 libpango-1.0-0 libcairo2 libxkbcommon0 libxcomposite1 libxdamage1 \
      libxfixes3 libxrandr2 libx11-6 libxcb1 libxext6 fonts-liberation \
 && rm -rf /var/lib/apt/lists/*
DOCKER
docker build -f /tmp/Dockerfile.browser -t astronexus/browser:dev .
```

Chromium 本身用国内镜像装（官方 CDN 在这边经常卡在 40%）：

```bash
PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright \
  npx playwright install chromium
```

## 跑

```bash
BYPASS=<调试旁路口令> docker run --rm -u 0 --entrypoint node \
  --add-host dsh.rosefinch.duckdns.org:100.91.44.79 \
  --add-host auth.rosefinch.duckdns.org:100.91.44.79 \
  -v $PWD:/pw -v ~/.cache/ms-playwright:/browsers \
  -e PLAYWRIGHT_BROWSERS_PATH=/browsers -e BYPASS \
  astronexus/browser:dev /pw/ui-probe.mjs add-workspace
```

## 注意

- 页面首次加载要 **30–45 秒**：插件清单 URL 有几千字符，要分多批取。
  只用 15 秒会看到 "Loading plugins…" 而误判为故障。
- `--add-host` 是必须的：域名从国内直连会被 SNI 重置，必须指到 tailnet IP。
- 调试旁路是 nginx 里的 `if ($http_x_debug_bypass = "...") { return 204; }`，
  只在 `location = /oauth2/auth403` 里，用完必须删掉并 reload。
