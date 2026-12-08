# 05 联动 ai-agent-node：账号管控、能力管控与工作流白名单

范围：回答「多版本工作流能不能按需下发」时，控制面能不能直接复用本机 `ai-agent-node`（`09cfab344ce6`，2026-12-08）里已经在跑的账号、能力与白名单。插件包内目录、MV3 热更新边界与商店渠道由同目录 `04-dynamic-workflow-delivery.md`、`03-release-updates.md` 负责；这里只写控制面怎么接、哪些现成模块能承担哪一段。

标注约定：**[节点事实]** 来自上述修订的源码；**[本仓事实]** 来自本仓库当前工作区；**[待核实]** 依赖部署拓扑或运行时配置，源码本身看不出。

## 1. 结论

1. 按需下发**声明式工作流载荷**可行，按需下发**可执行扩展脚本**不可行。PageLens 工作流今天编在扩展包里（`extension/flows/catalog.js` 与 `extension/flows/**`）。Chrome MV3 只允许包内解释器执行随包代码。控制面可以决定「这个账号、这个能力、这份哈希对应的声明式载荷能不能下发」，不能把新的 JS 送进扩展去 `eval`。
2. 三套闸必须分开接，不能收成一个「白名单」开关：
   - **账号**：身份四元组 `tenantId + userId + identify + edition`，跨境入口再用 `KJ_HOST_ALLOWED_SCOPES` 做精确匹配。
   - **能力**：业务宿主主动 pull 的能力包，以及 Agent 的 `enabledSkillIds` / `toolPolicy` / `requires_tools`。空数组是拒绝，`undefined` 才是全量放行。
   - **下发灰度**：`js-resource-store` 的 semver、兼容区间、`file_hash`、设备分桶和桌面 uid 表。它服务的是桌面壳 JS bundle，不是 Chrome 扩展工作流。
3. `editions-service` 只投影「有哪些版本类型、怎么计费」，不负责准入，写入面已返回 410。用它当工作流开关会把计费桶误当成授权。
4. `extension-ws-bridge` 是本机 `8811` 上的单连接中继，把工作流子进程的步骤转给本机 Chrome 扩展。它没有账号、没有版本、没有白名单。云端镜像还把整棵 RPA `workflow/` 执行器换成空模块。它不能当多租户下发通道。
5. 和 PageLens 已经接上的，只有跨境 Worker：扩展用工作台登录态访问 `/aipaas-cgw/ai-agent-node/api/worker/*`，Node 再核验配对码、任务凭据和设备租约。新的按需工作流应沿这条「网关身份 + 服务端名单」走，另建声明式载荷的选版，而不是把桌面 `check-update` 或本机 WebSocket 直接拿来发流程脚本。

## 2. 本仓已经接上的面

| 接点 | 本仓位置 | 节点侧对应物 | 今天实际管什么 |
| --- | --- | --- | --- |
| 模型 Cookie 代理预设 | `extension/lib/storage.js` 的 `ai-agent-node`，默认 `http://127.0.0.1:8811/api/model-proxy/v1` | 本机 node 的模型代理 | 用户自己的模型出口，不涉及工作流版本 |
| 跨境派单 | `extension/integrations/cross-border/worker-transport.js` 的 `CGW_NODE_PATH = '/aipaas-cgw/ai-agent-node'` | `src/node/src/industries/cross-border/host.ts` | 已登录工作台身份下的领单、续租、回执 |
| 工作流目录 | `extension/flows/catalog.js` 的 `workflowPlatforms` | 无远端目录 | Shopee / Temu / SHEIN / Amazon / TikTok Shop / 智猴 / 小红书的功能清单写死在包内 |

跨境文档写明：网页和 PageLens 共用 `/aipaas-cgw/ai-agent-node/api/worker/*`；网关记下请求头和 URL，Worker 凭据放在 POST 正文；内部 `/api/industries/cross-border/api/agent/*` 只给服务调用。**[节点事实]** `docs/cross-border-industry.md`。

## 3. 账号管控

### 3.1 身份四元组

云端请求的权威身份来自网关，不来自 body。跨境授权把四元组收成一条精确键：

```text
[tenantId, userId, identify, edition]
```

`identify` 只允许 `0`（个人，`tenantId` 必须是 `0`）或 `1`（企业，`tenantId` 取 `_local_user_info.extend.orgCode`）。`edition` 在跨境模块里写死为 `0-6`。`userId` 必须等于 `x-host-acting-user`。任一字段对不上，`authorize` 返回空，请求不进业务。名单来自环境变量 `KJ_HOST_ALLOWED_SCOPES`，启动时解析成集合；未配置或显式空数组则不接管旧安装 / 关闭模块。**[节点事实]** `src/node/src/industries/cross-border/host.ts` 的 `readAllowedScopes`、`authorize`；`src/node/src/industries/register.ts`。

同一套「不信 body」也用在工作流仓库：`workflow-repo-identity.ts` 的 `stampWorkflowWriteIdentity` 用鉴权范围覆盖 `tenantId` 和 `createdBy`。`/api/workflow-repo/*` 通过 `CloudIdentityAdapter.fromHttp`（cloud）或 `LocalIdentityProvider`（端侧）取范围。**[节点事实]** `src/node/src/workflow/api/workflow-repo-routes.ts`。

动态编排是另一张表：`/api/dynamic-workflows` 在 cloud 上缺 `userId` 直接 401，列表和删除都按 `userId`（及 tenant）过滤。保存时的 `allowlist` 是这条编排自己的工具白名单，随记录落库，不是全局账号名单。**[节点事实]** `src/node/src/dynamic-workflow-store/api/routes.ts`。

### 3.2 editions-service：版本类型投影，不是准入

`editions-service` 的头注释写明：`client_type` 是不透明的隔离/计费桶；本服务只治理呈现（合法可见值、名称、排序），不做准入。真源在 `ai-saas-hub` 的业务线树（`t_ai_saas_business_line`）。本仓曾经的可写表 `client_type_editions` 已随迁移 `20260727000000` 删除。

行为要点：

| 项 | 行为 |
| --- | --- |
| cloud | `fetchBusinessLineTree` → `projectBusinessLines`；进程内缓存 60 秒；并发打上游只飞一次 |
| 上游失败 | 抛错。不续用过期快照，不返回空表 |
| 翻译失败的行 | 记 error，并从 `GET /api/identity/editions/diagnostics` 带行 id 暴露；列表端点只回可用桶 |
| local / desktop | 不接上游，固定返回 `0` 行业版、`1` 标准版 |
| 写入 | `POST/DELETE /api/identity/editions` 返回 **410**，文案指向 saas 管理端 |

投影规则：锚点 `0`/`1` 在前；顶层业务线用上游 `clientType` 原值独立计费；挂在「行业版」下的子行业变成 `0-<数字码>`，出账并入行业版。重复的 edition 值拒绝后来者，避免两条业务线抢同一个隔离桶。**[节点事实]** `src/node/src/identity/editions-service.ts`、`business-line-projection.ts`、`src/node/src/web/resource-api-routes.ts`。

因此：PageLens 可以用 edition 决定「这份声明式载荷属于哪个计费桶、密钥位格注入哪一套行业凭据」（`postgres-edition-secret-store` 是 cloud 上的行业共享凭据，列表不回值）。不能用 `listEditions()` 的返回值判断某个 uid 能不能跑小红书或 Temu 工作流。跨境今天的做法是把 `edition: "0-6"` 写进四元组再精确匹配，版本类型只是键的一截。

### 3.3 桌面发版账号：js-resource 的 uid 表

桌面 JS bundle 的内部人放行走另一张表 `js_resource_desktop_whitelist`。uid 必须是探果登录纯数字（`canonicalizeDesktopUid` 剥掉 `::t`，非数字拒绝）。状态 `1` 启用、`2` 停用。选版时当场查表，读失败当作不是内部人。

可信 uid 的来源在 `supabase-auth-compat.ts` 的 `resolveTrustedOwnerUid`：优先 cgw 头 `_local_user_info.userId`，其次 cookie `uid`。body 里的 `user_id` 被忽略。compat 路由挂在身份中间件**之前**，注释写明网络层准入依赖 cgw 为唯一入口，本进程不强制。**[节点事实]** `src/node/src/supabase-auth-compat.ts`、`src/node/src/web-server.ts` 挂载注释。收口是否已由 NetworkPolicy 挡住直连 `8811`，属于 **[待核实]**。

这张 uid 表和跨境四元组名单、和 skill 白名单都不是同一份数据。内部人能提前拿到桌面 bundle，不表示该 uid 被授权跑某个跨境工作流。

## 4. 能力管控

### 4.1 宿主能力是 pull，失败即拒绝

`capability-client.ts` 规定 node **主动 pull** 业务宿主的能力包，不信请求体。理由：人机对话经 cgw socket 直达 node，浏览器 body 不可信；宿主后端不在那条链上，push 签不了名。拉不到就拒绝本轮，禁止降级成无限制。缓存键含 `requestId`，跨 query 不复用，撤权在下一轮远程重验。出口走 `cloudFetch`，不把这次拉取放进模型自己的出站白名单。**[节点事实]** `src/node/src/registry/business-host/capability-client.ts`。

`message-dispatcher.ts` 在能力包给出 `allowedSkillIds` 时强制 `intersect_strict`：请求技能、Agent profile 技能、宿主上限三者求交。调用方在 body 里自报「不要裁剪」无效。求交结果永不回到 `undefined`；空数组就是零技能。注释记录过一次事故：空数组曾被当成「未声明」而全量放行，149 个 system skill 暴露给模型。**[节点事实]** `src/node/src/dispatcher/message-dispatcher.ts` 约 1980–2011 行；`src/node/src/skills/skill-tool.ts` 的 `setEnabledSkillIds`。

`capability-role.ts` 的 `resolveCapabilityRole` 只是在团队角色列表里按 `worker > qa > release > …` 挑一个角色，不裁剪工具。不要把它当成能力闸。

### 4.2 Skill 两道闸

`docs/skill-loading-flow.md` 与 `skill-tool.ts` 一致：

- 闸 1 在 `buildTool`：按 `enabledSkillIds` 和 `requires_tools` 决定模型看得到哪些 skill。
- 闸 2 在 `execute`：同一条件再查一次，决定能不能跑。
- `enabledSkillIds === undefined`：该轴未声明，历史默认全量放行。
- `enabledSkillIds` 为空集：明确算出「一个都不给」，fail-closed。`search_skills` 也不许从侧门把 skill 塞回来。
- cloud 的 extend skill 走 registry，禁止回退到本机全局扫描。运行时按内容哈希把 `registry://` 包物化到会话目录。

Agent profile 上还有 `toolPolicy.allowlist` / `denylist`。fission worker 用 `agentToolAllowlist(profile.toolPolicy)` 收窄子代理工具。行业版 cron 若挂了 `agent_profile_id`，执行时整份 profile（skill 白名单、toolPolicy、系统提示）生效，任务仍归创建者身份桶。**[节点事实]** `docs/client-tier-agent-skill-cron-api.md`、`src/node/src/fission/worker-runtime.ts`。

对 PageLens 的含义：若某个工作流要借 node 侧的 skill / PTC 来编排（例如 TikTok 墨西哥草稿已经在扩展里走 skill），账号是否可见由宿主能力包和 profile 求交决定；扩展包内的 DOM 步骤仍由包内解释器执行。两边的允许集要用同一个 flow id 对齐，否则会出现「对话里能点到、扩展里没有解释器」或反过来。

### 4.3 两类「工作流能力」不要并表

| 对象 | 路径 | 存什么 | 谁能跑 |
| --- | --- | --- | --- |
| RPA capability | `src/node/src/workflow/capabilities/workflow-capability.ts` | 工程目录或 ZIP：`capability.json` + 图片；构建时拷进 `dist/workflow-capabilities` | 本机 workflow 引擎。cloud 构建默认把 `workflow/` 换成空模块 |
| 沉淀编排 | `/api/dynamic-workflows` | 成功 trace 抽成的 rounds / PTC `program` + `allowlist` + `replayCapability` + `schemaVersion` | 按 userId 隔离的回放；v3 才是 `hard_ready` |
| 云端流程图数据面 | `/api/workflow-repo/*` | Postgres 里的流程图，写时盖身份 | 数据可进 cloud 镜像；执行器不进 |

cloud 构建的放行正则 `isCloudWorkflowDataPlaneSpecifier` 只保留四条：

- `workflow/api/workflow-repo-routes`
- `workflow/store/cloud/postgres-workflow-store`
- `workflow/store/cloud/workflow-repo-identity`
- `workflow/store/workflow-tenant`

其余 `workflow/` import 在 cloud bundle 里变成 `module.exports = {}`，用来把 onnxruntime / paddleocr 挡在镜像外。**[节点事实]** `src/node/build.mjs` 的 `isCloudWorkflowDataPlaneSpecifier` 与 `cloud-workflow-stub`。`AGENTS.md` 也写了：新文件不在这个白名单里时，cloud 包是空模块，本地仍正常。

所以「把 PageLens 多版本流程放进 workflow-repo，让云端引擎跑」在当前构建上不成立。云端能存图、能按租户读写；执行 DOM 的引擎在 cloud 包里是空的。

### 4.4 extension-ws-bridge：本机步骤管道

`extension-ws-bridge` 挂在现有 HTTP 服务器（端口 8811）上，处理两条升级路径：

- `/extension-ws`：Chrome 扩展连入
- `/extension-bridge`：工作流子进程（`ExtensionClient` 默认 `ws://localhost:8811/extension-bridge`）连入

进程里各留**一个**全局 socket。新连接直接覆盖旧连接。扩展发 `ping` 得 `pong`，其余消息原样对转。升级处理里没有身份校验、没有版本协商、没有 flow 白名单。`WebServer` 启动时无条件 `attachExtensionWsBridge`。**[节点事实]** `src/node/src/extension-ws-bridge.ts`、`src/node/src/workflow/engine/extension-client.ts`、`web-server.ts` 约 536 行。

它适合本机调试「引擎发一步、扩展回一步」。两个 Chrome 配置同时连同一 node 时，后连上的覆盖先连上的，步骤会进错扩展。云端多用户按需下发不能走这条连接。

## 5. 四张白名单，职责不同

| 名字 | 模块 | 判定 | 失败时 |
| --- | --- | --- | --- |
| 构建数据面白名单 | `build.mjs` 的 `isCloudWorkflowDataPlaneSpecifier` | 路径是否属于 workflow-repo 四文件 | cloud 包里该 import 变成空模块 |
| 运行时技能白名单 | `skill-tool` + dispatcher 求交 | `enabledSkillIds` 与宿主 `allowedSkillIds` | 空集拒绝；未声明（`undefined`）全量放行 |
| 跨境账号白名单 | `KJ_HOST_ALLOWED_SCOPES` | 四元组精确匹配，edition 固定 `0-6` | 不授权 |
| 桌面内部人白名单 | `js-resource-store` 的 `js_resource_desktop_whitelist` | 可信 uid 且 `status=1` | 不走内部人短路，只剩百分比分桶 |

灰度规则行上还有一个 `whitelist: string[]` 字段，CRUD 会读写它。`hitGray` **不读**这个数组。文件头写明：prod 内部人当场查账号 uid 表，不认设备号，不认规则上的 whitelist。运营若只改规则 JSON 里的 whitelist、不改 uid 表，选版结果不变。**[节点事实]** `src/node/src/utils/js-resource-store.ts` 的 `hitGray`。

## 6. 多版本按需下发：js-resource-store 能复用的形状

### 6.1 选版算法

`checkUpdate` 的维度是 `client_bundle_id + platform + oem_tag + build_type + arch`。平台枚举为 `win32 | darwin | linux | kylin`；arch 仅 darwin 区分 `arm64`，缺省回退 `x64`，其它平台固定 `x64`。

步骤：

1. 取该维度下 `status=1` 的版本，最多 20 条，按 semver 从高到低（无 prerelease 大于有 prerelease）。
2. 丢掉不满足 `client_min_version` / `client_max_version` 的行。没有兼容版本就返回 `data: null`。
3. `build_type === 'dev'`（缺省就是 dev）：直接返回最高兼容版本，不看灰度。
4. `prod`：只对最高兼容版本做灰度。无有效规则则不命中。uid 在桌面白名单则命中。否则 `hash(device_id) % 100 < percentage` 才命中。`percentage` 为 0 时只剩白名单。

版本缓存 TTL 10 分钟，灰度规则缓存 60 分钟，都是**进程内** Map。`disableVersion` 只清当前进程的版本缓存。其它 pod 在 TTL 内仍可能返回已禁用版本。灰度规则读错误不缓存，并视为未命中（偏关闭）。白名单读错误也不放行。**[节点事实]** 同文件 `getActiveVersions`、`disableVersion`、`isEnabledDesktopWhitelistUid`。

`dist_url` 与 `file_hash` 随选中行返回。服务端在这条路径上不代替客户端校验哈希；客户端核验是下发契约的一部分，本调查没有在桌面壳里复读校验实现，标 **[待核实]**。

`build_type` 来自请求体，缺省 `dev`。客户端只要能打到 compat 路由，就可以自称 `dev` 并跳过灰度，拿到该维度最高兼容版本。这是桌面壳历史契约，不能原样当成 PageLens 的发布闸。prod 灰度只在客户端主动声明 `build_type=prod` 时生效。

路由是 `POST /js-resource/check-update`，挂在 cloud 且配置了 JWT 签名密钥时的 supabase-auth compat 上（K8s 里旧 `supabase-auth` Service 转到本服务）。数据面需要 `SUPABASE_SERVICE_ROLE_KEY`，否则 store 抛错。运维面另有 `/api/ops/js-resource/*`（版本、灰度、desktop-whitelist）。**[节点事实]** `supabase-auth-compat.ts`、`src/node/src/ops/ops-js-resource.ts`、`src/node/src/web/ops-routes.ts`。

### 6.2 这个算法适合声明式载荷，不适合扩展脚本

可以沿用的部分：

- 一条载荷一个 `client_bundle_id`（建议按「扩展产品 + flow id」新开 id，不要复用桌面壳的 bundle id）。
- semver + `client_min_version` / `client_max_version` 对齐**扩展** `manifest.version`，避免旧解释器拉到读不懂的声明。
- `file_hash` 作为扩展落地前的校验值。
- prod 百分比 + 单独的 uid 表做灰度；uid 只从网关头来。
- 禁用即 `status=2`，并接受多 pod 缓存窗口（分钟级），紧急撤回仍要靠解释器拒绝未知 `schema` 或服务端任务闸。

必须改掉才能用于工作流的部分：

- `platform/arch/oem_tag` 是桌面壳维度。扩展应按扩展 id、浏览器渠道、flow id 选版。
- `build_type` 不能由扩展自报；服务端按发布通道写死，或只接受网关打过的标记。
- 载荷内容是解释器已内置的声明（选择器表、步骤 JSON、PTC 程序文本、目录文案），随包解释器执行。`dist_url` 指向可执行 JS 会同时撞上 MV3 远程代码政策和本仓发布研究里的热更新结论。
- 规则行上的 `whitelist` 数组不要当作账号闸；账号闸继续用独立表或跨境四元组。

### 6.3 建议的联动方式（研究结论，本分册不改代码）

按一次「用户打开某个平台工作流」拆开：

1. **账号**：沿用跨境已经在用的网关身份。个人/企业、tenant、edition 四元组进允许集才出现该 flow。未进跨境名单的平台（例如包内的小红书热点获客）若也要按账号开关，需要单独的允许集，不能借用 `KJ_HOST_ALLOWED_SCOPES` 的 `edition=0-6` 约束。
2. **能力**：flow id 映射到宿主能力包里的一项（或映射到一个 skill 名 + `requires_tools`）。node 侧 pull 失败就不要在对话里派这张卡。扩展侧仍以包内 `workflowPlatforms` 为解释器清单：目录里没有的 id，即使远端下发了声明也不执行。
3. **版本**：声明式补丁走与 `js-resource-store.checkUpdate` 同形的选版，新 bundle 维度，prod 才灰度，uid 表只用于内部人提前看。扩展校验哈希和 `schemaVersion` 后再交给包内解释器。
4. **执行回执**：继续走现有 Worker 正文协议（凭据不进 URL）。本机 `extension-ws-bridge` 只保留给开发机上的 RPA 引擎联调。
5. **计费桶**：展示名和行业凭据继续读 `editions-service` 投影与 edition secret 位格。新增行业档去 saas 业务线管理，不在 node 或扩展里再维护一份清单。

这样三套闸的变更面是分开的：撤一个 uid 的跨境资格不影响他的桌面壳灰度；禁用一版声明式载荷不影响身份表；改业务线名称不改变谁能领单。

## 7. 风险与待核实

| 项 | 说明 |
| --- | --- |
| `undefined` 技能轴 | 没配 profile、又没拉到宿主能力包时，skill 轴是全量放行。PageLens 若把敏感 flow 做成 skill，必须走 `intersect_strict` 或显式空集，不能依赖「没配置就没有」 |
| dev 自报 | `check-update` 的 `build_type` 缺省 dev 且跳过灰度。复用前要改默认值或改由服务端决定 |
| 多 pod 缓存 | 版本缓存 10 分钟、灰度规则 60 分钟，失效只发生在写请求打到的那个进程 |
| compat 挂载位置 | 路由在身份中间件之前，本进程不验管理员角色。CRUD 与 check-update 是否只从 cgw 可达，要看部署 NetworkPolicy **[待核实]** |
| 哈希校验位置 | store 只下发 `file_hash`。桌面壳是否在应用前校验，本调查未读壳代码 **[待核实]** |
| 桥接覆盖 | `extension-ws-bridge` 单连接。本机多配置文件同时连 8811 会串步骤 |
| cloud 空模块 | 新的 workflow 执行文件若不在 `isCloudWorkflowDataPlaneSpecifier` 里，cloud 镜像里是空对象。不要把「本地 node 能跑 RPA」理解成「云端也能跑同一条引擎」 |
| edition 与跨境键 | 跨境 edition 常量是 `0-6`。其它业务线的 client_type 不会自动获得 Worker 资格 |

## 8. 证据索引

节点仓库 `/Users/penglei/xunmengkeji/agent-group-for-tango/ai-agent-node`，修订 `09cfab344ce6`：

- `src/node/src/utils/js-resource-store.ts`
- `src/node/src/supabase-auth-compat.ts`
- `src/node/src/ops/ops-js-resource.ts`
- `src/node/src/identity/editions-service.ts`
- `src/node/src/identity/business-line-projection.ts`
- `src/node/src/web/resource-api-routes.ts`
- `src/node/src/extension-ws-bridge.ts`
- `src/node/src/workflow/engine/extension-client.ts`
- `src/node/build.mjs`（`isCloudWorkflowDataPlaneSpecifier`）
- `src/node/src/workflow/store/cloud/workflow-repo-identity.ts`
- `src/node/src/workflow/api/workflow-repo-routes.ts`
- `src/node/src/dynamic-workflow-store/api/routes.ts`
- `src/node/src/skills/skill-tool.ts`
- `src/node/src/dispatcher/message-dispatcher.ts`
- `src/node/src/registry/business-host/capability-client.ts`
- `src/node/src/industries/cross-border/host.ts`
- `docs/cross-border-industry.md`
- `docs/skill-loading-flow.md`

本仓：

- `extension/flows/catalog.js`
- `extension/integrations/cross-border/worker-transport.js`
- `extension/lib/storage.js`（`ai-agent-node` 预设）
