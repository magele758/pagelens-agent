# 07 ZIP 壳分发下「每次从 ai-agent-node 拉取并执行工作流」的可行性，及工作流版本发布的后端 / 存储 / 管理台方案

范围：PageLens 以 ZIP 壳（解包加载或企业自托管，不走商店）分发，壳里不再带全量工作流，每次执行前向 `ai-agent-node` 拉取并执行。本分册回答两件事：这条路在浏览器、本仓和节点三层上能走多远；如果要做，节点侧的版本发布后端、存储、API 与 `/ops` 管理台页面怎么设计。商店 MV3 边界见 [04](04-dynamic-workflow-delivery.md)，账号 / 能力 / 白名单三套闸见 [05](05-ai-agent-node-governance.md)，打包与渠道见 [03](03-release-updates.md)，防逆向见 [02](02-anti-theft-ip.md)。这里只写增量，不重复。

标注约定：**[节点事实]** 来自本机 `ai-agent-node` 修订 `09cfab344ce6`（2026-12-08，工作区有无关的 memory 目录未提交改动）；**[本仓事实]** 来自本仓库当前工作区（`chrome-auto-agent` v0.12.1）；**[平台规则]** 来自 Chrome 的一般认知，落地前按当时文档复核；**[设计]** 本文提出的方案，尚无实现；**[待核实]** 需要实测或确认部署拓扑。

## 1. 结论

1. **ZIP 壳绕过的是商店审核，不是浏览器。** 扩展页面（service worker、侧栏、offscreen）的 CSP 在 MV3 下固定为 `script-src 'self'`，不能放宽到远程来源或 `unsafe-eval`。ZIP 分发后，「不得加载远程托管代码」这条上架政策不再有人审，但 `eval`、`new Function`、`import(url)`、`importScripts(url)` 在扩展页里依然会被浏览器拒绝。**[平台规则]** 所以「每次拉取」只能落在下面三种执行位置，不能落在扩展自身的页面里。
2. **三种位置里，一种零新增风险，一种已有先例，一种要用户显式放行：**
   - **包内解释器 + 远程声明（数据）**：拉到的是目录、参数、选择器、步骤表，由包内强类型解释器执行。浏览器层面没有障碍。能表达多少取决于解释器能力，它不能新增步骤类型。
   - **Native Host 里的 PTC 程序（远程代码，跑在本机 Node）**：本仓的 PTC 程序本来就是 JS 文本，由本机助手读取、按内容摘要快照、再执行；扩展页面里没有 `eval`。把「读本地文件」换成「拉取并验签」只改取源，不改执行位置。这是最贴近需求、改动最小的一条。前提是用户机器装了本机助手（`nativeMessaging` 是可选权限）。
   - **页面世界脚本（`chrome.userScripts`）**：本仓已有这条执行路径，但授权后用户还要在扩展详情页打开「允许用户脚本」。能下发页面内的 DOM 脚本，覆盖面最大，但部署摩擦和被站点检测的风险也最大。
3. **「每次拉取」应拆成两拍：每次先 `resolve`（轻量选版，几百字节），内容按 `sha256` 缓存，哈希没变就不再下载。** 纯每次全量下载没有收益，还会把 `ai-agent-node` 的可用性变成每次执行的硬依赖。离线策略要按工作流敏感度定：高风险的真实写操作 fail-closed（拉不到、验不过就不跑），只读类允许在缓存 TTL 内用最近一次验过签的版本。
4. **签名和回滚保护是必须项，不是加分项。** ZIP 壳 + 远程可执行内容，等于把「谁能控制发布后台」升级成「谁能在所有用户的浏览器和本机上执行代码」。至少要有：`Ed25519` 签名（公钥写进 ZIP 壳）、`content_sha256` 钉死、单调版本与 `not_after` 过期、撤回名单、服务端按网关身份再核一次授权。
5. **节点侧不要把工作流塞进 `js_resource_version`。** 选版算法值得复用，表和 UI 不值得：该表的 `platform` 枚举是桌面 OS，没有载荷、签名、`schema_version` 的位置，且 `dev` 行 14 天会被 `pg_cron` 任务自动禁用。建议新建一组 `pagelens_flow_*` 表和 `/api/ops/pagelens-flows/*` 管理接口，运行期接口走带身份的网关路径，页面作为 `/ops` 的新标签页，与「发布管理」并列，不改动桌面发版。
6. **分期**：第一期只做「声明式载荷 + 验签 + 选版 + 账号授权 + 管理台」，不引入任何新的可执行位置；第二期把 PTC 程序源换成拉取（Native Host 位置）；第三期才评估页面脚本。每一期单独可回退。

## 2. 可行性逐层判定

| 执行位置 | 能下发什么 | 浏览器层 | 本仓现状 | 判定 |
| --- | --- | --- | --- | --- |
| 扩展页面内 `eval` / `new Function` / `import(url)` | 任意 JS | CSP 拒绝，ZIP 也不例外 | `lib/agent/page-fns.js` 里的 `AsyncFunction` 只用于把模型给的代码送进**页面**执行 | **不可行** |
| 包内解释器 + 远程声明 | 目录、阈值、选择器、话术、有限步骤表 | 无障碍 | `flows/catalog.js` 的 `workflowPlatforms` 是写死常量；`worker/task.js` 对 `task.action` 做固定分发，未知 action 不执行 | **可行**，只能引用解释器已有能力 |
| Native Host 里跑 PTC 程序 | `listing.ptc.js` 一类 JS 文本 | 扩展只负责转发消息 | `tools/tiktok-mx-flows.mjs` 的 `loadProgram` 读文件、算 `sha256`、快照进 `revisions/`；程序文本在 Node 侧执行 | **可行**，需要本机助手；取源改成远程即可 |
| 页面世界脚本（`chrome.userScripts.execute`） | 页面内 DOM 脚本 | 需要可选权限 + 用户在详情页开启开关 **[平台规则]** | `lib/chrome.js` 已有三级回退，`optional-permissions.js` 有授权提示文案 | **有条件可行**，用户摩擦高 |
| `chrome.debugger` 的 `Runtime.evaluate` | 任意页面 JS | `debugger` 权限已声明，会出现调试提示条 | manifest 已含 `debugger` | **不建议**用作分发通道，等同绕过 |

两个关键推论：

- 公共商店包和 ZIP 壳必须是**不同构建风味**。同一份代码若同时提交商店，远程可执行路径就是违规点。风味切分方式沿用 [04 §5](04-dynamic-workflow-delivery.md) 的方案 B，ZIP 壳是它的「受管渠道」一支。
- ZIP 壳源码对用户可读（见 [02](02-anti-theft-ip.md)），真正值钱的是服务端拉下来的程序和选择器。**保护点从「包」移到「服务端授权」**：没被授权的账号根本拿不到载荷，已授权的账号拿到的内容必须带账号水印和审计。

## 3. 节点现状：能复用的与必须新建的

### 3.1 现有发版模块（桌面 JS bundle）

| 层 | 位置 | 要点 |
| --- | --- | --- |
| 选版与 CRUD | `src/node/src/utils/js-resource-store.ts`（507 行） | `checkUpdate`：semver 排序、兼容区间过滤、`dev` 直返、`prod` 灰度；进程内版本缓存 10 分钟、规则缓存 60 分钟 |
| 运维门面 | `src/node/src/ops/ops-js-resource.ts`（357 行） | 有 service_role 时走 store，否则走 `js-resource-client` 代理到 cgw；错误统一成 `OpsJsResourceError` |
| 路由 | `src/node/src/web/ops-routes.ts` 的 `/api/ops/js-resource/*` | 在 `app.use('/api/ops', createOpsAuthMiddleware())` 之后；闸为 `x-internal-token` 或 uid ∈ `OPS_DASHBOARD_UIDS` |
| 桌面壳入口 | `src/node/src/supabase-auth-compat.ts` 的 `POST /js-resource/check-update` | 身份由 `resolveTrustedOwnerUid` 取，忽略 body；挂在身份中间件**之前** |
| 管理台 | `src/ai-agent-web/src/features/ops/OpsPage.tsx`（2414 行）的 `release` 标签挂 `JsResourcePanel.tsx`（778 行） | 版本表、筛选、灰度弹窗、创建 / 编辑弹窗、禁用；内嵌 `DesktopWhitelistPanel.tsx`（245 行） |
| 前端 API | `src/ai-agent-web/src/lib/ops-api.ts`（795 行） | `opsFetch` 是文件内私有函数，`JsResourceVersion` 等类型也在此文件 |

### 3.2 现有表（来自迁移文件，当前结构为各迁移叠加后的结果）

- `js_resource_version`：`build_type`（`dev|prod`）、`platform`（`win32|darwin|linux|kylin`）、`arch`、`oem_tag`、`client_bundle_id`、`version`、`client_min_version`、`client_max_version`、`dist_url`、`file_hash`、`update_log`、`source_trace_info`、`force_update`、`status`。唯一索引 `(version, build_type, platform, client_bundle_id, oem_tag, arch)`。
- `js_resource_gray_rules`：`version_id` 外键（`ON DELETE CASCADE`）、`whitelist TEXT[]`、`percentage`、`status`。`whitelist` 不参与 `hitGray`。
- `js_resource_desktop_whitelist`：`user_id` 唯一、`status`、`added_by`；启用行级安全，无业务策略，仅 service_role 可读。
- `purge_old_dev_js_resource_versions()`：把创建超过 14 天的 `dev` 行置 `status=2`，由 `pg_cron` 每天跑 **[节点事实]** `db/migrations/20260509000000_js_resource_dev_version_auto_disable.sql`。

### 3.3 能直接借的

- semver 解析与比较（`compareVersion`，含 prerelease 规则）。
- 「先过兼容区间，再只对最新兼容版本做灰度」的选版顺序。
- 灰度规则独立成表、`version_id` 外键、`percentage` 0–100 的形状。
- 读失败偏关闭：规则读不到当未命中，名单读不到不放行。
- 创建 prod 版本时幂等补默认规则（`percentage=0`）。
- 管理台的版本表 + 弹窗 + 禁用确认的交互骨架。

### 3.4 不能借的，以及原因

| 项 | 问题 |
| --- | --- |
| `platform` / `arch` / `oem_tag` 维度 | 桌面 OS 维度，对扩展工作流没有意义；工作流的选版维度是 `flow_id + channel + shell_version` |
| `dist_url` 单一地址 | 没有内联载荷、没有 `schema_version`、没有签名；工作流需要先验签再交给解释器 |
| `build_type` 由请求体自报，缺省 `dev` 且跳过灰度 | 对桌面壳是历史契约；工作流的通道必须由服务端依授权记录决定 |
| `dev` 14 天自动禁用 | 会把工作流的内测版本悄悄下线，且无通知；工作流用显式 `not_after` 表达过期 |
| 进程内缓存 + 只清本 pod | 多 pod 下禁用可滞后到 10 分钟；工作流的撤回要求分钟内生效，见 §6.4 |
| 灰度只按 `hash(device_id)` | 同一批设备永远排在灰度最前面；工作流按 `release_id` 加盐 |
| 兼容路由在身份中间件之前 | 工作流运行期接口必须在身份中间件之后，身份来自网关 |
| `/api/ops` 一道粗闸 | 工作流发布能让载荷触达所有授权账号，建议加二次确认与操作者审计，见 §7 |

## 4. 数据模型

新建迁移（命名沿用 `db/migrations/YYYYMMDDHHMMSS_*.sql`；落地时同步 `db/snapshots/migration-baselines.json`，具体流程以 `db/AGENTS.md` 为准 **[待核实]**）。自部署 Supabase 的表 owner 需设为 `postgres`，并按 `js_resource_desktop_whitelist` 的做法开启行级安全、不建业务策略。

```sql
-- 工作流登记：一个 flow_id 对应扩展里一个已有的功能入口（catalog.js / workflow-catalog.js 的 id）
CREATE TABLE IF NOT EXISTS public.pagelens_flow (
  flow_id        TEXT PRIMARY KEY,                -- 如 'xhs-lead-discovery'
  platform       TEXT NOT NULL,                   -- 'xiaohongshu' / 'tiktok-shop' ...
  title          TEXT NOT NULL,
  payload_kind   TEXT NOT NULL
                 CHECK (payload_kind IN ('declarative', 'ptc', 'page_script')),
  risk_tier      SMALLINT NOT NULL DEFAULT 1,     -- 1 只读 / 2 预填 / 3 真实写操作
  offline_policy TEXT NOT NULL DEFAULT 'fail_closed'
                 CHECK (offline_policy IN ('fail_closed', 'cache_ttl')),
  cache_ttl_sec  INTEGER NOT NULL DEFAULT 0,
  status         SMALLINT NOT NULL DEFAULT 1 CHECK (status IN (1, 2)),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 版本：载荷不可变，改内容就是新行
CREATE TABLE IF NOT EXISTS public.pagelens_flow_release (
  id               BIGSERIAL PRIMARY KEY,
  flow_id          TEXT NOT NULL REFERENCES public.pagelens_flow(flow_id),
  version          TEXT NOT NULL,                 -- semver
  channel          TEXT NOT NULL CHECK (channel IN ('dev', 'prod')),
  schema_version   INTEGER NOT NULL,              -- 壳内解释器能读的载荷格式版本
  shell_min_version TEXT NOT NULL,                -- 对齐扩展 manifest.version
  shell_max_version TEXT,
  content_sha256   CHAR(64) NOT NULL,
  size_bytes       INTEGER NOT NULL CHECK (size_bytes > 0),
  storage_kind     TEXT NOT NULL DEFAULT 'inline' CHECK (storage_kind IN ('inline', 'object')),
  payload_inline   BYTEA,                         -- storage_kind='inline' 时有值
  object_key       TEXT,                          -- storage_kind='object' 时有值
  signature        TEXT NOT NULL,                 -- Ed25519，覆盖规范化元数据 + content_sha256
  signing_key_id   TEXT NOT NULL,
  not_after        TIMESTAMPTZ,                   -- 过期时间，壳本地和服务端都检查
  update_log       TEXT,
  source_trace_info TEXT,                         -- 对应 git SHA / 构建号
  status           SMALLINT NOT NULL DEFAULT 1 CHECK (status IN (1, 2, 3)), -- 1 启用 / 2 禁用 / 3 撤回
  revoke_reason    TEXT,
  created_by       TEXT NOT NULL,                 -- 操作者 uid，来自鉴权而非 body
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_flow_release_payload CHECK (
    (storage_kind = 'inline' AND payload_inline IS NOT NULL AND object_key IS NULL) OR
    (storage_kind = 'object' AND object_key IS NOT NULL AND payload_inline IS NULL)
  )
);
CREATE UNIQUE INDEX uq_pagelens_flow_release
  ON public.pagelens_flow_release (flow_id, channel, version);
CREATE INDEX idx_pagelens_flow_release_select
  ON public.pagelens_flow_release (flow_id, channel, status);
CREATE INDEX idx_pagelens_flow_release_sha
  ON public.pagelens_flow_release (content_sha256);

-- 放量：与 js_resource_gray_rules 同形，但不带 whitelist 数组（内部人另表）
CREATE TABLE IF NOT EXISTS public.pagelens_flow_rollout (
  id          BIGSERIAL PRIMARY KEY,
  release_id  BIGINT NOT NULL UNIQUE
              REFERENCES public.pagelens_flow_release(id) ON DELETE CASCADE,
  percentage  SMALLINT NOT NULL DEFAULT 0 CHECK (percentage BETWEEN 0 AND 100),
  status      SMALLINT NOT NULL DEFAULT 1 CHECK (status IN (1, 2)),
  updated_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 账号授权：谁能看到并运行某个工作流（四元组沿用 05 §3.1）
CREATE TABLE IF NOT EXISTS public.pagelens_flow_entitlement (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   TEXT NOT NULL,                      -- identify=0 时固定 '0'
  user_id     TEXT NOT NULL,
  identify    SMALLINT NOT NULL CHECK (identify IN (0, 1)),
  edition     TEXT NOT NULL,                      -- 如 '0-6'
  flow_id     TEXT NOT NULL REFERENCES public.pagelens_flow(flow_id),
  max_channel TEXT NOT NULL DEFAULT 'prod' CHECK (max_channel IN ('dev', 'prod')),
  params_cap  JSONB NOT NULL DEFAULT '{}'::jsonb, -- 额度上限，如 outreach 档位
  note        TEXT,
  status      SMALLINT NOT NULL DEFAULT 1 CHECK (status IN (1, 2)),
  added_by    TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pagelens_flow_entitlement
    UNIQUE (tenant_id, user_id, identify, edition, flow_id)
);

-- 内部人：可提前拿到 prod 放量中的版本，不等于授权
CREATE TABLE IF NOT EXISTS public.pagelens_flow_internal_uid (
  user_id    TEXT PRIMARY KEY,
  note       TEXT,
  status     SMALLINT NOT NULL DEFAULT 1 CHECK (status IN (1, 2)),
  added_by   TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 签名公钥登记：私钥不入库
CREATE TABLE IF NOT EXISTS public.pagelens_flow_signing_key (
  key_id     TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,                       -- base64 Ed25519
  status     SMALLINT NOT NULL DEFAULT 1 CHECK (status IN (1, 2)),
  not_after  TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 拉取与执行回执：用于「谁在跑哪一版」，也是撤回后的确认依据
CREATE TABLE IF NOT EXISTS public.pagelens_flow_event (
  id            BIGSERIAL PRIMARY KEY,
  occurred_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event         TEXT NOT NULL CHECK (event IN ('resolve', 'fetch', 'deny', 'run_ok', 'run_fail', 'verify_fail')),
  flow_id       TEXT NOT NULL,
  release_id    BIGINT,
  tenant_id     TEXT,
  user_id       TEXT,
  device_id     TEXT,
  shell_version TEXT,
  detail        JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX idx_pagelens_flow_event_flow_time
  ON public.pagelens_flow_event (flow_id, occurred_at DESC);
CREATE INDEX idx_pagelens_flow_event_user
  ON public.pagelens_flow_event (user_id, occurred_at DESC);
```

说明：

- `resolve` 事件量大（每次执行至少一次），建议按天分区或只写采样 + `deny` / `verify_fail` 全量；保留期 30–90 天，用与 `purge_old_dev_js_resource_versions` 同样的定时清理方式 **[设计]**。
- `status=3` 撤回与 `2` 禁用区分：禁用只是不再选中，已缓存的壳可继续使用；撤回会进入 `resolve` 响应的 `revoked_sha256`，壳必须丢弃本地缓存并拒绝执行。
- `params_cap` 呼应 [04 §6.3](04-dynamic-workflow-delivery.md) 的「服务端值取 `min(服务端值, 客户端天花板)`」，由壳端强制。

## 5. 存储方案

**[节点事实]** 本修订的非测试源码里没有 Supabase Storage（`storage.from(...)`）调用；桌面包的制品由 Jenkins 产出并登记 `dist_url`（prod 走 OBS，见 `tango-default-skills/release-orchestrate/references/desktop-release.md`）。注册表是 Postgres，不是对象存储。

| 方案 | 做法 | 取舍 |
| --- | --- | --- |
| **A. 载荷内联 Postgres（推荐，第一期）** | 声明式 JSON、PTC 程序文本都是几 KB 到几百 KB，直接放 `payload_inline BYTEA`，硬上限 256 KB | 零新增基础设施；备份与版本同库；撤回即时；读一行即可。大载荷不适合 |
| B. 对象存储 + 数据库只存指针 | `object_key` 指向不可变对象 `flows/<flow_id>/<sha256>`，下发走服务端代理或短期签名 URL | 适合图片、字体、大表；多一条依赖和一套权限；**不得是公开 CDN 链接**，否则授权形同虚设 |
| C. 复用桌面制品链路（Jenkins + OBS） | 把工作流当桌面包登记 | 发布周期是分钟到小时级，且 `dist_url` 公开可下，不适合每次拉取与逐账号授权 |

规则：

1. 载荷**内容寻址且不可变**：`(flow_id, channel, version)` 唯一，内容变了必须升版本，数据库层不提供「改载荷」的更新口。`PATCH` 只允许改 `update_log`、兼容区间、`not_after`、放量。
2. 入库时服务端自己重算 `sha256`，与上传值不一致就拒绝；解析 JSON 并按 `schema_version` 的 JSON Schema 校验，值域限定，不接受表达式字段。
3. 签名在**发布动作**里完成：第一期由节点用环境密钥签（`FLOW_SIGNING_PRIVATE_KEY`，走 ConfigProxy，不入库不入仓），第二期换成离线 / KMS 签 + 双人审批。签名覆盖 `flow_id | version | channel | schema_version | shell 区间 | content_sha256 | not_after`，防止只换元数据不换内容。
4. 对象存储（方案 B）只在出现大于 256 KB 的素材时启用，沿用同一 `content_sha256` 契约。

## 6. 运行期 API（壳调用）

### 6.1 路径与身份

**[本仓事实]** 现有跨境 Worker 走 `/aipaas-cgw/ai-agent-node/api/worker/*`，凭据放 POST 正文，因为网关会记录请求头和路径。工作流接口沿用：路径前缀 `/aipaas-cgw/ai-agent-node`，节点内路径为 `/api/pagelens/flows/*`，**全部 POST**，身份来自网关头（`_local_user_info`、`x-host-acting-user`），不读 body 里的 `userId`。这些路由必须挂在**身份中间件之后**，不能学 supabase-auth compat 挂在它前面。

| 方法与路径 | 作用 | 要点 |
| --- | --- | --- |
| `POST /api/pagelens/flows/resolve` | 对一组 `flow_id` 选版 | 返回元数据，不返回载荷；带 `have_sha256` 命中缓存时标 `unchanged` |
| `POST /api/pagelens/flows/payload` | 按 `flow_id + content_sha256` 取载荷 | 每次重新校验授权与 `status`；响应带 `Cache-Control: no-store` |
| `POST /api/pagelens/flows/report` | 上报执行回执 | 只写事件表，失败不影响执行；限频 |
| `POST /api/pagelens/flows/keys` | 取当前有效验签公钥集合 | 壳内置的根公钥签发它；用于换钥 |

`resolve` 请求与响应（示意）：

```json
{
  "shell_version": "0.12.1",
  "device_id": "d-7f3a…",
  "flows": [{ "flow_id": "xhs-lead-discovery", "have_sha256": "ab12…" }]
}
```

```json
{
  "ok": true,
  "server_time": "2026-12-08T08:00:00Z",
  "revoked_sha256": ["9c0e…"],
  "flows": [{
    "flow_id": "xhs-lead-discovery",
    "decision": "allow",
    "release": {
      "version": "1.4.2", "channel": "prod", "schema_version": 3,
      "content_sha256": "ab12…", "size_bytes": 18234,
      "signature": "…", "signing_key_id": "k1", "not_after": "2027-01-08T00:00:00Z"
    },
    "unchanged": true,
    "params_cap": { "tier": "conservative" },
    "ttl_sec": 0
  }]
}
```

`decision` 取值：`allow`、`deny_entitlement`、`deny_shell_too_old`、`deny_shell_too_new`、`none`（没有可选版本）。`deny` 不暴露其它版本细节，只给壳用于提示「请升级 ZIP 壳」或「未开通」。

### 6.2 服务端选版算法

按一次 `resolve` 里的每个 flow：

1. 取网关身份四元组，查 `pagelens_flow_entitlement` 里 `status=1` 的精确行；没有则 `deny_entitlement`。
2. 通道由服务端定：授权行的 `max_channel` 与 `pagelens_flow_internal_uid` 决定可见 `dev` 还是只有 `prod`，**忽略请求里的任何 channel 字段**。
3. 取该通道 `status=1`、`not_after` 未过期的行，按 semver 降序，最多 20 条。
4. 过滤 `shell_min_version ≤ shell_version ≤ shell_max_version`，并且 `schema_version` 不超过请求里声明的壳支持上限；全部被过滤且曾有版本，则返回 `deny_shell_too_old`。
5. `dev` 通道直接取最高；`prod` 只对最高兼容版本放量：内部人命中；否则 `hash(release_id || ':' || device_id) % 100 < percentage`。没有放量规则或读失败按未命中。
6. 未命中时**回退到上一个已放量完成的稳定版本**，而不是返回空，避免放量期间部分设备失去能力。这一点与桌面算法不同：桌面是「没命中就不更新」，工作流是「没命中就留在旧版」；回退需要一个「已稳定」标记，可用 `percentage=100` 的最高 prod 行代替 **[设计]**。

### 6.3 壳端校验与缓存契约

壳在把载荷交给解释器或 Native Host 之前必须依次做到：

1. 用内置根公钥验 `keys` 响应，再用对应 `signing_key_id` 验载荷签名。
2. 重算 `sha256` 与 `content_sha256` 一致；`size_bytes` 一致。
3. `schema_version` ≤ 壳内解释器上限；`not_after` 未过期（用 `server_time` 校正本机时钟偏差）。
4. 不在 `revoked_sha256` 里。
5. **回滚保护**：本地为每个 `flow_id` 记最高已接受版本，低于它的版本一律拒绝，除非响应带更高的 `rollback_epoch`（由运营显式提升）。
6. 缓存以 `sha256` 为键，只存通过校验的载荷；`offline_policy=cache_ttl` 的流程在 `cache_ttl_sec` 内可离线运行，`fail_closed` 的流程拉不到就报错。

### 6.4 多 pod 缓存与撤回时效

**[节点事实]** `js-resource-store` 的缓存是各 pod 内存，`disableVersion` 只清本 pod，最长滞后 10 分钟（版本）和 60 分钟（规则）。工作流不照搬：

- `resolve` 不缓存授权与撤回判定，每次读库（有 `idx_pagelens_flow_release_select` 的单次索引查询）；版本列表可有 30 秒内存缓存，仅用于降低读压力。
- `revoked_sha256` 每次 `resolve` 都全量带上（只含未过期的撤回项，量级很小）。
- 如果后续读压力需要更长缓存，再接 `registry/redis-meta-cache.ts` 与 `cache-invalidate-router.ts` 这类现有失效通道，其语义以代码为准 **[待核实]**。

撤回的端到端时效 = 壳下一次 `resolve` 的时刻。「每次执行前 resolve」使它接近实时；已在运行中的任务不会被打断，这点要在管理台文案里写明。

## 7. 管理台接口（运维面）

挂在 `/api/ops/pagelens-flows/*`，经过现有 `createOpsAuthMiddleware`（`x-internal-token` 或 `OPS_DASHBOARD_UIDS`）。`ops-routes.ts` 已有 698 行，新增路由不要继续堆进去，单开 `src/node/src/web/ops-flow-routes.ts` 并由 `web-server.ts` 在 `registerOpsRoutes` 旁注册；业务逻辑放 `src/node/src/ops/ops-flow-release.ts`，存储函数放 `src/node/src/pagelens-flow/flow-release-store.ts`。操作者 uid 一律取自鉴权上下文，写入 `created_by` / `added_by` / `updated_by`。

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/ops/pagelens-flows` | 工作流登记列表，附各通道当前生效版本 |
| `POST /api/ops/pagelens-flows` | 登记新 `flow_id`（须对应壳内已有入口） |
| `PATCH /api/ops/pagelens-flows/:flowId` | 改标题、风险档、离线策略、启停 |
| `GET /api/ops/pagelens-flows/:flowId/releases` | 版本列表，支持 `channel`、`status`、分页 |
| `POST /api/ops/pagelens-flows/:flowId/releases` | 创建版本（上传载荷，服务端校验、计算哈希、签名、入库） |
| `GET /api/ops/pagelens-flows/releases/:id` | 版本详情，含与上一版的元数据差异；载荷以文本返回供审阅 |
| `PATCH /api/ops/pagelens-flows/releases/:id` | 只改 `update_log`、兼容区间、`not_after` |
| `POST /api/ops/pagelens-flows/releases/:id/promote` | 把 `dev` 版本提升到 `prod`：复制元数据，复用同一载荷与哈希，自动建 `percentage=0` 的放量行 |
| `PUT /api/ops/pagelens-flows/releases/:id/rollout` | 设置放量百分比 |
| `POST /api/ops/pagelens-flows/releases/:id/disable` | 禁用（不再被选中） |
| `POST /api/ops/pagelens-flows/releases/:id/revoke` | 撤回，必须带 `reason` 与 `confirm: "REVOKE"` |
| `GET/POST/PATCH /api/ops/pagelens-flows/entitlements` | 账号授权的查、增、改、停用（按四元组） |
| `GET/POST /api/ops/pagelens-flows/internal-uids` | 内部人名单，规则同桌面名单的 uid 规范化 |
| `GET /api/ops/pagelens-flows/events` | 事件查询：按 `flow_id`、`user_id`、事件类型、时间段；附「各版本在跑设备数」聚合 |
| `GET /api/ops/pagelens-flows/signing-keys` | 公钥列表与状态；换钥与停用 |

响应沿用现有包装：`{ ok: true, data, total }` 与 `{ ok: false, error }`，错误码 404 / 400 / 502 的映射同 `OpsJsResourceError`。

## 8. 管理台页面方案

### 8.1 放置方式

**[节点事实]** `OpsPage.tsx` 的 `TabId` 联合类型和 `TABS` 数组定义了八个标签，`release`（发布管理）渲染 `<JsResourcePanel />`；`JsResourcePanel.tsx` 已 778 行并内嵌桌面名单面板。**不要把工作流发布塞进 `JsResourcePanel.tsx`**：它是桌面 bundle 的语义，字段、平台筛选、强更标都对不上，再叠加会变成难以维护的大文件。

建议：

1. `OpsPage.tsx` 只做三处最小改动：`TabId` 加 `'flows'`，`TABS` 加 `{ id: 'flows', label: '工作流发布' }`，渲染处加 `{tab === 'flows' && <FlowReleasePanel />}`。
2. 新增 `src/ai-agent-web/src/features/ops/FlowReleasePanel.tsx` 作为容器，里面用子标签切换四个面板，每个文件控制在几百行内：
   - `FlowReleaseList.tsx`：版本总表与创建 / 提升 / 放量 / 禁用 / 撤回。
   - `FlowEntitlementPanel.tsx`：账号授权与内部人名单。
   - `FlowEventPanel.tsx`：事件与在跑版本分布。
   - `FlowKeyPanel.tsx`：验签公钥状态。
3. 前端 API 放 `src/ai-agent-web/src/lib/ops-flow-api.ts`。`opsFetch` 目前是 `ops-api.ts` 的私有函数，需要加一个 `export`（唯一对该文件的改动），而不是复制一份，避免鉴权头与错误处理分叉。
4. 视觉与交互复用 `JsResourcePanel.tsx` 的现成骨架：顶部统计卡、筛选条、版本表、右侧或居中弹窗、禁用前确认；`Button`、`Badge` 取自 `@/components/ui`。

### 8.2 页面草图

```text
工作流发布
├─ [版本] [授权] [事件] [公钥]
│
│  统计卡：登记工作流 12 │ prod 生效版本 9 │ 放量中 2 │ 24h 验签失败 0
│  筛选：[工作流 ▾] [通道 ▾] [状态 ▾] [搜索版本/日志]        [＋ 新建版本]
│
│  工作流            版本     通道  schema 壳区间      放量   状态  发布时间   操作
│  xhs-lead-disco…   1.4.2    prod  3      ≥0.12.0    100%   启用  12-08      详情 放量 禁用 撤回
│  xhs-lead-disco…   1.5.0    prod  3      ≥0.12.0     10%   放量  12-08      详情 放量 禁用 撤回
│  xhs-lead-disco…   1.5.0    dev   3      ≥0.12.0     —     启用  12-07      详情 提升到 prod
```

### 8.3 关键交互

- **新建版本弹窗**：选 `flow_id`（只列已登记）；上传载荷文件或粘贴文本，浏览器先算 `sha256` 回显，服务端重算后比对；版本号、通道、`schema_version`、壳区间、`not_after`、更新日志、来源（git SHA）。提交前展示「与上一版的元数据差异」和载荷体积；`prod` 通道直接新建被禁用，只能从 `dev` 提升，保证上线内容先在 `dev` 跑过。
- **提升到 prod**：只复制元数据与同一哈希；默认放量 0%，由操作者再设百分比，档位建议 0 → 5 → 25 → 100，每档之间页面显示该版本的 `run_ok` / `run_fail` 比例与验签失败数。
- **放量**：滑块 + 数字，保存即写入；页面明示「内部人名单不受百分比限制」，并链接到授权页。
- **撤回**：红色按钮，必须填写原因并输入确认词 `REVOKE`；弹窗说明「运行中的任务不会被打断，壳在下一次执行前生效」，并提示是否同时降级到上一稳定版。
- **授权页**：按 `tenant_id / user_id / identify / edition / flow_id` 精确增删；批量导入用 CSV 预览再提交；`params_cap` 用 JSON 编辑器并校验字段白名单。用户信息可复用 `resolveOpsUsers`（已被桌面名单面板使用）把 uid 展示成姓名 / 账号。
- **事件页**：按版本聚合在跑设备数、最近一次 `resolve` 时间、失败原因 Top N；点用户可跳转授权行。
- 所有写操作成功后重新拉取当前列表，错误以页内横幅展示，沿用 `JsResourcePanel.tsx` 的错误条样式。

### 8.4 前端测试

沿用 `OpsArchFlowCard.test.tsx` 的方式，对提升、撤回确认词、`prod` 直创被禁用、放量越界输入给组件测试；API 层给 `ops-flow-api.ts` 做请求形状测试。

## 9. 发布流程与状态机

```text
draft(本地) → dev 启用 → promote → prod 0% → 5% → 25% → 100%(稳定)
                 │                      │
                 └── disable            └── disable / revoke
```

- `dev` 通道只对 `max_channel=dev` 的授权行与内部人可见，不自动过期；需要过期用 `not_after`，到期后 `resolve` 不再选中，并在管理台列表标灰。
- 回退用「提升更早的稳定版为当前」而不是改历史行：旧版本行保持不可变，运维在页面上对旧版本点「设为当前稳定」，等价于把它放量到 100% 并禁用较新的版本。
- 每个发布动作写操作审计：谁、何时、哪个版本、旧值与新值。审计可用 `pagelens_flow_event` 的 `detail` 追加一类 `ops` 事件，或单独建表，二选一，倾向复用以少一张表 **[设计]**。

## 10. 与现有模块的边界

| 模块 | 关系 |
| --- | --- |
| `js_resource_*` 与桌面发版 | 不动。仅可把 `compareVersion`、`hashDeviceId` 抽成一个小的共享文件，让两边选版一致；抽取时保持 `__internal` 导出不变，避免打破现有单测 |
| `KJ_HOST_ALLOWED_SCOPES` 跨境名单 | 不合并。四元组格式相同，授权数据在 `pagelens_flow_entitlement`，数据面独立；跨境 Worker 派单继续走原路径 |
| `editions-service` | 只用来展示 `edition` 名称与计费桶，不用来判定授权，见 [05 §3.2](05-ai-agent-node-governance.md) |
| `extension-ws-bridge`（8811 单连接） | 不使用。它没有身份与版本，不能承载按账号下发 |
| `/api/workflow-repo/*` 与 `/api/dynamic-workflows` | 不合并。前者存流程图且 cloud 不执行，后者是按用户沉淀的回放；本方案的载荷是**随壳解释器 / Native Host 执行**的发布制品 |
| `tango-default-skills/release-orchestrate` | 桌面发版编排技能；工作流发布先由人在页面操作，稳定后再考虑加入同一编排 |

## 11. 分期与改动清单

**第一期：声明式载荷（无新执行位置）**

- 节点：迁移 `pagelens_flow*` 表；`flow-release-store.ts`、`ops-flow-release.ts`、`ops-flow-routes.ts`、运行期 `pagelens-flow-routes.ts`；签名与验签工具；单测覆盖选版（含 `deny` 分支、放量加盐、读失败偏关闭、`revoked_sha256`）。
- 前端：`OpsPage.tsx` 三处改动，新增 `FlowReleasePanel.tsx` 等面板与 `ops-flow-api.ts`，`ops-api.ts` 导出 `opsFetch`。
- PageLens：新增 `extension/lib/flow-remote.js`（`resolve`、`payload`、验签、缓存、回滚保护），`flows/catalog.js` 与 `sidepanel/workflow-catalog.js` 的目录渲染改为「包内常量 ∩ 服务端 `allow`」，并收紧未知 `id` 的回落；更新 `docs/feature-map.md` 的对应行。
- 验收：关掉网络时 `fail_closed` 流程拒绝运行；篡改载荷一个字节验签失败；撤回后下一次 `resolve` 即拒绝；未授权账号拿不到载荷。

**第二期：PTC 程序取源改为远程**

- `tools/tiktok-mx-flows.mjs` 的 `loadProgram` 增加「远程取源 → 验签 → 写入 `revisions/<sha256>` → 执行」，沿用已有的内容摘要快照；本地 `.pagelens-flows/` 作为开发覆盖保留，且仅在开发风味启用。
- 保持 AGENTS 约定：商品相关决策仍在 listing PTC 程序里，字段并行、共享表单工具复用；本期只改程序**从哪里来**，不改程序**做什么**。

**第三期（评估后再定）**：页面世界脚本。需要先确认用户开启「允许用户脚本」的比例和站点检测情况，再决定是否值得。

## 12. 风险与待核实

| 项 | 说明 |
| --- | --- |
| 发布后台即远程代码执行入口 | 第一期用环境密钥签，等于后台被攻破即可发恶意载荷；第二期换离线 / KMS 签 + 双人审批，期间 `risk_tier=3` 的流程不进第二期之前的可执行位置 |
| 每次执行都依赖 `ai-agent-node` | 网关或节点故障会让 `fail_closed` 流程全部不可用；需要健康探测、`resolve` 限频与熔断，以及明确的用户提示 |
| 壳端时钟 | `not_after` 依赖本机时间；用 `server_time` 校正，但仍须记录偏差并在异常时拒绝 |
| 壳与解释器版本漂移 | ZIP 壳无自动更新，`schema_version` 和 `shell_min_version` 是唯一防线；需要「请更新 ZIP」的明确提示和下载入口 |
| 多 pod 缓存 | `resolve` 的授权与撤回路径不缓存；版本列表 30 秒缓存是读压力优化，不影响正确性 |
| `resolve` 事件量 | 每次执行一条，需分区或采样，且 `device_id` 属个人数据，见 [01](01-privacy-compliance.md) |
| 平台政策变化 | `userScripts` 的开关形态、`unpacked` 扩展的加载限制随 Chrome 版本变化 **[平台规则][待核实]** |
| 部署拓扑 | 运行期路由是否只经 cgw 可达、`OPS_DASHBOARD_UIDS` 在各环境的配置 **[待核实]** |
| 迁移基线 | `db/snapshots/migration-baselines.json` 的更新流程与 `db/AGENTS.md` 约束 **[待核实]** |

## 13. 证据索引

节点仓库 `/Users/penglei/xunmengkeji/agent-group-for-tango/ai-agent-node`，修订 `09cfab344ce6`：

- `src/node/src/utils/js-resource-store.ts`
- `src/node/src/ops/ops-js-resource.ts`
- `src/node/src/ops/ops-auth.ts`
- `src/node/src/web/ops-routes.ts`（`/api/ops/js-resource/*`、`createOpsAuthMiddleware`）
- `src/node/src/supabase-auth-compat.ts`（`/js-resource/check-update`、`resolveTrustedOwnerUid`）
- `src/node/src/registry/cache-invalidate-router.ts`
- `src/ai-agent-web/src/features/ops/OpsPage.tsx`
- `src/ai-agent-web/src/features/ops/JsResourcePanel.tsx`
- `src/ai-agent-web/src/features/ops/DesktopWhitelistPanel.tsx`
- `src/ai-agent-web/src/lib/ops-api.ts`
- `db/migrations/20260428000001_js_resource_version.sql`
- `db/migrations/20260512000001_migrate_js_resource_version.sql`
- `db/migrations/20260515000001_add_client_bundle_id_to_js_resource.sql`
- `db/migrations/20260520000001_js_resource_gray_add_version_id_fk.sql`
- `db/migrations/20260509000000_js_resource_dev_version_auto_disable.sql`
- `db/migrations/20260824000001_js_resource_desktop_whitelist.sql`
- `db/migrations/20260909000001_js_resource_version_arch.sql`
- `docs/desktop-hot-update-release.html`
- `tango-default-skills/release-orchestrate/references/desktop-release.md`

本仓：

- `extension/manifest.json`（权限、无自定义 CSP）
- `extension/lib/chrome.js`、`extension/lib/optional-permissions.js`（`userScripts` 路径与授权文案）
- `extension/lib/agent/page-fns.js`（页面内 `AsyncFunction`）
- `extension/lib/native-port.js`（`connectNative`）
- `extension/flows/catalog.js`、`extension/sidepanel/workflow-catalog.js`
- `tools/tiktok-mx-flows.mjs`（`loadProgram`）、`tools/listing.ptc.js`、`tools/listing-workers.ptc.js`
- `extension/skills/tiktok-mx-draft/SKILL.md`（PTC 程序与 `revisions/` 说明）
