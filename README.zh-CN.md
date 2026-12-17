<div align="center">

<img src="apps/web/public/favicon.svg" alt="FlareHub logo" width="80" height="80">

# FlareHub

**自托管的 Cloudflare 多账户运维面板，人和 AI Agent 都能用。**

[![CI](https://github.com/DejavuMoe/FlareHub/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/FlareHub/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/DejavuMoe/FlareHub?sort=semver)](https://github.com/DejavuMoe/FlareHub/releases)
[![Docker Image](https://img.shields.io/badge/ghcr.io-amd64%20%7C%20arm64-2496ED?logo=docker&logoColor=white)](https://github.com/DejavuMoe/FlareHub/pkgs/container/flarehub)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-F38020)](#ai-agent-与-mcp)
[![License](https://img.shields.io/github/license/DejavuMoe/FlareHub)](LICENSE)

[English](README.md) · **简体中文**

[快速开始](#快速开始) · [功能](#功能) · [架构](#架构) · [AI Agent 与 MCP](#ai-agent-与-mcp) · [部署指南](docs/DEPLOYMENT.md) · [变更日志](CHANGELOG.md)

</div>

---

## 简介

Cloudflare 官方面板一次只能看一个账户、一个域名。账户一多、域名上了几十个，简单的问题也变得费时：哪些记录还指向那台旧服务器的 IP？哪些域名的配置偏离了基线？能不能让 AI Agent 帮忙，又不把全权限 Token 交出去？

FlareHub 把所有账户的域名和 DNS 记录缓存在本地，可以一次搜遍所有账户，在同一个工作台完成修改。写入都会经过快照和审计日志，并可撤销或回滚。AI Agent 通过 [MCP](https://modelcontextprotocol.io/) 和受限的 Token 接入：读取直接放行，高危写入要等人在面板、Telegram 或飞书里批准后才执行。

整个服务是一个容器、一个端口、一个 SQLite 文件，不需要外部数据库、消息队列或身份提供方。

## 功能

| 方向 | 能力 |
| --- | --- |
| 🔎 **跨账户检索** | 所有账户的域名和 DNS 记录进入 SQLite FTS5 索引。按 `⌘K` / `Ctrl+K` 查找任意域名或记录，也可以直接输入意图，例如 `a www 203.0.113.10 proxied`、`purge shop.example`。 |
| 🔁 **反查与批量替换** | 按旧 IP 或记录内容跨账户查找，逐条预览变更，一次执行，并可从写前快照回滚。 |
| 🧭 **套餐感知的站点工作台** | DNS（DNSSEC、记录扫描、区域传送）、SSL/TLS（边缘证书、Origin CA、自定义证书与客户端证书、Authenticated Origin Pulls）、缓存（Cache Reserve、分层缓存、Argo）、Rulesets、列表、批量重定向、Snippets、自定义错误、Page Rules、分析、测速以及约 70 项站点设置。套餐配额和受限语法在提交前校验。 |
| 🔐 **安全** | WAF 托管规则与例外、账户级 WAF 规则集、DDoS 覆盖、Bot 设置、安全事件、IP 与 User-Agent 规则、区域锁定、泄露凭证检测、客户端安全、API Shield 和 Turnstile。 |
| 🧩 **隐藏开关、规则包与蓝图** | 集中管理隐藏开关，例如在 Free 套餐用 `enable_js: false` 关闭 Bot Fight Mode 的 JS 检测，以及 ECH、协议加速等。可导入社区规则包，先对域名试运行再应用。蓝图可以预览并把一套基线下发到多个站点。 |
| 📚 **OpenAPI Explorer** | 镜像内置 Cloudflare 全量操作索引：浏览全部 REST 操作，查看参数、复制 `curl`，并在 Token 权限、FlareHub RBAC 和执行护栏允许的范围内直接调用。 |
| 🛠️ **开发者平台** | Workers（代码、绑定、版本与渐进式部署、实时日志、分析）、支持 Git 部署的 Pages、KV 批量导入导出、D1 导入导出（控制台默认只读）、支持分片上传和 Sippy 的 R2，以及 Queues、Hyperdrive、Vectorize、Secrets Store、Workflows、Workers AI 和 AI Gateway。 |
| 🎞️ **媒体** | Cloudflare Images（上传、变体、签名密钥）和 Stream 视频。 |
| 🚦 **流量与可靠性** | 负载均衡、健康检查、等候室、Spectrum、Zaraz、自定义主机名（Cloudflare for SaaS）、Logpush 和 Instant Logs。 |
| 🌐 **网络与 Zero Trust** | 隧道与虚拟网络、WARP 设备与注册、Access 应用、策略、组、服务令牌与身份提供方、Gateway 策略、列表与位置，以及电子邮件路由和邮件发送。 |
| 🏢 **账户治理** | 订阅与用量、域名套餐变更、Registrar 域名与到期提醒、账户成员、API 令牌、告警通知，以及与 FlareHub 审计日志并列的 Cloudflare 账户审计日志。 |
| 📐 **漂移检测** | 按蓝图定时检查，逐项显示期望值和实际值，触发 `drift.detected` 告警，确认后一键修复。 |
| 🧱 **Terraform 导出** | 把 DNS、站点设置、Bot Management 和 Rulesets 导出为 `cloudflare-<zone>.tf`。 |
| 🤖 **混合 MCP 网关** | 常用操作有专用工具，其余通过 `cf_api_search` / `cf_api_inspect` / `cf_api_execute` 覆盖，按 L0/L1/L2 分级并由人审批。 |
| ⌨️ **命令行** | `flarehub` 命令行客户端覆盖域名、DNS（含 BIND 导入导出）、清除缓存、审计、批量任务、快照和漂移检测，用个人访问令牌登录，适合脚本和 CI。 |
| 🛡️ **默认安全** | 写前快照、以撤销窗口代替确认框、可筛选和导出的审计日志、通知（Telegram、飞书、Slack、Discord、Webhook）、SSE 实时推送，以及按 Cloudflare 身份限流，避免触发 429。 |
| 👥 **多用户 RBAC** | 邮箱密码（Argon2id）、TOTP、Passkey，以及通过 OIDC 或 Cloudflare Access 单点登录。内置 Owner / Admin / Operator / Viewer 角色，支持自定义角色，权限范围可精确到账户或单个域名。 |

界面以键盘操作为先：`j` / `k` 选行、`Enter` 打开、`e` 编辑、`g` + 字母跳转、`?` 查看全部快捷键。界面支持简体中文和英文。

## 架构

```mermaid
flowchart LR
    subgraph clients["客户端"]
        direction TB
        web["🖥️ Web 界面<br/>React 19 · Kumo"]
        agent["🤖 AI Agent<br/>Claude Code · Codex"]
        im["💬 审批人<br/>Telegram · 飞书"]
    end

    subgraph fh["FlareHub · 单容器 · :3456"]
        direction TB
        gate["Hono 网关<br/>/api · /mcp · SPA"]
        auth["认证与 RBAC<br/>密码 · TOTP<br/>Passkey"]
        subgraph svc["业务服务"]
            direction LR
            s1["资产索引<br/>FTS5 · ⌘K"]
            s2["站点工作台<br/>隐藏开关 · 蓝图"]
            s3["OpenAPI 引擎"]
            s4["MCP 网关<br/>风险护栏"]
            s5["快照 · 审计<br/>漂移 · 告警"]
        end
        cf["CF 客户端<br/>限流<br/>SWR 缓存"]
        gate --> auth --> svc --> cf
    end

    db[("SQLite<br/>WAL · FTS5<br/>AES-256-GCM")]
    cloud["☁️ Cloudflare<br/>REST v4 · GraphQL"]

    web -->|"HTTPS"| gate
    agent -->|"MCP · Bearer fhmcp_"| gate
    im -->|"批准 · 拒绝"| gate
    svc <--> db
    cf -->|"API Token"| cloud

    classDef client fill:#EEF2FF,stroke:#6366F1,color:#1E1B4B
    classDef core fill:#FFF4EC,stroke:#F38020,color:#431407
    classDef store fill:#ECFDF5,stroke:#10B981,color:#064E3B
    classDef ext fill:#F38020,stroke:#C2410C,color:#FFFFFF
    class web,agent,im client
    class gate,auth,s1,s2,s3,s4,s5,cf core
    class db store
    class cloud ext
    style clients fill:#F8FAFC,stroke:#CBD5E1,color:#334155
    style fh fill:#FFFBF7,stroke:#F38020,stroke-width:2px,color:#9A3412
    style svc fill:#FFFFFF,stroke:#FDBA74,stroke-dasharray:4 3,color:#9A3412
```

- **单进程服务。** 一个 Bun 进程在同一端口上提供前端页面、REST API 和 MCP 端点。
- **读取走本地。** 域名和 DNS 元数据以 stale-while-revalidate 方式缓存在 SQLite，写入后立即失效。检索快，也少占 Cloudflare API 配额。
- **密钥加密存储。** Cloudflare 凭证、TOTP 密钥和通知渠道配置用 `data/master.key` 或 `FLAREHUB_MASTER_KEY` 做 AES-256-GCM 加密。

完整设计见 [SPEC.md](docs/SPEC.md) 和 [ADR-001](docs/ADR-001-tech-stack.md)。

## 快速开始

需要一台装有 Docker Compose v2 的 Linux 主机。

```sh
mkdir -p flarehub && cd flarehub
curl -fL -o compose.yml https://raw.githubusercontent.com/DejavuMoe/FlareHub/v0.4.0/compose.yml
mkdir -p data && chmod 700 data
docker compose pull && docker compose up -d
```

在宿主机上打开 `http://localhost:3456`，或从其他机器经 SSH 隧道访问，创建 Owner 账号。

> [!NOTE]
> 端口只发布在 `127.0.0.1:3456`。容器会在 `./data` 下以 `0600` 权限创建 `flarehub.db`、WAL/SHM 文件和自动生成的 `master.key`。使用 rootless Docker 或自定义 UID 时，让映射到宿主机的 UID 拥有 `./data`。

> [!TIP]
> 从源码构建：注释 `compose.yml` 中的 `image:`，启用 `build: .`，再运行 `docker compose up -d --build`。

HTTPS 反向代理（Caddy、Nginx、Cloudflare Tunnel）、单点登录、备份、升级、命令行客户端和主密钥轮换见 **[部署指南](docs/DEPLOYMENT.md)**。

### 配置

把 [`.env.example`](.env.example) 复制为 `compose.yml` 同目录下的 `.env`。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `FLAREHUB_ORIGIN` | `http://localhost:3456` | 用户实际打开的地址，包含协议和端口，不含路径。 |
| `FLAREHUB_SETUP_TOKEN` | *（空）* | 设置后，创建首位 Owner 时必须填写此密钥。可用 `openssl rand -hex 32` 生成。 |
| `FLAREHUB_MASTER_KEY` | *（空）* | 可选，64 位十六进制密钥。留空时自动生成并使用 `data/master.key`。 |
| `FLAREHUB_RP_ID` | 取自 Origin 的主机名 | Passkey 使用的 WebAuthn RP ID。 |
| `FLAREHUB_RP_NAME` | `Flarehub` | Passkey 提示中显示的名称。 |
| `FLAREHUB_SESSION_TTL_DAYS` | `7` | 网页会话有效天数。 |
| `FLAREHUB_TRUST_PROXY` | `0` | FlareHub 前面受信任反向代理的层数；为 `0` 时忽略 `X-Forwarded-For`。 |
| `FLAREHUB_LOG_FORMAT` | `text` | 设为 `json` 时每行日志输出一个 JSON 对象。 |

`.env.example` 还列出了单点登录（`FLAREHUB_OIDC_*`、`FLAREHUB_ACCESS_*`、`FLAREHUB_SSO_ONLY`）、历史数据保留期（`FLAREHUB_RETENTION_*_DAYS`）、私网 Webhook 和请求日志等选项，部署指南逐项说明。服务启动时会校验环境变量，取值有误时列出全部问题并退出，不会悄悄退回默认值。

## 接入 Cloudflare 账号

| 凭证类型 | Cloudflare 控制台位置 | 适用场景 |
| --- | --- | --- |
| **Account API Token**（账户 API 令牌） | 账户设置 → 账户 API 令牌 | 推荐用于完整管理单个账户，令牌归账户所有。 |
| **User API Token**（用户 API 令牌） | 用户设置 → API 令牌 | 推荐用于一个登录用户管理多个账户，创建时选择权限和资源范围。 |
| **Global API Key**（全局 API 密钥） | 用户设置 → API 令牌 → Global API Key | 仅用于旧式鉴权。需要填写对应的账户邮箱，权限范围很广。 |

1. **确认出口 IP。** FlareHub 的「账户凭证」页会显示服务器的公网 IPv4 / IPv6。白名单要填 Cloudflare 实际看到的地址，例如 NAT 网关的地址。
2. **创建最小权限令牌。** 只授权目标账户和域名，先给 `Zone:Read`、`DNS:Read`，确需修改时再加 `DNS:Edit`。在 **Client IP Address Filtering** 中只允许你的出口 IP。参见 [创建 API Token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) 和 [限制 Token](https://developers.cloudflare.com/fundamentals/api/how-to/restrict-tokens/)。
3. **添加到 FlareHub 并同步。** 填在 User API Token 里的账户令牌会被自动识别。若令牌无法读取账户信息，改选 Account API Token 并填写 Account ID。Cloudflare 的 Verify Token 端点不检查 IP 过滤，所以要通过同步域名和 DNS 记录来验证白名单。

## AI Agent 与 MCP

FlareHub 在 `/mcp` 提供 Streamable HTTP 协议的 MCP 端点。每个 `fhmcp_…` Token 由某个用户签发，权限不会超过该用户：作用域是该用户范围的子集，有最高风险等级，并单独设置 L1 是否自动放行。

| 工具 | 用途 |
| --- | --- |
| `list_accounts` · `list_zones` · `search_assets` · `get_zone_plan_limits` | 查询资产。 |
| `upsert_dns_record` · `purge_zone_cache` · `apply_power_tweak` | 常用写操作。 |
| `cf_api_search` · `cf_api_inspect` · `cf_api_execute` | 搜索、查看并调用 Cloudflare API 中的任意操作。 |

| 风险等级 | 示例 | 处理方式 |
| --- | --- | --- |
| **L0 · 只读** | `GET`、GraphQL 查询、Dry-Run、API 搜索 | 在 Token 作用域内直接执行。 |
| **L1 · 普通写** | 新增或修改单条 DNS、清除单个 URL 缓存、`enable_js: false`、ECH / HTTP/3 | 按 Token 策略，写前快照后自动放行，或进入审批队列。 |
| **L2 · 高危写** | 删除域名或记录、修改 SSL 模式、WAF / Rulesets、清除全站缓存、原始 `PUT` / `PATCH` / `DELETE` | 一律拦截。必须附带 `reason`，生成带 Diff 的审批单，人工批准后才执行。 |

```mermaid
sequenceDiagram
    autonumber
    participant A as 🤖 AI Agent
    participant F as FlareHub /mcp
    participant H as 👤 审批人<br/>(面板 · Telegram · 飞书)
    participant C as ☁️ Cloudflare

    A->>F: tools/call + Bearer fhmcp_…
    F->>F: 校验 Token 作用域、RBAC 和风险等级
    alt L0 · 只读
        F->>C: 转发请求
        C-->>F: 返回结果
        F-->>A: 返回结果
    else L1 · 普通写（开启自动放行）
        F->>F: 生成快照
        F->>C: 执行变更
        F-->>A: 结果 + 快照 ID
    else L2 · 高危写（或未开启自动放行的 L1）
        F->>F: Dry-Run Diff + reason → 审批单
        F-->>A: pending（审批单 ID）
        F-)H: 推送 approval.pending
        H->>F: 批准 / 拒绝
        opt 已批准
            F->>F: 生成快照
            F->>C: 执行变更
        end
        F->>F: 写入审计日志
    end
```

### 接入客户端

在「MCP 与审批」签发 Token，先选只读 `L0`，只授权 Agent 需要的账户或域名。把 Token 导出为 `FLAREHUB_MCP_TOKEN`。

<details open>
<summary><b>Claude Code</b></summary>

```sh
claude mcp add --transport http flarehub http://localhost:3456/mcp \
  --header "Authorization: Bearer $FLAREHUB_MCP_TOKEN"
```

Claude Code 会保存传入的请求头，请在可信环境中执行。参见 [Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)。

</details>

<details open>
<summary><b>Codex</b></summary>

在 `~/.codex/config.toml` 中加入：

```toml
[mcp_servers.flarehub]
url = "http://localhost:3456/mcp"
bearer_token_env_var = "FLAREHUB_MCP_TOKEN"
```

参见 [Codex MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)。

</details>

远程连接时，把 URL 换成你部署的 HTTPS 地址。

### 推荐：需要时再通过 SSH 隧道接入

不必为了让本地 Agent 使用 FlareHub 就把它暴露到公网。保持默认只监听本机的端口，需要时再打开隧道：

```mermaid
flowchart LR
    subgraph laptop["💻 本地电脑"]
        cc["Claude Code / Codex<br/>http://127.0.0.1:3456/mcp"]
    end
    subgraph server["🖧 服务器"]
        fh["FlareHub<br/>仅监听 127.0.0.1:3456"]
    end
    cloud["☁️ Cloudflare API"]

    cc ==>|"ssh -N -L 3456:127.0.0.1:3456"| fh
    fh -->|"受限的 API Token"| cloud

    classDef local fill:#EEF2FF,stroke:#6366F1,color:#1E1B4B
    classDef core fill:#FFF4EC,stroke:#F38020,color:#431407
    classDef ext fill:#F38020,stroke:#C2410C,color:#FFFFFF
    class cc local
    class fh core
    class cloud ext
    style laptop fill:#F8FAFC,stroke:#CBD5E1,color:#334155
    style server fill:#FFFBF7,stroke:#F38020,stroke-width:2px,color:#9A3412
```

```sh
ssh -N -L 3456:127.0.0.1:3456 user@your-server
```

把客户端指向 `http://127.0.0.1:3456/mcp` 并携带 `Bearer fhmcp_…` Token。用完按 `Ctrl+C` 关闭隧道，之后服务器外部无法访问 FlareHub。

## 本地开发

需要 [mise](https://mise.jdx.dev/)（锁定 Bun 和 pnpm 版本）和 Node.js 24。

```sh
mise install && pnpm install && pnpm dev
```

前端运行在 `http://localhost:5173`，Vite 把 `/api` 和 `/mcp` 代理到 `http://localhost:3456` 上的 Bun 服务。如需在 Vite 页面调试 Passkey，先设置 `FLAREHUB_ORIGIN=http://localhost:5173`。

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 同时启动服务端和前端开发服务器。 |
| `pnpm build` | 构建 `shared`、`web` 和 `server`。 |
| `pnpm typecheck` | 对整个工作区做类型检查。 |
| `pnpm lint` | 运行 Biome，与 CI 一样有警告即失败。 |
| `bun test` | 在 `apps/server`、`apps/web` 或 `apps/cli` 目录下运行测试。 |

### 演示模式（不需要 Cloudflare 账号）

演示模式用内存数据库和内置的假 Cloudflare API 跑起整个面板。对外请求一律禁止，写操作会真实生效，重启后数据复原。

```sh
FLAREHUB_DEMO_ORIGIN=http://localhost:5173 pnpm --filter @flarehub/server demo   # 监听 127.0.0.1:3466
FLAREHUB_API=http://127.0.0.1:3466 pnpm --filter @flarehub/web dev
```

用 `riley@northwind.example` / `flarehub-demo-2026` 登录（Owner）。演示数据包含 3 个账户、12 个域名，以及覆盖每个产品页面（含 Zero Trust）的示例资源。`Kite Labs` 用于查看空状态，`flaky.example` 用于查看上游报错。运行 `bun src/demo/verify.ts` 可对运行中的演示服务逐个接口自检。假 API 只应答 Cloudflare 官方 schema 中存在的方法与路径：测试会对照 `apps/server/src/data/cloudflare-api-routes.json` 检查它的路由，运行 `pnpm --filter @flarehub/server api:routes` 可从 [cloudflare/api-schemas](https://github.com/cloudflare/api-schemas) 刷新这份列表。

### 目录结构

```text
FlareHub
├── apps/
│   ├── server/      # Bun + Hono + Drizzle (bun:sqlite) + MCP Server
│   ├── web/         # Vite + React 19 + TanStack Router/Query + @cloudflare/kumo + Tailwind v4
│   └── cli/         # flarehub 命令行客户端（Bun）
├── packages/
│   └── shared/      # 服务端、前端和命令行共享的 Zod Schema、RBAC 能力和 API 类型
├── docs/            # SPEC、ROADMAP、ADR、部署指南
├── Dockerfile       # 多架构单容器构建
└── compose.yml      # 自托管入口
```

## 文档

| 文档 | 内容 |
| --- | --- |
| [部署指南](docs/DEPLOYMENT.md) | Compose、HTTPS 反向代理、单点登录、备份、升级、保留期、日志、命令行客户端、密钥轮换、Telegram 与飞书审批 |
| [产品与架构规范](docs/SPEC.md) | 模块设计、RBAC 模型、数据模型、MCP 风险分级 |
| [路线图](docs/ROADMAP.md) | 分阶段交付计划 |
| [ADR-001：技术栈](docs/ADR-001-tech-stack.md) | 技术选型及理由 |
| [变更日志](CHANGELOG.md) | 版本说明与升级须知 |

## 许可证

[Apache License 2.0](LICENSE)

FlareHub 是独立项目，与 Cloudflare, Inc. 无隶属或背书关系。
