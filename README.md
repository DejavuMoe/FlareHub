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
| 开发者平台（V2） | 在 `/dev` 按账号浏览 Workers 设置和绑定（密钥值已脱敏）、Pages 部署、KV 键值、D1 表结构和 R2 存储桶。KV 写入和删除前需确认，D1 控制台只执行单条只读语句。 |
| 网络与隧道（V2） | 在 `/network` 查看 Cloudflare Tunnel 连接，编辑入口规则。兜底规则始终保留，保存前需确认，变更记入审计日志，含 `[REDACTED]` 占位符的配置不会被写回。支持管理电子邮件路由规则和查看目标地址。 |
| 配置漂移检测（V2） | 在 `/drift` 按蓝图定时检查站点配置，逐项显示期望值和实际值。发现漂移时通过站内通知和 `drift.detected` 渠道告警，确认后可一键修复。 |
| Terraform 导出（V2） | 在站点工作台的 Terraform 标签页把 DNS、站点设置、Bot Management 和 Rulesets 导出为 HCL，可复制或下载 `cloudflare-<zone>.tf`。 |

## Docker Compose 快速开始

使用 Docker 和 Compose v2。从源码构建时执行：

```sh
git clone https://github.com/DejavuMoe/FlareHub.git
cd FlareHub
mkdir -p data
docker compose up -d
```

使用已发布镜像只需下载 Compose 文件。在新目录执行以下命令，再按文件中的注释用 `image: ghcr.io/dejavumoe/flarehub:v0.1.0` 替换 `build: .`。

```sh
mkdir -p flarehub/data
cd flarehub
curl -fL -o docker-compose.yml https://raw.githubusercontent.com/DejavuMoe/FlareHub/v0.1.0/docker-compose.yml
```

运行 `docker compose up -d`，打开 `http://localhost:3456` 创建 Owner。`./data:/app/data` 把 `flarehub.db`、SQLite 的 WAL 文件和自动生成的 `master.key` 保存在 Compose 文件旁的 `./data`，容器重建后仍可使用原有数据。公网部署前请配置 HTTPS、访问域名和首次初始化口令，详见 [部署指南](docs/DEPLOYMENT.md)。

## 接入 Cloudflare 账号

1. 在 FlareHub 的「账号凭证」查看服务器出口 IPv4 / IPv6。白名单应填写 Cloudflare API 实际看到的公网出站地址，例如 NAT 网关的固定地址。
2. 创建 User API Token，或为单一账号创建 Account API Token。只授权目标账号和站点，把权限收窄至需要的操作，例如 `Zone:Read`、`DNS:Read`，确需修改时再加 `DNS:Edit`。在 **Client IP Address Filtering** 选择 **Allow**，添加服务器实际使用的出站地址或 CIDR。参见 [创建 API Token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) 和 [IP 限制说明](https://developers.cloudflare.com/fundamentals/api/how-to/restrict-tokens/)。
3. 回到 FlareHub 添加凭证，按实际类型选择 User 或 Account Token。Account Token 需填写 Account ID。同步站点与 DNS 后确认列表能读取。Cloudflare 的 Verify Token 端点会跳过 IP 过滤，因此要靠实际资产读取验证白名单设置。参见 [Cloudflare Token 限制](https://developers.cloudflare.com/fundamentals/api/how-to/restrict-tokens/)。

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

1. 服务器上只监听本机：把 Compose 端口写成 `127.0.0.1:3456:3456`（无需公网访问时最安全）。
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

[部署指南](docs/DEPLOYMENT.md) · [变更日志](CHANGELOG.md) · [架构规范](docs/SPEC.md) · [Apache-2.0 License](LICENSE)
