# 04 多版本插件与按需下发工作流：可行性及 ai-agent-node 账号/能力/白名单管控架构

范围：PageLens（manifest 名 `chrome-auto-agent`，v0.12.1，MV3）能否"一个账号看到哪些工作流、跑哪个版本"由服务端按需决定；以及如何与 `ai-agent-node`（跨境工作台后端网关）的账号体系、能力开关、白名单联动。隐私、防逆向、发布渠道分别见 [01](01-privacy-compliance.md)、[02](02-anti-theft-ip.md)、[03](03-release-updates.md)，此处只在强相关处引用。

标注约定：**[仓库事实]** 来自当前代码；**[平台规则]** 来自 Chrome / Edge 政策的一般认知，上架前须按当时最新文档复核；**[假设]** 本文为完成架构而作的设计假设；**[待核实]** 需实测、查证或确认后端实现。

## 1. 结论摘要

1. **"按需下发工作流"在 MV3 下只能下发数据，不能下发代码。** 可以按账号、租户、设备下发"目录条目、开关、参数阈值、选择器、提示词文本"；不可以下发"新的工作流实现（JS/WASM）"。任何新增执行逻辑必须随商店签名包发布。
2. **可行的形态是"包内全量实现 + 服务端授权门控 + 签名数据覆盖"**，而不是"包内空壳 + 远程拉实现"。服务端决定"谁能看到、谁能启动、跑哪个已存在的实现版本、参数上限多少"，扩展端只负责校验并启动包内已有适配器。
3. **多版本应拆成"构建风味（flavor）"与"运行期能力（capability）"两层。** 构建风味决定包里有什么（公共版 / 企业版 / 开发版，对应不同扩展 ID 与渠道，见 [03 §3](03-release-updates.md)）；运行期能力决定同一个包里对某账号开放什么。不要试图用运行期开关把公共包"升级"成企业包：权限、内容脚本、`externally_connectable` 都在清单里，必须换包。
4. **`ai-agent-node` 适合充当"能力签发方"（Entitlement Authority）。** 现有链路已具备身份基础：配对得到 `deviceId` + 令牌、`device-scope` 返回 `{edition, userId, tenantId, identify}` 并与浏览器工作台页的登录身份比对。缺的是"能力清单"这一层，以及白名单的服务端权威来源。
5. **小红书（xiaohongshu）是最合适的首个试点。** 它只有一个功能入口 `xhs-lead-discovery`，且天然分级：公共版只做摘录与展示，企业版才开放 `live_send`；多账号方案（[设计稿](../xiaohongshu-multi-account-design.md)）又需要按 `accountSlot` 下发角色与额度。
6. **优先级建议**：先做"签名能力清单 + 目录门控"（纯数据、风险最低、收益最大），再做"服务端权威白名单与账号槽位"，最后才考虑按渠道出多个包。**不建议**投入"沙箱 iframe 解释远程脚本"一类方案（见 §4.3），审核与安全风险都高于收益。

## 2. 当前仓库的相关事实

| 项 | 现状 | 对按需下发的影响 |
| --- | --- | --- |
| 工作流目录 | `extension/flows/catalog.js` 导出静态常量 `workflowPlatforms`（Shopee、Temu、SHEIN、Amazon、TikTok Shop、智猴云仓、小红书）；每个功能只有 `id / name / description` | 目录本身已是纯数据，**天然适合被签名数据覆盖**；但没有版本、没有能力标识、没有最低扩展版本 |
| 目录渲染与启动 | `extension/sidepanel/workflow-catalog.js` 的 `bindWorkflowCatalog` 遍历 `workflowPlatforms` 渲染按钮；`launchWorkflowFeature` 用一张 `id → handler` 映射表启动（`product-listing`、`temu-pod`、`tiktok-mx-draft`、`xhs-lead-discovery` 等），未命中的按平台回落到 `openTemuOperations` / `openMarketing` | 这张映射表就是"包内可执行能力白名单"，**远程目录只能引用其中已有的键**；但未命中回落到 `openMarketing({ mode: feature.id })`，对未知 `id` 过于宽容，需收紧 |
| 工作流实现 | `extension/flows/**` 约 5.8 MB，由 `sidepanel/app.js` 等静态 `import`（`app.js` 约 65 条 import，如 `bindXiaohongshuLeadPanel`）；无动态加载、无按需拆包 | 实现随包，合规；代价是站点改版只能发版修复，体积随平台线性增长 |
| 工作流快捷入口 | `sidepanel/workflow-shortcuts.js` 依据当前标签页 URL 经 `flows/workflow-context.js` 的 `shortcutsForPage` 推荐功能 | 第二个目录消费点，门控必须同时覆盖，否则"目录隐藏、快捷入口仍在" |
| Skill 目录 | `extension/skills/index.json` 列出 `pagelens`、`tiktok-mx-draft`、`tiktok-mx-lifecycle`、`size-chart-image` 的 `id / name / when` | 又一个数据型目录；skill 文本属数据，但其中的命令走 HITL 与 Native Host 白名单（[03 §5.3](03-release-updates.md)） |
| 跨境派单 | `integrations/cross-border/worker.js`：配置键 `pl.crossBorderWorker.connection`，向以 `/api/worker` 结尾的地址 POST；路由集合固定为 `pair / next / renew / complete / progress / inventory-snapshot / device-scope`；令牌放请求体而非头，因为"网关会记录头和路径"（`worker-transport.js`） | 已是"服务端派单、本机执行"；`task.js` 对 `task.action` 做固定分发（`collect`、`daily_operations`、`list`、`campaign_preview`、`market_search`、`pricing_sheet_read`、`temu_*` 等），**未知 action 不执行**——这正是"下发数据、不下发代码"的现成范式 |
| 工作台身份校验 | `platform-account-bridge.js`：`checkPlatformAccountPairing` 要求派单端点路径以 `/aipaas-cgw/ai-agent-node/` 开头或为回环地址；`matchesPlatformAccountScope` 要求 `edition === '0-6'` 且 `userId / tenantId / identify` 三项与浏览器登录态一致 | 已有"设备 ↔ 账号"绑定，可作为能力清单的身份锚；`EDITION = '0-6'` 是硬编码版本标识，将来多版本需参数化 |
| 白名单现状 | 分散在各处且互相不统一：`mediaOrigins`（worker 配置，`media.js` 校验可下载的媒体源）、`externally_connectable` 与内容脚本匹配（manifest）、`native/install-native-host.mjs` 的 `allowed_origins`（Host 端扩展 ID 白名单）、`isXiaohongshuUrl` 等按站点的 URL 判定 | 没有"服务端统一白名单"，也没有"白名单版本"概念 |
| 模型代理 | `extension/lib/storage.js` 预设 `ai-agent-node`：`baseUrl: http://127.0.0.1:8811/api/model-proxy/v1`，`authMode: "cookie-proxy"`；`lib/cookie-proxy.js` 用 `chrome.cookies` 读取 Cookie 并经 declarativeNetRequest 转发 | 模型调用与派单是**两条独立的凭据链路**（Cookie 代理 vs 配对令牌），能力管控需要决定是否统一 |
| 小红书 | `flows/xiaohongshu/`：`routes.js` 的 `XHS_FEATURES` 只登记 `xhs-lead-discovery`；`outreach-policy.js` 三档额度（`conservative / standard / pro`）、`MODES = dry_run / prefill_only / live_send`，`realSendEnabled` 默认 `false`，台账键 `pagelens.xhs.outreachLedger.v1` 仅存本机 | 额度、模式、冷却天数都是**参数数据**，可由服务端按账号下发上限；但执行实现必须在包内 |
| 服务端代码 | 本仓库**没有** `ai-agent-node` 的服务端实现，只有客户端对其路径与响应的假设 | 本文对服务端能力的设计均为 **[假设]**，落地前需与后端核对现有接口 **[待核实]** |

此外，[发布总蓝图](../extension-release-and-security-plan.md) 已裁决：公共构建剔除跨境工作台、真实触达、PTC、外部桥接；企业版保留；"站点适配速度 vs 远程代码限制"一行已规定"只给包内已有适配器提供签名、限域的选择器或字段映射数据，以及关闭已存在能力的开关"。本文是对这一条的展开与落地设计。

## 3. 需求拆解

"多版本插件 + 按需下发工作流"实际包含四个不同的需求，可行性差异很大：

| 编号 | 需求 | 本质 | 可行性 |
| --- | --- | --- | --- |
| R1 | 不同客户看到不同工作流目录（如只开通小红书与 Temu） | 数据门控 | **高**，纯数据 |
| R2 | 同一工作流灰度到新实现，部分账号走 v2、其余走 v1 | 在包内选实现 | **中**，需包内并存两版实现；只能在已发布版本之间切换 |
| R3 | 不发商店版本，直接给某客户上线全新工作流 | 下发新代码 | **MV3 公共渠道不可行**；企业受管渠道可缩短发版周期（自托管 CRX，[03 §3.3](03-release-updates.md)）但仍是"发新版"而非"拉代码" |
| R4 | 站点改版后不发版热修选择器、文案、阈值 | 数据热更新 | **中高**，条件是选择器包是声明式数据、签名、限域、可回落 |

## 4. MV3 边界与下发方式逐一判定

### 4.1 平台边界 **[平台规则]**

MV3 要求扩展的全部逻辑代码在包内：不得加载远程托管代码（`eval`、`new Function`、动态 `import(url)`、`importScripts(url)`、向页面注入从服务器获取的脚本串）。数据允许，但"数据"若实质上承载了可编程逻辑（表达式、脚本化 DSL、动作序列的图灵完备解释器），审核按最终行为判断，同样可能视为远程代码。参见 [03 §5.1](03-release-updates.md) 与 [总蓝图 §1](../extension-release-and-security-plan.md)。

### 4.2 可下发 / 不可下发清单

| 内容 | 归类 | 说明与约束 |
| --- | --- | --- |
| 目录条目的显隐、排序、名称、描述、图标 key | **可下发（数据）** | 仅能引用包内已有 `id`；未知 `id` 丢弃而不渲染 |
| 能力开关（某工作流是否可启动、是否允许 `live_send`） | **可下发（数据）** | 只允许"关闭或降级"包内已有能力，**不允许"开启包内不存在的能力"** |
| 额度与节律参数（私信/评论小时与日上限、间隔、活跃时段、冷却天数） | **可下发（数据）** | 设客户端硬上限（`outreach-policy.js` 内的常量作为天花板），服务端只能在天花板内调低或在天花板内调高 |
| 站点选择器、字段映射 | **可下发（声明式数据）** | JSON Schema 校验，值域限定为选择器字符串与字段名；无表达式、无条件分支、无循环；失败回落包内版本 |
| 提示词、话术模板、翻译文案 | **可下发（数据）** | 属数据；但**不得指挥工具调用序列**，且仍受 HITL 与出站白名单约束 |
| 工作流版本选择（`implVersion`） | **可下发（数据）** | 只在包内已并存的版本之间切换（R2） |
| 新的 JS / WASM 实现、动作脚本、可执行表达式 | **不可下发** | 违反 MV3；需发版 |
| 通过 Native Host 向扩展推送 JS 并注入页面 | **不可下发** | 绕过商店即等同远程代码，且 Host 通道在公共版已被剔除 |

### 4.3 看似可行但应排除的方案

| 方案 | 原理 | 判定 |
| --- | --- | --- |
| 动态 `import(url)` / `importScripts(url)` | 直接拉远程模块 | **违规**，扫描即报 |
| `chrome.userScripts.execute` 执行服务器下发代码 | 仓库 `lib/chrome.js` 已有 `USER_SCRIPT` 世界执行路径 | `userScripts` 的设计前提是"用户自己的脚本"；用它承载服务端下发的工作流等同远程代码，**且公共版已计划移除** `userScripts`（[总蓝图 §1](../extension-release-and-security-plan.md)）。企业版也不建议用作分发通道 |
| 沙箱页 / offscreen 文档里 `eval` 远程脚本 | MV3 `sandbox` 页允许 `eval`，意图绕开 CSP | 政策看行为不看 CSP 是否放行：远程拉取代码并执行仍是远程托管代码。**不采用** |
| 把工作流写成"可配置的动作序列 DSL"，由包内解释器逐步执行 | 看起来是数据 | 一旦 DSL 具备条件、循环、任意选择器与点击/输入组合，就是可编程逻辑；对"通用点击/填表"能力的下发尤其危险。**仅在步骤集有限、每步由包内强类型适配器实现、且服务端不能新增步骤类型时才可接受**，并仍需审核口径确认 **[待核实]** |
| 远程 iframe 承载工作流 UI | 页面由服务端渲染 | 对扩展来说是外部网页，不应被赋予扩展 API；若通过 `externally_connectable` 反向调用扩展，则引入新的受信面（见 [01 §5](01-privacy-compliance.md)）。不作为工作流分发方式 |
| 每个平台一个独立扩展（companion extension） | 用商店分发拆分 | 技术可行，见 §5 方案 C，但各扩展 ID、权限、存储互相隔离，维护成本高 |

## 5. 多版本方案对比

| 方案 | 做法 | 优点 | 缺点 | 适用 |
| --- | --- | --- | --- | --- |
| A. 单包全量 + 服务端能力门控 | 一个包含全部 flows 的包；服务端签发"能力清单"决定显隐与参数 | 发版一次、运行期灵活、与现有 worker 身份链路贴合 | 包内含全部实现，**不能靠门控保护代码**（可被解包阅读，见 [02](02-anti-theft-ip.md)）；权限与清单按并集申请，审核面最大 | **企业/受管渠道**（内部客户、私有化） |
| B. 构建风味多包 | 同一源码树按 flavor 裁剪出 public / enterprise / dev 三种包，各有独立扩展 ID、清单与更新渠道 | 公共包权限最小；敏感实现（`live_send`、跨境工作台）不进商店包；与总蓝图一致 | 需要构建脚本与目录白名单；多 ID 带来存储、授权、Native Host `allowed_origins`、`externally_connectable` 的多份配置 | **对外发布的主方案** |
| C. 主包 + 伴生扩展 | 例如"小红书获客"独立成一个扩展，与主扩展通过消息协作 | 单一用途清晰；按平台独立审核、独立上下架 | 跨扩展通信与身份绑定复杂；用户要装多个；每个扩展都要权限说明 | 仅当某平台的审核/合规风险需要与主产品隔离时 |
| D. 空壳 + 远程代码 | 包只含加载器，实现从服务端拉 | 灵活 | **MV3 不允许** | 排除 |

**推荐组合：B 作为包层、A 作为企业包内的运行期层。** 即：公共包（B 的最小风味）只带只读能力与服务端结构化字段；企业包按方案 A 在包内保留全量实现，由 `ai-agent-node` 能力清单决定对某账号开放什么。多版本并存（R2）只在企业包内做、并存的实现数量严格限制（建议每个工作流最多 2 个实现版本），超期删除旧版，避免包体与测试面膨胀。

## 6. 小红书（xiaohongshu）试点设计

### 6.1 为什么选它

- 单功能入口：`flows/catalog.js` 里小红书平台下只有 `xhs-lead-discovery`；`routes.js` 的 `XHS_FEATURES` 也只有一项，改动面小。
- 风险天然分级：`outreach-policy.js` 已有 `dry_run / prefill_only / live_send`，`realSendEnabled` 默认 `false`。[02 §4](02-anti-theft-ip.md) 已建议"商店构建不包含小红书真实发送"，公开包"停在把摘录交给服务端并展示返回的名单"。
- 与 [多账号设计稿](../xiaohongshu-multi-account-design.md) 同轴：多账号方案的 `accounts.json`（`slot`、`role`、`riskTier`、`realSendEnabled`、`ipGroup`）本质上就是**按账号下发的能力与限额**，应由服务端权威持有，而不是只躺在本机文件里。

### 6.2 分级与归属

| 能力 | 公共风味 | 企业风味 | 能力键（**[假设]** 命名） |
| --- | --- | --- | --- |
| 当前页笔记摘录并展示（只读） | 开放 | 开放 | `xhs.read.extract` |
| 关键词话题搜索与线索评分 | 服务端处理，字段返回 | 包内评分 + 服务端参数 | `xhs.lead.discover` |
| 评论/私信预填（`prefill_only`） | 不含 | 按账号开通 | `xhs.outreach.prefill` |
| 真实发送（`live_send`） | **不含，代码不进包** | 按账号、按额度开通，默认关 | `xhs.outreach.live_send` |
| 多账号槽位（`accountSlot`）与角色（`collector` / `outreach`） | 不含 | 服务端分配 | `xhs.fleet.slot` |

注意：公共风味"不含"指**构建时剔除实现**，而不是运行期隐藏。运行期门控仅在企业风味内起作用。

### 6.3 参数与上限

建议客户端保留硬天花板，服务端下发值取 `min(服务端值, 客户端天花板)`：

- 额度档位沿用 `conservative / standard / pro`；服务端按账号年龄与认证状态指定档位，客户端拒绝"高于账号被指定档位"的本地改动。
- `realSendEnabled` 只能由服务端能力清单置 `true`；本地设置页只能再向下收紧。
- 全局触达去重与冷却台账（设计稿的 `global-ledger`）需要多账号共享，**这是多账号场景下服务端权威台账最有价值的地方**，见 §7.6。

## 7. 联动 ai-agent-node：账号 / 能力 / 白名单管控架构

### 7.1 现有身份链路（可复用的部分）

```text
工作台页（allinone.uban360.com/ai-shop-cross-country）
  ├─ platform-account-marker.js ──读 identify Cookie + getUserInfo──▶ {userId, tenantId, identify}
  └─ 扩展 SW：worker.js
       ├─ pair   (配对码 → token + deviceId)
       ├─ device-scope (服务端 scope) ──与浏览器 scope 三项比对──▶ matchesPlatformAccountScope
       └─ next / renew / complete / progress  (lease 机制 + 固定 action 分发)
```

**[仓库事实]** 令牌放请求体（`gatewayWorkerBody`）；路径限定 `/aipaas-cgw/ai-agent-node/api/worker/<route>`；`device-scope` 的比对在 `worker.js` 中，不一致则拒绝并提示重新配对；令牌格式只做 24–700 位字符集的宽松校验（[02 §1](02-anti-theft-ip.md) 已指出这一点）。

### 7.2 目标架构

```mermaid
flowchart LR
  subgraph Ext["PageLens 企业包"]
    CAT["workflow-catalog.js 渲染层"]
    VER["能力清单校验器（包内公钥）"]
    GATE["能力门 + 参数夹紧"]
    IMPL["包内 flows 实现"]
  end
  subgraph Node["ai-agent-node（能力签发方）"]
    ID["账号/租户/设备 绑定"]
    ENT["Entitlement 服务：能力与配额"]
    WL["白名单服务：站点/媒体源/动作/扩展ID"]
    AUD["审计与熔断"]
  end
  CAT --> GATE
  GATE --> IMPL
  VER --> GATE
  ID --> ENT
  ENT --> WL
  Ext -- "device-scope / capabilities（HTTPS，同源网关）" --> Node
  Node -- "签名能力清单 JWS + 版本 + 过期" --> VER
  GATE -. "用量/拒绝事件" .-> AUD
```

三个核心对象：

1. **账号模型**：`tenant → user → device → browserSlot`。`deviceId` 已存在；`browserSlot` 对应多账号设计里的 `accountSlot`，需要在配对时由用户选择或服务端分配，并同样与扩展 ID 绑定（多 Profile 加载同一扩展目录时扩展 ID 相同，见设计稿 §3，所以槽位**不能**只靠扩展 ID 区分）。
2. **能力清单（Capability Manifest）**：服务端签发、客户端验签的 JSON，按 `(tenantId, userId, deviceId, slot)` 生成。
3. **白名单集合**：服务端权威的"允许的站点来源、媒体源、动作、扩展 ID"，随能力清单一同下发并带版本号。

### 7.3 能力清单格式（**[假设]** 草案）

```json
{
  "schema": 1,
  "issuedAt": "2026-12-08T07:00:00Z",
  "expiresAt": "2026-12-09T07:00:00Z",
  "serial": 1042,
  "subject": { "tenantId": "t-1", "userId": "u-9", "deviceId": "d-3", "slot": "xhs-02", "edition": "0-6" },
  "client": { "minExtensionVersion": "0.13.0", "extensionIds": ["<企业 ID>"] },
  "workflows": [
    { "platform": "xiaohongshu", "id": "xhs-lead-discovery", "implVersion": 1,
      "enabled": true, "visible": true,
      "capabilities": ["xhs.read.extract", "xhs.lead.discover", "xhs.outreach.prefill"],
      "params": { "tier": "conservative", "realSendEnabled": false,
                  "dmDailyCap": 5, "commentDailyCap": 15 } }
  ],
  "allow": {
    "pageOrigins": ["https://www.xiaohongshu.com"],
    "mediaOrigins": ["https://ci.xiaohongshu.com"],
    "actions": ["collect", "daily_operations"]
  },
  "sig": "<Ed25519 / JWS>"
}
```

校验规则（客户端）：

- 验签：包内内置公钥，支持**多把公钥与 `kid`** 以便轮换；签名覆盖全部字段。
- 绑定：`subject` 与当前 `device-scope` 返回及浏览器工作台身份一致，否则整体作废。
- 新鲜度：`expiresAt` 未过期；`serial` 不得小于本地已接受的最大值（防回滚到更宽松的旧清单）。
- 夹紧：`workflows[*].id` 必须在 `launchWorkflowFeature` 的包内映射表内，否则忽略；`params` 值一律被包内天花板夹紧；`allow.*` 只能**收窄**包内静态白名单，不能放宽到包内常量之外。
- 失败策略：验签失败或缺失时，**回落到最严格的本地默认**（企业包的"离线最小集"，见 §7.5），而不是回落到全开。

### 7.4 白名单的分层与权威来源

| 层 | 作用 | 权威方 | 能否远程变更 |
| --- | --- | --- | --- |
| 清单层（manifest） | `host_permissions`、内容脚本匹配、`externally_connectable` | 商店签名包 | **不可**，只能发版 |
| 包内常量层 | `isXiaohongshuUrl`、`outreach-policy.js` 天花板、`task.js` 动作集合、`CGW_NODE_PATH`、`WORKER_ROUTES` | 代码 | 不可 |
| 服务端下发层 | `allow.pageOrigins / mediaOrigins / actions`、额度、能力开关 | `ai-agent-node` | **可，且只能收窄** |
| 用户/管理员本地层 | `optional_host_permissions` 授权、设置页收紧 | 用户 | 可，只能再收窄 |

生效规则：**有效白名单 = 清单层 ∩ 包内常量层 ∩ 服务端下发层 ∩ 用户授权层**。任何一层缺失视为空集，不是全集。这一"只收窄不放宽"的单调性是通过 MV3 审核与安全评审的关键：服务端能关停功能，但不能让扩展访问包内本不具备的站点或动作。

### 7.5 获取、缓存与离线策略

- **获取时机**：配对成功后、`device-scope` 校验通过后、每次 `renew` 周期内同时拉取（可挂在 `alarms` 的 `pagelens.crossBorderWorker` 周期上，避免新增常驻轮询）。
- **同源与通道**：沿用同源网关与"令牌放请求体"的约定，不在 URL 上携带任何标识，避免网关日志泄露；是否需要经打开的工作台标签代理请求，沿用现有 `createWorkerFetcher` 逻辑。
- **缓存**：存 `chrome.storage.local`（仅为已验签的清单与 `serial`）；令牌与清单分开存放，令牌的存放问题见 [01](01-privacy-compliance.md)。
- **离线宽限**：清单过期后，进入"宽限期"（建议 24 小时，可由清单字段指定上限）：已启动的任务可收尾，**禁止新增 `live_send` 与高影响写入**；宽限期后回落到离线最小集（只读功能）。
- **撤销**：`serial` 升高即可替代旧清单；紧急熔断通过缩短 `expiresAt` + 服务端拒绝 `next` 派单双重生效。

### 7.6 服务端强制点（不能只靠客户端）

客户端门控可被改包绕过（[02 §1](02-anti-theft-ip.md)）。凡是影响账号安全或成本的能力，服务端必须独立执行：

1. **派单端**：`next` 只派发当前清单允许的 `action`；`complete` 校验 `lease` 与能力一致，`lease` 单次核销并与账号而非可复制的 Bearer 绑定（[02 §3 建议](02-anti-theft-ip.md)）。
2. **模型代理端**：`/api/model-proxy/v1` 按租户/账号计量与限速；目前它使用 Cookie 代理，身份是浏览器工作台登录态，与派单令牌是**两套凭据**。建议统一由同一能力清单的 `subject` 驱动配额，避免"派单被限、模型通道不受限"。
3. **触达台账**：多账号的全局去重与冷却台账由服务端持有（`xhs.fleet.slot`），客户端 `pagelens.xhs.outreachLedger.v1` 退化为本地缓存与离线兜底。
4. **审计**：记录 `(subject, capability, action, 结果, 清单 serial)`，且**不上传页面内容**；这与公共版 BYOK、企业版结构化字段的隐私口径一致（[01](01-privacy-compliance.md)）。

### 7.7 账号生命周期联动

| 事件 | 服务端动作 | 客户端表现 |
| --- | --- | --- |
| 新设备配对 | 绑定 `deviceId`，创建默认槽位，签发最小能力清单 | 目录只出现已开通项 |
| 开通/升级套餐 | 提升 `serial` 并扩充 `workflows` | 下一个 `renew` 周期可见，无需发版 |
| 账号风控告警（如小红书连续异常） | 将对应 `slot` 的 `live_send` 与 `outreach.*` 置关，必要时按 `ipGroup` 联动熔断（对应设计稿"同 IP 组联动熔断"） | 下一次拉取即降级；进行中任务进入宽限收尾 |
| 设备下线/换机 | 作废 `deviceId` 令牌与清单 | 旧机回落最小集或提示重新配对 |
| 租户停用 | `device-scope` 返回失败 | 与现有"账号不一致→重新配对"一致，提示用户 |

## 8. `workflow-catalog.js` 的改造设计

**目标**：让 `extension/sidepanel/workflow-catalog.js` 与 `extension/sidepanel/workflow-shortcuts.js` 的目录来源从"静态常量"变为"静态常量 ∩ 已验签能力清单"，且不改变默认行为。

### 8.1 分层

| 层 | 内容 | 来源 |
| --- | --- | --- |
| 描述层 | `flows/catalog.js` 现有的平台与功能条目，补充 `implVersions`、`requires`（能力键）、`minContractVersion` 字段 | 包内，随版本 |
| 绑定层 | `launchWorkflowFeature` 的 `id → handler` 映射表（包内白名单） | 包内 |
| 覆盖层 | 已验签能力清单中的 `workflows[*]`：`visible / enabled / 名称与描述覆盖 / 顺序 / implVersion / params` | 服务端 |
| 合成函数 | `resolveCatalog(static, manifest)`：纯函数，输入两者，输出渲染用目录 | 包内，易单测 |

### 8.2 合成规则

1. 以包内描述层为底；覆盖层只能对底中存在的 `(platform, id)` 起作用。
2. 缺省（无清单）时：**公共风味**返回完整静态目录的公共子集；**企业风味**返回"离线最小集"，不返回全量。
3. `launchWorkflowFeature` 当前对未命中的 `id` 回落到 `openTemuOperations` / `openMarketing`。改造时应改为：**只有在静态目录中登记的 `id` 才允许回落**，其余抛出"暂时无法打开此工作流"，防止覆盖层或快捷入口制造出可触发回落分支的 `id`。
4. `enabled === false` 与 `visible === false` 区分：前者显示但置灰并给出原因（如"需升级套餐"），后者不显示。
5. `workflow-shortcuts.js` 的 `shortcutsForPage` 结果必须经过同一合成函数过滤；建议把"目录消费"收敛到单一入口函数，避免两处各自过滤。

### 8.3 测试与回归

- 复用 `extension/tools/test_workflow_catalog.mjs` 的目录测试，新增：未验签清单被忽略、`serial` 回退被拒、未知 `id` 被丢弃、覆盖层不能开启包内不存在的功能、无清单时的默认集、快捷入口与目录一致。
- 按 [AGENTS.md](../../AGENTS.md) 约定，入口或契约移动时同步更新 [功能地图](../feature-map.md) 对应行。
- 对 `sidepanel/` 交互部分使用现有 Bombadil 流程测试（`test_bombadil_flows.mjs`）验证"目录随清单变化"。

## 9. 多版本与兼容性

| 维度 | 机制 | 约束 |
| --- | --- | --- |
| 扩展版本 | `client.minExtensionVersion`；低于下限的客户端只显示升级提示 | 需在 `onInstalled` 之外提供"升级检查"（[03 §5.4](03-release-updates.md)：`onUpdateAvailable`） |
| 清单契约版本 | `schema` 字段；客户端不认识更高 `schema` 时回落最小集 | 契约只增不改字段语义 |
| 工作流实现版本 | `implVersion` 在包内并存的版本间切换 | 每工作流最多 2 个实现；旧版随版本删除；灰度按 `slot / tenant` 哈希而不是随机，保证可复现 |
| 服务端兼容 | `ai-agent-node` 同时服务多个扩展版本 | 老版本客户端不认识的能力键被忽略；服务端不得假设所有客户端都已升级 |
| 回滚 | 清单回滚靠提高 `serial` 重发上一内容；包回滚按 [03 §4.4](03-release-updates.md) | 不能用降低 `serial` 回滚 |
| 灰度 | 先发包（含新实现但默认关）→ 再用清单按租户逐步开启 | 把"代码到达"与"功能开启"解耦，是本方案最大的运营收益 |

## 10. 合规与审核风险

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 被判远程代码 | 清单若演化成脚本化 DSL | §4.2 限定值域；§7.3 校验器只接受固定字段；评审门禁：新增清单字段需过"是否承载逻辑"检查 |
| 权限并集 | 企业包按 A 方案保留全量实现，权限面大 | 公共包不含；企业包走受管渠道（[03 §3.3](03-release-updates.md)）并用管理员策略约束站点 |
| 单一用途 | 同一包出现跨境运营、获客、仓储等多主题 | 公共版只保留阅读与总结；多主题仅出现在企业包 |
| 隐私 | 能力清单与审计引入新的数据接收方 | 只传 `subject` 与能力事件，不传页面内容；纳入隐私声明与保留期（[01](01-privacy-compliance.md)） |
| 可被绕过 | 客户端门控可被改包 | §7.6 服务端强制；高影响能力的实现不进公共包 |
| 签名私钥泄露 | 能力签发依赖私钥 | HSM/KMS 保管、多 `kid` 轮换、吊销列表随清单下发 |
| 重放与回滚 | 旧清单更宽松 | `serial` 单调 + `expiresAt` |
| `EDITION = '0-6'` 硬编码 | 多版本下会限制 `device-scope` 比对 | 参数化为清单 `subject.edition`，并保留对旧值的兼容 |
| Cookie 代理 | 企业版依赖 Cookie 读取 | 总蓝图已要求限定为管理员允许的同源 HTTPS 代理；公共版剔除 |

## 11. 落地路线

| 阶段 | 内容 | 产出 | 依赖 |
| --- | --- | --- | --- |
| P0（设计冻结） | 与后端确认 `ai-agent-node` 现有 `device-scope` 返回、令牌与 `lease` 语义；冻结能力键命名与清单 `schema` | 接口对照表、清单 JSON Schema | 后端 |
| P1（纯数据门控） | 实现 `resolveCatalog` 合成函数、清单验签与 `serial` 校验；收紧 `launchWorkflowFeature` 的回落；目录与快捷入口统一消费 | `workflow-catalog.js`、`flows/catalog.js` 改动与测试 | P0 |
| P2（小红书试点） | `xhs-lead-discovery` 的 `params`（档位、`realSendEnabled`、额度）由清单夹紧；公共/企业风味剔除边界 | 小红书试点上线，保持 `realSendEnabled` 默认关 | P1，构建脚本（[03 §4.2](03-release-updates.md)） |
| P3（服务端强制与账号槽位） | `next / complete` 按能力校验；全局触达台账上服务端；`slot` 分配与 `ipGroup` 熔断 | 多账号方案一期 | 后端、多账号设计稿 |
| P4（选择器包） | 声明式选择器/字段映射数据 + 签名 + 回落（R4） | 站点改版不发版热修 | P1 的验签与 `serial` |
| P5（可选） | 包内双实现灰度（R2）；是否拆伴生扩展（方案 C）再评估 | — | P1–P3 稳定后 |

**不做**：远程 JS/WASM、动作 DSL 通用化、用 Native Host 绕过商店推送代码、把运行期开关当作公共包与企业包的区分手段。

## 12. 待核实清单

1. `ai-agent-node` 当前是否已有能力/套餐/租户配额的数据模型，`device-scope` 的完整响应字段 **[待核实]**。
2. 网关层对请求体令牌的日志与保留策略；能力清单是否可走同一路径 **[待核实]**。
3. 清单签名算法与密钥托管方案（Ed25519 / JWS）及客户端公钥轮换流程 **[待核实]**。
4. 企业受管渠道下，管理员策略能否同时钉住扩展 ID 与最小版本，以保证清单 `client.extensionIds` 有意义 **[待核实]**。
5. 商店审核对"服务端下发的声明式选择器与参数"的容忍度，需用私有测试渠道的真实审核结果确认 **[待核实]**。
6. 模型代理（Cookie）与派单（配对令牌）凭据是否统一为一条身份链路 **[待核实]**。
7. 多 Profile 同一扩展 ID 下 `slot` 的绑定方式（配对时输入、Profile 级配置、还是指纹浏览器环境变量）；与 Native Host 的 `agent-inbox/accounts/<slot>` 路由如何对应 **[待核实]**。
8. 小红书平台条款对自动化触达的约束，以及企业版是否需要额外的用户确认与审计留存 **[待核实]**。
9. `workflow-shortcuts.js` 与 Hub 派单入口等其他目录消费点是否还有遗漏，需在 P1 前逐一排查 **[待核实]**。

## 13. 与其他分册的联动

- [01 隐私与权限](01-privacy-compliance.md)：能力清单与审计引入的新数据流、令牌存放与工作台通道信任面。
- [02 防逆向与商业授权](02-anti-theft-ip.md)：客户端门控不可信，服务端强制点与"高影响实现不进公共包"的依据。
- [03 发布与更新](03-release-updates.md)：MV3 热更新边界、分渠道 ID、`onUpdateAvailable` 与灰度。
- [发布总蓝图](../extension-release-and-security-plan.md)：公共/企业/开发三风味与"只收窄不放宽"的总原则。
- [小红书多账号设计](../xiaohongshu-multi-account-design.md)：账号槽位、角色、台账与同 IP 组熔断，是本文 §6、§7 的主要需求来源。
