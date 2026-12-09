# Changelog

## [0.2.1]

- Account API Token 省略 Account ID 时会自动探测。填在 User API Token 选项里的账户令牌可自动识别并保存正确的凭证类型和 Account ID。探测需要账户读取权限，也可以填写手动获取的 Account ID。
- Global API Key 验证遇到 Cloudflare `6003` 时，提示 API Token 应使用的凭证类型。
- `compose.yml` 默认拉取 GHCR 上的 `v0.2.1` 镜像，仅在宿主机 `127.0.0.1:3456` 发布端口。每个 `v*` Git 标签同时发布版本标签和 `latest`。
- 新建的 SQLite 数据库及其 WAL、共享内存文件使用 `0600`。部署指南补充了 Linux 数据目录权限、容器 UID 映射和镜像升级步骤。

## [0.2.0]

FlareHub V2：开发者平台、网络与隧道、配置漂移检测和 Terraform 导出。

### 开发者平台（#8、#10）

- 新增 `/dev` 页面，按账号浏览 Workers、Pages、KV、D1 和 R2。Worker 设置页显示兼容日期、标志和绑定，密钥类绑定只显示名称和类型。可按站点列出 Worker 路由。
- Pages 显示项目、来源仓库、生产分支和最近部署及阶段状态。
- KV 支持按前缀搜索键、分页、预览值（最多 64 KiB，二进制以 Base64 显示）。写入和删除前需确认，写入需要 `openapi:execute_write` 权限并记录审计。
- D1 列出数据库和表／视图结构，提供只读 SQL 控制台。只接受单条 `SELECT`、`PRAGMA`、`EXPLAIN` 或 `WITH` 语句，最多返回 1000 行。被拒绝的语句不会发往 Cloudflare，并记为 denied 审计。
- R2 支持按名称筛选存储桶，并查看自定义域的所有权、SSL 和最低 TLS 状态。

### 网络与隧道（#8、#10）

- 新增 `/network` 页面。Cloudflare Tunnel 列表显示状态、连接数和接入机房。入口规则可增删和排序，并固定保留兜底规则。保存前需确认，服务端会按 `cloudflared` 规则校验，并在写入前把原入口规则摘要记入审计日志（不是完整配置备份）。
- 服务地址中的 `user:password@` 读取时会替换为 `[REDACTED]@`。整份隧道配置（包括 `originRequest`、`warp-routing` 等字段）中只要还有 `[REDACTED]` 占位符，界面就禁止保存，服务端也会返回 422，脱敏值不会被写回。
- 电子邮件路由显示站点的路由状态和规则，支持新建、编辑和删除（删除需确认），并列出账号的目标地址。包含多个匹配条件或操作的复合规则不会在简易编辑器中打开，而是引导到 OpenAPI Explorer，避免内容被截断。隧道和邮件规则写入需要 `dns:write` 权限。

### 配置漂移检测与 Terraform（#9、#10）

- 新增 `/drift` 页面，可按蓝图和站点创建漂移监控并设置检查间隔，列表显示 `clean`、`drifted`、`error` 或 `never` 状态。支持立即检查、确认后修复和展开检查历史，历史逐项列出期望值与实际值。
- 服务端入口启动漂移调度器，按间隔自动检查已启用的监控，并使用后台 Cloudflare 限流配额。发现漂移时写入站内通知，并推送到订阅了 `drift.detected` 的通知渠道。通知页可选择 `drift.detected` 和 `approval.pending` 事件。
- 修复会在每项写入前创建快照，写入后重新检查并保存结果。
- 站点工作台新增 Terraform 标签页，可选择 DNS、站点设置、Bot Management 和 Rulesets，生成 `cloudflare/cloudflare` v5 的 HCL，显示资源数，支持复制和下载 `cloudflare-<zone>.tf`。

### 界面

- 侧栏新增「平台」分组，`⌘K` / `Ctrl+K` 新增开发者平台、网络与隧道和漂移检测命令。新页面均按路由懒加载，支持中英双语、亮色／暗色／跟随系统主题和紧凑密度。

### 修复（#7）

- SQLite 测试套件不再依赖执行顺序，CI 中不再出现 `Database has closed`。
- README 和部署指南补充用 SSH `-L` 隧道临时接入本地 AI／MCP 的方法。

## v0.1.0

FlareHub 的首个公开版本，采用 Apache-2.0 许可。

### 账号、身份与资产

- 支持 Cloudflare User API Token、Account API Token 和 Global API Key，包含凭证验证、服务器公网出口 IP 检测、账号与站点同步、按身份限流和 AES-256-GCM 静态加密。
- SQLite WAL 持久化与 FTS5 资产索引。统一浏览多个账号的站点、套餐和 DNS 记录，支持 `⌘K` / `Ctrl+K` 搜索。
- Owner 初始化、邮箱密码登录、TOTP、Passkey，以及 Owner、Admin、Operator、Viewer 和自定义角色。角色可按全局、账号或站点授权。
- React/Kumo 管理界面提供中英双语、亮色／暗色／跟随系统主题和紧凑密度模式。

### 站点工作台

- DNS 记录编辑、批量代理/TTL/删除、跨账号反查和批量替换，以及带差异预览的 BIND/JSON 导入与导出。
- SSL/TLS、Universal SSL、HTTPS 设置和缓存控制，支持按范围清缓存及 Development Mode。
- WAF、缓存、配置、跳转、重写、请求/响应头、源站和限速规则的常用 Rulesets 管理，包含套餐配额和表达式预检。
- Cloudflare GraphQL 的 HTTP/DNS 分析和可选 SQLite 本地归档。
- Power Tweaks 管理 `enable_js`、ECH、Tiered Cache、凭据泄露检查和常用协议/改写设置。Blueprints 支持跨站点 Dry-Run、限流执行和逐项结果。
- 支持对象的写前配置快照、差异对比、回滚和审计记录。

### OpenAPI 与 MCP

- OpenAPI Explorer 内置常用端点，可同步 Cloudflare 官方 schema 建立全量索引，按关键词、方法和标签搜索，检查参数与执行权限并生成 `curl`。
- `/mcp` 提供 Streamable HTTP，包含专用工具和 OpenAPI 搜索、检查、执行工具。独立令牌受 RBAC、作用域和风险等级约束，可设置有效期和撤销。
- 高危写入需提交理由和预览，经有权限的人员批准后执行。提供面板内通知、审批记录、通用 Webhook、Slack、Discord 及 Telegram 和飞书互动按钮。
- Telegram 支持 Long Polling 或 HTTPS Webhook，飞书应用支持 HTTPS 卡片回调。IM 审批需要绑定用户身份及授权范围。

### 发布与修复

- Bun Alpine 多阶段生产镜像、Compose `./data` 持久化、健康检查与环境变量示例。GitHub Actions 验证 TypeScript、Bun 测试和前端构建，并在版本标签上发布 amd64/arm64 镜像到 GHCR。
- 主密钥轮换覆盖 Cloudflare 凭证、TOTP 密钥、通知渠道配置和审批单加密载荷。
- OpenAPI 生成的 `curl` 会在双引号的 Authorization 请求头里展开 `$CF_API_TOKEN`。
- 提供部署、代理、备份恢复、密钥轮换、Cloudflare Token 和 MCP/IM 配置指南。
