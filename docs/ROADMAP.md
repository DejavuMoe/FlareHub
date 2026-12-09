# Flarehub — 分阶段实施路线图（ROADMAP）

> 配套架构与产品规范见 [SPEC.md](./SPEC.md)。本路线图按“先打通安全底座与核心闭环，再逐层叠加高价值能力”的节奏推进，确保每个里程碑均可独立运行与验收。

---

## Phase 0（M0）：工程底座、技术栈选型与安全基建

**目标**：确定前后端技术栈，跑通单服务一体化构建、SQLite3 + WAL、认证与多账号凭证保险库。

### 核心交付物
1. **技术栈选型与工程脚手架**
   - 完成后端/前端框架选型决策并记录 ADR（Architecture Decision Record）。
   - 配置 `mise.toml` 与 `pnpm` workspace，接入 `@cloudflare/kumo`、Tailwind CSS、i18n（中/英）与亮/暗主题骨架。
   - 单容器 `Dockerfile` 与 `docker-compose.yml`（单端口提供静态资源 + API + MCP）。
2. **SQLite3 + WAL 数据层与加密保险库**
   - 数据库迁移机制（Migrations）、WAL 模式与 FTS5 扩展初始化。
   - 首次启动自动生成 `data/master.key`（`0600`）+ 支持 `FLAREHUB_MASTER_KEY` 覆盖；实现字段级 AES-256-GCM 加解密与主密钥轮换 CLI。
3. **多用户认证与 RBAC 底座（M1 / Auth）**
   - 首次启动初始化 Owner 引导流程。
   - 本地邮箱/密码（Argon2id）+ TOTP 2FA + Passkey（WebAuthn）。
   - 4 个内置角色（Owner / Admin / Operator / Viewer）+ 自定义角色编辑器 + `Account / Zone` 作用域绑定校验中间件。
4. **Cloudflare 客户端与凭证中心（M1）**
   - 支持 User API Token（`/user/tokens/verify`）、Account API Token（`/accounts/{account_id}/tokens/verify`）及可选 Global API Key（带强警告）。
   - 服务器公网出口 IPv4/IPv6 自动探测与白名单配置指引。
   - 按身份隔离的令牌桶限流器（1,200 req / 5 min 安全水位保护）与 SWR 缓存框架。

### M0 验收标准
- 可通过 `mise` + `pnpm` 一键启动本地开发环境及 Docker 单容器。
- Owner 可创建子用户、绑定指定 Zone 权限，且子用户越权请求均返回 `403`。
- 接入多个 Cloudflare 账号后，凭证在 SQLite 文件中均为密文，且能正确拉取并缓存全部 Zones 与套餐类型。

---

## Phase 1（V1）：站点核心极速工作台 + 隐藏开关 + 全量 API + MCP 闭环

**目标**：交付日常运维可完全替代官方 Dashboard 的 V1 正式版本。

### 核心交付物
1. **全局资产视图与 `Cmd+K` 极速导航（M2）**
   - 跨账号 Zones 列表、套餐徽章、健康状态与紧凑高密度表格视图切换。
   - 基于 SQLite FTS5 的 `Cmd+K` 全局检索（搜域名 / 搜 IP / 搜隐藏开关 / 搜 OpenAPI 端点 / 快捷动作）。
2. **V1 站点核心专用 UI（M3）**
   - **DNS 极速操作台**：表格内联编辑、多选批量改 Proxy/TTL/删除、**跨账号按 IP/内容反查并一键批量替换**、BIND/JSON 导入导出 Diff 预览、写前自动快照与一键回滚。
   - **SSL/TLS & Caching**：一屏集中管理 SSL 模式、Universal SSL、HTTPS/TLS 选项、全站/按 URL 清缓存、Development Mode。
   - **WAF & 现代 Rulesets**：支持 Custom WAF / Cache / Config / Redirect / Rewrite / Header Transform / Origin / Rate Limiting 统一管理，内置 Free 套餐配额进度条与受限语法前置校验。
   - **基础 Analytics（GraphQL）**：基于 Kumo ECharts 展示 HTTP/DNS 流量、缓存命中率、威胁拦截；支持按域名按需开启 SQLite 长期归档。
3. **隐藏开关与批量模板引擎（M4）**
   - 内置首批 Power Tweaks（`bot_management.enable_js`、`settings/ech`、`tiered_cache`、`leaked_credential_check`、协议加速组、去除多余 HTML 改写等）与 Plan Matrix 套餐标注。
   - 支持自定义配置模板（Blueprints），支持**跨账号多选域名 -> Dry-Run Diff 预览 -> 限流并发执行 -> 逐域名结果追踪**。
4. **100% API 全量能力引擎（M5）**
   - 随版本内置 `cloudflare/api-schemas` 预编译索引快照，支持面板内一键同步 GitHub 最新版并重建 FTS5 索引。
   - 支持自动注入 Account/Zone ID、Schema 自动表单渲染、JSON 编辑器、执行结果高亮与复制 `curl`。
5. **AI Agent / MCP 混合网关与 IM 交互审批（M6 & M7）**
   - 单端口暴露 `/mcp`（Streamable HTTP），支持按用户签发受 RBAC 子集约束的 MCP Token。
   - 实现精选语义化 Tools + `cf_api_search` / `cf_api_inspect` / `cf_api_execute` 混合模式。
   - 分级安全护栏（L0 读 / L1 普通写 / L2 高危强制 Dry-Run 审批队列）。
   - 面板实时通知中心 + 通用 Webhook + **Telegram（支持 Polling/Webhook）与飞书交互式按钮审批**。
   - 完整审计日志与快照 Diff / 一键回滚中心。

### V1 验收标准
- 任意 Free 套餐域名可通过面板 2 次点击或 1 条 MCP 指令关闭 `enable_js` 并完成清缓存验证，且自动留下快照与审计日志。
- 跨账号反查某旧服务器 IP，预览 Diff 后一键替换为新 IP，并能通过快照一键回滚。
- 外部 AI Agent（如 Claude Code / Codex）使用只读 MCP Token 可秒级查询全部 3,200+ API 摘要与域名配置但无法修改；使用可写 Token 触发删 DNS 或改 WAF 时，管理员在 Telegram/飞书或面板点击“批准”后才真正执行。
- 中/英双语、亮/暗主题、紧凑表格模式全页面可用。

---

## Phase 2（V2）：开发者平台专用 UI 与高阶自动化

**目标**：将高频开发者产品从 M5 原始 API 升级为专用极速 UI，并增强长期运维自动化能力。

### 核心交付物
1. **开发者平台专用 UI 扩展**
   - Workers / Pages 部署概览、环境变量与路由绑定、实时日志尾随。
   - KV / D1 / R2 浏览器（键值搜索、表结构查看、Bucket 与自定义域名绑定）。
2. **网络与接入专用 UI**
   - Cloudflare Tunnels（`cloudflared` 状态、Public Hostname 路由可视化编辑）。
   - Email Routing 规则管理。
3. **高阶巡检与漂移检测（Drift Detection）**
   - 定时对比线上域名配置与预设 Blueprint，发现配置漂移（如有人在官方 Dashboard 误改了 SSL 或重新开启了 `enable_js`）自动发送 Webhook/IM 告警。
4. **Terraform / IaC 双向辅助**
   - 支持将当前域名 DNS / Rulesets / Settings 导出为标准 Terraform HCL 片段。

---

## Phase 3（V3）：生态扩展与极致打磨

### 核心交付物
- 社区 Power Tweaks 规则包导入/分享机制（JSON/YAML 插件化定义新隐藏开关）。
- 跨账号成本与配额大盘（Workers 请求数、R2 存储/流量、免费额度预警）。
- 可选 OIDC / Cloudflare Access JWT 外部单点登录扩展。
- CLI 伴侣工具（`flarehub-cli`），复用意图明确的终端快捷命令与批量脚本能力。
