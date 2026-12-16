# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security
- 外部 Agent token 会话接入信任护栏（`lib/bridge/trust-guard.js`）：数据流向 token origins ∪ 出站白名单之外 → `EGRESS_NOT_ALLOWED`；命中不可逆动作清单（发布/删除/上传/改设置/可执行下载/付款页）→ `CONFIRMATION_REQUIRED` + `pendingId` 进侧栏待批准队列，批准后相同参数重试执行一次。token 新增「出站白名单」与「免不可逆清单确认」（默认关、审计记 `optOut`）。inbox 带 token 的 `cose_publish` 同样进队列；无 token 的 job 不变。
- 只有 CSS 选择器的 `trusted_click` / `click` 会先读取按钮可见文字，再走不可逆清单（发布 / 删除）。下载在重定向后检查最终 URL，目的地不在允许范围内则取消并 `EGRESS_NOT_ALLOWED`。新增 cookie 工具 `get_cookies` / `set_cookie` / `remove_cookie`（scope `cookies`，出站与不可逆规则与其他浏览器工具相同；`chrome_call` 仍不开放 `cookies.*`）。
- 回答渲染不再放行模型输出里的 `style` 属性（可伪装或遮挡确认按钮）；只保留 KaTeX 公式自身的排版样式。

### Changed
- **小红书热点话题获客（`0.12.22`）** Bot 可通过直连或中继下发只读采集任务，插件在后台按已验签的规则执行并回传统计。插件可选与 Bot 相同的行业，任务轮询退避时显示错误原因。修复首次站点授权提示被工作流窗口遮挡的问题。
- **跨境助手（`0.12.21`）** 商家安装包可直接加载解压目录，支持核实浏览器已登录的 Temu 店铺，并修复前台选品时的权限、搜索词识别和页面等待问题。
- **小红书「热点话题获客」（`0.12.20`）**：彻底移除私信与评论区触达能力（安全触达策略、话术模板、敏感词校验、草稿预填、频控账本与真实发送开关），专注只读热点/关键词线索采集、拟人浏览、AI 筛选/深度分析/离线重分析、JSON/CSV 导出、CRM 线索入库与后台 `xhs_collect_leads` 采集，同步更新声明式规则载荷、单测与 Bombadil 离线演练。
- 主循环依赖 `@mage-ai-lab/agent-loop` 从 0.1.3 升到 0.2.0。Chrome 侧栏仍只打包 `/mini`（`createMiniAssembledLoop`）；Node PTC 脚本仍引用 `/ptc`。
- **TikTok MX 多窗口并发隔离、自动关窗与 Token 计量**：并发任务组在独立非聚焦窗口中运行并绑定 `windowId`，完结后若窗口仅含本次自动化标签则自动关闭整窗；在 `receipt.json` 记录 PTC 逐次调用的精确 Token 消耗；支持源站错误页指数退避重连、非聚焦窗口规格大小写归一化、模型 JSON 容错重试及 `/product/listing` 返回路径。
- **TikTok MX PTC 全链路提速与店铺经营范围自适应**：冷启动建草稿并行提前上传首批主图、复用来源标签进入新建页、优先采纳后台 `✨ 建议` 类目（自动展开折叠建议）并按店铺允许经营范围过滤；遇超出经营范围或无直配类目时自动回退至店铺可经营类目树中就近匹配；`ptc_mx_seller_action` 动态读取后台实时价格上限、补齐 `delist_listing` 与 `optimize_listing` 异步传播核对，并通过 ProseMirror 视图保留双语详情图节点。
- 宽泛权限改为按需申请。书签、历史、下载、cookie、通知、剪贴板、标签网址、标签组、用户脚本、Native Messaging、`tabCapture`、`webNavigation`、`favicon`，以及全部主机权限（含 `<all_urls>`）改为 optional。第一次使用对应功能时说明原因并单独申请。`debugger` 与 `tts` 仍在安装时申请，因为 Chrome 不允许把它们做成可选权限。已安装用户已经授予的权限会保留。
- 项目以 Apache-2.0 发布（`LICENSE`）；新增 `SECURITY.md`；`package.json` 版本与 manifest 对齐为 0.12.1；`extension/vendor/VERSIONS.json` 记录第三方库版本，`npm test` 校验。
- 下载的字幕和转写稿改为写入 `~/.cache/pagelens-docs`，不再自动落到 Obsidian 文稿文件夹。
- 文本模型改为多服务商：可新增多个 OpenAI 兼容 Provider、扫描/手填模型、勾选可选模型，并在对话底部切换。
- `run_shell` 拦访达 / 递归扫盘：整串匹配（含 `bash -c`、`/usr/bin/open`），换目录 `ls` 满 8 次或连续拦截 3 次后强制收束。
- 同传译文 `max_tokens` 提到 4096–8192；碰到输出上限先加大预算重试，仍截断才跳段。
- **文件 inbox 默认关闭**：设置里新增开关（旧版本隐式保存的 `agentInboxEnabled: true` 不再生效，需要重新打开）；`paste_html` / `wechat_fill_draft` / `cose_publish` 只选 `agentBridgeOrigins` 白名单内的标签，并且每个 job 弹窗确认（60 秒未确认按拒绝）。
- inbox 轮询：关闭时不建 alarm；去掉每轮 ping、目录只创建一次，稳态每轮 1 个 Native Host 进程；Host 不可用时 1→30 分钟指数退避；打包安装的周期改为 30 秒（Chrome 的下限），解包仍为 6 秒。
- 视频同传的调度器与配音播放移入 offscreen 文档（`lib/interpret-host.js`），关闭侧栏不再中断；重新打开侧栏会同步正在进行的任务并可停止。侧栏经 SW 下发指令（`pl.interpret.cmd`），页面控制与 Native Messaging 由 SW 代理。纯享音频模式仍在侧栏内播放。
- offscreen 文档由录音与同传共用：任一方仍在使用时不会被关闭；剪贴板写入遇到该文档时不再强行关闭它。

### Removed
- 旧同传引擎 `runInterpret`（`lib/interpret.js`）及只服务它的 `interpret-sync.js`、`interpret-pipeline.js`、`live-audio-playback.js`；`test_interpret_flow` 改测生产路径（侧栏 → SW → offscreen → `runPlannedInterpret`）。

### Added
- **inbox `agent_prompt` 后台运行**: 新增 `runtime`（`auto` 默认 / `panel` / `headless`）。侧栏没打开时不再返回 `SIDEPANEL_NOT_OPEN`，而是改用 Service Worker 里的委托运行器执行（Chrome 不允许无手势打开侧栏，所以不再依赖它）；无人值守，受 origin 白名单 / 意图胶囊 / 待批准队列约束，新增 job 字段 `capsule` / `maxSteps` 与错误码 `HEADLESS_UNAVAILABLE` / `CONFIRMATION_REQUIRED`。CLI 增加 `--runtime` / `--capsule-json` / `--max-steps`。
- **`set_checks` 工具**: 按标签文字批量勾选/取消复选框、开关、单选（含 Radix/shadcn 的 `button[role=checkbox]`），真实点击 + 回读确认；侧栏 Agent 与 bridge 均可用。
- **`tools/doocs-publish.mjs`**: Doocs/COSE 多平台发布的确定性脚本（inbox `bridge_call`，不走 LLM，默认 dry-run，`--confirm` 才点确定）。

- **inbox `agent_cancel`**: 外部 agent 可停止运行中的 `agent_prompt`（CLI：`agent-inbox.mjs cancel [id] [--all]`），被取消任务 outbox 为 `CANCELLED`；排队中的任务可直接撤销。JEV 服务地址为本机/内网时，模型名与 API Key 可留空。
- **inbox `agent_prompt`**: 外部总控写文件即可让侧栏 chrome-agent（LLM）执行自然语言任务并回写 outbox（`summary` / `steps` / `metadata`）；不依赖 bridge 与 9222；需侧栏保持打开，错误码 `SIDEPANEL_NOT_OPEN` / `AGENT_BUSY` / `TIMEOUT` 等；开关 `agentPromptEnabled`（默认开）。CLI 增加 `--prompt` / `--prompt-file` 等参数。
- **inbox 活动记录**: 任务执行时图标角标（`...` / `OK` / `ERR`），侧栏设置新增「外部 Agent 活动」列表（最近 50 条，不含参数正文）。
- 媒体助手支持 `PAGELENS_COOKIES_FROM_BROWSER` / `PAGELENS_COOKIES_FILE`，让 yt-dlp 携带登录态。
- **外部 Agent 控制入口（bridge，默认关闭）**: CDP → Service Worker `__pl.call()`（另有扩展页消息、inbox `bridge_call`）；握手/能力发现、幂等、async 任务、结构化错误码、origin 白名单、`DEBUGGER_BUSY` 重试策略；新增确定性工具 `read_rendered_html`（内联样式）、`pick_rich_editor` / `wechat_pick_body_editor`、`verify_editor_content`、`copy_selection_trusted`、`paste_rich_trusted`（可信粘贴 + 回读校验 + 重试，无 innerHTML/合成事件兜底）、`set_input_value`；剪贴板在 SW 里经 offscreen `execCommand("copy")` 写入；参考客户端 `tools/pl-bridge.mjs`，规范见 `docs/agent-interop.md`，e2e 见 `extension/tools/e2e_bridge.mjs`。inbox 改用共享的 `getCdp()`，避免与 bridge 对同一标签重复 attach。
- **Agent file inbox（外部 Agent ↔ PageLens）**: `~/.pagelens/agent-inbox` / `agent-outbox` 协议；SW 用 `chrome.alarms` 轮询；支持 `clipboard_write` / `paste_html`（优先 CDP 可信 Meta+V，禁止仅 insertHTML 冒充成功）/ `wechat_fill_draft` / `cose_publish`；CLI `tools/agent-inbox.mjs`；说明见 `docs/agent-inbox.md`。

- 可信输入（`chrome.debugger`，设置里可关）：`trusted_click`（左/右键、双击）、`hover`、`trusted_type`、`press_keys`（含 Ctrl/Meta+A/C/V/X/Z 真实编辑命令）、`drag_drop`（原生 HTML5 拖放）、`upload_file`（`<input type=file>` 或自定义上传按钮）、`handle_dialog`；`click`/`fill` 等遇到 alert/confirm 不再卡死，会提示并交给 `handle_dialog`；`screenshot` 支持 `fullPage` 与 `selector`。空闲 20 秒自动分离调试器以收起横幅。
- 下载与会话：`download_file`、`list_downloads`、`save_page_mhtml`、`recently_closed_tabs`、`restore_closed_tab`、`web_search`（默认搜索引擎）；`download_file` / `upload_file` 属特权操作，按授权模式确认。
- `act_element` 带编号滚动时滚动控件所在的内部滚动容器。
- manifest 新增权限：`debugger`、`downloads`、`sessions`、`search`、`pageCapture`。
- 剪贴板支持富文本和图片：`clipboard_read` 读 text/html/图片（图片附到对话），`clipboard_write` 可写 html/图片，新增 `copy_selection`（带格式复制页面选区）与 `paste_into_page`（向输入框/富文本编辑器粘贴，优先派发 paste 事件）；`get_selection` 加 `rich`；侧栏「复制回答」同时写入 HTML 与 Markdown。
- 配置并启用 JEV 后，Agent 多出 `snapshot_controls`（带编号的控件表，含 shadow DOM 与跨域 iframe）、`act_element`（按编号操作，执行前校验过期与遮挡）、`jev_next_action`（JEV 一次请求选出操作与目标，可自动执行）。
- `click` / `fill` / `select_option` 顶层找不到时自动探测所有 iframe（含跨域）并只在命中的 frame 执行；选择器与文字匹配、`list_controls`、`query_dom` 支持 open shadow DOM；`list_controls` 新增 `allFrames`。
- `run_js` 遇页面 CSP 禁 eval 时依次退到 MAIN 世界、`chrome.userScripts`（需在扩展详情页开启「允许用户脚本」），仍失败会明确提示 CSP 并建议改用结构化工具。
- Agent 补 `extract_pages`、`wait_for_navigation`、`clipboard_read`、`list_directory` / `read_file`（本机只列一层、限根目录）。
- **一键剪藏至 Obsidian 独立卡片与 Chrome 书签联动 (Clippings & Footprint Recall)**:
  - 新增 `extension/lib/clippings.js`：核心剪藏逻辑，生成带标准 YAML Frontmatter（title, url, date, tags, clipping_id, source）与思考备注的独立 Markdown 卡片文件（`PageLens/clippings/YYYY-MM-DD-slug-id.md`）。
  - Chrome 书签联动：保存时自动查找或创建 Chrome 收藏夹专用目录 `PageLens 智库`，书签标题前置用户随手备注（如 `[思考前15字] 网页标题`），提升地址栏直达与检索体验。
  - 智能回显（Smart Recall / Footprint Recall）：在用户二次访问曾剪藏过的网页时，侧栏上下文自动弹出轻量回显横幅（`💡 本页曾剪藏过 N 条笔记：“...”`），支持一键点击查看完整历史笔记卡片，形成双向知识闭环。
  - 新增单条 Assistant 消息底部「⭐ 剪藏」按钮及简洁交互弹窗（支持编辑标题、URL、备注、标签与独立选项开关）。
  - 新增单元测试 `extension/tools/test_clippings.mjs`，覆盖 URL 规范化过滤、Frontmatter 结构与书签标题组装校验。

### Fixed
- 修复 TikTok 墨西哥类目搜索在打开级联输入框后再次点击外框导致面板被关掉的问题：`categorySearchOperation` 在聚焦输入后就地清空并选中文本，`resolveCategory` 与 `repairHostedDraft` 通过 `trusted_type` 无 `selector` 直接写入；`categorySearchQuery` 与 `listing-workers.ptc.js` 改为生成 1–3 个大陆简体中文类目关键词并显式转写日文汉字（如 `卵 -> 蛋`、`調理器具 -> 厨具`），合并搜索结果后按命中词重选应用。
- TikTok 墨西哥类目搜索改为简体中文关键词。卖家类目框不匹配西语或英语；创建时用真实输入搜索，候选合并搜索结果和卖家建议，再由 PTC 选择，并记住这次中文关键词。
- TikTok 墨西哥多 SKU 改价改为真实输入。卖家行内价格和库存控件会忽略页面脚本的合成输入，导致「另存为草稿」无提交、刷新后误报 `Unexpected stock change`。单 SKU 的批量编辑控件保持原路径；多 SKU 逐行用 `trusted_type` 写入后再保存。

### Changed
- 加速 TikTok 墨西哥新建上架与闭环衔接：`generateText` 传入紧凑 JSON 系统提示词并去除文案字数计数推理开销；`createDraft` 在文案生成期间并行预选类目并启动属性读取与决策，合并图片批量下载并复用已核对的属性目录；收敛类目/属性/提交/列表轮询节奏，`waitForListing` 复用同一卖家标签页，并在 `agent-inbox` 新增 `--follow-up` 延续全流程短窗口轮询。
- TikTok 墨西哥改价兜底读取售价上限：卖家价格控件的「价格不能超过」提示 span 可能在改价观察窗口内不渲染，导致超上限价格被暂存、保存被表单校验静默拦截并误报 `Unexpected stock change`。改价循环现在先用独立脚本读取每个 SKU 价格控件自带的 `price_limitation.max_sale_price` 配置，直接以 `min(请求价, 上限)` 作为页面输入目标（多档不同上限视为无兜底）；页面提示仍优先生效，上限回执与上限计划文件照常记录。回执与文档口径：上限来自提示或控件配置。
- 多选类任务过慢：`list_controls` 现在包含复选框/开关/单选（带 `checked` 与标签文字），弹窗内控件排在最前，默认 60、上限 150；工具结果归档阈值 1800→6000 字符、分页 3000→6000，避免小结果被迫分页多轮读取；页面被操作后再次读取同样参数不再被当作重复调用拦截；系统提示加入"并行调用 / 批量勾选"指引。

## [0.12.0] - 2026-09-11

### Changed
- 同声传译改为按序组句：保留未完成句尾，模型在同一次请求中判断可翻译前缀并输出中文，校验前缀与后缀能完整还原原文。
- 翻译携带最近三条已确认原文/译文，维护有界术语参考；识别失败缺口、拖动和换会话会清理相关状态。
- 配音队列支持一块音频产生零至多条句段；开播不足一批时继续采音，结束时提交剩余尾句。识别、翻译与合成请求均有超时。
- 移除英文 800 字符、中文 240 字符的静默截断；模型明确报告输出截断时拒绝配音。TTS 失败的译文按时间顺序显示。
- 新增跨块否定、乱序、分句格式校验、尾句、上下文、超时和队列回归测试；日志 build 为 `semantic-interpret-v1`，新归档标记处理版本。

## [0.11.0] - 2026-09-11

### Added
- **Tool Output Guardian (长工具返回拦截与归档)**:
  - 新增 `extension/lib/agent/artifact-store.js`：实现 L1 内存快表 + L2 IndexedDB（`pagelens-data`）双层持久化存储，支持按 `sessionId` 分组隔离、分卷翻页（`readArtifactPage`）、全文纯词法检索与生命周期垃圾回收（`deleteSessionArtifacts`）。
  - 新增 `extension/lib/agent/tool-guardian.js`：对单次超过 1800 字符的工具返回进行自动拦截并归档，向模型上下文注入结构化引导卡片（包含 Handle 唯一句柄、总字符数、分卷总页数及约 450 字符前瞻预览），保护 Context Window；内置白名单防止检索工具自身递归拦截。
  - 新增核心常驻检索工具：在 `extension/lib/agent/tools.js` 注册 `search_tool_artifact`（纯浏览器沙箱正则/关键词快速词法检索，单次匹配耗时 <2ms）与 `read_tool_page`（按页精确翻阅指定分卷），零外部网络请求，无需配置向量 Embedding 模型。
  - 新增端到端自动化测试套件 `extension/tools/test_guardian.mjs`，覆盖多页存储、拦截归档、Agentic 搜索召回和会话级联垃圾清理。

### Changed
- **上下文治理与安全截断 (Context Governance & Truncation)**:
  - 吸收 `ppeng-agent-core` 的 Micro-Compact 微压缩机制：历史轮次中已消费的旧 tool 结果在下一轮自动收拢为极简单行 Stub 标记（保留 tool call 和 artifact 句柄引用，移除长正文），大幅节省上下文空间。
  - 引入 Safe Session Cut 安全会话截断：超长会话（≥14 轮且超出预算）时锚定保留首轮用户意图（防目标漂移）与最近的活跃交互窗口，安全裁剪中间冗余轮次，并严格遵循 Tool Wave 成对安全规则，杜绝破坏 OpenAI API 校验；底层 IndexedDB 始终保留无损对话全量记录。
- **会话生命周期清理 (Session GC)**:
  - 侧栏删除会话时联动调用 `deleteSessionArtifacts` 级联清理该会话产生的所有 Artifacts，避免 IndexedDB 存储泄露与膨胀。
- **版本号升级**:
  - `manifest.json` 与 `README.md` 版本号递增至 `0.11.0`。

---

## [0.10.0] - 2026-09-11

### Added
- **MCP (Model Context Protocol) 协议原生支持**:
  - 本机 Native Host (`native/pagelens-host.mjs`) 支持标准 MCP 协议，通过 JSON-RPC 2.0 暴露 `tools/list` 与 `tools/call` 接口。
- **安全护栏与 HITL (Human-in-the-Loop) 确认**:
  - 新增 `extension/lib/agent/guardrail.js`，针对高危文件读写与命令执行引入用户显式交互确认拦截。
- **多工具路由与工具集管理 (Tool Router & Toolsets)**:
  - 扩展 51 项 Agent 工具，支持按功能域（`core_reader`, `tab_ops`, `page_actions`, `fs_ops`, `system` 等）按需动态挂载与路由。
- **同传控制器解耦与音频质量检测**:
  - 新增 `InterpretController` 独立接管同传生命周期与状态机。
  - 新增 VAD 语音活动检测与 `speech-quality.js` 声音质量判定。

---

## [0.9.8] - 2026-09-10

### Added
- PDF 抽取支持（arXiv, alphaXiv, 本地 PDF）。
- 视频一键总结与当前页同声传译。
- Index-TTS 配音支持与克隆原声音色。
- 本机文稿文件夹与 Skill 目录授权。
