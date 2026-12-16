# Flarehub — 分阶段实施路线图（ROADMAP）

> 配套架构与产品规范见 [SPEC.md](./SPEC.md)。
>
> 本文分两部分：**第一部分**记录 Phase 0–3 的原始规划与当前完成度；**第二部分**是 2026-12-16 基于 v0.3.3 做的"官方能力对齐"审计结论，以及据此排出的 Phase 4–9。

---

## 第一部分：Phase 0–3 完成度（截至 v0.3.3）

| 阶段 | 目标 | 状态 | 尚未兑现的条目 |
| :--- | :--- | :--- | :--- |
| Phase 0（M0） | 工程底座、认证、凭证保险库、CF 客户端 | 已交付 | 版本化数据库迁移机制（现为启动时 `CREATE TABLE IF NOT EXISTS`）；Token 到期提醒 |
| Phase 1（V1） | 站点核心工作台、隐藏开关、OpenAPI 引擎、MCP、审批与通知 | 已交付 | 通知实时推送（现为 30 秒轮询）；内置 OpenAPI 离线索引只有 172 个操作的精选子集，全量需手动同步 |
| Phase 2（V2） | 开发者平台与网络专用 UI、漂移检测、Terraform 导出 | 已交付 | Workers 实时日志尾随 |
| Phase 3（V3） | 生态扩展 | 未开始 | 社区 Power Tweaks 规则包、成本与配额大盘、OIDC / Access JWT 单点登录、`flarehub-cli` |

上表"尚未兑现"的条目已并入第二部分对应阶段，Phase 3 的四项并入 Phase 9。

---

## 第二部分：官方能力对齐（Phase 4–9）

### 审计基线

- **官方 API 面**：`cloudflare/api-schemas` 当前为 2,503 条路径、4,027 个操作、613 个产品标签。
- **Flarehub 专用功能面**：DNS、SSL 模式与开关、缓存、10 个 Rulesets phase、65 项站点设置、11 项隐藏开关、基础 Analytics、Workers、Pages、KV、D1、R2、Tunnel、Email Routing、域名生命周期。
- **覆盖原则不变**：高频能力做专用 UI，其余由 OpenAPI 引擎兜底。本部分只规划"值得做专用 UI"的缺口，明确不做的见文末"非目标"。

### 每个阶段的统一完成标准

每补一个产品能力，都必须同时具备：

1. 服务端路由带 RBAC 作用域校验与 zod 入参校验；写操作有写前快照（可回滚的资源）与审计日志。
2. Web UI 覆盖加载、空、错误、只读、套餐受限五种状态，中英双语，键盘可达，视图状态进 URL。
3. 套餐与 Token 权限前置提示，不让用户提交后才看到 403。
4. 至少一个语义化 MCP 工具，按 L0/L1/L2 分级。
5. demo 模式的假 Cloudflare 同步实现，服务端测试覆盖主路径与越权路径。

---

### Phase 4（v0.4）：工程底座与体验一致性

**目标**：后面每个阶段都要加表、加页面、加调用，先把会被反复踩到的地基修好。本阶段不新增 Cloudflare 产品。

#### 4A 数据层与后台任务
- ✅ 版本化迁移：`PRAGMA user_version` 加顺序迁移（`db/migrate.ts`），并由测试逐列核对类型定义与实际表结构（#39）。
- ✅ 批量任务收尾：启动时把遗留的 `queued`/`running` 任务标记为 `interrupted`，关停时做完当前项再退出（#46）。
- ✅ 数据保留：审计日志、快照、漂移记录、审批单、站内通知、批量任务按 `FLAREHUB_RETENTION_*_DAYS` 每日清理，并执行 `PRAGMA optimize`（#47）。
- ✅ 修复孤儿数据：删凭证、同步剔除 zone、删 zone 三条路径统一清理 DNS 缓存与 FTS 行（#40）。
- ✅ FTS5 按 rowid 删除，替换原先每条记录一次的全表扫描（#48）。
- ✅ 周期任务：每 6 小时校验凭证、同步资产，Token 到期前 7 天与 1 天提醒，凭证失效时告警（`credential.attention` 事件，#49）。

#### 4B Cloudflare 调用层
- ✅ 把 `cfFetch`、`cfRaw`、`storageRaw` 三份实现合并为一个传输层（#42）。
- ✅ GET 遇到连接错误或 502/503/504 时做带抖动的有限重试；写操作与超时不重试（#42）。
- ✅ 限流封禁状态持久化；User Token 与 Global API Key 以 Cloudflare 用户 ID 作为身份键，同一用户的多个凭证共享额度（#54）。

#### 4C 安全加固
- ✅ 安全响应头与 CSP（内联脚本按哈希放行）；`/api` 的非 GET 请求校验 Origin（#50）。
- ✅ 登录限速改为邮箱加 IP 双维度并持久化；通行密钥登录与 setup token 同样限速（#51）。
- ✅ 新增 `FLAREHUB_TRUST_PROXY`，默认不信任 `X-Forwarded-For`（#50）。
- ✅ 环境变量用 zod 校验，启动时快速失败；Origin 为 `http` 且非 localhost 时给出警告（#53）。
- ✅ 通知 webhook 拒绝内网、环回与元数据地址；投递失败进入带重试的 outbox；飞书回调校验时间戳（#52）。
- ✅ 会话过期返回稳定的错误码（#50）。

#### 4D 前端基础组件
- ✅ 统一 `DataTable`：一个组件替换原有 4 套表格封装（#44）；表头排序（写入 URL 的 `?sort=`）与长列表虚拟化先落在域名列表、DNS 记录、反向查询（#45）。
- ✅ `DataTable` 余项：
  - 表头在页面滚动时吸附在顶栏下方；比容器宽、需要横向滚动的表格保持原样（按实际宽度判断）。面板由 `overflow-hidden` 改为 `overflow-clip`，圆角照常裁切。
  - 分页统一为 3 种形态，组件都收进 `data-table`：页码分页 `PageFooter`（审计日志、Pages 项目），游标“加载更多” `LoadMore`（KV 键、R2 存储桶与对象），一次取全再虚拟化（域名、DNS 记录）。
  - 排序铺到 Workers、隧道、凭证、用户、漂移监控、MCP 令牌、通知渠道与 IM 绑定、邮件目标地址与路由规则（规则未选排序时仍按优先级）。
- ✅ `useSearchState` / `useSearchText`：筛选、分页、标签页写入 URL，刷新和分享链接都能还原。覆盖审计日志（关键字、状态、页码）、用户与角色、通知中心（标签页、仅未读）、MCP 审批筛选、配置蓝图与邮件目标地址的搜索。输入时替换历史记录而不新增；切换标签页时清掉上一页的筛选与排序；选中项沿用已有的 `item` / `id` 参数。
- ✅ 未保存离开保护：对话框里填写过内容后，按 Esc、点击外部、浏览器后退、跳到其他页面或关闭标签页都会先确认（取消按钮与保存成功不问）；DNS 行内编辑、Workers 与 Pages 设置、R2 CORS、域名设置项在切换标签页或离开时同样确认。
- 表单校验层：复用 shared 的 zod schema，字段级错误。
- ✅ 逐项审计全部 51 处 `<Confirm>`，23 处不再弹确认框：
  - 可延后的删除先从列表隐藏，6 秒后才真正发出请求，期间可撤销（Ctrl/⌘+Z 同样有效）。覆盖通知渠道、IM 绑定、配置蓝图、漂移监控、自定义角色、通行密钥、Pages 自定义域与变量、Workers 变量 / 自定义域 / 路由 / Cron、邮件规则、未被规则使用的目标地址、隧道私网路由、R2 单个对象 / 生命周期规则 / 锁定规则 / 自定义域 / 事件通知、规则集规则、IP 访问规则和规则模板。清除 Pages 构建缓存同样延后发出。
  - 停用用户立即生效并结束其会话，通知里可撤销（重新启用）。待验证地址重新发送验证邮件不再询问。
  - 整列表写入的资源（R2 生命周期与锁定规则、Cron）以服务器副本为基础：撤销窗口内修改其他条目，不会连带删掉隐藏项。规则集在移动规则或打开编辑器前，先发出待删的规则。
  - 保留确认的 27 处是无法撤回或影响面大的操作：执行蓝图、删除凭证、漂移纠正、吊销 MCP 令牌、API 浏览器写请求、Pages 回滚、启停与解锁邮件路由、删除正在使用的目标地址、清理隧道、D1 写入模式、R2 批量删除 / 清空 CORS / 公共访问开关 / 删除整个队列的通知、边缘证书与自定义证书删除、mTLS 主机移除与吊销、Origin CA 吊销、切换名称服务器、DNSSEC、源站拉取认证、快照回滚、降低 TLS、清除全部缓存（两处）、强制应用隐藏开关。
- 统一加载与错误态组件、权限只读原因提示、套餐受限提示。
- 全局账户上下文：账户切换器提到顶栏，导航时保留账户；侧边栏改为可折叠分组，为后续产品留位置。
- ✅ 首屏瘦身：语言包拆成 `i18n/en`、`i18n/zh-CN` 两个按需加载的 chunk（中文词条按英文逐组做类型校验），首屏只下载当前语言；图标不再合并成 400 KB 的单一 chunk，跟随用到它的页面；构建配置迁到 Vite 8 的 `rolldownOptions.codeSplitting`。悬停链接、域名列表行或工作台标签时预加载对应页面代码，打开域名时标签页代码与页面并行加载。域名列表首屏 JS 从 512 KB 降到 426 KB（gzip）。
- ✅ 会话过期后登录回跳原页面（仅限站内路径，主动退出不回跳）；最近访问、上次使用的账户按用户隔离存储。
- ✅ 乐观更新按条目回滚：未完成的开关与撤销窗口内的删除都作为“覆盖层”画在服务器数据之上，重新拉取的数据落在覆盖层之下；请求失败只撤回这一项，同时进行中的其他更改保持不变；同一查询的乐观更新全部结束后才统一刷新。原先各页面手写的回滚（WAF、规则集、DDoS、Bot 防护、恢复域名）统一改用这套机制，邮件路由规则开关也改为即时生效并可撤销。

#### 4E 契约、工具链与发布
- 前后端共享 API schema（Hono RPC 客户端或 shared zod），替换前端约 2,600 行手写类型。
- 引入 lint 与格式化；前端纯逻辑（意图解析、表达式解析）补单元测试。前端已接入 `bun test`（CI 同步运行），撤销与乐观更新的覆盖层已有测试。
- ✅ CI 增加 demo 启动加校验脚本（#55）。
- ✅ 用官方 schema 校验假 Cloudflare：假接口注册的全部路由与 API 浏览器内置的精选操作，都必须是 Cloudflare 官方 OpenAPI schema 中存在的方法与路径（GraphQL 例外），路由摘要随仓库提交，`api:routes` 脚本从 cloudflare/api-schemas 刷新。首次校验删除了假接口多出的 3 个方法（`PATCH /bot_management`、`GET /activation_check`、`DELETE /argo/tiered_caching`，服务端本身没有调用），并把 API 浏览器里已从 schema 下线的 `registrar/domains` 换成 `registrar/registrations`。
- 测试复用 demo 的假 Cloudflare，替换各测试文件里手写的假接口。
- ✅ 发布流程以 CI 通过为门禁；PR 上做一次不推送的镜像构建并启动验证（#55）。
- ✅ Docker 镜像以非 root 运行（旧数据卷首次启动时自动移交属主），基础镜像固定到与 `mise.toml` 一致的版本（#55）。
- ✅ `/api/health` 检查数据库并返回版本（#55）。
- ✅ 结构化日志与请求 ID：`FLAREHUB_LOG_FORMAT=json`、可选的请求日志、响应头 `X-Request-Id`，500 错误在界面上显示请求 ID。
- ✅ 依赖升级（见下表，#41）。
- 通知实时推送（SSE），替换 30 秒轮询；全局任务视图，查看所有批量任务。
- 发版内置完整的 OpenAPI 预编译索引，替换 172 个操作的精选子集。

**依赖升级记录（2026-12-16，已在 #41 全部升到最新）**

| 依赖 | 当前 | 最新 | 处理 |
| :--- | :--- | :--- | :--- |
| `@tanstack/react-query`、`@types/react`、`@cloudflare/kumo`、`drizzle-orm`、`pnpm` | — | 小版本落后 | 已升级；`drizzle-kit` 从未使用，已移除 |
| `vite` | 6.4 | 8.4 | 已升级，连同 `@vitejs/plugin-react` 4 → 6 |
| `zod` | 3.25 | 4.6 | 已升级；`z.record` 需显式键类型，`.ip()` 改为 `z.ipv4()` / `z.ipv6()` |
| `hono` | 4.13 | 5.0 | 已升级；Bun 适配器改由 `@hono/bun` 提供 |
| `i18next` / `react-i18next` | 25 / 15 | 27 / 18 | 已升级 |
| `@simplewebauthn/*` | 13 | 14 | 已升级；通行密钥注册与登录尚未做端到端回归 |
| `typescript` | 5.9 | 7.0 | 已升级 |

**验收**：从 v0.3.3 的数据库原地升级不丢数据；重启后没有卡死的批量任务；万级 DNS 记录的域名滚动流畅；所有列表的筛选与分页可通过 URL 复现。

---

### Phase 5（v0.5）：站点核心补齐

**目标**：单个域名的日常运维不再需要回到官方面板。

#### 5A SSL/TLS 证书
- ✅ 边缘证书列表、高级证书包的订购与删除、证书验证状态与重新验证（MCP：`list_edge_certificates`）。
- ✅ Total TLS（开关与颁发机构，带快照）、高级证书配额提示、Authenticated Origin Pulls 全局开关。
- 证书透明度告警：Cloudflare 没有公开文档化的 API，待官方开放后再做。
- ✅ Origin CA 证书的签发（服务端生成密钥与 CSR，私钥仅展示一次、不落盘）、列表、吊销（MCP：`list_origin_certificates`）。
- ✅ 客户端证书（mTLS）：托管 CA 签发（服务端生成密钥或使用自带 CSR）、按状态筛选、吊销与撤销吊销、按主机名索要证书（移除需确认），并给出强制所需的 WAF 规则表达式（MCP：`list_client_certificates`）。
- ✅ Authenticated Origin Pulls 自带证书：站点级证书与开关、按主机名证书与关联（停用、移除需确认，仍被使用的证书拒删），私钥从不返回（MCP：`list_origin_pull_certificates`）。
- ✅ 自定义证书上传、替换、优先级与删除（Business 及以上，上传前校验证书与私钥）；Keyless SSL 只读；SSL 页拆为设置 / 边缘证书 / 源站三个子视图。

#### 5B DNS
- ✅ DNS 设置（DNS 标签页新增“设置”子视图）：展平所有 CNAME（付费套餐）、多提供商 DNS、辅助 DNS 覆盖、名称服务器切换（Cloudflare 标准或高级、账户自定义名称服务器，切换需确认）、NS TTL 与 SOA 记录（Enterprise），每项变更的前后值写入审计（MCP：`get_dns_settings`）。
- ✅ DNSSEC 从 SSL 页移到 DNS 设置，并开放 NSEC3、多签名方与预签名（仅辅助区域）选项。
- ✅ 记录扫描导入：从 DNS 记录页、空区域或导入对话框发起扫描，结果陆续出现；每条标出“新记录 / 已存在 / 冲突”，勾选添加、其余可一并丢弃；添加前拍快照，可一键撤销（MCP：`list_scanned_dns_records`）。区域有待审核结果时记录页顶部会提示。
- ✅ 账户自定义名称服务器：在 DNS 设置中按组查看主机名、胶水地址与验证状态；有账户级 DNS 写入权限时可添加或移除（移除有撤销窗口，正在使用的组不可移除），每次增删写入审计。
- ✅ 区域传送（Secondary DNS）只读概览：传入的主服务器、刷新间隔、SOA 序列号与上次检查；传出的辅助服务器、启用状态与上次传送；显示 TSIG 名称与算法，从不返回密钥（MCP：`get_zone_transfers`）。设置仍在 Cloudflare 控制台完成。

#### 5C 安全
- ✅ 托管 WAF 规则集（区域新增“安全”标签页）：按套餐列出可部署的规则集（Cloudflare 托管、OWASP 核心、Free 托管），一键部署、开关、移除（有撤销窗口）；配置作用范围、整个规则集 / 标签 / 单条规则的状态与动作覆盖，OWASP 设偏执级别、分数阈值与动作，并预览生效结果；例外可跳过全部、指定规则集或单条规则，新例外放在最前，排在被跳过规则集之后的例外标为未生效并可一键移到最前。每次写入前拍快照并写审计（MCP：`get_managed_waf`）。
- ✅ HTTP DDoS 覆盖规则（安全标签页新增“HTTP DDoS 攻击防护”）：防护本身不可关闭，覆盖规则调整整个规则集 / 标签 / 单条规则的敏感度（高、中、低、基本关闭）与动作，并预览每条规则的生效结果；非 Enterprise 区域只能有一条适用于所有请求的覆盖规则，Enterprise（高级 DDoS 防护）可按表达式设置最多 10 条并使用“记录”动作，在发往 Cloudflare 前即按套餐拒绝。排在“所有请求”覆盖之后的规则标为未生效并可一键移到最前；开关、删除带撤销窗口，每次写入前拍快照并写审计（MCP：`get_http_ddos`）。真实账户下的规则集列表与套餐报错尚待验证。
- ✅ Bot 防护（安全标签页新增“Bot 防护”面板）：按区域实际的产品（Bot Fight Mode、Super Bot Fight Mode Pro / Business、Enterprise Bot Management）只显示 Cloudflare 接受的设置，分为自动化流量、AI 爬虫与代理（含 AI 迷宫、内容抓取程序和逐个 AI 代理的策略）、robots.txt 三组；其他产品的字段在发往 Cloudflare 前即拒绝，旧套餐遗留的设置以提示列出。每项更改即时生效并可在提示中撤销，写入前拍快照并写审计（MCP：`get_bot_management`）。顺带修复“隐藏开关”里关闭 JavaScript 检测时向 SBFM / Bot Management 区域发送 `fight_mode` 被拒的问题。各产品的真实返回结构尚待用真实账户验证。
- ✅ 安全事件分析（安全标签页分为“设置 / 事件”两部分）：1 小时到 30 天内按动作分类的趋势图，动作、服务、规则、国家/地区、路径、主机名、IP、ASN、User-Agent 的排行，以及最新的抽样事件；点击任意值即加为筛选，也可在搜索框写 `action:block country:CN path:/login` 或直接粘贴 IP、Ray ID；单条事件显示规则、客户端与请求详情，链接中的 Ray ID 超出当前范围时按 Cloudflare 保留期查找。筛选、范围与打开的事件都在链接里。查询范围按区域实际可查的时长收窄并提示；没有精确计数的套餐（如 Free）由抽样事件估算并标明（MCP：`get_security_events`）。GraphQL 字段名与真实返回尚待用真实账户验证。
- ✅ IP 访问规则（安全标签页新增“工具”部分，从“规则集”移来）：可修改动作与备注，可添加作用于账户内所有站点的规则；站点列表同时列出账户级规则并标明作用范围，无账户权限时只读。输入值自动识别为 IPv4、IPv6、网段、ASN 或国家/地区；非 Enterprise 站点阻止国家/地区在提交前即提示并被服务端拒绝。添加改为即时生效、可在提示中撤销，修改先显示后提交、可撤销，删除可撤销；支持搜索、排序与链接直达单条规则（MCP：`list_access_rules`）。账户级规则在站点列表里的 `scope.type` 取值（schema 只列出 `user`、`organization`）尚待用真实账户验证。
- ✅ User-Agent 封禁与区域锁定（Zone Lockdown）：放在安全 → 工具，与 IP 访问规则用二级切换并列，链接可直达。两者都显示当前套餐的规则配额（UA 封禁 Free 10 / Pro 50 / Business 250 / Enterprise 1000；区域锁定 Free 不可用 / Pro 3 / Business 10 / Enterprise 200），达到上限时添加按钮禁用并说明原因；Free 站点的区域锁定显示改用自定义规则的指引。UA 规则提示必须完全匹配、`*` 不是通配符，可一键填入当前浏览器的 UA；区域锁定的 URL 校验必须属于本站点（以 `/` 开头的行自动补上站点域名），地址只接受 Cloudflare 支持的网段，保存前提醒 1106。启用开关、修改与添加都即时生效并可撤销，删除可撤销（MCP：`list_user_agent_rules`、`list_zone_lockdowns`）。超出配额时 Cloudflare 返回的错误码尚待用真实账户确认。
- 泄露凭据检测的自定义检测项。
- Page Shield（客户端安全）与 API Shield 的只读概览。
- `security.txt`、Zone Hold。

#### 5D 规则
- Lists 完整管理（IP、主机名、ASN、重定向列表及其条目），并在表达式编辑器里可引用。
- Bulk Redirects。
- Snippets 及其规则。
- 自定义错误规则与自定义错误页。
- Managed Transforms、URL 规范化。
- Page Rules：只读展示，并提供迁移到现代规则的转换器。
- 账户级规则集（Enterprise）。

#### 5E 缓存与性能
- Cache Reserve（含清空）、区域分层缓存、Argo Smart Routing、缓存变体。
- Observatory 测速、Web Analytics（RUM）站点管理。

#### 5F 分析
- HTTP 自适应数据集：按国家、主机名、路径、状态码、缓存状态、数据中心的维度拆分。
- 本地归档扩展到安全事件。

**验收**：订购一张高级证书、部署托管 WAF 并添加一条例外、创建 IP 列表并在自定义规则中引用、查看过去 24 小时被拦截请求的来源分布，全程不离开 Flarehub。

---

### Phase 6（v0.6）：账户与治理

**目标**：账户层面的管理动作可以在 Flarehub 完成，并纳入同一套审计。

- **成员与角色**：成员列表、邀请、角色与策略调整、移除。
- **API Token 管理**：用户级与账户级 Token 的创建（按权限组与资源范围）、轮换、删除；创建后可一键存入凭证保险库。
- **官方审计日志**：账户审计日志查询，与 Flarehub 自身审计日志并排对照。
- **告警通知**：通知策略、Webhook 与 PagerDuty 目的地、告警历史。
- **订阅与用量**（只读）：域名套餐、账户订阅、可计费用量；并入原 Phase 3 的"成本与配额大盘"。
- **域名套餐变更**与可用套餐查询。
- **Registrar**：域名列表、自动续费、锁定状态、到期提醒。
- **Turnstile**：站点小组件的创建、密钥轮换、删除。
- **Flarehub 自身**：审计日志补时间范围、操作者筛选与导出。

**验收**：为新同事发出邀请并限定到两个域名；创建一个仅 DNS 编辑权限的 Token 并直接接入 Flarehub；域名到期前收到提醒。

---

### Phase 7（v0.7）：开发者平台补齐

**目标**：已有的五个产品补到完整，并覆盖其余常用的开发者产品。

- **Workers**：
  - 实时日志尾随（Phase 2 遗留）。
  - 版本详情与灰度发布（按百分比分流）。
  - 全类型绑定编辑器（KV、D1、R2、Queue、Durable Object、Service、Hyperdrive、Vectorize、AI 等）。
  - 请求数、错误率、CPU 时间的分析。
  - 账户子域名、Durable Objects 命名空间与对象列表。
- **Pages**：部署钩子、Git 源信息、手动触发部署。
- **KV**：批量写入与导入导出。
- **D1**：导入与导出。
- **R2**：用量指标、Sippy 增量迁移、分片上传大文件。
- **Queues**：完整管理（队列、消费者、消息预览与清空），现在只有给 R2 通知用的只读列表。
- **新增产品**：Hyperdrive、Vectorize、Workflows、Secrets Store、Workers AI 模型目录、AI Gateway（网关与日志）。
- **Email Routing 之外**：Email Sending 的子域与抑制列表。

**验收**：把一个 Worker 的新版本按 10% 灰度发布并盯着实时日志；给它加一个 Queue 绑定；在面板里查看队列积压。

---

### Phase 8（v0.8）：流量、可靠性与应用服务

**目标**：覆盖付费套餐上常见的流量类产品。

- **Load Balancing**：负载均衡器、源站池、监控、健康事件。
- **Health Checks**：独立健康检查。
- **Waiting Room**：等候室、事件、规则。
- **Custom Hostnames（Cloudflare for SaaS）**：自定义主机名、回退源站、验证状态。
- **Spectrum**：应用列表与配置。
- **Logpush**：作业、目的地校验、字段选择；Instant Logs。
- **Images 与 Stream**：资源列表、变体与签名密钥等基础管理。
- **Zaraz**：配置只读与发布历史。

**验收**：为一个域名建立双源站负载均衡并看到健康状态；为 SaaS 客户添加一个自定义主机名并跟踪到证书签发完成。

---

### Phase 9（v0.9 及以后）：Zero Trust 与生态

- **Access**：应用、策略、身份提供商、服务令牌、组。
- **Gateway**：DNS / 网络 / HTTP 策略、列表、位置。
- **网络**：Tunnel 虚拟网络的增删改（现为只读）、设备列表与注册策略。
- **原 Phase 3 遗留**：社区 Power Tweaks 规则包、OIDC / Cloudflare Access JWT 单点登录、`flarehub-cli`。

---

## 非目标

以下产品继续只通过 OpenAPI 引擎覆盖，不做专用 UI：

- Magic Transit / Magic WAN / 网络互联、IP 地址管理（BYOIP）。
- Radar、威胁情报（Cloudforce One）、品牌保护、URL 扫描。
- Email Security、DLP、CASB、浏览器隔离、DEX。
- 账单的写操作（支付方式、发票）。
- 已被官方标记废弃的旧接口（旧版 Firewall Rules、旧版 Rate Limits、WAF packages）。

## 已定决策（2026-12-16）

1. **范围**：专用 UI 做到 Phase 9，包含 Zero Trust。
2. **顺序**：先做 Phase 4 中会被后续每个功能踩到的阻塞项（版本化迁移、统一调用层、统一 DataTable、孤儿数据修复），之后 Phase 5 的功能与 Phase 4 的剩余项交替发版。
3. **依赖**：所有大版本在 Phase 4 内一次升完。
