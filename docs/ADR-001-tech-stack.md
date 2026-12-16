# ADR-001: Flarehub 技术栈选型决策

- **状态**：已确认（Accepted）
- **日期**：2026-12-09
- **关联文档**：[SPEC.md](./SPEC.md) | [ROADMAP.md](./ROADMAP.md)

## 决策结果

| 层级 | 选定技术 | 选型理由 |
| :--- | :--- | :--- |
| **环境与包管理** | `mise` + `pnpm` Workspace | 统一本地与 CI 工具链版本；Monorepo 依赖去重高效 |
| **服务端运行时** | **Bun**（`bun >= 1.3`） | 原生执行 TypeScript、内置极速 `bun:sqlite`（免 `node-gyp`）、内置 Argon2id（`Bun.password`）、原生 Web Standard `Request/Response` |
| **服务端 Web 框架** | **Hono** | 极致轻量、原生适配 Bun 与 Web Standard、提供 Hono RPC 端到端类型推导、单端口托管 `/api/*` + `/mcp` + 前端静态资源 |
| **数据访问层** | **Drizzle ORM (`drizzle-orm/bun-sqlite`)** + 版本化迁移（`db/migrate.ts`） | 强类型、零运行时黑盒、原生支持 `WAL` 模式与自定义 SQL 迁移创建 `FTS5` 虚拟表 |
| **MCP 协议栈** | `@modelcontextprotocol/sdk` (`WebStandardStreamableHTTPServerTransport`) | 官方标准 Streamable HTTP 传输，与 Hono/Bun 无缝对接 |
| **前端框架** | **Vite + React 19 + TanStack Router + TanStack Query** | 静态 SPA 零 SSR 负载；TanStack Query 的 SWR 语义与后端本地缓存架构一致；TanStack Router 提供类型安全路由 |
| **UI 与样式** | **`@cloudflare/kumo` + Tailwind CSS v4 (`@tailwindcss/vite`) + `@phosphor-icons/react`** | Cloudflare 官方组件库（基于 Base UI），自带亮/暗语义 Token 与 ECharts 图表支持 |
| **认证与加密** | `Bun.password` (Argon2id) + `otpauth` (TOTP) + `@simplewebauthn/server` & `@simplewebauthn/browser` (Passkey) + AES-256-GCM | 零外部 IdP 依赖实现高强度多用户认证与凭证静态加密 |
| **校验与国际化** | `zod` + `i18next` / `react-i18next` | 前后端共享 Schema 校验；开箱支持简体中文与 English 双语 |

## Monorepo 目录结构

```text
D:\Flarehub
├── mise.toml                 # 锁定 bun / pnpm 版本与快捷任务
├── pnpm-workspace.yaml       # Workspace 定义
├── package.json              # 根脚本（dev / build / typecheck / db:*）
├── tsconfig.base.json        # 共享 TypeScript 严格配置
├── Dockerfile                # 单容器一体化构建（Bun 运行时 + 内嵌静态 SPA）
├── docker-compose.yml        # 开箱即用的自托管编排配置
├── docs/                     # SPEC / ROADMAP / ADR
├── packages/
│   └── shared/               # 前后端共享的 Zod Schema、RBAC 能力枚举、API 类型
└── apps/
    ├── server/               # Bun + Hono + Drizzle(bun:sqlite) + MCP Server
    └── web/                  # Vite + React 19 + @cloudflare/kumo + Tailwind v4
```
