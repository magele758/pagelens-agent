# PageLens 防盗窃、防逆向、商业授权与知识产权保护

- 日期：2026-12-08
- 范围：本仓库 `extension/`、`native/`、`tools/`、`scripts/bundle-agent-loop.mjs`、`package.json`、`LICENSE`
- 基线版本：`extension/manifest.json` 与 `package.json` 均为 `0.12.1`
- 性质：方案研究，不是法律意见。对外发版前由持有版权的人或律师确认许可证处置。

## 结论

PageLens 今天没有可依赖的技术防盗。`package.json` 同时写着 `"private": true` 和 `"license": "Apache-2.0"`，仓库根目录 `LICENSE` 是 Apache-2.0 全文。`private` 只阻止发到 npm，不收回版权许可。Apache-2.0 允许他人复制、修改、商用和再分发，只要保留声明。在此前提下，竞争对手解包换皮甚至是被许可证允许的行为，谈不上「盗版」。

Chrome Web Store 明确禁止用混淆来藏功能，只允许 Minification。扩展包里的 JavaScript 必须能被审查读懂。因此商店版不能把混淆、加壳、运行时解密或远程下发可执行脚本当作防线。能保住的只有三类东西：没有放进公开包的服务端策略、没有随 Apache-2.0 发布过的新代码，以及商标、合同和版权通知。

建议把产品拆成两层。扩展只留确定性的页面执行器和界面。评分、系统 Prompt、类目与定价判断、配额和付费资格放到要登录才能调用的服务端。服务端返回的是结果或闭集步骤参数，不是 JavaScript。

## 1. 核心资产分层与现实威胁模型

### 1.1 资产分级

分级看的是「拷走这段明文之后，还能不能复现付费能力」，不是文件体积。

| 级别 | 含义 | 本仓库中的位置 | 现在怎么暴露 |
| --- | --- | --- | --- |
| L1 | 付费差异化所在：判断规则、提示词、编排规程 | 见下表 | 几乎全部在客户端或本机明文 |
| L2 | 平台页面编排：选择器、超时、批量并发、字段映射 | `extension/flows/**` 中各平台的 `page-state`、`listing.flow`、`routes` | 随扩展包分发，可读 |
| L3 | 通用浏览器执行层：点击、填写、存储、模型 HTTP 客户端、开源 UI 库 | `extension/lib/openai.js`、`storage.js`、`vendor/`、agent loop 打包产物 | 本来就该可读；其中还有第三方许可证义务 |

L1 清单（发布前必须离开公开包，或接受其已经公开）：

| 资产 | 证据 | 为什么是壁垒 |
| --- | --- | --- |
| 小红书线索评分 | `extension/flows/xiaohongshu/scoring.js` 的 `scoreLeadIntent` | 意向词命中每个 +18、上限 54；问句 +16，两个及以上再 +8；痛点/需求每项 +8、上限 24；商业意图正则再 +10。词表、等级阈值和 CSV 字段都在同一文件 |
| 小红书获客提示词 | `extension/flows/xiaohongshu/ai-analyzer.js` | 系统角色就是明文：关键词分析员、信息流初筛员、线索分析员。模型调用走 `completeChat`，用的是用户在 `chrome.storage` 里的 Key |
| 触达频控与话术 | `extension/flows/xiaohongshu/outreach-policy.js`、`human-pacing.js` | 保守/标准/专业三档的小时间隔、日上限、活跃时段、7 天冷却、联系方式正则、默认话术模板、拟人停顿剖面，全部是常量 |
| TikTok MX 操作规程 | `extension/skills/tiktok-mx-draft/SKILL.md` | 从采集、双语、类目、SKU 绑定、汇率、估算标记到保存回读的完整规程。技能随扩展安装，不在 `.gitignore` |
| PTC 现场程序 | `.pagelens-flows/`（`.gitignore` 第 20 行）以及已入库的 `tools/listing.ptc.js`、`tools/listing-workers.ptc.js` | 忽略目录挡住了 Git，挡不住拿到本机目录的人。已入库的 worker 提示词要求西语/英语并行，并把「卵→蛋」这类类目搜索经验写进指令。该 commerce agent 明确不计算价格和库存，所以定价规则不在这一个文件里 |
| MX 本机执行器 | `native/mx-ptc-reprice.mjs`、`mx-ptc-seller.mjs`、`mx-ptc-repair.mjs`、`mx-ptc-orders.mjs`、`mx-draft-port.mjs` | 例如改价路径只接受 10 或 100 倍并回读 SKU。这些是店铺操作策略，随 Node 源码分发 |
| Temu 类目启发式 | `extension/flows/temu/product-listing/category-suggestion.js`、`taxonomy/` | 男装叶子类目的正则映射是自有判断。类目名词本身多半是平台公开信息，不要把整份 JSON 当成版权资产 |
| 通用系统提示 | `extension/lib/prompts.js` 的 `systemPrompt` | 工具路由和安全句。有产品价值，但单独拷走替代不了 L1 业务判断，标为 L1 边缘 / L2 顶部 |

L2 是可替代但很费时的壳：`extension/flows/catalog.js` 把 Shopee、Temu、SHEIN、Amazon、TikTok Shop、智猴云仓、小红书收成一个工作流目录。Shopee 上架文档写明默认并发 3、可调 1–10、页面等待约 45 秒、控件等待约 30 秒。`extension/flows/daily-operations/catalog.js` 写明方果订单、Temu 退款/客服/违规/资金/流量等入口 URL 和字段正则。这些是页面适配，平台一改版就会失效，适合作为签名后的声明式数据热更新，不适合当作商业秘密长期放在包内自认为安全。

L3 不要做防逆向投资。`extension/lib/openai.js` 只是把用户自己的 `apiKey` 放进 `Authorization: Bearer`。`scripts/bundle-agent-loop.mjs` 用 esbuild 把 `@mage-ai-lab/agent-loop` 打进 `extension/vendor/agent-loop-mini.mjs`。`extension/vendor/VERSIONS.json` 记录 marked（MIT）、DOMPurify（MPL-2.0 OR Apache-2.0）、mermaid（MIT）、KaTeX（MIT）、pdfjs-dist（Apache-2.0）。agent-loop 0.2.0 的 `package.json` 没有 `license` 字段，`VERSIONS.json` 也没记。继续以 Apache-2.0 整包分发或改成闭源之前，必须先补上这份自有依赖的许可证，不能靠「同一 GitHub 组织」默示。

跨境集成 `extension/integrations/cross-border/worker.js` 已经是「远端派单、本机执行」：配置键 `pl.crossBorderWorker.connection`，向以 `/api/worker` 结尾的地址 POST，完成时提交 `{ id, lease, result }`。它解决的是任务投递，没有把评分和提示词留在服务端。令牌格式只在客户端校验为 24–700 位的宽松字符集，并放在 `chrome.storage`。

### 1.2 五类真实场景

1. **解包换皮重发。** Manifest V3 扩展是 zip。Chrome Web Store 还要求代码可读，审查和用户都能看到 `flows/` 与 `skills/`。没有 `manifest.key` 时，未打包加载的扩展 ID 随路径变化，换一个目录就是另一个 ID，再换图标和名称即可重发。若来源代码仍是 Apache-2.0 且对方保留了声明，这条路径在版权上是许可行为，商标才是可以追究的部分。
2. **改本地存储白嫖。** 当前没有商业付费开关，但已有同类先例：桥接令牌、模型 Key、跨境 worker 配置都在本机。`extension/lib/bridge/auth.js` 只把 `plk_` 令牌的 SHA-256 交给扩展自己核对，默认任务令牌 10 分钟、最长 1 小时，这是本机 Agent 授权，不是付费资格。以后若在 `chrome.storage.local` 写 `pro: true`，改存储或改一行判断即可永久打开。
3. **多人共享一个账号或刷额度。** 跨境 worker 的 Bearer、`~/.pagelens/agents/<name>.token`（安装脚本把 `plk_` 令牌写成 0600 文件）都可以复制到第二台机器。本机没有席位、并发和配额账本。
4. **抓包重放。** `native/gateway.mjs` 写明 broker 不校验令牌，只把 token 转给扩展。worker 的 `complete` 虽然带 `lease`，核销在看不到的服务端；客户端令牌是长效的。没有 nonce 的接口，抓到一次授权请求就可以重放，直到服务端废止该令牌。
5. **拷贝 Native Host。** `native/pagelens-host.mjs` 约 1500 行明文 Node，`HOST_NAME` 为 `com.pagelens.host`，`HOST_VERSION` 为 `1.5.0`。`native/install-native-host.mjs` 的包装脚本是 `exec <当前 node> <仓库里的 pagelens-host.mjs>`，并把发现到的每一个扩展 ID 并进 `allowed_origins`。非 macOS / Linux 直接抛错。拷走仓库就拷走 host、网关和 MX PTC。

### 1.3 为什么扩展里没有防逆向银弹

Chrome Web Store 开发者计划政策的 Code Readability 要求原文要点是：不得混淆代码或隐瞒扩展功能；外部拉取的代码和资源同样适用。允许的 Minification 只有三类：去掉空白、换行、注释和块分隔符；缩短变量和函数名；把多个文件合并。违规通知 ID 是 Red Titanium，例子包括用 Base64 或 `\uXXXX` 把逻辑藏起来。

Manifest V3 附加要求是：扩展的全部功能必须能从提交的包里看出来。可以拉取外部数据和配置，这些资源不能包含逻辑。明确点名的违规包括 `eval` 远程字符串，以及做一个解释器去执行远程拉下来的复杂命令。远程执行只豁免文档化的 Debugger API 和 User Scripts API，而且豁免不及于扩展的其余代码。允许的服务器通信包括同步账号、拉取功能开关配置（逻辑仍在包内）、以及把数据交给服务器做运算。

由此得到的设计约束：

- 商店包可以 esbuild 合并、tree-shaking、缩短局部变量名。不可以控制流平坦化、字符串加密、加壳、运行时解密，也不可以让 WebAssembly 承担「把 JS 藏起来」的角色。
- 混淆只在不经过 Chrome Web Store 审查的企业私发包上有一点阻拦作用，而且只对顺手拷贝有效。美化工具能还原缩短后的名字以外的大部分结构。私有化客户本来就拿到了程序，混淆不是合同的替代品。
- 本地才能完成的动作（在页面里点击、填写）一旦进了公开包，补丁就能去掉任何客户端 if。密码学挡不住「把 if 删掉」。公开渠道的做法是不编译该分支，让没有服务端结果的壳没有商业价值。

`scripts/bundle-agent-loop.mjs` 今天只开了 `bundle`、`treeShaking: true`、`legalComments: "none"`，没有 `minify`。`legalComments: "none"` 会丢掉依赖里的许可证注释。Apache-2.0 与 MIT 都要求再分发时保留声明。这是合规缺口，不是防盗措施。

## 2. 瘦客户端 + 云端大脑

### 2.1 划分

```
侧栏 UI + 闭集 DOM 执行器          商业后端
（L3，可读，无配额权威）            （L1，登录后才执行）
  读页面事实 ──────────────────►  评分 / 类目 / 双语 / 定价
  闭集步骤参数 ◄────────────────  系统 Prompt 与 PTC 指令
  展示用的短时资格缓存              资格、席位、配额、nonce
可选 Native Host：本机文件与 Shell，不承载 L1 策略
```

留在扩展里的：

- 侧栏、设置、会话展示。
- 已经存在的确定性动作：按包内函数点击、填写、等待、回读。Shopee / Temu / SHEIN 的页面状态机可以留骨架，但阈值和选择器视为可替换数据。
- 用户自带 Key 的通用阅读模式。这条产品线今天就是 L3，继续本地调用 `extension/lib/openai.js` 是合理的，因为它卖的不是秘密提示词。商业工作流不要复用这条「Key 和 Prompt 都在本地」的路径。

放到服务端、每次请求都重新鉴权的：

- `scoreLeadIntent` 的词表和权重，以及 `ai-analyzer.js` 里三段系统提示。扩展上传结构化摘录，拿回分数和理由。
- TikTok MX 的字段生成。`listing-workers.ptc.js` 里的 `fieldAgent` 指令、`.pagelens-flows/tiktok-mx/` 的程序，改为服务端任务。扩展只收到标题、类目、属性、SKU 数值和估算标记。
- Temu 类目排序启发式。扩展可以继续附带公开类目树做离线兜底，排序结果以服务端为准。
- 配额、并发席位、触达额度。`outreach-policy.js` 的档位如果还要保留，账本在服务端。商店包不包含 `live_send`。
- 模型代理。商业模式下用户不把 Key 交给扩展去直连模型，避免提示词和用量都暴露在本机。

`extension/lib/prompts.js` 的通用页面 Agent 提示可以留在开源核心。商业技能提示不留。

Native Host 不升格成「云端大脑的本地副本」。否则企业把二进制拷走就再次得到 L1。Host 继续负责已授权目录的读写和显式允许的 Shell。MX 草稿的判断不放进 `pagelens-host.mjs`。

### 2.2 与远程代码禁令兼容

服务端只做下面三种返回，并且都要能在审查时讲清楚：

1. **运算结果。** 例如 `{ "intentScore": 82, "tier": "high", "reasons": ["..."] }` 或一份 listing 草稿 JSON。扩展不能把结果当脚本执行。这符合政策里「把数据交给服务器运算」。
2. **功能开关与声明式数据。** 选择器、文案模板、冷却时间数字、功能是否开启。扩展里的分支是写死的，配置只选择已有分支。这符合政策里的远程配置例子。签名和缓存机制交给发布方案，本文件只规定数据里不能出现可执行逻辑。
3. **闭集步骤参数。** 步骤名只能是包内已经实现的枚举，例如 `fill_text`、`set_sku_price`、`wait_control`。参数是字符串和数字。出现未知 `op` 必须拒绝，不能用动态导入、`eval` 或 `new Function` 兜底。新增动作只能随扩展发版。

不要把通用工作流解释器放进扩展，再让服务器下发「程序」。政策把「为远程复杂命令建造解释器」列为违规，即使那些命令看起来像 JSON。选择器热更新可以做；一个能表达任意自动化的远程 DSL 不能做。

Debugger API 和 User Scripts API 的远程代码豁免不能拿来给商业逻辑开后门。商店版应去掉这两项权限（权限瘦身见隐私研究）。企业版即使保留，也不要用它们加载未随包审查的业务脚本。

## 3. 商业授权与防白嫖

原则：扩展可以决定界面上锁不锁，不能决定请求算不算数。`chrome.storage` 里的布尔值、本地 JWT 解码结果、自己签发后写进扩展包的公钥挑战，都不是资格来源。攻击者改的就是这些。

### 3.1 账号与令牌

- 扩展是公开客户端，使用 OAuth 2.0 Authorization Code + PKCE。不在包内放 client secret。
- 访问令牌用 JWT，有效期 15–30 分钟，受众固定为商业 API。刷新令牌轮换：每次刷新作废上一枚；检测到旧刷新令牌被再次使用，作废整个令牌家族。
- 支付或合同系统的 webhook 是订阅状态的唯一写入者。浏览器打开「支付成功」页不会授予资格。
- 每个付费接口自己查资格，不信任几分钟前的 `/entitlements` 响应。扩展可以把该响应用于按钮状态，缓存必须短于访问令牌，并在登出时清除。
- 离线宽限若必须存在，只签发服务端签名的短时资格，有效期与访问令牌同级。不要签发按天计算的离线许可证。

这和现有 `plk_` 桥接令牌是两套凭证。桥接令牌继续管「哪个本机 Agent 可以驱动浏览器」。商业令牌管「谁买了哪项云端能力」。不要把 `TASK_TOKEN_DEFAULT_TTL_MS` 改造成付费开关。

### 3.2 计量与滥用

- 按任务、模型 Token、账号槽位在服务端扣减。扣减发生在工作执行时，不发生在扩展本地计数器。
- 团队方案限制并发席位和活跃刷新令牌数。超出时拒绝新的刷新，而不是只在侧栏弹一句提示。
- 写操作带一次性 nonce 和时间窗。跨境 worker 已有的 `lease` 应在服务端单次核销，并和账号而不是和可复制的 Bearer 绑定。
- 异常刷量按账号和设备家族限流。扩展 ID 相同是正常情况，不能用来限流。

纯本地的点击仍然可以被改包绕过。所以商店构建不包含小红书真实发送、不包含内部跨境站集成。公开包里的获客能力停在「把摘录交给服务端并展示返回的名单」。

### 3.3 扩展身份

- 正式包在清单中写入 Chrome `key`，把扩展 ID 固定为商店分配的那一个。当前 `extension/manifest.json` 没有 `key`。
- 服务端记录 `Origin: chrome-extension://<正式 ID>/`，拒绝其他扩展来源。这只能挡住浏览器里的冒牌扩展，挡不住自己设置 Origin 的脚本。脚本仍然要过账号、资格和 nonce。
- Native Host 的 `allowed_origins` 只写这个正式 ID。安装器今天会把本机历史未打包 ID 全部并进去，正式安装包不能复用这段逻辑。
- 不在扩展包里放 API 共享密钥。每个安装在登录时注册自己的设备记录即可，该记录可以撤销，但不要假设它无法被复制。复制的代价用席位上限消化。

## 4. 构建、Native Host 与法务

### 4.1 商店构建与企业构建

两套构建都从同一源码树裁剪，不维护两份业务逻辑。

Chrome Web Store 与 Edge 商店包：

- esbuild 合并与 tree-shaking。Minify 只使用政策允许的三种形式。若审查反馈难读，改为提交未缩短标识符的包，防盗不依赖缩短变量名。
- 不产出 `.map`，不把 `tests/`、`tools/`、`native/*ptc*`、`.pagelens-flows/` 打进 zip。
- 剔除 `extension/integrations/cross-border/`（硬编码内部工作台）、小红书 `live_send` 路径、开发用 inbox 入口。
- `legalComments` 改为保留第三方声明，并在包内放一份 `NOTICE`，覆盖 Apache-2.0、MIT、以及 DOMPurify 的双许可证选择。
- 通用阅读核心若继续开源，商店商业包只引用它的构建产物，不把 L1 源码再以 Apache-2.0 发布出去。

企业私发包可以做更强的裁剪和水印，仍然不要把混淆当成主防线。水印是构建常量里的租户 ID 加上服务端调用日志，用来追责，不是用来阻止阅读。对方能改掉水印，所以合同里同时要求不得去除版权与租户标记。

### 4.2 Native Host

现状是源码级分发：包装脚本指向仓库路径和 `process.execPath`，Windows 不能安装，`allowed_origins` 只增不减。`pagelens-host.mjs` 还直接 import `extension/lib/agent/shell-policy.js`，宿主和扩展共用一份策略源码，这是好事，二进制化时不能默默复制出第二份口径。

| 路线 | 能挡住什么 | 挡不住什么 | 建议 |
| --- | --- | --- | --- |
| 维持明文 `.mjs` | 什么都不挡 | 整目录拷贝 | 仅限内部开发 |
| Node 单文件可执行（SEA） | 顺手拷源码目录 | 快照仍可被抽出；策略仍是 JS | 个人付费阶段用来做可安装伴侣，签名后再发 |
| Go 或 Rust 重写 | 提高随手阅读成本，便于交叉编译和代码签名 | 下定决心的逆向；若把 L1 编译进去，逆向之后壁垒仍丢失 | 只有在 Shell/文件边界需要独立发行时再重写，L1 仍不进二进制 |

无论哪条路线，macOS 用 Developer ID 签名并公证，Windows 用 Authenticode。签名证明发行者，不证明别人无法分析程序。进程互相校验哈希可以识别被替换的宿主，不能识别「原样复制到另一台电脑」的宿主。复制问题用 `allowed_origins` 单一正式 ID 加上「宿主不持有 L1」来解决。

80% 的阅读和云端工作流不应要求安装宿主。宿主是可选项。这个切分同时降低盗拷面和安装门槛，发布细节见发布研究。

### 4.3 法务兜底

Apache-2.0 在本仓库已经是实权许可证，不是占位字符串。它给予永久的版权许可（复制、演绎、发行、商用）和专利许可，不给予商标许可。已经把某一版交给被许可人之后，不能靠下一版改协议收回那一版的权利。公开历史里已经包含的 `scoring.js`、`SKILL.md` 和 `outreach-policy.js`，即使以后从默认分支删掉，已克隆的人仍可在 Apache-2.0 下使用那一版。商业秘密只可能存在于尚未公开的 `.pagelens-flows/` 和服务端新策略。发布负责人需要核对哪些 L1 文件已经出现在公开远端。

建议的许可证处置：

- 已公开的通用执行层可以继续 Apache-2.0，保留 `NOTICE` 和版权头。
- 新的商业模块用专有许可，从第一个对外提交开始就不要再标 Apache-2.0。不要把专有代码和 Apache-2.0 代码混在同一个未声明边界的包里。
- 专有许可至少写明：禁止再分发和解包后的再上架、保留版权与租户标记、不授予商标、服务端账号不可转让超过购买席位、违约可以吊销密钥。
- 商标单独保护产品名、图标和商店列表。Apache-2.0 分叉可以存在，但不能叫做 PageLens 或使用同一商店身份。
- 中国软件著作权登记的是具体版本，登记不取消已发出的 Apache-2.0 许可。用它为尚未以 Apache-2.0 发布的商业版本留存权属证据。
- Chrome Web Store 的版权投诉只适用于超出许可证的复制：剥掉 Apache 声明、抄走从未开源的服务端代码、或商标仿冒。对守约的 Apache-2.0 分叉提出投诉没有基础。
- 不要为了「防抄」去申请已经随 Apache-2.0 版本公开的实现专利；该版本的被许可人已经得到专利许可。新的服务端策略优先作为商业秘密留在服务器，而不是写进客户端再去申请专利。

`@mage-ai-lab/agent-loop@0.2.0` 未声明许可证。在补上与 Apache-2.0 兼容的许可证或确认由同一权利人闭源再授权之前，不要把它打进对外商业包后声称整个包都是专有的。DOMPurify 若选择 Apache-2.0 那一侧，按 Apache-2.0 随包保留声明即可；若修改了 DOMPurify 文件本身，要重新核对 MPL-2.0 一侧是否被触发。

## 5. 按商业阶段投入

| 阶段 | 用户怎么买 | 钱主要花在哪 | 明确不做什么 |
| --- | --- | --- | --- |
| 个人付费 SaaS | 账号订阅，自己的浏览器 | 把 L1 移到 API；PKCE、短时 JWT、按任务扣费；商店包裁剪；修复 NOTICE | 不做混淆，不做本地 `pro` 开关，不重写 Native Host |
| 团队订阅 | 席位 | 刷新令牌家族、并发席位、共享配额、lease 单次核销、正式扩展 ID 与宿主白名单 | 不把团队策略下发成远程解释器 |
| 企业私有化买断 | 合同 + 可离线的后端 | 租户水印、审计日志、签名后的宿主安装包、专有许可和软著 | 接受客户能读到交付物。离线交付等于把那一份大脑卖出去，用合同和价格覆盖，而不是用加壳假装没有交出 |

个人阶段的付费点应该是「云端判断和额度」，不是「本地多一个按钮」。按钮会被改包。判断在服务端，改包只得到一个不会评分、不会生成草稿的壳。

### 改造清单

**P0，对外发版前必须完成**

| 项 | 位置 | 验收 |
| --- | --- | --- |
| 停止把新产品代码默认成 Apache-2.0 | `package.json`、`LICENSE`、以后的商业目录 | 商业目录有专有许可头；已发布的 Apache-2.0 历史有书面说明，不假装可以收回 |
| 商店构建清单 | 新的构建脚本，不改当前开发用 `scripts/bundle-agent-loop.mjs` 的开发行为也可以，但发布物必须另出 | zip 内不存在 `tests/`、`tools/`、`*.map`、`integrations/cross-border/`、小红书真实发送实现；`NOTICE` 存在 |
| 确认 agent-loop 许可证 | `extension/vendor/VERSIONS.json`、依赖包 | 有 SPDX 标识或权利人书面授权，再进入对外包 |
| 付费资格不落本地布尔 | 新的商业 API | 清空 `chrome.storage` 不能获得评分或草稿生成；未带有效访问令牌的请求被拒绝 |
| 公开包与 L1 分离 | `scoring.js`、`ai-analyzer.js`、`outreach-policy.js`、`skills/tiktok-mx-draft/SKILL.md`、`tools/listing*.ptc.js` | 商店包中这些策略不再以可复用源码出现；服务端持有当前版本 |

**P1，和个人收费一起**

| 项 | 位置 | 验收 |
| --- | --- | --- |
| PKCE 登录、15–30 分钟访问令牌、刷新轮换 | 新后端与侧栏登录 | 重放旧刷新令牌会使整个家族失效 |
| 评分、获客提示词、MX 字段生成改为结果 API | 上述 L1 文件改为调用方 | 请求体是摘录或商品事实，响应体没有可执行代码 |
| 闭集步骤执行器 | 现有填表函数 | 未知 `op` 失败；包内没有远程 JS 加载 |
| 正式 `key` 与单一 `allowed_origins` | `extension/manifest.json`、`native/install-native-host.mjs` | 生产宿主清单只有商店扩展 ID |
| 宿主可安装化 | `native/pagelens-host.mjs` | 至少一种签名后的安装包，且不内嵌 L1 提示词 |
| esbuild 保留法律声明 | `scripts/bundle-agent-loop.mjs` | 发布构建不再使用 `legalComments: "none"` |

**P2，团队与企业**

| 项 | 验收 |
| --- | --- |
| 席位、配额、nonce、worker `lease` 服务端核销 | 复制 Bearer 或 `plk_` 文件不能无限并行 |
| 租户构建水印和调用审计 | 给定一次滥用调用能对应到合同主体 |
| 宿主的 macOS 公证与 Windows Authenticode；补上安装器今天缺失的 Windows 注册 | 签名校验失败的宿主不会被扩展信任 |
| 专有版本的软著、商标和商店投诉材料 | 材料覆盖的是未按 Apache-2.0 授权的代码和品牌，而不是守约分叉 |

## 和另外两份研究的边界

- 隐私与权限决定商店包能不能带 `debugger`、`cookies` 和 `<all_urls>`。本文件要求的是另一件事：就算权限能过审，L1 源码也不要进公开包。
- 发布与热更新可以签名下发选择器和开关。那些包是数据。评分函数、定价判断和 PTC 指令不走那条通道，它们留在服务端执行。
- 三份研究一致的底线：Chrome Web Store 包可读、可 minify、不可混淆；MV3 不执行远程代码；Apache-2.0 不是商业专有许可。
