# FlareHub 自托管部署

FlareHub 在一个容器内提供 Web、REST API 和 `/mcp`，默认监听 `3456`。生产环境建议使用单实例、服务器本地磁盘和 HTTPS 入口。

## Compose 和首位 Owner

1. 按 [README 快速开始](../README.zh-CN.md#快速开始) 下载 `compose.yml`，默认镜像为 `ghcr.io/dejavumoe/flarehub:v0.3.3`。在同一目录执行 `mkdir -p data && chmod 700 data`。若发布者将 GHCR 包设为私有，先以具有读取权限的账号登录 GHCR。

   `./data:/app/data` 挂载整个数据目录。使用 Linux 本地文件系统，容器会以 `0600` 创建 `flarehub.db`、`flarehub.db-wal`、`flarehub.db-shm` 和自动生成的 `master.key`。普通 Docker 默认以容器 UID `0` 运行。rootless Docker 默认将容器 UID `0` 映射为运行 Docker 的宿主机用户，此时用该用户创建目录。使用自定义 UID/GID 或 user namespace 时，先确认其在宿主机上的映射，再用 `chown` 将目录和已有文件的所有权交给映射后的 UID/GID。目录保持 `0700`，已有文件可在停机后收紧至 `0600`。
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

升级时，将旧版 Compose 文件替换为 `compose.yml`，继续使用现有 `.env` 和 `./data`。把 `image:` 标签改为要升级到的版本，再运行 `docker compose pull && docker compose up -d`。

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

CLI 在一个 SQLite 事务内重加密 Cloudflare 凭证、TOTP 密钥、通知渠道配置和审批请求密文。文件模式会更新 `master.key`。环境变量模式下 stdout 会显示新密钥，须在私密终端执行并在启动前更新部署中的 `FLAREHUB_MASTER_KEY`。数据库提交和密钥持久化分两步完成。如果轮换中断或密钥写入失败，请保持服务停止并从轮换前的成套备份恢复，再重试。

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
