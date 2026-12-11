# 基础镜像按 digest 固定（linux/amd64，node:24-bookworm-slim）。
FROM node:24-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c

ARG DSH_VERSION=0.2.1-rc.2

ENV DSH_HOME=/home/dsh/.dsh \
    NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false

RUN apt-get update \
 && apt-get install -y --no-install-recommends patch ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# 只从 vendored tarball 安装（ADR 0005 §1、docs/15 §2.2）：先校验 sha256，再装本地包，
# 最后断言 dsh --version 与 ARG 一致。registry 只用于解析 DSH 的第三方传递依赖。
# 传递依赖尚未 vendor 化（docs/15 §8），因此这一步仍需要网络。
COPY vendor/dsh /opt/astronexus/vendor/dsh

# 上游部分包带 install scripts；npm 11+ 默认拦截，这里显式放行。
RUN set -eux; \
    cd /opt/astronexus/vendor/dsh; \
    sha256sum -c SHA256SUMS; \
    npm install -g --no-fund --no-audit \
      --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs \
      ./deepseek-ai-dsh-*.tgz \
      "pnpm@12.15.0"; \
    npm cache clean --force

# 冻结断言的运行时一半：tarball 装错版本、或 registry 上有同名包被误装，都在这里失败。
RUN set -eux; \
    version="$(dsh --version)"; \
    [ "$version" = "${DSH_VERSION}" ] || { echo "dsh --version = $version, expected ${DSH_VERSION}" >&2; exit 1; }

WORKDIR /opt/astronexus
COPY services/dsh/profile ./profile
COPY services/dsh/profile-web ./profile-web
# 执行器 profile 也进镜像：同一份镜像可以当云端，也可以当执行器（runner 在 bundle 里）。
COPY services/dsh/profile-worker ./profile-worker
COPY services/dsh/profile-worker-acp ./profile-worker-acp
COPY services/dsh/bundle ./bundle
# domain 是共享的纯逻辑层（memory / experience / episode / executor 的契约与存储实现），
# 被四个插件包共用，所以单独成包（docs/24）。
COPY packages/domain ./domain
COPY packages/gateway ./gateway
# 反思 Worker：独立包，只读 episode 与写记忆/经验，自己不带工具
COPY packages/reflect ./reflect
# 记忆：12 个工具 + 两段提示词注入 + 三个事件钩子，提供 astronexusMemory
COPY packages/memory ./memory
# 编排：4 个 agent_* 工具 + 花名册 + 审批门，委派但不执行
COPY packages/orchestrate ./orchestrate
# 通信：device_probe / device_list 两个工具，靠 gateway 问、靠 workspace 定址
COPY packages/communicator ./communicator
# 工作区信任根：独立包，和 bundle 分开装，避免又挤成一个包
COPY packages/workspace ./workspace
COPY services/dsh/brand ./brand
COPY patches ./patches
COPY services/dsh/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh

# 仓库里用 workspace:* 互相引用，镜像里没有 workspace，所以靠这条 symlink 农场解析：
# 任何 /opt/astronexus/* 下的包向上找 node_modules 都能找到 @astronexus/dsh-domain。
# 同时把 bundle 清单里的 workspace:* 依赖删掉——pnpm 在镜像里解析不了它。
RUN set -eux; \
    mkdir -p /opt/astronexus/node_modules/@astronexus; \
    ln -sfn ../../domain /opt/astronexus/node_modules/@astronexus/dsh-domain; \
    ln -sfn ../../gateway /opt/astronexus/node_modules/@astronexus/dsh-plugin-gateway; \
    ln -sfn ../../reflect /opt/astronexus/node_modules/@astronexus/dsh-plugin-reflect; \
    ln -sfn ../../memory /opt/astronexus/node_modules/@astronexus/dsh-plugin-memory; \
    ln -sfn ../../orchestrate /opt/astronexus/node_modules/@astronexus/dsh-plugin-orchestrate; \
    ln -sfn ../../communicator /opt/astronexus/node_modules/@astronexus/dsh-plugin-communicator; \
    node -e "const fs=require('fs');const p='/opt/astronexus/bundle/package.json';const d=JSON.parse(fs.readFileSync(p,'utf8'));delete d.dependencies;fs.writeFileSync(p,JSON.stringify(d,null,2)+'\\n');"; \
    node -e "import('/opt/astronexus/node_modules/@astronexus/dsh-domain/executor/protocol.ts').then(()=>console.log('domain 可解析'))" --experimental-strip-types

# 仅当 patches/ 下有 .patch 时应用；无 patch 时该步为 no-op。
RUN set -eux; \
    for p in /opt/astronexus/patches/*.patch; do \
      [ -e "$p" ] || continue; \
      patch -p1 -d "$(npm root -g)/@deepseek-ai/dsh" < "$p"; \
    done

# 两个 profile：headless（CLI 任务/校验）与 web（云端界面）。
# 品牌静态资源：覆盖内置前端 dist（路径按 0.2.1-rc.2 固定，升级时复核）。
RUN set -eux; \
    dist="$(npm root -g)/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist"; \
    cp /opt/astronexus/brand/favicon.svg "$dist/favicon.svg"; \
    cp /opt/astronexus/brand/favicon-dark.svg "$dist/favicon-dark.svg"; \
    cp /opt/astronexus/brand/manifest.webmanifest "$dist/manifest.webmanifest"; \
    sed -i 's#<title>DeepSeek Harness</title>#<title>AstroNexus</title>#' "$dist/index.html"; \
    grep -q '<title>AstroNexus</title>' "$dist/index.html"

RUN set -eux; \
    mkdir -p "${DSH_HOME}/profiles"; \
    cp -R /opt/astronexus/profile "${DSH_HOME}/profiles/astronexus"; \
    cp -R /opt/astronexus/profile-web "${DSH_HOME}/profiles/astronexus-web"; \
    dsh plugin --profile astronexus add /opt/astronexus/bundle; \
    dsh plugin --profile astronexus-web add /opt/astronexus/bundle; \
    dsh plugin --profile astronexus add /opt/astronexus/workspace; \
    dsh plugin --profile astronexus-web add /opt/astronexus/workspace; \
    dsh plugin --profile astronexus add /opt/astronexus/gateway; \
    dsh plugin --profile astronexus-web add /opt/astronexus/gateway; \
    dsh plugin --profile astronexus add /opt/astronexus/reflect; \
    dsh plugin --profile astronexus-web add /opt/astronexus/reflect; \
    dsh plugin --profile astronexus add /opt/astronexus/memory; \
    dsh plugin --profile astronexus-web add /opt/astronexus/memory; \
    dsh plugin --profile astronexus add /opt/astronexus/orchestrate; \
    dsh plugin --profile astronexus-web add /opt/astronexus/orchestrate; \
    dsh plugin --profile astronexus add /opt/astronexus/communicator; \
    dsh plugin --profile astronexus-web add /opt/astronexus/communicator; \
    dsh --profile astronexus --dump-config > /opt/astronexus/composed-headless.yml; \
    dsh --profile astronexus-web --dump-config > /opt/astronexus/composed-web.yml; \
    grep -q 'headless-runner' /opt/astronexus/composed-headless.yml; \
    grep -q 'webserver' /opt/astronexus/composed-web.yml; \
    grep -q 'astronexus-workspace' /opt/astronexus/composed-web.yml; \
    awk '/id: session-log-deepseek/{f=1} f&&/disabled: true/{found=1;exit} END{exit !found}' /opt/astronexus/composed-web.yml

RUN useradd --create-home --uid 10001 dsh \
 && chown -R dsh:dsh /opt/astronexus "${DSH_HOME}"

# 「添加工作区」的目录选择器硬编码从 os.homedir() 开始（只暴露 maxEntries，
# 没有可配置的初始目录）。容器的 home 里除了隐藏的 .dsh 是空的，于是弹窗一片空白，
# 用户既选不了也找不到 /workspace —— 表现出来就是「无法新建工作区」。
# 放一个可见的软链，让选择器一打开就有入口。
RUN ln -sfn /workspace /home/dsh/workspaces

USER dsh
WORKDIR /workspace
EXPOSE 3080
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
