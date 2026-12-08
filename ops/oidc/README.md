# 单人模式的登录与访问控制（OIDC）

> 适用：一台机器、一个用户、想在**网页入口**上加真实身份认证（而不是只靠一个 token）。
> 需要宿主机上已有 **nginx-proxy-manager**（TLS 终结）与 **Authentik**（OIDC 提供方）；
> 两者都是常见自建组件，若还没有，先按各自官方文档起起来。

## 为什么不是「在应用里做登录」

DSH 的 Web 是一个**能执行任意 bash 的运行时**。真正的边界是容器与卷，不是登录框：
拿到宿主机权限的人，OIDC 拦不住。所以这里的定位是——

- **OIDC 解决**：谁能从网络打开这个界面（防 token 泄露、防设备丢失、可随时踢人）；
- **Docker 解决**：DSH 的数据与进程边界。

两者叠加，而不是用一个替代另一个。

## 三层结构

```
浏览器 / 手机
   │
   ▼  ① 网络：WireGuard（tailnet）或公网 TLS
nginx-proxy-manager          ② TLS 终结，只暴露一个域名
   │
   ▼  ③ 身份：OIDC
oauth2-proxy ──OIDC──→ Authentik（只放行白名单邮箱）
   │  注入 X-Auth-Request-Email，剥掉伪造头
   ▼
astronexus-cloud（无 ports:，只在 docker 内网）
   └─ DSH 自己的 ?token= 作为第二因子
```

## 一、Authentik 侧（约 5 分钟）

1. **Applications → Providers → Create**，选 `OAuth2/OpenID Provider`
   - Client type: `Confidential`
   - Redirect URI: `https://<你的域名>/oauth2/callback`
   - Scopes: `openid profile email`
2. **Applications → Create**，绑定刚建的 Provider，slug 记下来（用于 issuer URL）
3. 复制 **Client ID / Client Secret**

Issuer URL 的形态是：

```
https://<Authentik 域名>/application/o/<application-slug>/
```

## 二、DSH 侧：不要发布端口

```yaml
services:
  astronexus-cloud:
    # 没有 ports: —— 这就是安全边界
    networks: [astro-internal]
    environment:
      DSH_PUBLIC_URL: https://<你的域名>/
      DSH_TRUSTED_HOST: <你的域名>
```

`DSH_TRUSTED_HOST` 不能省：DSH 的 `/api` 有一道 browser-trust 围栏，只认它自己的 authority；
经反向代理进来时 authority 变了，不声明就会被 403。

DSH 仍然监听容器自己的第一块网卡（entrypoint 默认），**不要**传 `--host 0.0.0.0`，它会被拒绝。

## 三、oauth2-proxy 侧

见 [compose.yml](compose.yml)。关键参数只有四个：

| 参数 | 作用 |
|---|---|
| `--upstream=http://astronexus-cloud:3080/` | 当反代，而不是 forward-auth（单人场景更少出错） |
| `--authenticated-emails-file` | 白名单，一行一个邮箱 |
| `--redirect-url=${PUBLIC_URL}oauth2/callback` | 必须与 Authentik 里登记的完全一致 |
| `--set-xauthrequest=true` + `--pass-user-headers=false` | 注入可信身份头、丢弃客户端伪造的同名头 |

## 四、NPM 侧

```
Proxy Host:   <你的域名>
Forward Host: astro-oauth2      ← 指向 oauth2-proxy，不是 DSH
Forward Port: 4180
SSL:          Let's Encrypt（或已有证书）
Websockets:   ✅ 必须开（DSH 的界面走 WS）
```

## 四点五、复用已有 oauth2-proxy（forward-auth 模式）

如果宿主机上已经有 oauth2-proxy 在为别的站点做 forward-auth，**不必再起一个**。做法是把
新站点的 nginx 配置写成和现有站点一样的三段：

```nginx
location /oauth2/            { proxy_pass http://oauth2-proxy:4180; ... }
location = /oauth2/auth      { internal; proxy_pass http://oauth2-proxy:4180/oauth2/auth; ... }
location /                   { auth_request /oauth2/auth; error_page 401 = /oauth2/sign_in; ... }
```

此时 DSH 容器只需要：

```bash
docker run -d --name astronexus-cloud \
  --network <NPM 的网络> \            # 不发布端口
  -e DSH_PUBLIC_URL=https://dsh.<域名>:<端口>/ \
  -e DSH_TRUSTED_HOST=dsh.<域名>:<端口> \
  ...
```

### 两个必须对齐的地方

**① 端口要写进 authority。** 如果 OIDC 提供方的回调都带端口（例如 `:10000`
用来绕过端口封锁），那么：

- 回调必须登记成 `https://dsh.<域名>:10000/oauth2/callback`
- `DSH_TRUSTED_HOST` 必须写成 `dsh.<域名>:10000`（**含端口**），否则围栏返回 403

实测：默认 authority → 403；`dsh.<域名>:10000` → 401（围栏放行，只剩 token 门）。

**② OIDC 客户端要登记新回调。** 否则授权端点返回
`Redirect URI not allowed for this client`（HTTP 400）。加完再测，应是 **HTTP 200 的登录页**。

## 五、验证

```bash
# 1. 未登录应被重定向到 Authentik，而不是直接 200
curl -sI https://<你的域名>/ | grep -iE "^HTTP|^location"

# 2. DSH 端口不应从宿主机可达（应连接失败）
curl -s -o /dev/null -w "%{http_code}\n" --max-time 3 http://<宿主机IP>:3080/ || echo "不可达（正确）"

# 3. 登录后能拿到页面
curl -sL -c /tmp/ck -b /tmp/ck https://<你的域名>/?token=<DSH token> -o /tmp/w.html -w "%{http_code}\n"
grep -c __DSH /tmp/w.html    # 期望 ≥1
```

## 五点五、这条链路的实测依据

`DSH_TRUSTED_HOST` 到底管什么，可以直接测出来（同一网络内，用真实 Host 头打 `/api`）：

```
默认 Host（容器名）      → 403   ← browser-trust 围栏拒绝
app.example.com（可信）  → 401   ← 围栏放行，只剩 token 门
evil.example.com         → 403   ← 伪造域名被拒
```

同时确认了「不发布端口」确实生效：

```
docker port astronexus-cloud  → 空（没有任何发布端口）
同网络容器按容器名访问        → 401（可达；token 门）
宿主机                          → 该端口上没有任何监听
```

所以两道门是分开的：**围栏管「谁有权发请求」，token 管「请求者是否被授权」**。
只设 token 不设 `DSH_TRUSTED_HOST`，反代会直接 403。

## 六、常见故障

| 现象 | 原因 | 处理 |
|---|---|---|
| 登录后 403 / `browser-trust` | 没设 `DSH_TRUSTED_HOST` | 补上域名（含端口，若有） |
| 界面一直“连接中” | WS 未透传 | NPM 勾 Websockets；oauth2-proxy 保持 `--reverse-proxy=true` |
| 重定向到 Authentik 后回跳 404 | `redirect-url` 与 Authentik 登记不一致 | 两边逐字符对齐，注意结尾斜杠 |
| 循环重定向 | cookie 非 secure 或域名不匹配 | `--cookie-secure=true`，且 NPM 侧必须是 HTTPS |
| `invalid_client` | client secret 复制错/多余空格 | 重新复制 |

## 七、单人模式特有的简化

不需要角色、组、RBAC。真正需要的只有三件事：

| 需求 | 做法 |
|---|---|
| 只有我能进 | `allowed-emails.txt` 一行邮箱 |
| 多设备免重复登录 | Authentik 的 SSO 会话（`--cookie-expire=12h`） |
| 随时踢掉 | Authentik 里撤销该用户的会话，或换 `COOKIE_SECRET` 重启 oauth2-proxy |

## 八、SNI 与受限网络

如果域名在国内被 SNI 审计拦截，注意：**tailnet 内的 HTTPS 是 WireGuard 隧道，SNI 不可见**，
所以 `https://<域名>` 在 tailnet 内工作正常；只有公网直连的 TLS 会被打断。
把网络入口收敛到 tailnet，是比 OIDC 更强的一层。
