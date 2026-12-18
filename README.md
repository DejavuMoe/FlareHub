<div align="center">

<img src="apps/web/public/favicon.svg" alt="FlareHub logo" width="80" height="80">

# FlareHub

**A self-hosted control plane for running many Cloudflare accounts from one place, built for humans and AI agents alike.**

[![CI](https://github.com/DejavuMoe/FlareHub/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/FlareHub/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/DejavuMoe/FlareHub?sort=semver)](https://github.com/DejavuMoe/FlareHub/releases)
[![Docker Image](https://img.shields.io/badge/ghcr.io-amd64%20%7C%20arm64-2496ED?logo=docker&logoColor=white)](https://github.com/DejavuMoe/FlareHub/pkgs/container/flarehub)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-F38020)](#ai-agents-and-mcp)
[![License](https://img.shields.io/github/license/DejavuMoe/FlareHub)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

[Quick start](#quick-start) · [Features](#features) · [Architecture](#architecture) · [AI agents & MCP](#ai-agents-and-mcp) · [Deployment guide](docs/DEPLOYMENT.md) · [Changelog](CHANGELOG.md)

</div>

---

## Overview

The official Cloudflare dashboard works one account and one zone at a time. Once you have several accounts and dozens of domains, simple questions get slow: which records still point at this old IP? Which zones drifted from our baseline? Can an AI agent help without holding a full-access token?

FlareHub caches every account's zones and DNS records locally, so you can search across all of them at once and make changes from one workbench. Writes go through a snapshot, an audit log and an undo or rollback path. AI agents connect over [MCP](https://modelcontextprotocol.io/) with scoped tokens: they can read freely, and their high-risk writes wait for a human to approve them in the web panel, Telegram or Feishu.

FlareHub is one container with one port and one SQLite file. You don't need an external database, queue or identity provider.

## Features

| Area | What you get |
| --- | --- |
| 🔎 **Cross-account search** | Zones and DNS records from every account are indexed in SQLite FTS5. Press `⌘K` / `Ctrl+K` to find any domain or record, or type an intent such as `a www 203.0.113.10 proxied` or `purge shop.example`. |
| 🔁 **Reverse lookup & bulk replace** | Find records by old IP or content across all accounts, preview every change, apply in one batch, and roll back from the pre-write snapshot. |
| 🧭 **Plan-aware zone workbench** | DNS (DNSSEC, record scan, zone transfers), SSL/TLS (edge, Origin CA, custom and client certificates, Authenticated Origin Pulls), caching (Cache Reserve, Tiered Cache, Argo), Rulesets, lists, bulk redirects, Snippets, custom errors, Page Rules, analytics, speed tests and about 70 zone settings. Plan quotas and restricted syntax are checked before anything is submitted. |
| 🔐 **Security** | WAF managed rules and exceptions, account WAF rulesets, DDoS overrides, bot settings, security events, IP and user-agent rules, Zone Lockdown, leaked credentials detection, client-side security, API Shield and Turnstile. |
| 🧩 **Power Tweaks, rule packs & Blueprints** | Expose hidden switches (for example, turning off Bot Fight Mode JS detection on Free with `enable_js: false`, ECH, protocol acceleration). Import community rule packs, dry-run them against a zone, then apply. Blueprints preview and push a baseline to many zones at once. |
| 📚 **OpenAPI Explorer** | Cloudflare's full operation index ships with the image: browse every REST operation, inspect parameters, copy `curl`, and call it within your token permissions, FlareHub RBAC and execution guardrails. |
| 🛠️ **Developer Platform** | Workers (code, bindings, versions and gradual deployments, live logs, analytics), Pages with Git deploys, KV bulk transfers, D1 import/export (read-only console by default), R2 with multipart uploads and Sippy, Queues, Hyperdrive, Vectorize, Secrets Store, Workflows, Workers AI and AI Gateway. |
| 🎞️ **Media** | Cloudflare Images (uploads, variants, signing keys) and Stream videos. |
| 🚦 **Traffic & reliability** | Load Balancing, Health Checks, Waiting Room, Spectrum, Zaraz, custom hostnames (Cloudflare for SaaS), Logpush and Instant Logs. |
| 🌐 **Network & Zero Trust** | Tunnels and virtual networks, WARP devices and enrollment, Access applications, policies, groups, service tokens and identity providers, Gateway policies, lists and locations, plus Email Routing and Email Sending. |
| 🏢 **Account governance** | Subscriptions and usage, zone plan changes, Registrar domains with expiry reminders, account members, API tokens, alert notifications, and Cloudflare's account audit log beside FlareHub's. |
| 📐 **Drift detection** | Scheduled checks against Blueprints show expected and actual values per setting, raise `drift.detected` alerts, and reconcile in one click. |
| 🧱 **Terraform export** | Export DNS, zone settings, Bot Management and Rulesets as `cloudflare-<zone>.tf`. |
| 🤖 **Hybrid MCP gateway** | Curated tools for common tasks plus `cf_api_search` / `cf_api_inspect` / `cf_api_execute` for everything else, with L0/L1/L2 risk levels and human approval. |
| ⌨️ **Command line** | The `flarehub` CLI covers zones, DNS (including BIND import and export), cache purges, audit, jobs, snapshots and drift, signed in with a personal access token for scripts and CI. |
| 🛡️ **Safety by default** | Snapshots, undo windows instead of confirm dialogs, a filterable and exportable audit log, notifications (Telegram, Feishu, Slack, Discord, webhook), live updates over SSE, and per-identity rate limiting to avoid Cloudflare 429s. |
| 👥 **Multi-user RBAC** | Email + password (Argon2id), TOTP, Passkeys, and single sign-on through OIDC or Cloudflare Access. Owner / Admin / Operator / Viewer roles plus custom roles, scoped to accounts or individual zones. |

The UI is keyboard-first: `j` / `k` to move, `Enter` to open, `e` to edit, `g` + letter to jump, and `?` to list every shortcut. The UI is available in English and Simplified Chinese.

## Architecture

```mermaid
flowchart LR
    subgraph clients["Clients"]
        direction TB
        web["🖥️ Web UI<br/>React 19 · Kumo"]
        agent["🤖 AI agents<br/>Claude Code · Codex"]
        im["💬 Approvers<br/>Telegram · Feishu"]
    end

    subgraph fh["FlareHub · single container · :3456"]
        direction TB
        gate["Hono gateway<br/>/api · /mcp · SPA"]
        auth["Auth & RBAC<br/>Password · TOTP<br/>Passkey"]
        subgraph svc["Domain services"]
            direction LR
            s1["Asset index<br/>FTS5 · ⌘K"]
            s2["Zone workbench<br/>Tweaks · Blueprints"]
            s3["OpenAPI engine"]
            s4["MCP gateway<br/>risk guardrails"]
            s5["Snapshots · Audit<br/>Drift · Alerts"]
        end
        cf["CF client<br/>rate limit<br/>SWR cache"]
        gate --> auth --> svc --> cf
    end

    db[("SQLite<br/>WAL · FTS5<br/>AES-256-GCM")]
    cloud["☁️ Cloudflare<br/>REST v4 · GraphQL"]

    web -->|"HTTPS"| gate
    agent -->|"MCP · Bearer fhmcp_"| gate
    im -->|"approve · reject"| gate
    svc <--> db
    cf -->|"API tokens"| cloud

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

- **Single server.** One Bun process serves the SPA, the REST API and the MCP endpoint on one port.
- **Local-first reads.** Zone and DNS metadata is cached in SQLite with stale-while-revalidate and invalidated right after writes, so search stays fast and uses little of your Cloudflare API quota.
- **Sealed secrets.** Cloudflare credentials, TOTP secrets and channel configs are encrypted with AES-256-GCM using `data/master.key` or `FLAREHUB_MASTER_KEY`.

See [SPEC.md](docs/SPEC.md) and [ADR-001](docs/ADR-001-tech-stack.md) for the full design.

## Quick start

You need Docker Compose v2 on a Linux host.

```sh
mkdir -p flarehub && cd flarehub
curl -fL -o compose.yml https://raw.githubusercontent.com/DejavuMoe/FlareHub/v0.4.1/compose.yml
mkdir -p data && chmod 700 data
docker compose pull && docker compose up -d
```

Open `http://localhost:3456` on the host, or through an SSH tunnel from another machine, and create the Owner account.

> [!NOTE]
> The port is published on `127.0.0.1:3456` only. The container creates `flarehub.db`, its WAL/SHM files and a generated `master.key` under `./data` with mode `0600`. With rootless Docker or a custom UID, make sure the mapped host UID owns `./data`.

> [!TIP]
> To build from source, comment out `image:` in `compose.yml`, enable `build: .`, and run `docker compose up -d --build`.

For HTTPS reverse proxies (Caddy, Nginx, Cloudflare Tunnel), single sign-on, backups, upgrades, the CLI and master-key rotation, see the **[deployment guide](docs/DEPLOYMENT.md)**.

### Configuration

Copy [`.env.example`](.env.example) to `.env` next to `compose.yml`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `FLAREHUB_ORIGIN` | `http://localhost:3456` | The public URL users open, with scheme and port but no path. |
| `FLAREHUB_SETUP_TOKEN` | *(empty)* | If set, this secret is required to create the first Owner. Generate it with `openssl rand -hex 32`. |
| `FLAREHUB_MASTER_KEY` | *(empty)* | Optional 64-character hex key. If empty, FlareHub generates and uses `data/master.key`. |
| `FLAREHUB_RP_ID` | host of origin | WebAuthn RP ID for Passkeys. |
| `FLAREHUB_RP_NAME` | `Flarehub` | Display name shown in Passkey prompts. |
| `FLAREHUB_SESSION_TTL_DAYS` | `7` | Web session lifetime in days. |
| `FLAREHUB_TRUST_PROXY` | `0` | Number of trusted reverse proxies in front of FlareHub; `X-Forwarded-For` is ignored while it is `0`. |
| `FLAREHUB_LOG_FORMAT` | `text` | `json` writes one JSON object per log line. |

`.env.example` also lists single sign-on (`FLAREHUB_OIDC_*`, `FLAREHUB_ACCESS_*`, `FLAREHUB_SSO_ONLY`), history retention (`FLAREHUB_RETENTION_*_DAYS`), private webhook targets and request logging; the deployment guide explains each one. FlareHub checks the environment at start and exits with a list of problems instead of falling back to defaults.

## Connect Cloudflare accounts

| Credential | Where in Cloudflare | When to use |
| --- | --- | --- |
| **Account API Token** | Account settings → Account API Tokens | Recommended for fully managing a single account. The account owns the token. |
| **User API Token** | My Profile → API Tokens | Recommended when one login manages several accounts. You pick permissions and resources when you create it. |
| **Global API Key** | My Profile → API Tokens → Global API Key | Legacy authentication only. It needs the matching account email and has broad access. |

1. **Find your egress IPs.** FlareHub shows the server's public IPv4 / IPv6 on the *Credentials* page. Allowlist the address Cloudflare actually sees, such as a NAT gateway.
2. **Create a least-privilege token.** Limit it to the target accounts and zones, start with `Zone:Read` and `DNS:Read`, and add `DNS:Edit` only if you need it. Under **Client IP Address Filtering**, allow only your egress IPs. See [Create API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) and [Restrict tokens](https://developers.cloudflare.com/fundamentals/api/how-to/restrict-tokens/).
3. **Add it to FlareHub and sync.** Account tokens entered as User API Tokens are detected automatically. If the token cannot read the account, choose *Account API Token* and enter the Account ID. Cloudflare's *Verify Token* endpoint skips IP filtering, so test your allowlist by syncing zones and DNS records.

<a id="ai-agents-and-mcp"></a>

## AI agents & MCP

FlareHub serves an MCP endpoint at `/mcp` over Streamable HTTP. Each `fhmcp_…` token is issued by a user and can never have more access than that user: it covers a subset of their scopes, has a maximum risk level, and has its own policy for L1 auto-approval.

| Tool | Purpose |
| --- | --- |
| `list_accounts` · `list_zones` · `search_assets` · `get_zone_plan_limits` | Read the inventory. |
| `upsert_dns_record` · `purge_zone_cache` · `apply_power_tweak` | Common writes. |
| `cf_api_search` · `cf_api_inspect` · `cf_api_execute` | Search, inspect and call any operation in the Cloudflare API. |

| Risk level | Examples | Handling |
| --- | --- | --- |
| **L0 · Read** | `GET`, GraphQL queries, dry-runs, API search | Runs immediately, within the token's scope. |
| **L1 · Safe write** | Create or edit one DNS record, purge one URL, `enable_js: false`, ECH / HTTP/3 | Auto-approved with a pre-write snapshot, or queued for approval, depending on the token policy. |
| **L2 · High risk** | Delete zones or records, change SSL mode, WAF / Rulesets, purge everything, raw `PUT` / `PATCH` / `DELETE` | Always held. Requires a `reason`, creates an approval request with a diff, and runs only after a human approves it. |

```mermaid
sequenceDiagram
    autonumber
    participant A as 🤖 AI agent
    participant F as FlareHub /mcp
    participant H as 👤 Approver<br/>(Web · Telegram · Feishu)
    participant C as ☁️ Cloudflare

    A->>F: tools/call + Bearer fhmcp_…
    F->>F: Check token scope, RBAC and risk level
    alt L0 · read
        F->>C: Forward request
        C-->>F: Result
        F-->>A: Result
    else L1 · safe write (auto-approve on)
        F->>F: Take a snapshot
        F->>C: Apply change
        F-->>A: Result + snapshot ID
    else L2 · high risk (or L1 with auto-approve off)
        F->>F: Dry-run diff + reason → approval request
        F-->>A: pending (approval ID)
        F-)H: Notify approval.pending
        H->>F: Approve / Reject
        opt Approved
            F->>F: Take a snapshot
            F->>C: Apply change
        end
        F->>F: Write audit log
    end
```

### Connect a client

Issue a token under **MCP & Approvals**, starting with read-only `L0` and only the accounts or zones the agent needs. Export it as `FLAREHUB_MCP_TOKEN`.

<details open>
<summary><b>Claude Code</b></summary>

```sh
claude mcp add --transport http flarehub http://localhost:3456/mcp \
  --header "Authorization: Bearer $FLAREHUB_MCP_TOKEN"
```

Claude Code stores the header you pass, so run this in a trusted environment. See the [Claude Code MCP docs](https://code.claude.com/docs/en/mcp).

</details>

<details open>
<summary><b>Codex</b></summary>

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.flarehub]
url = "http://localhost:3456/mcp"
bearer_token_env_var = "FLAREHUB_MCP_TOKEN"
```

See the [Codex MCP docs](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

</details>

For remote access, replace the URL with your HTTPS deployment.

### Recommended: connect through an SSH tunnel only when you need it

You don't have to expose FlareHub to the internet just so a local agent can use it. Keep the default loopback-only port and open a tunnel when you need one:

```mermaid
flowchart LR
    subgraph laptop["💻 Your machine"]
        cc["Claude Code / Codex<br/>http://127.0.0.1:3456/mcp"]
    end
    subgraph server["🖧 Server"]
        fh["FlareHub<br/>127.0.0.1:3456 only"]
    end
    cloud["☁️ Cloudflare API"]

    cc ==>|"ssh -N -L 3456:127.0.0.1:3456"| fh
    fh -->|"scoped API tokens"| cloud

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

Point the client at `http://127.0.0.1:3456/mcp` with your `Bearer fhmcp_…` token. Press `Ctrl+C` when you're done to close the tunnel. Nothing is reachable from outside the server afterwards.

## Development

You need [mise](https://mise.jdx.dev/) (which pins Bun and pnpm) and Node.js 24.

```sh
mise install && pnpm install && pnpm dev
```

The web app runs on `http://localhost:5173`, and Vite proxies `/api` and `/mcp` to the Bun server on `http://localhost:3456`. To test Passkeys from the Vite page, set `FLAREHUB_ORIGIN=http://localhost:5173` first.

| Command | What it does |
| --- | --- |
| `pnpm dev` | Start the server and web dev servers together. |
| `pnpm build` | Build `shared`, `web` and `server`. |
| `pnpm typecheck` | Type-check the whole workspace. |
| `pnpm lint` | Run Biome; warnings fail, as in CI. |
| `bun test` | Run the tests in `apps/server`, `apps/web` or `apps/cli`. |

### Demo mode (no Cloudflare account needed)

Demo mode runs the whole panel on an in-memory database with a built-in fake Cloudflare API. Outbound requests are blocked, writes take effect, and restarting resets the data.

```sh
FLAREHUB_DEMO_ORIGIN=http://localhost:5173 pnpm --filter @flarehub/server demo   # listens on 127.0.0.1:3466
FLAREHUB_API=http://127.0.0.1:3466 pnpm --filter @flarehub/web dev
```

Sign in as `riley@northwind.example` / `flarehub-demo-2026` (Owner). The demo data has 3 accounts and 12 zones, plus sample resources for every product page, Zero Trust included. `Kite Labs` shows empty states and `flaky.example` shows upstream errors. Run `bun src/demo/verify.ts` to check every endpoint against the running demo. The fake answers only methods and paths that Cloudflare's official API schema lists: a test checks its routes against `apps/server/src/data/cloudflare-api-routes.json`, which `pnpm --filter @flarehub/server api:routes` refreshes from [cloudflare/api-schemas](https://github.com/cloudflare/api-schemas).

### Project layout

```text
FlareHub
├── apps/
│   ├── server/      # Bun + Hono + Drizzle (bun:sqlite) + MCP server
│   ├── web/         # Vite + React 19 + TanStack Router/Query + @cloudflare/kumo + Tailwind v4
│   └── cli/         # flarehub command-line client (Bun)
├── packages/
│   └── shared/      # Zod schemas, RBAC capabilities and API types shared by server, web and CLI
├── docs/            # SPEC, ROADMAP, ADR, deployment guide
├── Dockerfile       # Multi-arch single-container build
└── compose.yml      # Self-hosting entry point
```

## Documentation

| Document | Contents |
| --- | --- |
| [Deployment guide](docs/DEPLOYMENT.md) | Compose, HTTPS proxies, single sign-on, backups, upgrades, retention, logs, the CLI, key rotation, Telegram and Feishu approvals |
| [Product & architecture spec](docs/SPEC.md) | Modules, RBAC model, data model, MCP risk levels |
| [Roadmap](docs/ROADMAP.md) | Phased delivery plan |
| [ADR-001: Tech stack](docs/ADR-001-tech-stack.md) | Technology choices and the reasons for them |
| [Changelog](CHANGELOG.md) | Release notes and upgrade notes |

> The docs under `docs/` are currently written in Simplified Chinese.

## License

[Apache License 2.0](LICENSE)

FlareHub is an independent project and is not affiliated with or endorsed by Cloudflare, Inc.
