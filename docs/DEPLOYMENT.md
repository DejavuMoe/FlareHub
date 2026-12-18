# FlareHub 自托管部署

FlareHub 在一个容器内提供 Web、REST API 和 `/mcp`，默认监听 `3456`。生产环境建议使用单实例、服务器本地磁盘和 HTTPS 入口。

## Compose 和首位 Owner

1. 按 [README 快速开始](../README.zh-CN.md#快速开始) 下载 `compose.yml`，默认镜像为 `ghcr.io/dejavumoe/flarehub:v0.4.0`。在同一目录执行 `mkdir -p data && chmod 700 data`。若发布者将 GHCR 包设为私有，先以具有读取权限的账号登录 GHCR。

   `./data:/app/data` 挂载整个数据目录。使用 Linux 本地文件系统，容器会以 `0600` 创建 `flarehub.db`、`flarehub.db-wal`、`flarehub.db-shm` 和自动生成的 `master.key`。容器以 root 启动后会先把数据目录交给容器内的 `bun` 用户（UID 1000，见下文）再运行服务，一般不需要手动调整属主。rootless Docker 或 user namespace 下，宿主机上看到的是映射后的 UID，属正常现象。用 Compose 的 `user:` 指定其他用户时，先确认其在宿主机上的映射，再用 `chown` 将目录和已有文件的所有权交给映射后的 UID/GID。目录保持 `0700`，已有文件可在停机后收紧至 `0600`。
2. 将 [`.env.example`](../.env.example) 复制为同目录下的 `.env`。下载单文件部署时，也可以按下面的示例创建 `.env`。限制文件权限，例如 `chmod 600 .env`。

   ```dotenv
   FLAREHUB_ORIGIN=https://flarehub.example.com
   FLAREHUB_RP_ID=flarehub.example.com
   FLAREHUB_SETUP_TOKEN=replace-with-a-random-secret
   ```

3. `FLAREHUB_ORIGIN` 填用户实际打开的站点 origin，包含 `https://` 和任何非默认端口，省略路径及尾部斜杠。`FLAREHUB_RP_ID` 只填 WebAuthn 域名，留空时取 Origin 的主机名。浏览器通常要求 HTTPS，`localhost` 可用于本地开发。变更 RP ID 后，旧 Passkey 需要重新注册。`FLAREHUB_SETUP_TOKEN` 可用 `openssl rand -hex 32` 生成，在首次创建 Owner 时填入。
4. 默认只发布宿主机的 `127.0.0.1:3456` 端口。同机 HTTPS 代理可通过该地址连接服务。执行 `docker compose pull && docker compose up -d`，然后打开配置的站点地址创建 Owner。初始化完成后可从 `.env` 清除 setup token，并用 `docker compose up -d` 应用配置。

若提供 `FLAREHUB_MASTER_KEY`，应用优先使用环境中由 64 个十六进制字符组成的密钥。Cloudflare 凭证选择和创建步骤见 [接入 Cloudflare 账号](../README.zh-CN.md#接入-cloudflare-账号)。

环境变量在启动时统一校验。取值无法使用时（端口不是数字、`FLAREHUB_ORIGIN` 带路径、保留期不是整数等），服务会列出全部问题并以非零状态退出，而不是悄悄退回默认值；`docker compose logs flarehub` 可以看到具体是哪一项。`FLAREHUB_ORIGIN` 为 `http://` 且不是本机地址时，启动日志会给出警告。

容器内的服务以非特权用户 `bun`（UID 1000）运行。容器以 root 启动时（Compose 的默认方式），入口脚本只做一件事：把数据目录的属主交给 `bun`，随后放弃 root 权限；从 v0.3 升级上来的、属主为 root 的 `./data` 会在首次启动时自动完成这一步。如果用 `user:` 或 `runAsUser` 指定了其他用户，入口脚本不会改动任何权限，需要自行保证该用户可以读写数据目录。

`/api/health` 在数据库可读时返回 200 以及当前版本号，数据库不可用时返回 503，可直接用于容器健康检查和外部探活。

## 发布和更新镜像

发布前把 `compose.yml` 的 `image:` 标签以及 `README.md`、`README.zh-CN.md` 下载地址中的版本改成即将发布的版本。推送 `v*` Git 标签时，发布流程会为同一镜像推送版本标签和 `latest`，均提供 `linux/amd64` 与 `linux/arm64`。

升级时，将旧版 Compose 文件替换为新版本的 `compose.yml`（新版本可能增加了需要传入容器的环境变量），继续使用现有 `.env` 和 `./data`。跨版本升级前先阅读 [CHANGELOG](../CHANGELOG.md) 中对应版本的「升级须知」。把 `image:` 标签改为要升级到的版本，再运行 `docker compose pull && docker compose up -d`。

数据库结构在启动时自动升级：每个版本只执行尚未应用的迁移，每步迁移在一个事务内完成，失败时数据库停留在上一个完整版本并拒绝启动。升级后的数据库不能再交给旧版本运行，旧版本会在启动时报错退出；需要回退时，恢复升级前的备份。因此升级前请先按 [SQLite WAL 备份和恢复](#sqlite-wal-备份和恢复) 做一次备份。

## 推荐：用 SSH `-L` 隧道临时接入本地 AI

只在需要让本地 AI（Claude Code / Codex）查看或操作 Cloudflare 时才接入，不必把 FlareHub 暴露到公网。

1. 使用 `compose.yml` 默认的 `127.0.0.1:3456:3456` 端口映射，仅在服务器本机发布端口。
2. 需要时在本地打开隧道：

```bash
ssh -N -L 3456:127.0.0.1:3456 user@your-server
```

3. 把 Claude Code / Codex 的 MCP 地址指向 `http://127.0.0.1:3456/mcp`，携带 `Bearer fhmcp_...` Token。
4. 任务完成后按 `Ctrl+C` 关闭隧道，攻击面随之归零。

## HTTPS 反向代理

以下三种方式任选其一。若代理也在容器中，把它连入 FlareHub 的 Compose 网络，使用 `http://flarehub:3456` 作为上游，并可省略 FlareHub 的主机端口发布。确保 `/mcp` 与 `/api` 的 `Authorization` 头（MCP Token 和命令行的访问令牌）以及通知回调路径原样传给应用。

### 客户端地址与 `FLAREHUB_TRUST_PROXY`

审计日志、会话记录和登录限速都要用到客户端 IP。`X-Forwarded-For` 可以由任何客户端随意填写，所以 FlareHub 默认忽略它，只认 TCP 连接的对端地址。经过反向代理访问时，对端永远是代理本身，需要把 `FLAREHUB_TRUST_PROXY` 设为 FlareHub 前面受信任代理的层数：

| 部署方式 | 取值 |
| --- | --- |
| 直接访问，无代理 | 不设置（默认 `0`） |
| 一层 Caddy、Nginx 或 Cloudflare Tunnel | `1` |
| Cloudflare 橙云代理后再接一层 Caddy 或 Nginx | `2` |

取值大于实际层数时，客户端可以伪造自己的 IP；小于实际层数时，记录到的会是某一层代理的地址。设置后 FlareHub 从 `X-Forwarded-For` 的右侧数第 N 项读取客户端地址。

### 响应头与跨站请求

FlareHub 自带 `Content-Security-Policy`、`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy` 等响应头，`FLAREHUB_ORIGIN` 为 `https://` 时还会发送 `Strict-Transport-Security`，反向代理不需要重复配置。

浏览器发起的写请求（非 GET）必须来自 FlareHub 自己的页面：请求的 `Origin` 要么等于 `FLAREHUB_ORIGIN`，要么其主机名与请求的 `Host` 一致，否则返回 403。反向代理需要把原始 `Host` 传给 FlareHub（Caddy 默认如此，Nginx 见下方的 `proxy_set_header Host $host`）。不带 `Origin` 的请求（curl、脚本、Telegram 与飞书回调）不受影响。

### Caddy

在同机 Caddy 的 `Caddyfile` 中配置域名并将 DNS 指向服务器：

```caddyfile
flarehub.example.com {
    reverse_proxy 127.0.0.1:3456
}
```

### Nginx

先为域名准备有效的 TLS 证书，再加载此站点配置：

```nginx
server {
    listen 80;
    server_name flarehub.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name flarehub.example.com;
    ssl_certificate     /etc/letsencrypt/live/flarehub.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/flarehub.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3456;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;
    }
}
```

### Cloudflare Tunnel

为 Tunnel 添加 Published application route，将 `flarehub.example.com` 指向宿主机 `cloudflared` 可访问的 `http://127.0.0.1:3456`。`FLAREHUB_ORIGIN` 使用 Tunnel 对外提供的 `https://flarehub.example.com`。如果启用了 Cloudflare Access，请确认 MCP 客户端和 Telegram / 飞书回调能按相应策略到达各自路径。参见 [Cloudflare Tunnel 发布应用](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/)。

部署后可用 `curl -fsS https://flarehub.example.com/api/health` 检查公网入口。

## 单点登录（OIDC 与 Cloudflare Access）

FlareHub 可以把登录交给外部身份提供方，支持两种方式，默认都关闭，可以同时启用：

- **OIDC**：任何支持标准发现文档（`/.well-known/openid-configuration`）的提供方，例如 Keycloak、Authentik、Okta、Google。登录页会出现「使用 <名称> 登录」按钮，走授权码流程并强制 PKCE（S256）。
- **Cloudflare Access**：FlareHub 位于 Access 应用之后时，带着有效 Access 断言打开站点的人会直接登录。

单点登录成功后得到的是普通 FlareHub 会话，时长同样由 `FLAREHUB_SESSION_TTL_DAYS` 决定。此时不再询问 FlareHub 自己的 TOTP，多因素认证交给身份提供方负责。

### 账号如何对应

- 第一次登录时，用提供方**已验证**的邮箱找到同邮箱的 FlareHub 用户，并记下提供方的 subject（用户唯一标识）。此后只按 subject 对应，不再看邮箱：提供方那边改了邮箱，登录进来的仍是原来的用户。
- 已关联的用户被另一个 subject 用相同邮箱登录时会被拒绝，避免邮箱被回收再分配后接管旧账号。确认是同一个人（例如在提供方重建了账号）时，由管理员在「用户与角色」中解除该用户的 SSO 关联，对方下次登录会按邮箱重新关联。
- 停用的用户一律拒绝，无论通过哪种方式。
- 自动创建用户默认关闭。开启后，没有对应用户的人会以全局范围的默认角色（或按声明映射到的角色）创建，**永远不会得到 Owner**；把默认角色或映射目标写成 Owner 时，服务拒绝启动。默认情况下角色映射只在创建用户时生效，之后的权限调整在 FlareHub 中进行；开启[角色同步](#角色同步)后，每次登录都会按映射重新设定角色。
- 「用户与角色」列表会给已关联的用户标上 SSO 或 Access，菜单中可以解除关联（可撤销）。

每次单点登录、拒绝、关联、自动创建和角色同步都会写入审计日志（`auth.login`、`auth.sso`、`auth.sso.link`、`auth.sso.provision`、`auth.sso.role`，解除关联为 `rbac.user.sso_unlink`），其中不包含任何令牌。来自同一地址的无效回调、伪造或过期令牌与错误密码一样计入登录限速。

### OIDC

在身份提供方创建一个 Web 应用（OIDC 客户端），回调地址（Redirect URI）填 `<FLAREHUB_ORIGIN>/api/auth/oidc/callback`，例如 `https://flarehub.example.com/api/auth/oidc/callback`；登出后重定向地址（Post Logout Redirect URI）填 `<FLAREHUB_ORIGIN>/login`，例如 `https://flarehub.example.com/login`，见下方[联动登出](#联动登出)。然后在 `.env` 中配置：

| 环境变量 | 说明 |
| --- | --- |
| `FLAREHUB_OIDC_ISSUER` | 提供方的 Issuer URL，必须与发现文档中的 `issuer` 一致，例如 `https://sso.example.com/realms/ops`。设置后即启用 OIDC |
| `FLAREHUB_OIDC_CLIENT_ID` | 客户端 ID，必填 |
| `FLAREHUB_OIDC_CLIENT_SECRET` | 客户端密钥。公共客户端可留空，仅靠 PKCE 保护授权码 |
| `FLAREHUB_OIDC_SCOPES` | 请求的 scope，默认 `openid email profile`，始终包含 `openid` |
| `FLAREHUB_OIDC_NAME` | 按钮上显示的名称，默认 `SSO`，最多 40 个字符 |
| `FLAREHUB_OIDC_ALLOWED_DOMAINS` | 允许登录的邮箱域名，逗号分隔，例如 `example.com,example.org`。留空表示不限制；对已关联的用户同样生效 |
| `FLAREHUB_OIDC_AUTO_PROVISION` | `true` 时为没有对应用户的人自动创建账号，默认 `false` |
| `FLAREHUB_OIDC_DEFAULT_ROLE` | 映射都不匹配时给的角色：`viewer`（默认）、`operator`、`admin`，或自定义角色的 ID 或名称；`none` 表示不给角色，此时登录被拒绝。开启角色同步且未设置时视为 `none` |
| `FLAREHUB_OIDC_ROLE_CLAIM` | 用来挑选角色的声明，例如 `groups`，支持 `a.b` 形式的嵌套路径 |
| `FLAREHUB_OIDC_ROLE_MAP` | `声明值=角色`，逗号分隔，按书写顺序取第一个匹配，例如 `flarehub-admins=admin,flarehub-ops=operator`；都不匹配时用默认角色 |
| `FLAREHUB_OIDC_LOGOUT` | 在 FlareHub 退出时是否同时结束身份提供方的会话，默认 `true`（仅在提供方发现文档含 `end_session_endpoint` 时生效），设为 `false` 关闭 |
| `FLAREHUB_OIDC_SYNC_ROLES` | `true` 时每次登录都按映射重新设定用户由单点登录管理的全局角色，见[角色同步](#角色同步)。默认 `false`，需要同时设置 `ROLE_CLAIM` 和 `ROLE_MAP` |

FlareHub 会校验 state（一次有效，并与发起登录的浏览器绑定）、nonce、PKCE，以及 ID Token 的签名（使用提供方 JWKS，缓存 10 分钟，遇到未知密钥时重新获取，提供方轮换密钥无需重启）、`iss`、`aud`、`exp` 和 `iat`，只接受非对称签名算法。ID Token 不含邮箱时，会用 userinfo 端点补齐。第一次关联要求提供方给出 `email_verified: true`，不提供该声明的提供方需要在其设置中开启，否则只能由已关联的用户登录。提供方不可达、用户取消、邮箱域名不允许、用户被停用或尚未创建等情况，登录页都会给出对应的提示。

#### 联动登出

通过 OIDC 登录的用户在 FlareHub 中退出时，如果提供方的发现文档提供了 `end_session_endpoint`，浏览器会被带到该地址一并结束提供方的会话（OpenID Connect RP-Initiated Logout 1.0），随后由提供方送回 FlareHub 登录页。否则只退出 FlareHub，提供方仍处于登录状态，在同一浏览器中点「使用 <名称> 登录」会直接进入，在公用电脑上尤其需要注意。

- 请求中带有 `id_token_hint`（本次登录得到的 ID Token）、`client_id` 和 `post_logout_redirect_uri=<FLAREHUB_ORIGIN>/login`。多数提供方（例如 Keycloak、Authentik、Okta）要求事先在客户端设置中登记这个登出后重定向地址，未登记时会显示错误页而不是回到 FlareHub。
- 为此 FlareHub 会把 ID Token 与会话一起保存，使用主密钥加密（与 Cloudflare 凭据相同的 AES-256-GCM），会话结束或过期清理时一并删除；轮换主密钥时同样会重新加密。关闭该功能或提供方不支持时不会保存。
- 提供方不支持、无法登记该地址，或不希望退出 FlareHub 时影响其他应用的登录状态时，设置 `FLAREHUB_OIDC_LOGOUT=false`。
- 同时位于 Cloudflare Access 之后时，退出优先结束 Access 会话（否则下次打开页面会被 Access 立即重新登录）。

### Cloudflare Access

前提是 FlareHub 只能经由 Access 访问，例如通过 [Cloudflare Tunnel](#cloudflare-tunnel) 发布并在 Zero Trust 中为该主机名添加 Access 应用。在应用的概览页复制「Application Audience (AUD) Tag」，然后配置：

| 环境变量 | 说明 |
| --- | --- |
| `FLAREHUB_ACCESS_TEAM_DOMAIN` | 团队域名，填 `myteam` 或 `myteam.cloudflareaccess.com` 均可。与 `FLAREHUB_ACCESS_AUD` 一起设置即启用 |
| `FLAREHUB_ACCESS_AUD` | 应用的 AUD 标签，多个应用共用同一个 FlareHub 时可逗号分隔 |
| `FLAREHUB_ACCESS_ALLOWED_DOMAINS`、`FLAREHUB_ACCESS_AUTO_PROVISION`、`FLAREHUB_ACCESS_DEFAULT_ROLE`、`FLAREHUB_ACCESS_ROLE_CLAIM`、`FLAREHUB_ACCESS_ROLE_MAP`、`FLAREHUB_ACCESS_SYNC_ROLES` | 含义同上表的 OIDC 对应项。Access 令牌中来自身份提供方的自定义声明位于 `custom` 下，例如 `custom.groups` |

FlareHub 只信任 Access 附加在每个请求上的 `Cf-Access-Jwt-Assertion` 请求头，并用 `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` 的公钥校验签名、签发方、AUD 和有效期。`CF_Authorization` Cookie 和 `Cf-Access-Authenticated-User-Email` 请求头都不会被采信，因为绕过 Access 直接访问时任何人都能伪造它们。服务令牌（Service Token）没有邮箱，不能用来登录界面。用户在 FlareHub 中退出时，浏览器会被带到 `/cdn-cgi/access/logout` 一并结束 Access 会话，否则下次打开页面会立即重新登录。

`/mcp` 使用 Bearer Token，Telegram 与飞书回调由各自平台发起，它们都无法通过交互式的 Access 登录，请按需为这些路径配置 Bypass 或服务令牌策略。

### 角色同步

默认情况下，`ROLE_MAP` 只决定自动创建的用户拿到什么角色。若希望权限始终以身份提供方的组为准，为对应方式设置 `FLAREHUB_OIDC_SYNC_ROLES=true` 或 `FLAREHUB_ACCESS_SYNC_ROLES=true`（需要同时配置 `ROLE_CLAIM` 和 `ROLE_MAP`，否则服务拒绝启动）。开启后，每次通过该方式成功登录时：

- 按与自动创建相同的规则计算角色：取 `ROLE_MAP` 中第一个匹配的声明值，都不匹配时用 `DEFAULT_ROLE`。
- FlareHub 只改写**由单点登录管理的那一条全局角色**。自动创建（开启同步时）或同步写入的全局角色会被标记为由单点登录管理，「用户与角色」列表中显示「由单点登录同步」；管理员手动授予的全局角色以及账户、域名范围的角色永远不会被改动或删除。已有用户第一次同步时，会在其手动授予的角色之外新增一条受管理的全局角色；如需让身份提供方完全决定该用户的权限，请删除那些手动授予的全局角色。
- 在 FlareHub 中把受管理的角色改成其他角色或删除，会让它变成管理员自己的角色，该用户下次单点登录时身份提供方给出的角色会重新加回来。编辑对话框里也会提示这一点。
- **Owner 不受单点登录影响**，既不会被降级，也不会被改动。
- 用户已不在任何映射的组中、且没有默认角色（`DEFAULT_ROLE=none`，开启同步时未设置也视为 `none`）时，受管理的角色会被删除，登录被拒绝并提示「身份提供方没有给你分配 FlareHub 角色」。这样在身份提供方把人移出所有相关组即可收回其访问权限；如果希望这类人仍以只读身份登录，设置 `DEFAULT_ROLE=viewer`。
- 角色确有变化时写入审计日志 `auth.sso.role`，记录旧角色、新角色、登录方式以及匹配到的声明值。权限立即生效，该用户已打开的其他会话在下一次请求时就会使用新角色。

角色只在登录时同步：已经登录的会话不会因身份提供方的变化而自动更新，直到用户下次登录（会话时长由 `FLAREHUB_SESSION_TTL_DAYS` 决定）。需要立即收回权限时，请在「用户与角色」中停用该用户。

### 只允许单点登录与 Owner 恢复

设置 `FLAREHUB_SSO_ONLY=true` 后，除 Owner 以外的用户都不能再用密码或通行密钥登录，登录页只显示单点登录入口，并收起一个「Owner 使用密码登录」的入口。该选项要求至少配置了一种单点登录方式。

Owner 的密码和通行密钥始终可用，这是身份提供方故障、配置错误或证书失效时恢复访问的途径。请把 Owner 的密码保存在密码管理器中。如果连 Owner 也无法登录，在 `.env` 中删除 `FLAREHUB_SSO_ONLY`（或改为 `false`），执行 `docker compose up -d` 让配置生效，所有用户的密码登录随即恢复；同样可以删除 `FLAREHUB_OIDC_*`、`FLAREHUB_ACCESS_*` 变量完全停用单点登录。已有的关联记录不受影响，重新启用后继续有效。

单点登录相关变量同样在启动时校验：Issuer 不是 HTTPS（本机 `localhost` 除外）、只设置了 Client ID 却没有 Issuer、域名格式不对、角色映射缺少声明名等问题都会让服务列出原因并退出。

## SQLite WAL 备份和恢复

最简单的备份方式是短暂停机后打包整个 `./data`。WAL 可能含有尚未写回 `flarehub.db` 的已提交事务。需要在线备份时，使用 SQLite `.backup` 生成一致的数据库副本，并同时保管对应的主密钥。参见 [SQLite WAL 说明](https://www.sqlite.org/wal.html) 和 [SQLite CLI `.backup`](https://www.sqlite.org/cli.html#special_commands_to_sqlite3_dot_commands)。

```sh
docker compose stop flarehub
umask 077
tar -czf "flarehub-data-$(date +%Y%m%d-%H%M%S).tar.gz" data
docker compose up -d
```

若宿主机普通用户无法读取容器创建的文件，用有权限的账号执行归档并确认归档权限。把备份存到受保护的位置。通过环境注入主密钥时，备份相同版本的 `FLAREHUB_MASTER_KEY` 到独立的密钥库。通过 `FLAREHUB_DB_PATH` 或 `FLAREHUB_MASTER_KEY_FILE` 更改存放位置的部署，也需要归档实际路径中的文件。

恢复时选用同一时间点的数据库和主密钥。先检查归档内容，再停止服务并保留原目录：

```sh
archive=/path/to/flarehub-data-backup.tar.gz
tar -tzf "$archive"
docker compose stop flarehub
mv data "data.before-restore-$(date +%Y%m%d-%H%M%S)"
tar -xzf "$archive"
docker compose up -d
```

若使用外部密钥，在启动前恢复匹配的环境值或文件。启动后检查 `/api/health`，登录并使用一项现有 Cloudflare 凭证读取资产，以验证数据库和密钥配对正确。

## 凭证巡检

服务启动两分钟后以及此后每 6 小时，会对每个已保存的 Cloudflare 凭证做一次巡检：向 Cloudflare 校验凭证是否仍然有效、刷新它能看到的账户与域名，并在到期前 7 天和 1 天各提醒一次。凭证被 Cloudflare 拒绝时会立即告警并停止自动同步；网络故障、5xx 或限流不会改变凭证状态。

提醒和告警会进入拥有凭证管理权限的用户的站内收件箱；在「通知」页为渠道勾选凭证告警（`credential.attention`）后，也会推送到 Telegram、飞书、Slack、Discord 或 Webhook。

### Global API Key 账户的 R2 大文件上传

界面上传超过 10 MiB 的 R2 文件时，FlareHub 经 R2 的 S3 API 分片上传，需要 S3 凭据，而 Global API Key 没有。拥有凭证管理权限的用户可在上传对话框中为该账户创建一个专用用户 API 令牌（名称为「FlareHub R2 uploads — 账户名」，仅含该账户全部存储桶的 Workers R2 Storage Bucket Item Write 权限），其值加密保存在数据库中，只用于分片上传签名。令牌在 Cloudflare 被删除、停用或轮换后，上传会提示令牌失效，在同一处替换即可；移除令牌或删除该凭证时会一并在 Cloudflare 删除它。

## 历史数据保留期

为了让数据库不会无限增长，服务启动一分钟后以及此后每天会清理一次超过保留期的历史记录，并执行 `PRAGMA optimize`。保留期以天为单位，通过环境变量调整，设为 `0` 表示该类记录永久保留。

| 环境变量 | 默认 | 清理对象 |
| --- | --- | --- |
| `FLAREHUB_RETENTION_AUDIT_DAYS` | 365 | 审计日志 |
| `FLAREHUB_RETENTION_SNAPSHOT_DAYS` | 180 | 配置快照；每个域名最新的 20 份无论多旧都会保留，保证随时可以回滚 |
| `FLAREHUB_RETENTION_DRIFT_RUN_DAYS` | 90 | 漂移检测记录；每个监控最近的一次始终保留 |
| `FLAREHUB_RETENTION_APPROVAL_DAYS` | 180 | 已有结论的审批单；待审批的不会清理 |
| `FLAREHUB_RETENTION_NOTIFICATION_DAYS` | 90 | 站内通知 |
| `FLAREHUB_RETENTION_BULK_JOB_DAYS` | 180 | 已结束的批量任务及其明细 |

有合规留存要求时，请在升级前把 `FLAREHUB_RETENTION_AUDIT_DAYS` 设为所需天数或 `0`。清理不可撤销，被删除的记录只能从备份恢复。

## 日志与请求 ID

日志写到标准输出和标准错误，`docker compose logs flarehub` 即可查看。

- `FLAREHUB_LOG_FORMAT=json`：每行输出一个 JSON 对象（`ts`、`level`、`msg`、`detail`、`requestId`，未预期的错误另带 `stack`），便于 Loki、Vector 等采集；默认 `text` 保持 `[flarehub] …` 的可读格式。
- `FLAREHUB_LOG_REQUESTS=true`：为每个 `/api` 与 `/mcp` 请求写一行（方法、路径、状态码、耗时），健康检查除外。反向代理已有访问日志时不必开启。

每个响应都带 `X-Request-Id`。上游代理传入的 `X-Request-Id` 若为 8–64 位的字母、数字、`.`、`_`、`-` 则沿用，方便与代理日志对应；否则由 FlareHub 生成。处理该请求期间写出的日志都带同一个 ID。界面遇到服务器内部错误时会显示这个 ID，拿它到日志里搜索即可定位。

## 命令行客户端 `flarehub`

`apps/cli` 是 FlareHub 的命令行客户端，通过 REST API 查看和操作实例：区域、DNS 记录（列出、添加、修改、删除、BIND 导入导出）、清除缓存、审计日志、批量任务、快照和漂移监控。它用个人访问令牌（`fhpat_…`）登录。令牌代表创建它的用户，权限始终跟随该用户当前的角色和范围，用户被停用后立即失效；令牌不能修改密码、两步验证和通行密钥，也不能再创建令牌。

1. 在「设置 → 安全 → 访问令牌」创建令牌并选择有效期（默认 90 天）。令牌只显示一次，服务器只保存其哈希。
2. 在仓库中执行 `pnpm install` 后即可用 `bun apps/cli/src/index.ts` 运行；也可以编译成不依赖 Bun 的单个可执行文件：

```sh
pnpm --filter flarehub-cli compile   # 生成 apps/cli/dist/flarehub
```

3. 登录后按需使用：

```sh
flarehub login --url https://flarehub.example.com   # 在终端粘贴令牌，不回显
flarehub whoami
flarehub zones ls --account "Northwind Trading"
flarehub dns add example.com A www 192.0.2.10 --proxied
flarehub dns export example.com -o example.com.zone
flarehub cache purge example.com --url https://example.com/app.js
flarehub audit ls --action dns. --since 24h --json
```

登录信息保存在 `~/.config/flarehub/config.json`（Windows 为 `%APPDATA%\flarehub\config.json`），文件权限 0600。脚本和 CI 中改用 `FLAREHUB_URL` 与 `FLAREHUB_TOKEN` 环境变量即可，无需登录；也可以 `echo "$TOKEN" | flarehub login --url …`，让令牌不进入 shell 历史。经 SSH 隧道使用时把 `--url` 指向 `http://127.0.0.1:3456`。

`dns rm`、`dns import` 和 `cache purge --everything` 执行前会确认；在非交互环境必须加 `--yes`，否则以退出码 2 拒绝执行。所有命令都支持 `--json`。退出码：0 成功，1 错误，2 用法错误，3 未登录或无权限，4 对象不存在。服务器拒绝请求时，命令会显示服务器的错误信息和请求 ID，可按上节到日志中查找。

通过令牌完成的写操作都会记入审计日志，并标明所用令牌的名称。令牌泄露时，在安全页吊销它，或在仍能使用它的机器上运行 `flarehub logout --revoke`。

## 轮换主密钥

先按上节停机并完成备份。保持应用停止，用同一个 Compose 服务的镜像、环境和挂载运行 CLI：

```sh
docker compose stop flarehub
docker compose run --rm --no-deps --entrypoint bun flarehub /app/apps/server/src/cli/rotate-key.ts
```

CLI 在一个 SQLite 事务内重加密 Cloudflare 凭证、R2 上传专用令牌、TOTP 密钥、通知渠道配置和审批请求密文。文件模式会更新 `master.key`。环境变量模式下 stdout 会显示新密钥，须在私密终端执行并在启动前更新部署中的 `FLAREHUB_MASTER_KEY`。数据库提交和密钥持久化分两步完成。如果轮换中断或密钥写入失败，请保持服务停止并从轮换前的成套备份恢复，再重试。

成功后运行 `docker compose up -d`，确认凭证读取和通知正常，并备份新数据库与新密钥。从源码部署时，可在相同配置、服务已停止的情况下运行 `pnpm --filter @flarehub/server key:rotate`。

## 通知投递

Webhook、Slack、Discord 和飞书自定义机器人的地址由管理员填写，但请求是从 FlareHub 所在的网络发出的。为避免被用来访问内网，FlareHub 在发送前会解析目标主机名，只要有一个地址落在环回、私有、链路本地（含云厂商元数据地址 `169.254.169.254`）或运营商级 NAT 网段，就拒绝发送。接收端确实部署在内网时，设置 `FLAREHUB_WEBHOOK_ALLOW_PRIVATE=true` 关闭这项检查。

渠道暂时不可用时通知不会丢失：投递失败的通知进入发件箱，按 1 分钟、5 分钟、30 分钟、2 小时、6 小时的间隔重试，全部失败后放弃。渠道被停用或删除、审批单已有结论时，对应的待发通知会直接丢弃。

## Telegram 与飞书互动审批

在「通知」创建并启用相应渠道，订阅 `approval.pending`。用面板的测试按钮先确认消息能送达，再在「IM 用户绑定」把审批人的 Telegram 数字用户 ID 或飞书 `open_id` 关联到 FlareHub 用户。绑定用户须具有目标账号或站点范围的 `approval:decide`。最后提交一条测试审批，通过拒绝按钮验证回调可用。

### Telegram Long Polling

用 BotFather 创建机器人，将机器人加入目标聊天并在渠道中填入 Bot Token、Chat ID，选择 Long Polling。容器主动出站调用 Telegram，适合只有内网入口的部署。若这个 Bot 已配置 webhook，先用 Bot API 的 `deleteWebhook` 移除它，再启用轮询。每个 Bot 使用一个轮询实例。参见 [Telegram getUpdates](https://core.telegram.org/bots/api#getupdates) 和 [deleteWebhook](https://core.telegram.org/bots/api#deletewebhook)。

### Telegram Webhook

在渠道中选择 Webhook 并设置随机的 Webhook Secret。保存后复制渠道列表中的 `https://flarehub.example.com/api/webhooks/telegram/<channelId>`。用以下参数向 `https://api.telegram.org/bot<BOT_TOKEN>/setWebhook` 发送 POST。FlareHub 会校验 Telegram 回调头中的相同 secret。参见 [Telegram setWebhook](https://core.telegram.org/bots/api#setwebhook)。

```json
{
  "url": "https://flarehub.example.com/api/webhooks/telegram/<channelId>",
  "secret_token": "same-webhook-secret-as-flarehub",
  "allowed_updates": ["callback_query"]
}
```

### 飞书应用机器人

1. 在飞书开放平台创建企业自建应用并启用机器人，申请 `im:message:send_as_bot` 权限，把应用发布给目标群成员并将机器人加入群。参见 [飞书互动机器人指南](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/quick-start)。
2. 在 FlareHub 选择飞书的应用模式，填写 App ID、App Secret、群 Chat ID、Verification Token，启用加密回调时同时填入 Encrypt Key。
3. 在飞书的「事件与回调」配置 HTTPS 回调地址，使用渠道列表里的 `https://flarehub.example.com/api/webhooks/feishu/<channelId>`，添加卡片回传交互 `card.action.trigger`。回调校验通过后发布配置。用于绑定审批人的 `open_id` 必须来自同一个应用。参见 [飞书回调说明](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/callback-overview)。

飞书的群机器人 Webhook 模式可发送通知。互动审批使用上面的应用模式。
