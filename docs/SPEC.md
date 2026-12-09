# Flarehub — 产品与系统架构规范（SPEC）

> **文档状态**：v1.0（架构与产品设计定稿，待技术栈选型后进入 M0 实施）  
> **定位**：自托管、多账号、极速、安全、支持 AI Agent（MCP）的 Cloudflare 全能力运维面板  
> **已锁定基础约束**：
> - 数据库：`SQLite3 + WAL`（含 FTS5 全文检索）
> - 前端组件库：`@cloudflare/kumo`（Base UI + Tailwind CSS + ECharts）
> - 包管理器：`pnpm`
> - 开发环境统一管理：`mise`
> - 部署形态：单服务 / 单容器一体化（单端口提供 Web UI + REST API + MCP Endpoint）
> - 前后端具体语言/框架：本文档保持框架无关（留待 Spec 评审后下一阶段选型）

---

## 1. 背景、痛点与核心设计原则

### 1.1 官方 Cloudflare Dashboard 的核心痛点
1. **响应慢、层级深**：跨账号、跨域名切换耗时长，常规 DNS/缓存/规则操作点击路径极深。
2. **多账号管理割裂**：官方缺乏跨账号统一资产视图，不支持跨账号反查 DNS 记录（如更换源站 IP）或批量下发相同配置。
3. **隐藏 / 仅 API 可控能力无入口**：部分影响性能与安全的关键配置在面板中无开关或极难找到（例如 Free 套餐关闭 Bot Fight Mode 后，背景 JS 检测 `/cdn-cgi/challenge-platform/scripts/jsd/main.js` 仍可能保持注入，必须调用 `PUT /zones/{zone_id}/bot_management` 传入 `{"fight_mode": false, "enable_js": false}` 才能关闭）。
4. **免费套餐数据留存短**：GraphQL Analytics 在 Free 套餐下 HTTP 自适应数据仅保留约 30–31 天，DNS 分析仅保留 **7–8 天**。
5. **AI Agent 接入缺乏统一安全护栏**：直接把高权限 Cloudflare Token 交给外部 Agent 风险极高，缺乏按账号/域名细粒度授权、高危操作审批、Dry-Run 预览与自动回滚。

### 1.2 核心设计原则
- **极速优先（Local-First Cache + SWR）**：利用 SQLite3 + WAL 做元数据镜像与 SWR 缓存，规避 Cloudflare 全局 **1,200 req / 5 min / 用户** 限流，实现毫秒级跨账号检索。
- **100% API 覆盖（精选 UI + 全量 OpenAPI 兜底）**：高频站点核心提供极致顺手的专用 UI；其余 3,200+ 端点全部由 `cloudflare/api-schemas` 驱动的动态能力引擎覆盖。
- **套餐感知（Plan-Aware）**：基于 Zone 套餐（Free / Pro / Business / Enterprise）与 Token 权限，前置告知能力边界、剩余配额与受限语法，拒绝“提交后才报 403/10000”。
- **默认安全（Secure by Default）**：所有 Cloudflare 请求仅从自托管服务器出口发起（配合 Token Client IP 白名单）；多用户 RBAC；写前自动快照与一键回滚；AI 高危操作强制审批。

---

## 2. 已核实的 Cloudflare API 技术基线

以下事实均已基于最新官方文档与仓库核实，直接约束系统架构设计：

1. **双 API 体系**：
   - **REST v4 API**（`https://api.cloudflare.com/client/v4/...`）：定义于官方开源仓库 `cloudflare/api-schemas`（`openapi.json` / `openapi.yaml`），覆盖 **2,000+ 路径、3,200+ 操作**。
   - **GraphQL Analytics API**（`https://api.cloudflare.com/client/v4/graphql`）：独立于 REST v4，负责 HTTP/DNS/Firewall 等时序分析（Free 套餐核心数据集：`httpRequests1dGroups`、`httpRequests1hGroups`、`dnsAnalyticsAdaptiveGroups`）。
2. **限流模型**：
   - 全局限制 **1,200 次请求 / 5 分钟 / 每个 Cloudflare 用户**（该用户下所有 Token + 官方 Dashboard 共享同一额度；超限触发 `HTTP 429` 后将封禁整个 5 分钟窗口）。
3. **Token 验证差异（关键细节）**：
   - **User API Token** 使用 `GET /user/tokens/verify` 校验（拿 Account Token 调此接口会报 `1000 Invalid API Token`）。
   - **Account API Token** 使用 `GET /accounts/{account_id}/tokens/verify` 校验，权限组清单通过 `GET /accounts/{account_id}/tokens/permission_groups` 获取。
   - **Global API Key**（旧版兼容）拥有 Super Admin 全部权限且不支持原生 IP 白名单，仅作为可选兼容项并在 UI 强警示。
4. **Zone Settings 变更接口（重要变更）**：
   - Cloudflare 已废弃旧版批量修改端点 `PATCH /zones/{zone_id}/settings`，所有 Zone Settings 更新必须调用单配置端点 `PATCH /zones/{zone_id}/settings/{setting_id}`（因此 Flarehub 的“批量模板下发”需在后端通过限流队列并发调度单个 setting 端点）。
5. **现代 Rulesets Engine 阶段与 Free 套餐配额**：
   - 统一入口 `/zones/{zone_id}/rulesets`，Free 套餐仅支持 `kind: "zone"`（Account 级自定义 Rulesets 需 Enterprise）：
     | 规则类型 | Ruleset Phase | Free 套餐配额与限制 |
     | :--- | :--- | :--- |
     | Custom WAF Rules | `http_request_firewall_custom` | 5 条（不支持正则 `matches`） |
     | Configuration Rules | `http_config_settings` | 10 条 |
     | Cache Rules | `http_request_cache_settings` | 10 条 |
     | Single Redirects | `http_request_dynamic_redirect` | 10 条 |
     | URL Rewrite Rules | `http_request_transform` | 10 条 |
     | Header Transform | `http_request_late_transform` | 请求/响应各 10 条 |
     | Origin Rules | `http_request_origin` | 3 条 |
     | Rate Limiting | `http_ratelimit` | 1 条（10s 窗口、仅按 IP） |
     | Bulk Redirects | `http_request_redirect` | 列表总计 10,000 URLs |

---

## 3. 整体系统架构

```text
+-----------------------------------------------------------------------------+
|  Clients                                                                    |
|  [Web UI (@cloudflare/kumo)]   [MCP Clients (Claude/Codex/IDE)]   [IM Bot]  |
+------------------+---------------------------+--------------------+---------+
                   | HTTPS / WS                | Streamable HTTP    | Polling /
                   v                           v                    v Webhook
+-----------------------------------------------------------------------------+
|  Flarehub Single Server (单端口一体化服务)                                    |
|                                                                             |
|  +-----------------------------------------------------------------------+  |
|  |  1. 身份认证与访问控制层 (Auth & RBAC)                                  |  |
|  |     Email/Password + TOTP 2FA + Passkey(WebAuthn) | 4预设+自定义角色   |  |
|  |     Scope(Account/Zone) × Capability | MCP Token 权限子集校验          |  |
|  +-----------------------------------------------------------------------+  |
|  |  2. 业务能力与治理层 (Domain Services)                                  |  |
|  |     - M1 多账号与凭证保险库 (AES-256-GCM + data/master.key)             |  |
|  |     - M2 全局资产索引与 Cmd+K 检索引擎                                  |  |
|  |     - M3 V1 站点核心工作台 (DNS / SSL / Cache / Rulesets / Analytics)   |  |
|  |     - M4 隐藏开关与套餐洞察引擎 (Power Tweaks + Blueprints + Dry-Run)   |  |
|  |     - M5 OpenAPI 全量引擎 (api-schemas 快照 + 在线同步 + FTS5)          |  |
|  |     - M6 MCP 混合网关 (精选 Tools + Search/Execute + 分级审批队列)      |  |
|  |     - M7 快照、Diff、回滚、审计日志与通知中心 (In-App/Webhook/IM)       |  |
|  +-----------------------------------------------------------------------+  |
|  |  3. Cloudflare 代理与同步引擎 (CF Client & Sync Engine)                 |  |
|  |     - 按 CF 身份隔离的令牌桶限流器 (安全水位预警，防触发 429 封禁)        |  |
|  |     - SWR 元数据缓存 + 写后即时失效 + 可选 Analytics 定时归档任务        |  |
|  |     - 服务器公网出口 IPv4/IPv6 自动探测 (辅助配置 Token IP 白名单)       |  |
|  +-----------------------------------------------------------------------+  |
+------------------+----------------------------------+-----------------------+
                   |                                  |
                   v                                  v
          [SQLite3 + WAL + FTS5]            [Cloudflare APIs]
          (单文件持久化 + data/master.key)   (REST v4 / GraphQL)
```

---

## 4. 七大核心模块详细设计

### M1：多账号与凭证安全中心
- **凭证接入类型**：
  1. **User API Token（推荐）**：支持一次关联该用户授权的多个 Account / Zone；校验走 `GET /user/tokens/verify`。
  2. **Account API Token（推荐）**：绑定单个 Cloudflare Account；录入时需填 `Account ID`，校验走 `GET /accounts/{account_id}/tokens/verify`。
  3. **Global API Key（可选兼容）**：需提供 `Email + Global API Key`；UI 明确展示红色安全警告（无原生 IP 白名单、无细粒度权限、永不过期）。
- **出口 IP 白名单辅助**：
  - 面板内置只读探针（支持自定义或常用公网 IP 检测服务），在“添加账号”向导顶部展示当前自托管服务器的公网 IPv4 / IPv6，提供一键复制按钮与 Cloudflare Token 创建指引链接。
- **静态加密与密钥管理**：
  - 首次启动自动在数据目录生成 256-bit 随机主密钥 `data/master.key`（文件权限严格设为 `0600`）；同时支持环境变量 `FLAREHUB_MASTER_KEY` 覆盖（便于容器 Secret 管理）。
  - 所有凭证、Webhook Secret、IM Bot Token 在 SQLite 中均采用 **AES-256-GCM**（独立随机 IV + AAD 绑定记录 ID）加密存储；提供 CLI 命令支持主密钥无损轮换。
- **健康检查与限流观测**：
  - 实时统计每个 Cloudflare 身份（按 User/Account 维度）最近 5 分钟的 API 请求计数与估算剩余配额；默认在消耗达 80%（960/1200）时触发限流保护与告警，后台低优先级任务自动降速让路给前台交互操作。
  - 定期检测 Token 有效性及用户标注的 TTL 到期日，提前 7 天 / 1 天发送过期提醒。

### M2：全局资产聚合与极速导航
- **跨账号统一索引**：将所有账号下的 Accounts、Zones（含 Plan 类型、Name Servers、状态）、DNS Records 缓存于 SQLite + FTS5，支持毫秒级全文模糊搜索。
- **全局 `Cmd+K` 命令面板**：
  - 搜域名（直达该域名工作台）
  - 搜 IP / CNAME / TXT 内容（直接定位跨账号所有匹配的 DNS 记录）
  - 搜隐藏开关（如输入 `enable_js`、`ech` 直接跳转调优项）
  - 搜 3,200+ OpenAPI 端点（直接进入 M5 执行器）
  - 快捷动作（如“清理 example.com 全部缓存”、“切换亮/暗主题”）
- **高密度视图切换**：支持标准模式与**紧凑高密度运维模式**（Compact Density），适配管理数十至数百个域名的场景。

### M3：V1 高频精选操作台（站点核心）
V1 深度定制以下 6 个最高频子模块，体验全面超越官方 Dashboard：

1. **DNS 极速操作台**
   - 表格内联编辑（类型、名称、内容、代理状态橙云/灰云、TTL、备注），支持键盘快捷操作。
   - 多选批量操作：批量切换 Proxy 状态、批量改 TTL、批量删除。
   - **跨账号 DNS 反查 & 一键批量替换**：输入旧 IP / 旧 CNAME，列出所有受影响的账号与域名，勾选后生成 Dry-Run Diff，一键替换为新值并自动保存快照。
   - **BIND / JSON 导入导出**：支持导出标准 BIND Zone 文件与 JSON；导入前完整展示“新增 / 修改 / 保持 / 待删除”四色 Diff 预览。
   - **写前自动快照与回滚**：任意 DNS 修改均在写入前记录旧状态至 M7 快照表，支持一键恢复到任意历史时间点。
2. **SSL/TLS 管理**
   - SSL 加密模式（Off / Flexible / Full / Strict）、Universal SSL 开关（`PATCH /zones/{zone_id}/ssl/universal/settings`）、Always Use HTTPS、Minimum TLS Version、TLS 1.3、Automatic HTTPS Rewrites、HSTS、ECH 等一屏聚合管理。
   - 高危防护：将模式改为 `Off` 或关闭 Universal SSL 时触发二次确认（AI 调用则强制审批）。
3. **缓存控制（Caching）**
   - 一键全站清缓存（`POST /zones/{zone_id}/purge_cache` with `{"purge_everything": true}`）、按 URL 列表批量清理（`files`）、按 Host/Tag/Prefix 清理（自动依据 Zone 套餐隐藏或标注 Enterprise 专属能力）。
   - Development Mode 倒计时快捷开关、Browser Cache TTL、Tiered Cache 控制。
4. **WAF 与现代规则集（Rulesets）**
   - 统一封装 Custom WAF、Cache Rules、Configuration Rules、Single Redirects、URL Rewrite、Header Transform、Origin Rules、Rate Limiting。
   - **实时配额进度条**：直观展示当前已用条数 / 当前套餐上限（如 Free 套餐 Custom WAF `3/5`）。
   - **表达式辅助校验**：在 Free 套餐下实时提示不支持的操作符（如 `matches` 正则），并提供常用规则模板（屏蔽指定国家/UA、保护 `/admin`、跳过缓存等）。
5. **Zone 隐藏开关与调优（见 M4）**
6. **基础分析（GraphQL Analytics）**
   - 基于 `@cloudflare/kumo` 内置 ECharts 展示请求数、带宽、缓存命中率、状态码分布、威胁拦截数、DNS 查询量。
   - **可选本地长期归档**：默认关闭以节省限流配额；开启后后台按小时/天增量拉取 `httpRequests1hGroups` / `httpRequests1dGroups` / `dnsAnalyticsAdaptiveGroups` 写入 SQLite，突破 Free 套餐 7–31 天官方留存上限。

### M4：隐藏开关 & 套餐洞察引擎（Power Tweaks & Blueprints）
Flarehub 的核心差异化模块，内置可维护的声明式规则库（Power Tweaks Registry）：

- **首批内置隐藏 / 高价值调优项**：
  | 调优项 | 对应 API | 说明与套餐行为 |
  | :--- | :--- | :--- |
  | **禁用残留 JS 机器人检测** | `PUT /zones/{zone_id}/bot_management` (`{"fight_mode": false, "enable_js": false}`) | Free 套餐关闭 BFM 后仍可能注入 `main.js`，面板无开关，API 可关闭（附一键清缓存引导） |
  | **Encrypted ClientHello (ECH)** | `PATCH /zones/{zone_id}/settings/ech` | 部分套餐 UI 缺失或入口隐蔽，API 直接可控 |
  | **Tiered Cache / Smart Tiered Cache** | `GET/PATCH /zones/{zone_id}/argo/tiered_caching` & `tiered_cache` | 显著降低回源压力 |
  | **凭据泄露检测托管规则** | `/zones/{zone_id}/rulesets` (`leaked_credential_check`) | 官方 UI 未触发前常隐藏，API 可直查与部署 |
  | **传输与协议极限加速组** | `PATCH /zones/{zone_id}/settings/{http3,0rtt,early_hints,brotli}` | 一屏集中开关，免去在多个菜单间来回翻找 |
  | **去除多余 HTML 改写** | `PATCH /zones/{zone_id}/settings/{email_obfuscation,rocket_loader,mirage}` | 避免 Cloudflare 自动篡改前端脚本/DOM 导致水合异常或 CSP 报错 |
- **套餐能力矩阵（Plan Matrix）**：
  - 自动读取 Zone 的 `plan.legacy_id`（`free` / `pro` / `business` / `enterprise`），每个调优项清晰标注徽章：`当前可用` / `仅 API 可控` / `需 Pro+` / `需 Enterprise`。
- **批量配置模板（Blueprints / Presets）**：
  - 支持用户保存自定义模板，并内置官方精选模板（如“Free 套餐极致速度去冗余”、“严格安全基线”）。
  - 支持**跨账号多选多个域名**一键应用模板：
    1. 先执行 **Dry-Run**：拉取目标域名当前值，生成逐域名、逐字段的 Before/After Diff 视图。
    2. 确认后进入异步任务队列，按每个账号的限流桶平滑执行，实时回传每个域名的成功/跳过/失败明细。

### M5：100% API 全量能力引擎（OpenAPI Explorer & Runner）
- **数据源与同步**：
  - 发版内置一份来自 `cloudflare/api-schemas` 的预编译精简索引快照（含路径、方法、摘要、参数 Schema、Tag 分类），开箱即可离线毫秒检索。
  - 面板内提供“同步最新 OpenAPI Schema”按钮，一键拉取 GitHub 最新 `cloudflare/api-schemas` 并重建 SQLite FTS5 索引（记录版本 Commit SHA 与更新时间）。
- **交互体验**：
  - 选定目标 Account / Zone 后，自动预填路径参数 `{account_id}` / `{zone_id}`。
  - 根据 OpenAPI Schema 自动渲染类型化表单（支持切换原始 JSON 编辑器）。
  - 执行前自动做 RBAC 校验与高危方法提醒（`DELETE` / `PUT` / `PATCH`），执行结果支持格式化 JSON 视图、复制为 `curl` 命令、收藏为常用快捷操作。

### M6：AI Agent / MCP 混合网关与分级审批
- **协议与接入**：
  - 内置标准 **MCP Server**（支持 Streamable HTTP，挂在单服务路径如 `/mcp`），使用独立签发的 **Flarehub MCP Token**（`Bearer fhmcp_...`）认证。
- **混合工具集设计（借鉴官方 Code Mode）**：
  1. **精选语义化 Tools（高频低开销）**：
     - 只读类：`list_accounts`, `list_zones`, `search_dns_records`, `get_zone_power_tweaks_audit`, `get_zone_analytics`, `list_rulesets`, `get_zone_plan_limits`
     - 受控写类：`upsert_dns_record`, `purge_zone_cache`, `apply_power_tweak`, `preview_blueprint_diff`
  2. **OpenAPI Meta Tools（覆盖 3,200+ 全量接口，极省 Token）**：
     - `cf_api_search(query, tag?, method?)`：通过 SQLite FTS5 搜索匹配的 Cloudflare API 端点摘要
     - `cf_api_inspect(operation_id)`：获取单个端点的完整参数与请求体 Schema
     - `cf_api_execute(account_id, operation_id, params, body, reason)`：按分级护栏执行或提交审批
- **分级安全护栏（Tiered Guardrails）**：
  | 风险等级 | 典型操作 | 默认执行策略 |
  | :--- | :--- | :--- |
  | **L0 只读（Read）** | 所有 `GET`、GraphQL 查询、Dry-Run 预览、OpenAPI 搜索 | 自动放行（受 RBAC Scope 约束） |
  | **L1 普通写（Safe Write）** | 清理单 URL 缓存、新增/修改单条普通 DNS、关闭 `enable_js` 等安全调优 | 按 MCP Token 策略决定：可配置为“自动放行（写前快照）”或“需人工审批” |
  | **L2 高危写（High-Risk Write）** | 删除 Zone、删除多条 DNS、修改 SSL 模式、修改 WAF/Rulesets、全站清缓存、调用未封装的原始写 API（`PUT/PATCH/DELETE`） | **强制拦截**：生成 Dry-Run Diff + AI 操作理由（`reason`），创建审批单并推送通知；待具备审批权的管理员批准后才真正发往 Cloudflare |
- **Token 权限子集原则**：
  - MCP Token 由具体用户创建，其作用域（允许的 Accounts / Zones）、允许的最高风险等级（如纯 L0 只读 / L1 / L2 提交审批）、是否允许调用 `cf_api_execute` **严格受限于创建者自身的 RBAC 权限子集**。

### M7：快照、回滚、审计与通知中心
- **写前自动快照（Pre-Write Snapshot）**：
  - 在通过 Web UI、批量模板、M5 或 MCP 执行 DNS / Rulesets / Zone Settings / Bot Management 变更前，自动抓取修改前状态写入 `config_snapshots`。
  - 支持任意两个版本对比 Diff，并支持**一键回滚**（回滚本身也会生成新快照与审计记录）。
- **全链路审计日志（Audit Log）**：
  - 记录：操作者（人类用户 ID 或 MCP Token ID + 归属用户）、客户端 IP、目标 Account/Zone、操作类型、请求摘要（敏感字段脱敏）、变更前后 Diff、Cloudflare 响应状态码与耗时、关联审批单 ID。
- **实时通知与 IM 交互式审批**：
  - **面板内通知中心**：顶部待办角标 + 实时推送（SSE/WebSocket）+ 可选浏览器桌面通知。
  - **通用 Webhook**：支持自定义 JSON Payload，并内置 **Telegram / Slack / Discord / 飞书** 快捷模板。
  - **IM 交互式按钮审批（Telegram & 飞书）**：
    - 审批卡片展示：发起者（AI Token 名称）、目标账号/域名、操作摘要、Dry-Run Diff 关键变更、`[批准执行]` / `[拒绝]` 按钮。
    - **网络穿透兼容**：Telegram 支持 **Long Polling**（无需公网入站域名即可在内网/Tailscale 环境工作）与 **Webhook** 双模式；飞书支持长连接事件订阅与回调 URL 双模式。
    - 审批动作强校验：仅绑定了具备审批权 Flarehub 账号的 IM User ID 点击按钮才生效，并写入审计日志。

---

## 5. 多用户 RBAC 权限模型

### 5.1 权限构成：`Subject × Scope × Capabilities`
- **认证体系**：本地邮箱/密码（Argon2id 哈希）+ 内置 TOTP 2FA + Passkey / WebAuthn 无密码登录。
- **资源作用域（Scope）**：
  - `global`（全部账号与域名）
  - `account:<cf_account_id>`（指定 Cloudflare 账号下全部资源）
  - `zone:<cf_zone_id>`（精确到单个或多个指定域名）
- **细粒度能力集合（Capabilities）**：
  - `asset:read`（查看资产、DNS、规则、分析、审计）
  - `dns:write` / `cache:purge` / `ssl:write` / `rulesets:write` / `tweaks:write`
  - `bulk:execute`（执行跨账号批量任务与模板）
  - `openapi:read` / `openapi:execute_write`（使用 M5 全量 API 引擎）
  - `mcp:token_manage`（为自己签发不超过自身权限的 MCP Token）
  - `approval:decide`（批准/拒绝 MCP 高危操作审批单）
  - `credential:manage`（接入/编辑/删除 Cloudflare 账号凭证）
  - `system:admin`（用户管理、自定义角色管理、系统通知配置、密钥轮换）

### 5.2 四个内置预设角色（+ 支持自由创建自定义角色）
| 预设角色 | 默认定位 | 典型权限 |
| :--- | :--- | :--- |
| **Owner** | 系统超级管理员 | 全局全部能力（不可被他人降级/删除） |
| **Admin** | 运维管理员 | 除系统级销毁外全部管理权，含凭证管理、审批权、用户管理 |
| **Operator** | 日常运维/研发 | 授权 Scope 内的读写、清缓存、应用模板、签发受限 MCP Token |
| **Viewer** | 只读观测者 | 授权 Scope 内的全量只读（适合财务/产品查看分析或签发纯只读 MCP Token） |

---

## 6. SQLite3 + WAL 核心数据模型草案

所有数据存储于单一 SQLite 数据库文件（开启 `PRAGMA journal_mode = WAL;`、`PRAGMA foreign_keys = ON;`、`PRAGMA busy_timeout = 5000;`），主要表分组如下：

1. **身份与 RBAC**：
   - `users`（id, email, password_hash, totp_secret_enc, totp_enabled, status, created_at）
   - `user_passkeys`（id, user_id, credential_id, public_key, counter, transports, name）
   - `roles`（id, name, is_builtin, capabilities_json）
   - `user_role_bindings`（id, user_id, role_id, scope_type, scope_id）
   - `sessions`（id, user_id, token_hash, expires_at, ip, user_agent）
2. **Cloudflare 账号与资产缓存**：
   - `cf_credentials`（id, name, auth_type[`user_token`|`account_token`|`global_key`], encrypted_secret, account_id_hint, email_hint, expires_at, status, last_verified_at）
   - `cf_accounts`（id, credential_id, cf_account_id, name, synced_at）
   - `cf_zones`（id, cf_account_id, cf_zone_id, name, status, plan_id, plan_name, name_servers_json, synced_at）
   - `cf_dns_records_cache`（id, cf_zone_id, cf_record_id, type, name, content, proxied, ttl, priority, comment, raw_json, synced_at）
   - `cf_assets_fts`（SQLite FTS5 虚拟表：聚合 Zones + DNS 供 `Cmd+K` 毫秒反查）
3. **分析长期归档（按需开启）**：
   - `analytics_archive_policies`（cf_zone_id, enabled, granularity, retention_days, last_pulled_at）
   - `analytics_http_series`（cf_zone_id, bucket_ts, granularity, requests, cached_requests, bytes, threats, status_json）
   - `analytics_dns_series`（cf_zone_id, bucket_ts, query_count, rcode_json, qtype_json）
4. **OpenAPI 全量索引与模板**：
   - `openapi_meta`（schema_commit_sha, synced_at, operation_count）
   - `openapi_operations`（operation_id, method, path, tag, summary, risk_level, spec_json）
   - `openapi_operations_fts`（SQLite FTS5 虚拟表：供 M5 与 MCP `cf_api_search` 检索）
   - `blueprints`（id, name, description, tweaks_json, created_by）
   - `bulk_jobs` & `bulk_job_items`（跨账号批量执行任务与逐域名状态明细）
5. **MCP、审批、快照与审计**：
   - `mcp_tokens`（id, name, user_id, token_hash, max_risk_level, scope_json, allow_raw_openapi, expires_at, last_used_at）
   - `approval_requests`（id, requester_type, requester_id, mcp_token_id, cf_account_id, cf_zone_id, action_type, risk_level, reason, request_payload_json, dry_run_diff_json, status[`pending`|`approved`|`rejected`|`expired`|`executed`|`failed`], decided_by, decided_via, decided_at, execution_result_json）
   - `config_snapshots`（id, cf_zone_id, resource_type, summary, snapshot_json, trigger_audit_id, created_at）
   - `audit_logs`（id, actor_user_id, actor_mcp_token_id, action, target_scope, before_summary, after_summary, status, cf_status_code, duration_ms, created_at）
   - `notification_channels` & `im_user_bindings`（通知渠道配置、Telegram/飞书管理员身份绑定）

---

## 7. 前端与交互规范（基于 `@cloudflare/kumo`）

- **设计系统**：全面采用 `@cloudflare/kumo`（Base UI 无障碍原语 + Tailwind CSS + 语义化 Design Tokens），保持与 Cloudflare 现代视觉一致但大幅精简层级、消除冗余动画。
- **主题**：支持亮色（Light）、暗色（Dark）、跟随系统（System）。
- **国际化（i18n）**：V1 原生支持**简体中文**与**English**双语切换（所有菜单、隐藏开关解释、套餐限制说明、错误提示均双语化）。
- **信息架构**：
  - 顶部栏：全局 `Cmd+K` 搜索入口、当前选中范围面包屑（全部账号 / 单账号 / 单域名）、紧凑模式开关、MCP 审批待办角标、主题与语言切换。
  - 左侧栏：清晰分为「全局总览（跨账号资产 / 跨账号 DNS 反查 / 批量模板）」、「站点工作台（DNS / SSL / 缓存 / 规则集 / 隐藏开关 / 分析）」、「全量 API 浏览器（M5）」、「治理中心（账号凭证 / MCP 与审批 / 快照与审计 / 用户与 RBAC / 通知）」。

---

## 8. 明确的非目标（Non-Goals）与待定项

- **明确的非目标**：
  - 不追求多节点分布式集群（聚焦单机 SQLite3 + WAL 极致简洁与高性能）。
  - V1 不为 Workers/Pages/R2/D1/Zero Trust 编写专用复杂编辑器（统一由 M5 全量 OpenAPI 引擎覆盖，V2 再按需升级）。
- **下一阶段待定项（待本 Spec 确认后决策）**：
  - 后端运行时与框架选型（需兼顾单容器轻量、原生 SQLite3 WAL 性能、MCP SDK 生态、前后端类型共享）。
  - 前端框架选型（需与 `@cloudflare/kumo` 完美契合）。
  - Monorepo 目录结构与 `mise.toml` 工具链版本锁定。
