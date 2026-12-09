# NPM 反代：token 同步

DSH 每次进程启动会 mint 一个新的 **launch token**，而 `?token=` 只在 `GET /` 上被接受一次，
用来换一个 30 天的签名 cookie。

- cookie 的签名密钥在 `$DSH_HOME/.credentials.yaml`（卷内），**重启不影响已发的 cookie**；
- 但**新设备第一次访问**需要当前这个 token，否则用户得手动粘一次。

## 做法

nginx 在 `location = /` 里用 `rewrite ... break` 把 token 内联到上游请求：

```nginx
location = / {
    auth_request /oauth2/auth;
    error_page 401 = /oauth2/sign_in;
    ...
    if ($http_cookie !~ "dsh-auth-") {
        rewrite ^ /?token=<当前 token> break;
    }
    proxy_pass http://astronexus-cloud:3080$uri$is_args$args;
}
```

要点：

- **用 `break` 而不是 `302`**：token 只出现在 nginx→DSH 的内部请求里，客户端看不到。
  `302` 会先把 `Location: ...?token=` 发给未登录的人（rewrite 阶段早于 access 阶段）。
- **`proxy_pass` 必须用 `$uri$is_args$args`**，不能用 include 里的 `$request_uri`
  ——后者是原始 URI，rewrite 不生效；而且会和 include 里的 `proxy_pass` 冲突（duplicate）。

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
