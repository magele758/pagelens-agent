# PageLens 浏览器扩展对外发布总蓝图

**首发裁决。** 从同一源码树构建独立的 PageLens 公共版，单一用途是「在侧栏阅读、总结和追问用户主动选定的网页与支持的在线 PDF」。用户自配 API Key，扩展直连其选定的 HTTPS 模型端点。会话与剪藏本地保存。Chrome Web Store（CWS）先用同一条目的私有受邀测试验证安装和升级，再转公开。卖家自动化、外部控制、Native Host 和商业工作流走独立企业渠道。公开首发可以独立于后端和宿主的建设完成。

研究基于任务快照 `029f19d33d7eedabae47c0ad64016e6390dbb332` 及其产品代码提交 `ad03c284c089a5ab68abfd2baf48add8a4e3e37d`。工作区的产品代码与快照一致，三份研究也与快照逐字节一致。清单版本为 MV3 `0.12.1`，扩展显示名仍为 `chrome-auto-agent`。本文给出目标架构与发布验收条件，当前仓库的权限和数据行为见各分册。 [功能地图](feature-map.md) · [当前清单](../extension/manifest.json)

- [01 隐私、权限与商店合规](release-research/01-privacy-compliance.md)
- [02 防逆向、商业授权与知识产权](release-research/02-anti-theft-ip.md)
- [03 发布渠道、更新与 Native Host](release-research/03-release-updates.md)

## 1. 跨维度裁决

| 冲突 | 统一方案 | 代价与上线条件 |
| --- | --- | --- |
| 完整功能 vs 安装警告和单一用途 | 公共版去掉 `debugger`、`userScripts` 和通用浏览器写工具。企业版仅在确需可信输入的构建中把 `debugger` 声明为必需权限，明确提示附加目标与调试横幅。 | Chrome 明确禁止将 `debugger` 声明为可选权限。设置开关也无法消除安装警告。公开包提交前用实机确认可在无 CDP 条件下完成网页和在线 PDF 阅读。 [权限 API](https://developer.chrome.com/docs/extensions/reference/api/permissions) · [商店质量政策](https://developer.chrome.com/docs/webstore/program-policies/quality-guidelines) |
| 兼容旧模型登录 vs 凭据安全 | 公共版在构建时剔除 Cookie 代理、Cookie 工具和相应 DNR 权限。企业版把代理限定为管理员允许的同源 HTTPS 模型代理。缺少授权、声明式规则失败或目标发生重定向时终止请求。 | 使用已有 Cookie 模型的用户需改用 API Key 或企业版。企业实现须纠正 DNR 在清单中可选、运行时却视为已安装的差异，并移除跨源头回退。 [权限实现](../extension/lib/optional-permissions.js) · [Cookie 代理](../extension/lib/cookie-proxy.js) |
| 更新方便 vs 权限隔离 | CWS、Edge、受管企业各记录实际条目 ID 和签名来源，开发版独立。面向受邀测试者和正式用户的 CWS 发行共用同一个低权限条目。 | 各 ID 的存储、同意记录和站点授权独立。开发测试可用商店公钥复现条目 ID，限隔离测试 Profile。清单 `key` 是公开信息，签名私钥由渠道各自保管。 [清单 key](https://developer.chrome.com/docs/extensions/reference/manifest/key) · [商店可见性](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution) |
| 保住策略 vs 云端新增数据处理 | 公共首发采用 BYOK 直连。后续付费策略留在服务端，只处理产品所需的结构化字段。卖家类目、报价、双语和 SKU 推断由企业 API 返回字段建议，本地构建负责已审核的固定表单流程。 | 把策略搬到服务端会新增接收方，启用前需落实区域、处理方、保留期和用户告知。历史上已经按 Apache-2.0 分发的策略仍可按原许可使用。 [Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use) · [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0.html) |
| 站点适配速度 vs 远程代码限制 | 扩展行为随签名版本发布。后续确有需要时，只给包内已有适配器提供签名、限域的选择器或字段映射数据，以及关闭已存在能力的开关。 | 排除网络下发的脚本、动作序列、表达式和可指挥工具的提示词。通过 Schema 的 JSON 和签名本身也可能承载远程逻辑，审查以最终行为为准。 [MV3 附加要求](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements) |
| 首发观察与故障恢复 vs 商店能力 | 用 CWS Private／Trusted testers 做首轮受控试用，确认后改 Public。首发后的故障按影响熔断或向前修复，已有良好上一版时可走 CWS 回滚。 | Unlisted 允许持链接者安装。当前官方百分比放量适用于已上架条目的后续更新且超过 10,000 名七日活跃用户。后台回滚以更高版本号重发上一版，客户端仍经常规更新周期收到。 [可见性](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution) · [放量](https://developer.chrome.com/docs/webstore/update/) · [回滚](https://developer.chrome.com/docs/webstore/rollback) |

工作台的 localhost 匹配也需校正。Chrome 的扩展匹配模式省略端口时默认匹配任意端口。现有工作台桥的 `3012` 检查来自应用代码，不能从清单推断本地入口失效。企业候选包需分别实测生产源、正确本地端口和错误端口。公共构建直接移除工作台内容脚本、`externally_connectable` 条目与接收器。 [Chrome 匹配模式](https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns) · [工作台发送方校验](../extension/integrations/cross-border/platform-account-bridge.js)

## 2. 渠道、权限与运行边界

| 渠道 | 功能边界 | 安装与更新 |
| --- | --- | --- |
| Chrome 公共版 | 侧栏和独立标签页提问、当前网页及支持的在线 PDF 摘要、选区提问、会话历史和手动剪藏。网页选择与请求受用户控制。截图、视频同传、后台研究代理列入后续独立验收。 | CWS 同一 ID 私有测试后转公开。新版本由 CWS 签发和分发。 |
| Edge 公共版 | 沿用 Chrome 公共版功能与权限契约。基于同一构建配方生成候选产物。 | Chrome 上线稳定后，独立验证 Edge 的侧栏、权限、模型直连、PDF 和升级，再提交 Partner Center。记录商店实际 ID。 [Microsoft 移植指南](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/port-chrome-extension) |
| 受管企业版 | 已签约的卖家工作流、受限外部控制、必要时的可信输入与独立 Native Host。管理员策略和用户确认共同限制站点、账号、数据出口和高影响操作。 | 用独立签名 ID 和受管浏览器策略试点，自托管 CRX3 及 HTTPS 更新清单。测试实际客户管理策略。普通 Windows/macOS Chrome 用户走商店渠道。 [Chrome 分发机制](https://developer.chrome.com/docs/extensions/how-to/distribute) |
| 开发版 | 源码热修、解包加载、本地 Inbox 和定向开发更新。 | 源码 checkout 和开发 ID。`pagelens-dev-update.mjs` 仅服务本地开发，现有扩展端要求 `installType === "development"`。 [开发更新脚本](../tools/pagelens-dev-update.mjs) · [扩展端门禁](../extension/lib/agent/inbox-development.js) |

公开版安装权限的候选集为 `activeTab`、`sidePanel`、`storage`、`scripting`、`contextMenus`，每项对应实测入口。提交包采用最小清单，若某条路径需要额外 API，先完成依赖和权限理由的核验。安装阶段无主机授权，`optional_host_permissions` 的候选范围为 `https://*/*`。优先沿用工具栏点击或右键所授予的 `activeTab` 临时访问。侧栏打开后切换站点、直接从侧栏读取页面或访问模型端点时，按用户手势申请所需 HTTPS 站点权限。已知来源直接用已授权的标签信息，只有确需读取未授予来源的标签 URL 时才考虑可选 `tabs`。在读取和出站前分别核验授权、本轮绑定的页面与实际模型源。 [activeTab 语义](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) · [当前标签实现](../extension/sidepanel/tab-context.js) · [商店最小权限](https://developer.chrome.com/docs/webstore/program-policies/permissions)

公共构建剔除卖家登录和密码接收、真实触达、开放式脚本执行、开发重载、PTC、跨境工作台、Agent Hub、外部桥接、Langfuse/JEV 和本机命令。清单设置 `incognito: "not_allowed"`。无权限、PDF 无法读取或页面受限时给可理解的原因，并支持用户手动粘贴文本。公共版工具结果仅用于阅读和呈现，网页与模型输出都作为不可信输入处理。 [无痕清单选项](https://developer.chrome.com/docs/extensions/reference/manifest/incognito)

## 3. 数据流与发布前隐私契约

```mermaid
flowchart LR
  P["用户选定的网页或在线 PDF"] --> X["公共扩展，包内读取与侧栏"]
  X --> L["扩展本地会话与剪藏"]
  X -->|"确认内容与接收方后发送"| M["用户选定的 HTTPS 模型端点"]
  S["Chrome Web Store"] -->|"签名版本更新"| X
  E["企业扩展，固定页面执行逻辑"] -->|"已授权任务的必要字段"| C["商业 API，身份、资格、策略和用量"]
  C -->|"结构化结果"| E
  E -->|"明确允许的本机操作"| N["独立签名的 Native Host"]
```

| 数据 | 公共首发约定 | 验收证据 |
| --- | --- | --- |
| 问题、选区、正文、PDF 文本和当轮历史 | 用户发送前展示将发送的数据种类、当前绑定页和模型目标源，可解除页面绑定。首次将数据交给该服务时显著告知并明确确认。更换目的源或新增数据种类时使旧同意失效。 | 用隔离 Profile 和两个可记录请求的测试端点核对请求体。拒绝、撤权、页面绑定失效或未确认的新目标应在出站前阻断。模型源返回跨源重定向时，重定向目标应收到零请求。 |
| 模型 API Key 与服务配置 | Key 仅用于已确认目标的认证头。默认仅存本次浏览器会话，持久保存由用户选择，界面披露本地扩展存储的保护边界。配置删除同步清理对应凭据。模型请求校验 HTTPS 目的地，只携带所选 Key，排除浏览器登录 Cookie 与自动跨源重定向。 | 检查真实请求头、日志和导出。验证安装后空配置、重新打开浏览器、删除配置和切换供应商。 |
| 会话、剪藏与日志 | 会话和剪藏留在本地，提供可发现的删除与导出。调试日志只保留故障定位所需的本地字段，移除凭据、页面正文和请求体。首发从商店指标和受邀测试回收可靠性信号。 | 重启后验证保留与删除。用含测试凭据的会话检查日志与导出。验证清除后升级不会从旧键恢复数据。 |
| 企业字段、账号与诊断 | 商业 API 按操作列出字段和接收方。卖家密码和网站 Cookie 留在各自授权的本机上下文，账号认证优先走商家官方登录。在确需同源代理的例外中，Cookie 仅发给其所属服务，工具回执和模型上下文中排除 Cookie 值。内容留存、审计元数据和访问控制按各租户适用范围确定。 | 用测试租户验证授权前零业务出站、租户隔离、删除和到期清理。模拟无 DNR 权限、规则失败与重定向，目标端都收不到凭据。 |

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
5. **后续配置更新。** 只有具体场景需要时才上线。配置按渠道及适用包版本绑定，包含 Schema 版本、序号、到期时间和签名。包内固定解析器拒绝未知键、非法值、过期、旧序号及改变来源或权限的配置，服务最小化投递并记录配置版本。恢复旧参数时用更高序号签发；验证失败时回落到仍有效的可信配置或内置安全值。新增操作、权限、数据用途和执行逻辑统一通过版本发布。 [MV3 配置政策](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)

### 企业 Native Host 的独立交付

现有 `com.pagelens.host` 为 `1.5.0`。开发安装器依赖 checkout 和系统 Node，并把发现的解包 ID 合并进白名单。企业发行候选先验证 Node SEA 对现有 IPC、文件与子进程依赖的兼容性，签名安装包固定浏览器注册位置、宿主路径与企业发行 ID。macOS 使用签名和公证安装包；Windows 与 Linux 在各自首次交付前单独验证注册、安装、卸载和签名信任链。CWS 公共首发无需 Host。 [现有 Host](../native/pagelens-host.mjs) · [开发安装器](../native/install-native-host.mjs) · [Native Messaging 契约](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)

独立宿主握手返回 `version`、`protocol` 和已实现能力。旧宿主缺少的能力在侧栏禁用并给出安装指引，新宿主在兼容窗内继续服务旧扩展。宿主仅处理许可目录和明确授权的本机动作。签名确保发行来源和完整性，策略资产仍在服务端。更新由受管软件中心或经用户确认的独立安装器处理，撤销与卸载清理该渠道的注册、连接令牌和进程状态。发布前演练扩展和宿主任一先升级、进程占用、签名失败、修复重装与用户数据保留。

## 6. 实施顺序与放行证据

| 阶段 | 责任角色与交付 | 放行证据 |
| --- | --- | --- |
| P0 · 公共包定义与实现 | 产品与扩展工程确定阅读功能和权限白名单。隐私负责人落实披露、同意、删除和支持地区。版权负责人补齐依赖分发权与归属 | 对照最终 ZIP 的权限与能力差异逐项签收。网页和在线 PDF 可读，敏感入口不可达。新装、拒绝、撤权、换模型源、清除数据的实机及网络证据齐全。 |
| P0 · Chrome 私有测试到公开 | 发布工程提交同一商店条目，归档审核资料、候选 SHA、私有安装结果和变更记录。QA 演练更新与恢复 | 受邀账号完成安装、权限弹窗、全核心流程及至少一次真实二次版本更新。无未处理的越权、凭据泄露、核心流程阻断或数据迁移缺陷。审核和资料更新完成后转公开。 |
| P1 · Edge | 发布工程维护对应条目与产物，QA 对比 Chrome 与 Edge 的侧栏和权限行为 | Edge 实机安装、阅读、拒绝授权和升级通过后独立提交。 |
| P1 · 企业与商业试点 | 企业工程与后端落实独立 ID、管理策略、签名更新、字段协议、资格计量和 Host。隐私负责人核查租户接收方、处理范围与留存 | 在测试租户证明跨租户访问被拒、凭据不外泄、重复任务不重复扣额或提交、Host 各版本组合可降级，并在真实受管客户端完成安装与前向修复。 |
| P2 · 声明式配置 | 先记录需要加速的实际站点适配，再由扩展与发布工程落实配置边界及验签 | 使用有效、过期、篡改、版本不符和额外字段的配置分别实测，回退与诊断可见，行为始终受包内授权约束。 |

发布执行仍需真实商店账号与条目 ID、隐私政策和支持地区、依赖授权证据、干净 Profile 实测、商店审核及故障演练。目前这些是实施门禁，本文的验证范围是仓库基线、三份上游研究与官方平台规则。
