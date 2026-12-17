# PageLens 对外发布与 ai-agent-node 联动总蓝图（Wave 1–3）

**首发裁决。** 从同一源码树构建独立的 PageLens 公共版，单一用途是「在侧栏阅读、总结和追问用户主动选定的网页与支持的在线 PDF」。用户自配 API Key，扩展直连其选定的 HTTPS 模型端点。会话与剪藏本地保存。Chrome Web Store（CWS）先用同一条目的私有受邀测试验证安装和升级，再转公开。卖家自动化、外部控制、Native Host 和商业工作流走独立企业渠道。公开首发可以独立于后端和宿主的建设完成。

**企业版裁决。** 从同一源码树独立签名和分发企业包。浏览器操作由随包发布的固定适配器执行。`ai-agent-node` 负责账号准入、设备与槽位绑定、能力签发、声明式配置选版、服务端执行校验和撤销。按需下发只覆盖包内已登记的能力和实现版本，新增流程、动作或权限由各渠道发新版。

**ZIP 动态轨裁决。** 每次开始工作流时在线选版，仅在内容摘要变化或本地载荷缺失时取回签名 JSON，由包内适配器执行。ZIP 用于解包试点，正式企业部署使用受管签名 CRX3。`ai-agent-node` 在 `/ops` 增设工作流发布入口，管理版本、授权、灰度和撤回。

前五份分册基于任务快照 `ad9822a93b9a481ec844c5fce49a4ddac6c70d4d`。Wave 3 分册在 `9b9123eb2c2406f5bac9bfa25bed9168d536f9dc` 任务快照上衔接既有设计。两轮研究沿用 PageLens 产品代码 `ad03c284c089a5ab68abfd2baf48add8a4e3e37d`，清单为 MV3 `0.12.1`，显示名为 `chrome-auto-agent`。节点侧事实来自 `ai-agent-node` 修订 `09cfab344ce6`。能力清单、ZIP 运行时和发布平台均为拟实施方案，放行证据见第 10 节。 [功能地图](feature-map.md) · [当前清单](../extension/manifest.json)

- [01 隐私、权限与商店合规](release-research/01-privacy-compliance.md)
- [02 防逆向、商业授权与知识产权](release-research/02-anti-theft-ip.md)
- [03 发布渠道、更新与 Native Host](release-research/03-release-updates.md)
- [04 多版本工作流与按需下发](release-research/04-dynamic-workflow-delivery.md)
- [05 ai-agent-node 账号、能力与白名单](release-research/05-ai-agent-node-governance.md)
- [06 ZIP 壳动态工作流运行时](release-research/06-zip-dynamic-workflow-runtime.md)
- [07 ai-agent-node 工作流发布平台](release-research/07-ai-agent-node-workflow-platform.md)

## 1. 跨维度裁决

| 冲突 | 统一方案 | 代价与上线条件 |
| --- | --- | --- |
| 完整功能 vs 安装警告和单一用途 | 公共版去掉 `debugger`、`userScripts` 和通用浏览器写工具。企业版仅在确需可信输入的构建中把 `debugger` 声明为必需权限，明确提示附加目标与调试横幅。 | Chrome 明确禁止将 `debugger` 声明为可选权限。设置开关也无法消除安装警告。公开包提交前用实机确认可在无 CDP 条件下完成网页和在线 PDF 阅读。 [权限 API](https://developer.chrome.com/docs/extensions/reference/api/permissions) · [商店质量政策](https://developer.chrome.com/docs/webstore/program-policies/quality-guidelines) |
| 兼容旧模型登录 vs 凭据安全 | 公共版在构建时剔除 Cookie 代理、Cookie 工具和相应 DNR 权限。企业版把代理限定为管理员允许的同源 HTTPS 模型代理。缺少授权、声明式规则失败或目标发生重定向时终止请求。 | 使用已有 Cookie 模型的用户需改用 API Key 或企业版。当前开发与企业清单已将 `declarativeNetRequestWithHostAccess` 列为安装期权限；Cookie 代理对跨源目标无论是否具备 DNR 均先校验目标主机权限，DNR 会话规则按精确 `regexFilter`（`isUrlFilterCaseSensitive: true`）与扩展 `initiatorDomains` 约束注入 `Cookie` 头；无 DNR API 或规则安装失败时，同源依赖浏览器 `credentials: "include"`，跨源仅允许本地回环地址（`127.0.0.1` / `localhost` / `[::1]`）使用开发回退头 `X-Forwarded-Cookie`，远程跨源目标直接中止请求。 [权限实现](../extension/lib/optional-permissions.js) · [Cookie 代理](../extension/lib/cookie-proxy.js) |
| 更新方便 vs 权限隔离 | CWS、Edge、受管企业各记录实际条目 ID 和签名来源，开发版独立。面向受邀测试者和正式用户的 CWS 发行共用同一个低权限条目。 | 各 ID 的存储、同意记录和站点授权独立。开发测试可用商店公钥复现条目 ID，限隔离测试 Profile。清单 `key` 是公开信息，签名私钥由渠道各自保管。 [清单 key](https://developer.chrome.com/docs/extensions/reference/manifest/key) · [商店可见性](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution) |
| 保住策略 vs 云端新增数据处理 | 公共首发采用 BYOK 直连。后续付费策略留在服务端，只处理产品所需的结构化字段。卖家类目、报价、双语和 SKU 推断由企业 API 返回字段建议，本地构建负责已审核的固定表单流程。 | 把策略搬到服务端会新增接收方，启用前需落实区域、处理方、保留期和用户告知。历史上已经按 Apache-2.0 分发的策略仍可按原许可使用。 [Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use) · [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0.html) |
| 站点适配与能力发布 | 扩展执行逻辑随渠道签名版本发布。企业包可接受签名的能力配置，在固定适配器支持的参数域内按账号配置目录、启停和版本。 | 服务端载荷限定为数据，审批时逐字段核对其消费者。分册中的步骤 JSON、PTC 程序、表达式及可指挥工具的提示词均排除在下发契约外。 [MV3 附加要求](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements) |
| 每次选版与整包更新 | ZIP 动态轨每次启动向节点查询当前授权与发行版本，按摘要复用已验签的数据。壳版本、权限与动作表随包发布。 | 在线写入依赖网关、节点与权威授权的可用性。解包试点手动换壳，企业量产由受管 CRX 更新。 [ZIP 运行时](release-research/06-zip-dynamic-workflow-runtime.md) |
| 首发观察与故障恢复 vs 商店能力 | 用 CWS Private／Trusted testers 做首轮受控试用，确认后改 Public。首发后的故障按影响熔断或向前修复，已有良好上一版时可走 CWS 回滚。 | Unlisted 允许持链接者安装。当前官方百分比放量适用于已上架条目的后续更新且超过 10,000 名七日活跃用户。后台回滚以更高版本号重发上一版，客户端仍经常规更新周期收到。 [可见性](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution) · [放量](https://developer.chrome.com/docs/webstore/update/) · [回滚](https://developer.chrome.com/docs/webstore/rollback) |

工作台的 localhost 匹配也需校正。Chrome 的扩展匹配模式省略端口时默认匹配任意端口。现有工作台桥的 `3012` 检查来自应用代码，不能从清单推断本地入口失效。企业候选包需分别实测生产源、正确本地端口和错误端口。公共构建直接移除工作台内容脚本、`externally_connectable` 条目与接收器。 [Chrome 匹配模式](https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns) · [工作台发送方校验](../extension/integrations/cross-border/platform-account-bridge.js)

## 2. 渠道、权限与运行边界

| 渠道 | 功能边界 | 安装与更新 |
| --- | --- | --- |
| Chrome 公共版 | 侧栏和独立标签页提问、当前网页及支持的在线 PDF 摘要、选区提问、会话历史和手动剪藏。网页选择与请求受用户控制。截图、视频同传、后台研究代理列入后续独立验收。 | CWS 同一 ID 私有测试后转公开。新版本由 CWS 签发和分发。 |
| Edge 公共版 | 沿用 Chrome 公共版功能与权限契约。基于同一构建配方生成候选产物。 | Chrome 上线稳定后，独立验证 Edge 的侧栏、权限、模型直连、PDF 和升级，再提交 Partner Center。记录商店实际 ID。 [Microsoft 移植指南](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/port-chrome-extension) |
| 受管企业版 | 已签约的卖家工作流、受限外部控制、必要时的可信输入与独立 Native Host。管理员策略和用户确认共同限制站点、账号、数据出口和高影响操作。 | 用独立签名 ID 和受管浏览器策略试点，自托管 CRX3 及 HTTPS 更新清单。测试实际客户管理策略。普通 Windows/macOS Chrome 用户走商店渠道。 [Chrome 分发机制](https://developer.chrome.com/docs/extensions/how-to/distribute) |
| ZIP 壳试点 | 在隔离 Profile 验证企业固定运行时、签名配置及在线选版。按试点渠道配对并使用独立授权。 | 在开发者模式解压加载，记录实际扩展 ID、壳版本和 ZIP 摘要，升级时手动换壳并复核配对。 [ZIP 运行时](release-research/06-zip-dynamic-workflow-runtime.md) · [Chrome 分发机制](https://developer.chrome.com/docs/extensions/how-to/distribute) |
| 开发版 | 源码热修、解包加载、本地 Inbox 和定向开发更新。 | 源码 checkout 和开发 ID。`pagelens-dev-update.mjs` 仅服务本地开发，现有扩展端要求 `installType === "development"`。 [开发更新脚本](../tools/pagelens-dev-update.mjs) · [扩展端门禁](../extension/lib/agent/inbox-development.js) |

公开版安装权限的候选集为 `activeTab`、`sidePanel`、`storage`、`scripting`、`contextMenus`，每项对应实测入口。提交包采用最小清单，若某条路径需要额外 API，先完成依赖和权限理由的核验。安装阶段无主机授权，`optional_host_permissions` 的候选范围为 `https://*/*`。优先沿用工具栏点击或右键所授予的 `activeTab` 临时访问。侧栏打开后切换站点、直接从侧栏读取页面或访问模型端点时，按用户手势申请所需 HTTPS 站点权限。已知来源直接用已授权的标签信息，只有确需读取未授予来源的标签 URL 时才考虑可选 `tabs`。在读取和出站前分别核验授权、本轮绑定的页面与实际模型源。 [activeTab 语义](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) · [当前标签实现](../extension/sidepanel/tab-context.js) · [商店最小权限](https://developer.chrome.com/docs/webstore/program-policies/permissions)

**开发版与企业包采用方案 A。** 当前解包开发树、`full` 与 `merchant` 企业包统一以 [工作流主机权限](../extension/lib/workflow-host-permissions.js) 为单一事实源，把 57 条固定工作流 `host_permissions` 放进安装期授权：核心工作流 32 域、TikTok 精细 6 域、Amazon 19 域。模式只接受合法 MV3 https 匹配（无端口、无 TLD 通配、无标签内通配）。`<all_urls>`、`http://*/*`、`https://*/*` 与 `file://*/*` 只留在 `optional_host_permissions`，不进入安装期 `host_permissions`。源码清单不预授 `http://127.0.0.1/*` 与 `http://localhost/*`，避免扩大回环暴露面。`declarativeNetRequestWithHostAccess` 从可选权限提升为安装期 `permissions`。企业打包再把 `ENTERPRISE_ELEVATED_PERMISSIONS`（`cookies`、`nativeMessaging`、`tabs`、`declarativeNetRequestWithHostAccess`）升入安装期权限，并按 `baseUrl`、工作台与网关 origin 合并动态主机匹配；省略 `baseUrl` 且源清单没有 `host_permissions` 的极简夹具不注入主机权限。若未来单独发行公开低权限 CWS 阅读版，在构建期按上一段候选集裁剪，不把这 57 条工作流域带进商店阅读包。 [清单](../extension/manifest.json) · [企业打包](../scripts/build-enterprise-zip.mjs) · [权限实现](../extension/lib/optional-permissions.js)

**端口剥离。** 向 Chrome 申请站点权限时使用无端口模式。`hostPatternFromUrl` 取 `hostname`（IPv6 补方括号）再拼 `/*`，例如 `https://example.com:8443/a` 申请 `https://example.com/*`，`https://10.2.31.12:21006/aipaas-cgw` 申请 `https://10.2.31.12/*`，`http://[::1]:8811/v1` 申请 `http://[::1]/*`。带端口的 origin pattern 视为非法。Chrome 匹配模式省略端口时匹配任意端口，因此剥离后的授权覆盖同一主机的非默认端口；工作台桥里的端口检查仍属于应用代码，不能从清单反推本地入口失效。网页采集在跨源重定向之后、注入之前，按落地 origin 再查一次权限。

**activeTab 优先。** 注入前先静默检查持久主机权限。若未授予，且当前标签 `tab.active === true`、未持有全局 `tabs`、但 `chrome.tabs.get` 已返回非空 `tab.url`，则先直接 `scripting.executeScript`：成功即视为本轮 `activeTab` 临时访问，不再弹出重复的站点授权。仅当注入因缺少主机权限被拒绝时，才回落交互申请并返回 `PAGE_ACCESS_DENIED`。已持有 `tabs` 因而能看见网址、但站点仍被扣留时，禁止试注入。非活动标签同样直接走主机权限申请。 [注入实现](../extension/lib/chrome.js)

**最小站点权限。** 未列入安装期 57 域的站点仍按需申请，不借机申请全局 `tabs`。读不到当前标签地址时，侧栏只调用 `chrome.permissions.addHostAccessRequest({ tabId })`，不带 origin pattern，也不申请 `<all_urls>`；状态写在 `#workflow-shortcut-status`，引导用户在 Chrome 工具栏允许当前网站。用户允许后，`chrome.permissions.onAdded` 调用 `refreshTab()` 再读当前页。当时已经有网址的，直接走交互式读取，不再发这次申请。需要明确主机时，`addHostAccessRequest` 另带去掉端口的 pattern，例如 `https://www.zhihu.com/*`。 [快捷入口](../extension/sidepanel/workflow-shortcuts.js) · [权限实现](../extension/lib/optional-permissions.js)

公共构建剔除卖家登录和密码接收、真实触达、开放式脚本执行、开发重载、PTC、跨境工作台、Agent Hub、外部桥接、Langfuse/JEV 和本机命令。清单设置 `incognito: "not_allowed"`。无权限、PDF 无法读取或页面受限时给可理解的原因，并支持用户手动粘贴文本。公共版工具结果仅用于阅读和呈现，网页与模型输出都作为不可信输入处理。 [无痕清单选项](https://developer.chrome.com/docs/extensions/reference/manifest/incognito)

## 3. 数据流与发布前隐私契约

```mermaid
flowchart LR
  P["用户选定的网页或在线 PDF"] --> X["公共扩展，包内读取与侧栏"]
  X --> L["扩展本地会话与剪藏"]
  X -->|"确认内容与接收方后发送"| M["用户选定的 HTTPS 模型端点"]
  S["Chrome Web Store"] -->|"签名版本更新"| X
  G["受管渠道，独立签名 CRX"] --> E["企业扩展，包内适配器"]
  Z["ZIP 解包试点，隔离 Profile"] --> E
  E -->|"配对后请求能力、领单与续租"| C["ai-agent-node 企业控制面，身份、能力、配额与租约"]
  C -->|"签名配置及任务数据"| E
  O["/ops 工作流发布"] -->|"审核、发布、灰度与撤回"| R["工作流发布域与 PostgreSQL"]
  C -->|"按权威授权和壳版本选版"| R
  E -->|"启动前选版，按摘要取载荷"| C
  E -->|"已授权任务的必要字段"| B["商业策略 API"]
  B -->|"结构化建议"| E
  E -->|"明确允许的本机操作"| N["独立签名的 Native Host"]
```

| 数据 | 公共首发约定 | 验收证据 |
| --- | --- | --- |
| 问题、选区、正文、PDF 文本和当轮历史 | 用户发送前展示将发送的数据种类、当前绑定页和模型目标源，可解除页面绑定。首次将数据交给该服务时显著告知并明确确认。更换目的源或新增数据种类时使旧同意失效。 | 用隔离 Profile 和两个可记录请求的测试端点核对请求体。拒绝、撤权、页面绑定失效或未确认的新目标应在出站前阻断。模型源返回跨源重定向时，重定向目标应收到零请求。 |
| 模型 API Key 与服务配置 | Key 仅用于已确认目标的认证头。默认仅存本次浏览器会话，持久保存由用户选择，界面披露本地扩展存储的保护边界。配置删除同步清理对应凭据。模型请求校验 HTTPS 目的地，只携带所选 Key，排除浏览器登录 Cookie 与自动跨源重定向。 | 检查真实请求头、日志和导出。验证安装后空配置、重新打开浏览器、删除配置和切换供应商。 |
| 会话、剪藏与日志 | 会话和剪藏留在本地，提供可发现的删除与导出。调试日志只保留故障定位所需的本地字段，移除凭据、页面正文和请求体。首发从商店指标和受邀测试回收可靠性信号。 | 重启后验证保留与删除。用含测试凭据的会话检查日志与导出。验证清除后升级不会从旧键恢复数据。 |
| 企业字段、账号与诊断 | 商业 API 按操作列出字段和接收方。卖家密码和网站 Cookie 留在各自授权的本机上下文，账号认证优先走商家官方登录。在确需同源代理的例外中，Cookie 仅发给其所属服务，工具回执和模型上下文中排除 Cookie 值。内容留存、审计元数据和访问控制按各租户适用范围确定。 | 用测试租户验证授权前零业务出站、租户隔离、删除和到期清理。模拟无 DNR 权限、规则失败与重定向，目标端都收不到凭据。 |
| ZIP 选版与发布审计 | 运行请求使用配对作用域、壳版本、流程 ID 和已有摘要。发布操作审计记录操作者、版本、摘要、变更和结果，运行遥测仅有版本、作用域、结果码及必要时间戳。 | 核对持久化数据、网关和追踪日志中无正文、Cookie、配对令牌或签名私钥，验证按租户限制可见范围及按期清理。 |

上架前在官网及商店页面显著披露数据的收集、使用和共享，同时在产品内首次出站前完成明确同意。许可链路包含站点授权和向指定服务发送内容的产品内同意。商店隐私表、权限理由、稳定隐私政策 URL、Limited Use 声明、包内流程与审核演示须和实测请求一致。数据实践有变更时显著告知已安装用户，涉及新接收方或新用途时按新流程取得同意。运营主体、上线地区、模型供应商条款和适用的保留／删除承诺由隐私负责人在首发前核定。 [披露要求](https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements) · [Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use) · [2026 政策更新](https://developer.chrome.com/blog/cws-policy-updates-2026) · [商店隐私表](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)

## 4. 客户端能复制，付费能力在服务端核验

- **代码与品牌。** 商店包保留可审查性，可做正常压缩与合并，排除代码混淆、加壳与运行时解密。按发布物追溯 Apache-2.0 历史分发、贡献者授权、商标和第三方依赖，覆盖内部包和公开包。`package.json` 的 `private` 仅控制 npm 发布。已有许可继续有效，新专有策略只进入有授权链的服务端代码。补齐 `@mage-ai-lab/agent-loop` 的分发授权证据与依赖清单，构建内附必要的 LICENSE、NOTICE 与归属声明，专门校验打包器去掉注释后仍履行义务。 [代码可读性政策](https://developer.chrome.com/docs/webstore/program-policies/code-readability) · [Apache-2.0 条款](https://www.apache.org/licenses/LICENSE-2.0.html) · [依赖清单](../extension/vendor/VERSIONS.json) · [现有打包脚本](../scripts/bundle-agent-loop.mjs)
- **商业 API。** 进入付费试点时，公开客户端使用 OAuth Authorization Code + PKCE，签发面向商业 API 的短期访问令牌并轮换刷新令牌。服务端逐次检查账号、租户、资格、资源归属和用量，原子处理配额、并发与撤销。任务 ID 或租约绑定账号、任务和操作，并在服务端幂等核销。订阅变更依据验证后的支付或合同事件。扩展 ID、请求来源和本地资格缓存只用于渠道识别或界面。现有本机桥接令牌继续按自己的权限边界使用。 [OAuth 安全最佳实践](https://www.rfc-editor.org/rfc/rfc9700)
- **策略接口。** 客户端发送明确字段，如用户授权的商品属性与 SKU 摘要。服务返回类目、文案、字段值、估算标记或分数。消费者在本地核验目标和授权，预览建议后才进行被允许的动作。高影响提交保留用户确认和回读，重试前以同一操作 ID 对账。通用阅读和本地笔记在商业 API 不可用时可继续；依赖付费结果的操作给出失败状态并停在写入前。检测改包请求的验收以服务端拒绝欠权、跨租户、超额或重复消费为准。 [MV3 的服务端运算边界](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)

## 5. 构建、更新与故障处理

1. **可追溯产物。** 从受保护 tag 与锁文件构建，清单 `version` 使用严格递增的数字版本，`version_name` 仅作显示。公共和企业各自使用明确的入口及依赖白名单，输出允许的文件清单、权限差异、依赖许可证清单、Git SHA、ZIP/CRX 哈希与发行说明。企业私钥、商店凭据和后续配置签名密钥分开保管。CI 上传实际候选 ZIP，首发由发布负责人核对审查通过的包后手动发布。 [Chrome 版本规则](https://developer.chrome.com/docs/extensions/reference/manifest/version)
2. **检查最终 ZIP。** 复用现有单元测试、UI 冒烟和包新鲜度检查；另对产物解包验证 MV3 清单、运行时引用闭包、第三方声明与远程代码。拒绝多余权限、企业域名、内部入口、动态执行点、明文密钥、测试、开发配置与源码映射。用解包产物在干净 Profile 走完首发入口，再用私有店内包验收真实安装警告和自动更新。公共与企业验收分别维护。 [现有 CI](../.github/workflows/test.yml) · [UI 验证](../.github/workflows/bombadil.yml) · [Chrome 远程代码检查](https://developer.chrome.com/docs/extensions/develop/migrate/remote-hosted-code)
3. **任务不中断与状态可恢复。** 浏览器负责下载并切换扩展版本。若用 `runtime.onUpdateAvailable` 提示重启，等活动会话与委托清空、状态持久化后再主动重载。使用窄且有版本的幂等迁移，保留上一稳定版可读的字段，验证中断后重跑、新版加载后旧版本仍能读数据，以及用户已删除数据不会复活。跨 ID 切换由用户主动导出所需会话文档，模型凭据和授权重新配置。 [Runtime API](https://developer.chrome.com/docs/extensions/reference/api/runtime) · [CWS 回滚兼容性](https://developer.chrome.com/docs/webstore/rollback)
4. **按故障影响恢复。** 首发以受邀安装、核心任务成功、撤权场景和一次店内自动更新为转公开的依据。发生严重回归时停止扩大发布，并暂停受影响的云端操作。核对上一稳定包的隐私修复与数据兼容性后走 CWS 回滚。首发无上一版或旧包存在安全问题时，可下架以暂停新安装，提交更高版本的修复包，并通知已安装用户采取对应措施。企业渠道用更高版本签发已验证的良好代码。观察商店显示版本与独立测试 Profile 的实际更新和核心功能恢复。 [更新与下架操作](https://developer.chrome.com/docs/webstore/update/) · [回滚流程](https://developer.chrome.com/docs/webstore/rollback/)
5. **企业配置更新。** 通过第 6–9 节的兼容检查、授权和撤销机制下发。签名配置发布与壳升级分别留档。新增操作、权限、数据用途和执行逻辑在候选发行包中完成对应审核与验证。 [MV3 配置政策](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)

### 企业 Native Host 的独立交付

现有 `com.pagelens.agent.host` 为 `1.5.0`。开发安装器依赖 checkout 和系统 Node，并把发现的解包 ID 合并进白名单。企业发行候选先验证 Node SEA 对现有 IPC、文件与子进程依赖的兼容性，签名安装包固定浏览器注册位置、宿主路径与企业发行 ID。macOS 使用签名和公证安装包；Windows 与 Linux 在各自首次交付前单独验证注册、安装、卸载和签名信任链。CWS 公共首发无需 Host。 [现有 Host](../native/pagelens-host.mjs) · [开发安装器](../native/install-native-host.mjs) · [Native Messaging 契约](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)

独立宿主握手返回 `version`、`protocol` 和已实现能力。旧宿主缺少的能力在侧栏禁用并给出安装指引，新宿主在兼容窗内继续服务旧扩展。宿主仅处理许可目录和明确授权的本机动作。签名确保发行来源和完整性，策略资产仍在服务端。更新由受管软件中心或经用户确认的独立安装器处理，撤销与卸载清理该渠道的注册、连接令牌和进程状态。发布前演练扩展和宿主任一先升级、进程占用、签名失败、修复重装与用户数据保留。

## 6. 多版本工作流与按需下发

公开首发只提供网页与在线 PDF 阅读，读取用户选定的小红书公开笔记也适用同一权限和出站流程。线索评分、预填、真实发送和账号槽位试点列入企业版。公共包与企业包的能力上限由各自的构建入口、静态注册表和清单决定。已装企业包可按账号开通现有能力，前提是满足本节版本约束和第 7 节授权。 [工作流下发研究](release-research/04-dynamic-workflow-delivery.md)

| 变更 | 交付机制 | 边界 |
| --- | --- | --- |
| 给特定客户开放现有工作流 | 企业包拉取签名能力清单，合成目录并校验启动资格 | 目录显隐与可执行资格分别记录。账号、设备、槽位和用户授权可随时收紧。 |
| 部分租户使用已有的 v2 实现 | 先发含 v1/v2 的签名包，待目标客户端具备兼容版本后，再按租户或槽位稳定分桶 | 每个工作流最多并存两版。以包内精确 `implVersion` 选择固定处理器，设退出期限并在后续发行移除旧版。 |
| 改文案、阈值、选择器或字段映射 | 严格类型的签名数据。文案作纯文本，数值取授权、包内和本地上限的最小值 | 选择器仅定位包内指定站点、容器、字段和元素类型，写入前重新核对页面与目标。适配失败时通知用户并停止该动作。 |
| 新增工作流、浏览器动作、来源或权限 | 构建、审核、签名并发布适用渠道的新包 | 声明式配置、模型输出和本机 Host 的消息均通过包内固定处理器消费。 |

采用现有 [静态工作流目录](../extension/flows/catalog.js) 与 [侧栏启动器](../extension/sidepanel/workflow-catalog.js) 作为锚点。包内注册表记录 `(platform, flowId, implVersion)`、所需能力键和兼容契约版本。以纯函数 `resolveCatalog(staticCatalog, verifiedManifest)` 合成可见目录，供工作流面板、[站点快捷入口](../extension/sidepanel/workflow-shortcuts.js) 和其他入口复用。真正启动、后台接单及恢复时重新校验同一能力和版本。未知条目不可见，已知但欠权的条目按签名策略隐藏或置灰并解释。清除未知 ID 触发通用处理器的回退，将确需保留的历史入口登记为显式映射。

Chrome Web Store 允许远程功能开关、A/B 配置与服务端数据处理，前提是扩展逻辑可从提交包审查。采用固定字段和固定数据消费者。禁止把远程步骤阵列、JS/WASM、PTC 程序、表达式或能指挥工具的提示词交给本地运行器。对服务器生成的业务建议，只接收已约定的结构化结果，由包内逻辑校验和呈现。Edge 以同一边界构建并单独审查。 [Chrome MV3 附加要求](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements) · [Edge Add-ons 开发者政策](https://learn.microsoft.com/en-us/legal/microsoft-edge/extensions/developer-policies)

## 7. ai-agent-node 账号、能力与白名单

### 7.1 复用边界

| 现有节点能力 | 可复用部分 | PageLens 实施要求 |
| --- | --- | --- |
| 跨境网关与 Worker | 工作台配对、`device-scope`、领单、续租和回执。跨境账号按 `(tenantId, userId, identify, edition)` 精确匹配 `KJ_HOST_ALLOWED_SCOPES`，目前 edition 固定 `0-6` | 由可信网关身份派生作用域，和配对设备、本地工作台会话一起核对。跨境保持原契约。小红书等独立业务需要各自的授权名单与能力映射。 |
| 业务宿主能力和 Skill | 节点主动拉宿主能力，`intersect_strict` 合并请求、Agent profile 和宿主允许的技能，技能展示与执行均校验 | PageLens 接入路径要求显式清单或空集。沿用 `requires_tools`、`toolPolicy` 对齐同一 flow ID。历史上的 `undefined` 默认全量语义必须隔离。 |
| `editions-service` | 业务线类型、展示与计费桶投影 | edition 用于身份作用域和计费。工作流资格由业务授权记录给出。 |
| `js-resource-store` | 兼容版本排序、内容摘要、稳定分桶和独立内测人员名单的设计 | PageLens 采用第 9 节的发布域。渠道由服务端确定。现有桌面 JS 更新接口、桌面 uid 名单和进程内 TTL 不进入授权路径。 |
| `workflow-repo`、`dynamic-workflows`、`extension-ws-bridge` | 云端流程图存储、按用户隔离的回放数据、本机调试步骤中继各有自己的使用场景 | 云端构建的 RPA 执行模块为空，本机中继为单连接。企业下发走有身份的网关，浏览器动作继续由包内适配器执行。 |

构建路径白名单、节点 Skill 白名单、跨境账号名单和桌面内测名单均保留各自的所有者与变更范围。PageLens 另维护每个企业账号对工作流、动作、站点来源、媒体来源及用量上限的授权。通过工作流授权才能进入分桶，内测名单只选择有权取得的候选配置。 [节点源码证据与边界](release-research/05-ai-agent-node-governance.md)

### 7.2 一次企业工作流的授权链

1. **配对与账号。** 浏览器经 HTTPS 工作台网关配对获取 `deviceId` 与短期可撤销令牌，随后对照 `device-scope` 和当前工作台身份。节点用网关确认的四元组为准，依据个人或组织成员身份绑定 `deviceId`、渠道和 Profile 的账号槽位 `accountSlot`。同一扩展 ID 的两个 Profile 可绑定不同槽位。撤销、解绑、换号或租户切换时，客户端隔离旧缓存、暂停旧任务并在新上下文重新配对。
2. **资格与白名单。** 节点按业务账号、合同、角色、槽位及当前风控计算能力。扩展分别核验适用的 Chrome 权限和管理员策略、包内来源与动作白名单、服务端授权以及用户同意。需要该层授权而缺失时拒绝。页面和媒体来源采用精确 HTTPS origin，遇到重定向重新校验或停止。动作版本只能引用包内实现。用户可撤权和收紧用量。
3. **派单与执行。** `next` 和 `renew` 在服务端重新核验当前身份、动作、工作流版本、对象归属、风险与额度，租约绑定租户、用户、设备、槽位、任务和操作 ID。扩展在用户授权的标签和页面执行，对有副作用的步骤在紧邻写入前核验有效授权、目标与相应用户确认。拟开放的高影响操作须取得服务端在线许可，许可与操作绑定且短期有效。对浏览器本地结果按目标记录回读，超时或状态不明时先对账，禁止盲重试。
4. **回执与计量。** `progress`、`complete` 和适用的库存回执校验租约、记录归属和操作幂等键。配额预占、消费或释放由服务端原子处理，重复回执返回原结果。撤销后已发生的副作用仍可通过受限的对账流程记录，拒绝续租和新写入。日志只保留必要的主体标识、能力、结果、签发序号和操作 ID，按租户控制访问与留存。页面原文、凭据、Cookie 与消息正文排除出授权日志。

现有跨境协议采用 POST 正文传递 Worker 凭据。企业方案沿用其任务协议形状，并在网关、Node、代理和追踪管线验证正文凭据的脱敏、保留和访问控制。工作台派单、模型 Cookie 代理及 Native Host 保持独立凭据链。若需要统一额度，先从各自已经验证的身份映射到同一租户和账号，再分别校验各通道令牌。改包测试以服务端拒绝跨租户、越权、过期和超额调用为证据。对纯浏览器侧的第三方操作，包内校验和受管浏览器策略约束受支持客户端，服务端强制范围限于它实际受理的任务、许可和 API。

## 8. 签发、灰度、撤销与首个试点

### 8.1 能力清单与失败处理

| 契约字段 | 签发和验收 |
| --- | --- |
| `subject`、`client` | 绑定租户、用户、身份类型、edition、设备、槽位和企业渠道。记录适用扩展 ID 及客户端版本区间，验证与本地配对和实际扩展版本一致。渠道由服务端的登记信息决定。 |
| `schema`、`issuedAt`、`expiresAt`、`serial` | 只接受受支持的 Schema 和有效期。每个主体和渠道持久化最高已接受序号，同一序号仅允许重复使用同一签名载荷。篡改、旧序号、过期、过高 Schema、主体不符及未匹配客户端版本按失败处理。 |
| `workflows`、`allow` | 精确引用包内 flow 和 `implVersion`。固定字段承载可见性、启停、额度、参数及来源和动作子集。未知工作流不可执行，未知配置字段及越界结构拒绝。若配置另存为补丁，内容摘要须包含在签名清单内，应用前校验其字节和 Schema。 |
| 签名与缓存 | 节点在独立 KMS 或 HSM 用受控密钥签名。客户端按固定算法和包内信任公钥集校验 `kid` 与全部签名载荷，轮换预置新旧公钥。配对成功、作用域确认及续租期间刷新。只缓存已验签、当前主体匹配的清单，令牌单独存放。 |

企业启动默认只有内置的本地只读能力。首次无清单、签名错误、客户端契约过旧、身份不一致或明确撤销时回到该最小集，并显示具体原因。有效期内短暂断网可在同主体下继续本地只读，进行中的远端任务仅可停止、保存本地进度或准备待对账回执。需要服务端许可的动作离线即停，已过期清单不延长旧权限。公共 BYOK 走独立链路。

### 8.2 灰度与恢复

1. **先包后开。** 在签名企业包内发布兼容处理器，新实现默认关闭。控制面选择同时满足服务端契约、Schema 与客户端版本的载荷，按租户或槽位稳定分桶。每次启动绑定本次任务的实现版本，后续步骤持续检查有效授权。新增受邀身份、分桶阈值调整和版本切换保留独立审计。
2. **撤权先走服务端。** 禁用账号、设备、槽位或能力时，由权威策略更新后在各实例拒绝新清单、领单、续租和写入许可，再下发更高序号的收窄清单。已有本地显示随拉取收敛。先确定各环节撤权时限，使用多实例和过期租约实测，紧急许可路径读取权威状态。客户端当前已取得许可和实际已完成的外部操作按回执对账。
3. **配置和包分别恢复。** 对配置错误，以更高序号重新签发上一份安全配置并保留现有撤权记录。实现回退仅选本包仍支持的旧处理器。需要恢复二进制时，企业版用更高版本重发经验证的代码，CWS 走商店的上一发布版回滚条件。签名密钥失陷时暂停签发和服务端敏感操作，通过受信更新更换包内公钥，再恢复能力。 [CWS 回滚](https://developer.chrome.com/docs/webstore/rollback)

### 8.3 小红书试点

先在真实受管 Profile 把单一的 `xhs-lead-discovery` 接入目录、快捷入口、能力清单和固定槽位，使用只读与 `dry_run` 演练。验证两个 Profile 不串身份、授权变更可见、重复操作只记一次。服务端维护跨账号的目标去重、冷却与配额，本地台账仅作缓存与回执辅助。预填作为独立能力开通。真实发送默认关闭，需在相关平台允许的范围内，完成槽位隔离、用户确认、全局去重、在线许可、回读审计和紧急撤销实测后单独放行。 [小红书多账号设计](xiaohongshu-multi-account-design.md) · [按需下发试点研究](release-research/04-dynamic-workflow-delivery.md)

### 8.4 设备撤销与中继撤销

设备撤销是终态，不是「断开连接」。`#btn-flow-release-disconnect` 只切回本地模式。移除和重新连接在 `#flow-release-dev-form` 之外：`#btn-flow-release-remove-device` 调用 `flowRelease.removeDevice()`，`#btn-flow-release-reconnect` 调用 `flowRelease.reconnectDevice({ userGesture: true })`。撤销标记写入 `pagelens.flowRelease.revokedState.v1` 之后，才删除配置里的 `deviceId` 和独立设备 ID，并清掉该设备的目录缓存。标记还在时，缺省补设备 ID 不会把旧 ID 写回来，也不会新造一个。只有重新连接会清掉标记并生成与旧 ID、已撤销 ID 都不同的新 `deviceId`。

**场景 A · `device.revoked`（单设备）。** 绑定该 `deviceId` 的目录、解析、载荷或轮询若收到 HTTP 410，且错误为 `device_revoked`，任务轮询把 generation 加一、中止进行中的请求、清掉闹钟和 session 里的 `instanceId`，状态改为 `revoked`，并向侧栏发送 `pl.flowTasks.deviceRevoked`。协议事件名 `device.revoked` 表示同一设备级语义。用户点「断开并移除设备」时，扩展 best-effort `DELETE /api/pagelens/devices/:deviceId`（Cookie，并带 `x-industry-code`）。404 或 410 表示远端已经没有这台设备，记为 `already_absent` 且 `remoteRemoved: true`。2xx 且回执 `ok === true`、`deleted === true`、`deviceId` 一致时，才记为 `deleted`，回执含撤销令牌数、取消任务数、清理绑定数和关闭的 SSE 数。401、403 或业务码 `-702` 是 `auth_required`，远端不算已删除。无论 DELETE 成功、已不存在还是离线，本地都写入原因 `device_removed` 的撤销标记，并通知守护进程注销；`clearVaultIfLast` 仅在这是该 vault 的最后一台设备时清掉守护进程保险库。此路径的 410 不是「停轮询的直接信号」，停轮询来自随后写入的本地终态。

**场景 B · `relay.revoked`（中继范围）。** 守护进程订阅 `GET /api/pagelens/relays/stream`。SSE 事件名为 `relay.revoked` 且 `relayId` 匹配时调用 `revokeScope`：中止 SSE、丢掉 Relay Token、把 vault 写成 `revoked: true`、取消在途租约，并把模式设为 `revoked`。扩展看到 `mode === "revoked"` 后，以 scope `relay`、reason `relay_revoked` 进入同一终态，停止短轮询并清理凭据，不自动重铸 `deviceId`。`device.revoked` 与 `relay.revoked` 的差别是范围：前者只结束这一台设备，后者结束整个中继作用域的令牌。两条路都不在终态下自动复活旧设备。

## 9. Wave 3 · ZIP 动态工作流与节点发布平台

本节采用分册 06 的固定适配器边界和分册 07 的 `resolve` / `payload` 两段式 API、`pagelens_flow_*` 存储与 `/ops` 页面。以下为统一实施契约。 [ZIP 运行时](release-research/06-zip-dynamic-workflow-runtime.md) · [节点发布平台](release-research/07-ai-agent-node-workflow-platform.md)

### 9.1 运行位置与分发边界

| 方案 | 裁决 |
| --- | --- |
| 扩展 service worker、侧栏或 offscreen 执行远程 JS/WASM | MV3 的扩展页 CSP 同样适用于解包 ZIP 与受管 CRX。远程脚本源和字符串求值不进入扩展页运行时。工作流壳沿用默认扩展页 CSP，产物检查覆盖实际清单。 [Chrome 扩展 CSP](https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy) |
| `sandbox`、`userScripts`、`debugger` | `sandbox` 在独立源运行且没有扩展 API，商店对隔离执行的豁免仍要求整包功能可审查。工作流壳无 `sandbox.pages`，页面脚本与调试接口均排除在发布通道之外。 [Chrome sandbox](https://developer.chrome.com/docs/extensions/reference/manifest/sandbox) · [MV3 附加要求](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements) |
| 包内适配器与签名 JSON | 一期采用。JSON 固定字段承载启停、已交付的 `implVersion`、文案、阈值和限域选择器。动作表、页面来源、权限、Schema 上限和受信公钥随壳版本发布。步骤组合或策略确需频繁变化时，由节点计算并返回结构化建议，或通过既有 Worker 协议每次领取包内已登记的单个动作。节点 cloud 构建只具备流程数据面，浏览器动作在壳内执行。 |
| Native Host PTC | 分册 07 识别了现有本机 Node 执行位置。远程程序取源留作独立企业课题。进入下一轮评审需证明签名链和制品审阅、宿主执行隔离、工具权限约束、撤销及对应渠道的合规性。一期继续使用现有随包或本地受控 PTC。 |

### 9.2 启动前选版、取载荷与执行

1. **解析。** 扩展在每次启动前经可信 HTTPS 网关调用 `POST /api/pagelens/flows/resolve`。路由置于节点身份中间件之后，先核对第 7 节的四元组、配对设备、账号槽位与壳渠道，再校验对应工作流的有效授权。请求带流程 ID、壳版本、已缓存摘要和本次请求标识。账号、渠道及内测资格由服务端确定。壳版本仅用于匹配发行记录的兼容性，不能作为客户端完整性的证明。
2. **选版。** 依据发行记录的 Shell 区间、Schema 和动作闭集过滤有效版本。先从已授权账号选兼容版本，再按发布 ID 与已配对设备 ID 稳定分桶。内部名单只对已有资格的账号生效。未命中灰度则选仍兼容且获准的稳定版，无可用版本时返回明确原因。决定绑定账号槽位、流程、版本、内容摘要、参数上限、请求标识、有效期和单调 `serial`。授权、撤回及最终选版读权威状态，运行请求按当前决定发放。
3. **取载荷。** 当前决定允许且摘要未变化时复用已通过校验的字节。缓存缺失或摘要变化时，调用 `POST /api/pagelens/flows/payload` 按流程与摘要下载。服务端复核配对、当前资格、选版及撤回，响应使用 `Cache-Control: no-store`。客户端校验可信 `kid`、签名、摘要、字节数、Schema、壳兼容范围、撤回摘要和有效期，随后把参数与动作限制收窄到壳和用户允许的范围。按主体、渠道和流程保存决定的最高序号，重放旧决定或复用同序号的不同签名内容时拒绝。
4. **执行和回执。** 本次运行固定到所选摘要。写操作紧邻执行前重新核验在线授权与租约，高影响写入取得单次许可并确认目标。`POST /api/pagelens/flows/report` 记录运行或验签结果，涉及任务副作用的回执走第 7 节的幂等对账。离线或校验失败时写路径停在执行前。仅对明确开通 `cache_ttl` 的只读流程，允许在同一配对作用域内短暂复用已验签决定，截止时间取配置 TTL、签名有效期和版本期限中的最早值，最长 15 分钟。明确拒绝、撤回、签名错误和换号均阻断缓存回退。

### 9.3 后端、存储与 OpsPage

| 交付 | 一期范围 |
| --- | --- |
| 节点运行面与管理面 | 运行面在可信网关后的 `/api/pagelens/flows/*`。`ops-flow-routes.ts` 单独注册 `/api/ops/pagelens-flows/*`，由 `ops-flow-release.ts` 和 `flow-release-store.ts` 承担选版、发布及持久化。运维面沿用 `createOpsAuthMiddleware`，发布、放量和撤回额外校验工作流发布角色并记录认证操作者。沿用桌面版本比较及管理交互的设计，桌面 `check-update` 和 8811 调试桥各走原接口。 |
| PostgreSQL 与签名 | `pagelens_flow_*` 存登记、版本、灰度、账号权限、内部名单、公钥元数据和事件。发布工程同时登记渠道、扩展 ID、壳版本、ZIP 摘要、动作闭集及 Schema 上限。版本以 `(flow_id, channel, version)` 唯一，规范 JSON 以内联 `BYTEA` 存储，单件上限 256 KiB。入库重算摘要并校验目标壳的字段与动作闭集。以后确需大载荷时再采用私有内容寻址对象存储。发布时通过第 8 节的 KMS 或 HSM 签署载荷元数据，兼容区间或期限变化走新签发版本。浏览器仅信任随壳发布的公钥链。 |
| `OpsPage` 工作流发布 | 在现有「发布管理」旁新增「工作流发布」标签，由 `FlowReleasePanel.tsx` 提供壳登记和版本、授权、事件、公钥视图，`ops-flow-api.ts` 对接独立管理接口。展示目标壳范围、内容摘要、版本差异、当前放量、实际命中及验签失败。授权按四元组和工作流编辑。提升和撤回需显式确认，撤回记录原因。管理页由 ai-agent-web 提供。 |

发布路径为校验草稿、`dev` 验证、同摘要重新签署并提升到 `prod 0%`、按运行证据放量至 5%／25%／100%。`prod 0%` 仅可命中获准的内部试用账号。禁用让该版本退出在线选版。撤回还阻断同一流程在各通道继续使用该摘要，并要求客户端在下一次在线选版时清理相应缓存。多实例从同一权威状态读取授权、灰度和撤回，桌面进程内分钟级缓存不参与。进行中的任务在续租或下一次写入许可检查时收敛，已完成写入进入对账，获准离线的只读能力最迟在本地有效期结束时停止。

工作流回退选择仍兼容且未撤回的上一稳定载荷，服务端以更高的已签名 `serial` 发出新的选版决定，并审计此次切换。发布 SemVer 表示载荷版本，决定的序号用于拒绝重放，因此灰度退出与紧急回退均可选择较早的 SemVer。旧决定的授权和已撤回摘要不得随版本恢复。壳和公钥更新仍按第 5 节整包流程执行。

## 10. 实施顺序与放行证据

| 阶段 | 责任角色与交付 | 放行证据 |
| --- | --- | --- |
| P0 · 公共包定义与实现 | 产品与扩展工程确定阅读功能和权限白名单。隐私负责人落实披露、同意、删除和支持地区。版权负责人补齐依赖分发权与归属 | 对照最终 ZIP 的权限与能力差异逐项签收。网页和在线 PDF 可读，敏感入口不可达。新装、拒绝、撤权、换模型源、清除数据的实机及网络证据齐全。 |
| P0 · Chrome 私有测试到公开 | 发布工程提交同一商店条目，归档审核资料、候选 SHA、私有安装结果和变更记录。QA 演练更新与恢复 | 受邀账号完成安装、权限弹窗、全核心流程及至少一次真实二次版本更新。无未处理的越权、凭据泄露、核心流程阻断或数据迁移缺陷。审核和资料更新完成后转公开。 |
| P1 · Edge | 发布工程维护对应条目与产物，QA 对比 Chrome 与 Edge 的侧栏和权限行为 | Edge 实机安装、阅读、拒绝授权和升级通过后独立提交。 |
| E0 · 企业契约与分发 | 节点、扩展和发布工程确认可信网关、作用域及令牌、租约、受管渠道、独立 ID、签名和兼容窗口。隐私负责人确定接收方与留存 | 实机验证账号解绑、多 Profile、受管安装、升级、Host 协议偏差和前向修复。网关测试日志没有凭据，身份不符、越权及过期请求在服务端被拒。 |
| E1 · 声明式配置和只读试点 | 节点交付发布存储、选版、签发和撤回，前端交付 `OpsPage`，扩展交付 ZIP 壳、目录合成及按摘要取载荷，产品验收小红书只读与 dry run | 在隔离解包 Profile 与受管候选包核对相同 CSP 边界和正确的 ZIP/CRX 发行记录。实测每次启动选版、摘要命中无二次下载、授权租户和灰度分流、越权取载荷拒绝、旧壳升级提示、过期、篡改、重放、未知动作、额外字段及离线分支。在管理台完成一次 dev 提升、放量、撤回和兼容旧版回退，用两个节点实例和实际客户端时间戳证明生效。 |
| E2 · 有副作用的企业能力 | 后端落实执行许可、幂等用量、全局台账和紧急停用，扩展保留确认与回读，运营核对平台条款和账号使用范围 | 测试租户验证同一目标去重、重复回执不重复扣额、撤权后拒绝新的副作用、网络中断后能够对账。先验收预填，再对获准场景决定真实发送是否可用。 |

公开首发和企业 E0 可并行。Edge 取经过 Chrome 验证的公共功能契约独立验收。上架仍依赖真实条目 ID、公开隐私政策、依赖分发权、干净 Profile、商店审核与恢复演练。企业试点需核实网关是唯一可信入口、扩展直连与工作台代发各自的可用条件、令牌和日志留存、签名密钥轮换、数据库迁移基线、跨实例撤权时限、平台允许的自动化范围，以及目录、快捷方式、Hub 与 Worker 的授权覆盖。以上为七份分册的研究结论与实施门禁，实际发包、节点部署和运行验收需按本节取证。
