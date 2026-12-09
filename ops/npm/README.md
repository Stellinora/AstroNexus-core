# NPM 反代：token 同步

DSH 每次进程启动会 mint 一个新的 **launch token**，而 `?token=` 只在 `GET /` 上被接受一次，
用来换一个 30 天的签名 cookie。

- cookie 的签名密钥在 `$DSH_HOME/.credentials.yaml`（卷内），**重启不影响已发的 cookie**；
- 但**新设备第一次访问**需要当前这个 token，否则用户得手动粘一次。

## 做法：以 DSH 的真实回应为准

**不要检查 cookie 是否存在**。旧 cookie 仍然叫 `dsh-auth-*`，但签名、端口甚至密钥世代
都可能不匹配，DSH 会回 401——而"存在即已兑换"的假设会让注入被跳过，用户永远进不去。

改成：让请求照常打到 DSH，**它回 401 就 302 到带 token 的地址**。

```nginx
location = / {
    auth_request /oauth2/auth403;        # 未登录 → 403
    error_page 403 = /oauth2/sign_in;

    proxy_intercept_errors on;
    error_page 401 = @dsh_reissue;       # 上游 401 → 补 token

    proxy_pass http://astronexus-cloud:3080$uri$is_args$args;
}

location @dsh_reissue {
    if ($arg_token = "") { return 302 /?token=<当前 token>; }
    return 401;                           # 带了 token 还失败 → 不再回跳
}
```

### 为什么 auth_request 指向 `auth403` 而不是 `/oauth2/auth`

两者都产生 401：`auth_request` 失败是 401，上游 DSH 缺 cookie 也是 401，会撞在同一个
`error_page` 上。把"未登录"包一层转成 403，401 就只可能来自上游，语义不再混淆：

```nginx
location = /oauth2/auth403 {
    internal;
    proxy_pass http://oauth2-proxy:4180/oauth2/auth;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_intercept_errors on;
    error_page 401 = @deny403;
}
location @deny403 { return 403; }
```

### 致命细节：不要在 `location /` 里 `include proxy.conf`

NPM 的 `conf.d/include/proxy.conf` 里是：

```nginx
proxy_set_header Host $host;        # $host 不含端口
proxy_pass       $forward_scheme://$server:$port$request_uri;
```

DSH 的会话 cookie **名字和签名都按 `host:port` 派生**。端口一丢，cookie 就"查无此项"，
表现为：**围栏通过（401 而不是 403），但 `/api` 一律 `unauthorized`**。

而且即使在 include 之后写 `proxy_set_header Host $http_host;`，实测仍失效
（`proxy_pass` 带变量时的头处理行为）。**结论：把这个 location 的头全部显式写出来，
不要 include proxy.conf。** 参考 `dsh-site.conf.template`。

### 两个细节

- **`proxy_pass` 用 `$uri$is_args$args`**，不能用 include 里的 `$request_uri`
  ——后者是原始 URI；而且和 include 的 `proxy_pass` 并存会报 duplicate。
- **token 出现在 302 的 Location 里**。这只有在请求已经通过 OIDC 之后才可能发生
  （`auth_request` 在 access 阶段先跑，未登录根本到不了 401 分支），所以只会给
  已登录用户看到；DSH 兑换完成后立刻 303 到 `./`，URL 里的 token 也随之消失。

## token 会变

容器重建 → token 变 → 配置里的内联值过期。用 `dsh-token-sync.sh` 跟上：

```bash
# 手动
bash dsh-token-sync.sh astronexus-cloud dsh.example.com:10000

# 常驻（systemd user timer，每 5 分钟）
~/.config/systemd/user/dsh-token-sync.{service,timer}
systemctl --user enable --now dsh-token-sync.timer
```

脚本只改那一处 `token=`，改完先 `nginx -t`，失败就回滚，不会把站点弄挂。
