# FlareHub

[![CI](https://github.com/DejavuMoe/FlareHub/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/FlareHub/actions/workflows/ci.yml)
[![Docker Image](https://img.shields.io/badge/GHCR-linux%2Famd64%20%7C%20linux%2Farm64-blue)](https://github.com/DejavuMoe/FlareHub/pkgs/container/flarehub)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

FlareHub 是一个自托管的 Cloudflare 运维面板。多个账号的域名和 DNS 记录集中显示，日常操作从同一个工作台完成。AI Agent 可以用独立的 MCP Token 查询资源，或把高危写入提交给管理员审批。

**English** · FlareHub is a self-hosted Cloudflare control plane for fast multi-account operations. It combines cross-account DNS search and bulk replace, plan-aware zone controls, a schema-driven OpenAPI explorer, and scoped MCP access with Telegram and Feishu approvals. V2 adds a Developer Platform browser (Workers, Pages, KV, D1, R2), Cloudflare Tunnel and Email Routing management, scheduled configuration drift detection with one-click reconcile, and Terraform HCL export.

## 能做什么

| 能力 | 用法 |
| --- | --- |
| 多账号极速检索 | 用 SQLite FTS5 缓存资产。按 `⌘K` / `Ctrl+K` 查域名和 DNS 记录，在同一页切换账号和站点。 |
| DNS 反查和批量替换 | 按旧 IP 或记录内容跨账号查找，预览逐条变更后再执行。受支持的变更可查看写前快照并回滚。 |
| Power Tweaks | 在 Free 套餐通过 `enable_js: false` 关闭残留的 Bot Fight Mode JavaScript 检测，也可集中检查 ECH、协议加速和其他隐藏开关。 |
| 套餐感知的工作台 | 管理 DNS、SSL/TLS、缓存、Rulesets 和 Analytics。Free 套餐的规则配额和受限语法在提交前校验。Blueprints 可跨站点预览和下发配置。 |
| OpenAPI Explorer | 内置常用端点索引。同步 Cloudflare 官方 schema 后可浏览其定义的全量 REST 操作，查看参数、复制 `curl`，并在 Cloudflare Token 权限、FlareHub RBAC 和执行护栏允许时调用。 |
| 混合 MCP 与审批 | 高频操作使用专用工具，长尾 API 使用 `cf_api_search`、`cf_api_inspect`、`cf_api_execute`。高危写入须经有权限的用户在面板、Telegram 或飞书批准。 |
| 开发者平台（V2） | 在 `/dev` 按账号浏览 Workers 设置和绑定（密钥值已脱敏）、Pages 部署、KV 键值、D1 表结构和 R2 存储桶。KV 键删除后数秒内可撤销，D1 控制台默认只执行单条只读语句。 |
| 网络与隧道（V2） | 在 `/network` 查看 Cloudflare Tunnel 连接，编辑入口规则。兜底规则始终保留，保存前需确认，变更记入审计日志，含 `[REDACTED]` 占位符的配置不会被写回。支持管理电子邮件路由规则和查看目标地址。 |
| 配置漂移检测（V2） | 在 `/drift` 按蓝图定时检查站点配置，逐项显示期望值和实际值。发现漂移时通过站内通知和 `drift.detected` 渠道告警，确认后可一键修复。 |
| Terraform 导出（V2） | 在站点工作台的 Terraform 标签页把 DNS、站点设置、Bot Management 和 Rulesets 导出为 HCL，可复制或下载 `cloudflare-<zone>.tf`。 |

## Docker Compose 快速开始

使用 Docker Compose v2。在 Linux 主机上下载 `compose.yml` 并拉取指定版本的镜像。

```sh
mkdir -p flarehub
cd flarehub
curl -fL -o compose.yml https://raw.githubusercontent.com/DejavuMoe/FlareHub/v0.2.1/compose.yml
mkdir -p data && chmod 700 data
docker compose pull && docker compose up -d
```

默认只发布宿主机的 `127.0.0.1:3456`。在宿主机上打开 `http://localhost:3456` 创建 Owner，或从其他机器经 SSH 隧道访问。容器在 `./data:/app/data` 中以 `0600` 创建 `flarehub.db`、SQLite 的 WAL 和共享内存文件，以及自动生成的 `master.key`。若使用 rootless Docker 或自定义容器 UID，让映射到宿主机的 UID 拥有 `./data` 及现有数据文件。权限设置、版本升级和 HTTPS 部署见 [部署指南](docs/DEPLOYMENT.md)。

从源码构建时，在仓库根目录准备好 `./data`，注释 `compose.yml` 的 `image:` 并启用 `build: .`，再运行 `docker compose up -d --build`。

## 接入 Cloudflare 账号

### Token 创建指南

| 凭证类型 | Cloudflare 控制台 | 适用场景 |
| --- | --- | --- |
| Account API Token（账户 API 令牌） | 账户设置 → 账户 API 令牌 | 推荐用于完整管理单一 Cloudflare 账户。令牌归账户所有，权限按操作授予。 |
| User API Token（用户 API 令牌） | 用户设置 → API 凭据 → API 令牌 | 推荐用于同一个登录用户管理多个账户，权限和资源范围在创建时选择。 |
| Global API Key（全局 API 密钥） | 用户设置 → API 凭据 → Global API Key | 仅用于需要旧式鉴权的场景。填写全局密钥和对应的 Cloudflare 邮箱，密钥拥有该用户的广泛权限。 |

1. 在 FlareHub 的「账号凭证」查看服务器出口 IPv4 / IPv6。白名单应填写 Cloudflare API 实际看到的公网出站地址，例如 NAT 网关的固定地址。
2. 按上表创建令牌。只授权目标账号和站点，把权限收窄至需要的操作，例如 `Zone:Read`、`DNS:Read`，确需修改时再加 `DNS:Edit`。在 **Client IP Address Filtering** 选择 **Allow**，添加服务器实际使用的出站地址或 CIDR。参见 [创建 API Token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) 和 [IP 限制说明](https://developers.cloudflare.com/fundamentals/api/how-to/restrict-tokens/)。
3. 回到 FlareHub 添加凭证。服务端能自动识别填在 User API Token 选项里的账户令牌。若令牌缺少账户读取权限，选择 Account API Token 并填写 Cloudflare 令牌创建页面上的 Account ID。同步站点与 DNS 后确认列表能读取。Cloudflare 的 Verify Token 端点会跳过 IP 过滤，因此要靠实际资产读取验证白名单设置。参见 [Cloudflare Token 限制](https://developers.cloudflare.com/fundamentals/api/how-to/restrict-tokens/)。

## 接入 Claude Code 和 Codex

在「MCP 与审批」签发 `fhmcp_...` Token。先选择只读 `L0` 和需要的账号或站点范围。把下例中的 `FLAREHUB_MCP_TOKEN` 设置为签发的完整 Token，并传给客户端进程。示例使用本机 HTTP，远程连接请将 URL 换成部署的 HTTPS 地址。

**Claude Code**

```sh
claude mcp add --transport http flarehub http://localhost:3456/mcp \
  --header "Authorization: Bearer $FLAREHUB_MCP_TOKEN"
```

在可信环境中执行，Claude Code 会保存所传的请求头。参见 [Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)。

**Codex** · 在 `~/.codex/config.toml` 加入：

```toml
[mcp_servers.flarehub]
url = "http://localhost:3456/mcp"
bearer_token_env_var = "FLAREHUB_MCP_TOKEN"
```

参见 [Codex MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)。

### 推荐：用 SSH `-L` 隧道临时接入本地 AI

只在需要让本地 AI（Claude Code / Codex）查看或操作 Cloudflare 时才接入，不必把 FlareHub 暴露到公网。

1. 使用 `compose.yml` 默认的 `127.0.0.1:3456:3456` 端口映射，仅在服务器本机发布端口。
2. 需要时在本地打开隧道：

```bash
ssh -N -L 3456:127.0.0.1:3456 user@your-server
```

3. 把 Claude Code / Codex 的 MCP 地址指向 `http://127.0.0.1:3456/mcp`，携带 `Bearer fhmcp_...` Token。
4. 任务完成后按 `Ctrl+C` 关闭隧道，攻击面随之归零。

## 本地开发

安装 [mise](https://mise.jdx.dev/) 和 Node.js 24，在仓库根目录执行：

```sh
mise install && pnpm install && pnpm dev
```

前端默认 `http://localhost:5173`，Vite 将 `/api` 和 `/mcp` 代理到 Bun 服务的 `http://localhost:3456`。如需在 Vite 页面调试 Passkey，启动前将 `FLAREHUB_ORIGIN` 设为 `http://localhost:5173`。

### 演示模式（不连接 Cloudflare）

没有 Cloudflare 账号也能把整个面板跑起来。演示模式启动一个内存数据库，并用内置的假 Cloudflare API 接管全部上游请求（进程内禁止任何对外请求），所有写操作都真实生效，重启后恢复初始数据：

```sh
FLAREHUB_DEMO_ORIGIN=http://localhost:5173 pnpm --filter @flarehub/server demo   # 监听 127.0.0.1:3466
FLAREHUB_API=http://127.0.0.1:3466 pnpm --filter @flarehub/web dev
```

用 `riley@northwind.example` / `flarehub-demo-2026` 登录（Owner）。数据包含 3 个账户、12 个域名，以及 Workers、Pages、KV、D1、R2、隧道和电子邮件路由的示例资源；`Kite Labs` 账户用于查看空状态，`flaky.example` 用于查看上游报错时的界面。`bun src/demo/verify.ts` 会对运行中的演示服务逐个接口做自检。

[部署指南](docs/DEPLOYMENT.md) · [变更日志](CHANGELOG.md) · [架构规范](docs/SPEC.md) · [Apache-2.0 License](LICENSE)
