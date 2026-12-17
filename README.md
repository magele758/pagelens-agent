# PageLens Agent — 在 Chrome 侧栏抽出已登录网页表格、摘要并按口令点选

在 Chrome 原生侧栏里直接读懂当前已登录网页、抽出表格并生成带原文引用的摘要，再按你的口令点选页面；没有 PageLens 自建中转服务器，配置与历史记录保存在本机浏览器存储中，提问时仅在保留当前页共享且抽取到正文时自动附带当前页正文（点 `×` 会移除自动附带，但若扩展仍具站点权限，模型后续仍可按工具调用 `extract_page` 读取），连同续聊上下文与所配认证凭据（API Key 的 Bearer 凭据，及 Cookie 代理模式下转发的指定站点 Cookie——若同时填写 API Key 则两者都会发送）直连发往**你自己配置**的模型端点（支持 tool calling 的 OpenAI 兼容服务商、自选代理，或本机 Ollama / LM Studio）；若主动开启可选的 Langfuse 运行追踪，追踪上报还会把模型轮次消息（可能含共享页面正文与历史对话）、助手回复与推理文本（如模型返回）、工具参数与结果以及当前标签页 URL 与标题（独立于是否共享正文）发往你自行配置的 Langfuse 端点。

> **唯一入口（桥接尖刀：`pagelens-agent`）**：本仓库是唯一安装与体验出口——不要求注册账号、不跳转第三方托管控制台；拉取本仓即可直接加载 `extension/` 开始使用。

## 90 秒快速体验（Quickstart <= 90s）

扩展已预打包 `extension/vendor/agent-loop-mini.mjs`，首次体验**无需 `npm install`**（本地烟雾脚本需 **Node.js 22+**，与 CI 运行环境一致）。复制下面一条可自动结束的命令（实测约 5–15 秒，验证生产侧栏使用的 `loop-kernel` 与 `test_tools.mjs` 覆盖的 68 个核心工具注册后正常退出）：

```bash
git clone --depth 1 https://github.com/magele758/pagelens-agent.git && cd pagelens-agent && node extension/tools/test_loop_kernel.mjs && node extension/tools/test_tools.mjs
```

接着在 Chrome 中 3 步完成加载与首轮提问：

1. 打开 `chrome://extensions` → 开启右上角「开发者模式」→ 点「加载已解压的扩展程序」，选择仓库里的 `extension/` 目录。
2. 打开任意一篇已登录网页或带表格的页面，按 `Alt+L`（或点工具栏图标）打开侧栏。
3. 点侧栏右上角设置图标 → **基础配置 → 管理服务商与模型 → 新增服务商**：选择预设（或填接口地址、认证凭据与支持工具调用 `tool calling` 的模型 ID），点 **「添加并扫描」**（首次请求未授权的接口域名时，PageLens 会先弹出「需要授权」对话框，点「授权」后再在 Chrome 权限弹窗中点允许即可；未自动扫出时在卡片内「手动添加模型」并勾选），回到对话底部选中该模型即可提问（例如「抽出当前页表格并写 3 条摘要」）。

没有真实 API Key 时，可在另一个终端启动仓库自带的本地 Mock 服务（前台常驻，按 `Ctrl+C` 停止；仅返回固定流式回显以验证侧栏连通，**不会**调用工具或抽取真实表格）：

```bash
python3 extension/tools/mock_llm.py
# 可选就绪检查（另开终端，返回 pong 即就绪）：
# curl -fsS http://127.0.0.1:18787/v1/chat/completions -H 'Content-Type: application/json' -d '{"model":"mock-text","messages":[{"role":"user","content":"ping"}]}'
```

在「新增服务商」里选预设 **「本地 Mock（开发）」**（地址 `http://127.0.0.1:18787/v1`，密钥填 `local`，模型 ID 填 `mock-text`；如需测试截图看图，可勾选「图片理解使用当前文本模型」，或在保存后的服务商卡片中先手动添加 `mock-vision` 再在图片理解模型中选择）并点 **「添加并扫描」**（首次连接未授权的 `127.0.0.1` 时，先在 PageLens 的「需要授权」对话框点「授权」，再在 Chrome 权限弹窗中点允许；由于 `mock_llm.py` 未实现 `GET /v1/models`，扫描会报错，属预期现象，手填的 `mock-text` 仍会正常保存并勾选），回到对话即可零密钥体验侧栏读页与流式响应。

> 开发者如需修改源码或跑全量回归，再执行 `npm install && npm test`（`scripts/run-tests.mjs` 当前发现 250 个扩展单测文件）。

## 实机演示与体验证明

![PageLens Agent 侧栏实机演示：抽出已登录网页表格、按口令筛选并点回原文引用](docs/demo-sidepanel.gif)

*说明：以上 GIF 录制自本仓真实 `extension/sidepanel/` 源码在本地 Chrome 中运行（左侧为本地模拟已登录运营报表页，右侧侧栏接入外部本地 OpenAI 兼容模拟响应服务 `demo-compat`，该演示脚本不随仓库分发），用于直观展示接入支持工具调用的兼容模型后的真实侧栏表现：`click` 工具卡片、Markdown 表格渲染、`〔1〕` 原文高亮回跳与底部 `授权范围` 状态条。复现抽表与点选需配置你自己的 OpenAI 兼容模型（如 OpenAI / DeepSeek / Kimi / Ollama 等）；仓库内置 `mock_llm.py` 仅做无密钥流式连通回显。*

**从克隆到首轮体验的典型步骤（CLI 验证已实测数秒内完成，浏览器加载与首次模型回复耗时取决于网络与所选模型，通常在 60–90 秒内）：**

- **第 1 步（CLI 约 5–15 秒，已实测）**：运行上方 `git clone && ... && test_tools.mjs`，数秒内完成浅克隆并验证 `loop-kernel`（~0.05s）与工具层（~2.5–3.5s）。
- **第 2 步（浏览器加载与配置）**：在 `chrome://extensions` 加载 `extension/`，打开目标已登录网页按 `Alt+L` 呼出侧栏，输入框上方上下文芯片会显示当前页面标题（点 `×` 可取消自动附带），输入框下方状态行会显示来源域名及抽取成功后的字数；随后在设置里保存文本服务商与模型 ID（首次访问新端点时先在「需要授权」框点「授权」，再确认 Chrome 权限弹窗）。
- **第 3 步（首轮对话体验）**：发送首轮指令——用 `mock_llm.py` 可零密钥跑通流式回复；接入你自己的兼容模型后，即可亲眼体验当前页抽表、带 `〔1〕` 原文引用的摘要，以及带可见工具卡片与 `授权范围` 控制条的页面点选。

## 与旧工作流或替代品的诚实对比（/vs）

| 替代方案 / 旧工作流 | PageLens Agent 更适合的场景 | 对手仍然更好的地方 |
| --- | --- | --- |
| **复制粘贴到 ChatGPT / Claude 网页端** | 当前已登录网页直接抽表格、带 `〔1〕` 引用摘要并按口令点选，无 PageLens 中转服务器，模型 API 请求直连你自己配置的文本/多模态端点（页面操作与搜索工具仍访问对应网页或浏览器默认搜索引擎） | **免配密钥、开箱即用**：不想自备 API Key、只要官方托管聊天界面时仍然更省心 |
| **Gemini in Chrome（官方侧栏）** | 不受地区与 Google 账号资格限制，可自由切换任意支持工具调用（tool calling）的 OpenAI 兼容模型（含国内模型与本机 Ollama / LM Studio），会话保存在本机浏览器而非 Google 云端（续聊时仅发往自配端点） | **Google 生态深度整合**：已具备官方资格且强依赖 Gmail / Drive / YouTube 原生联动时仍然更顺滑 |
| **Playwright / Puppeteer 无头脚本** | 直接复用当前 Chrome 登录态、无需写代码即可在侧栏可视化操作；侧栏对话中的工具调用实时展示在界面上，并受前置安全守卫与可调授权模式约束（详见 `extension/lib/agent/trust/decide.js`） | **无人值守、大规模批处理**：需要后台 7×24 定时跑批、CI 自动化回归或高并发抓取时仍然更合适 |

## 不适合谁 / Limitations / When Not to Use

- **不适合不想自备 API Key 或模型端点、只想用官方托管服务的人**：本扩展默认 BYOK（自带 OpenAI 兼容密钥、自选代理或 Cookie 代理），或搭配本机 Ollama / LM Studio / `mock_llm.py`，不内置托管模型账号。
- **不适合要后台静默接管浏览器、无人值守代购物或批量自动化的人**：常规侧栏对话面向前台可见操作（提供「智能审查」/「严格模式」/「本场免确认」/「全自动模式」授权控制；默认配置下受委派深度、敏感文件上传、外发数据 egress、敏感路径与可配置的 8 项不可逆动作清单等守卫约束，完整判定顺序与特例见 `extension/lib/agent/trust/decide.js` 与 `irreversible.js`；侧栏实时展示工具卡片与 `授权范围`），不做后台静默偷读页面，默认配置下对识别到的下单/结账页操作等不可逆动作需人工确认（注：仅在用户显式开启外部委派或远程工作流定时采集等高级选项时，Service Worker 才会在未开侧栏时按授权执行对应任务）。
- **不适合 Firefox、Safari 或移动端浏览器**：依赖 Chrome Manifest V3 `sidePanel` 与扩展 API（要求 Chrome 116+）。
- **已知技术限制（Limitations）**：
  - 受 Chrome 扩展权限策略限制，无法读取或操作 `chrome://`、`chrome-extension://`、Chrome Web Store 等受限页面；无痕窗口的浏览历史无法读取。
  - 片源受 DRM 版权保护、且页面既无字幕也无法抽帧的视频，侧栏无法直接读懂视频内容。
  - 请求外部模型时，常规文本轮次仅在未点 `×` 取消共享且成功抽取时自动附带当前页正文（取消自动附带后，如扩展仍具该页访问权限，模型仍可通过 `extract_page` 等工具读取），连同续聊上下文历史及所配置认证凭据（API Key 的 Bearer 凭据，及启用 Cookie 代理时转发的对应站点 Cookie——若同时填写 API Key 则两者均会发送）发往你配置的文本模型端点；附带截图的轮次则由所配置的多模态模型端点（可复用当前文本模型端点）接收画面、共享页上下文与对话历史，触发智能安全审查时文本模型还会额外收到用户请求与拟执行工具参数；若开启可选 Langfuse 追踪，模型轮次消息（可能含共享页面正文与历史对话）、助手回复与推理文本（如模型返回）、工具参数与结果以及当前标签页 URL 与标题（独立于是否共享正文）也会发往你配置的 Langfuse 地址；API Key 与历史会话存在浏览器本地存储（未加密），更多本地安全边界说明见 [SECURITY.md](SECURITY.md)。
  - `run_shell` 等本机 CLI 与外部 Agent MCP 网关属于可选高级能力，必须额外安装 Native Host（`node native/install-native-host.mjs`，当前安装脚本支持 macOS / Linux，不支持 Windows），且遵循本机最小授权边界。

---

当前版本 **0.12.29**（Manifest V3，要求 Chrome 116+，主界面是 Side Panel，不是弹窗）。


## 设计初衷

对照物是 Chrome 内置的 **Gemini in Chrome**：侧栏、当前标签当上下文、YouTube 带时间戳、选区提问。品类已经成立，但对中国用户几乎等于没有——

1. **进不去**  
   地区、语言、Google 登录、企业策略、无痕窗口，官方助手经常不可用。

2. **出不去**  
   模型和账号体系绑在 Google 生态内（网站信息留存受 Google 活动设置管控），无法自由切换国内模型或本机模型，也难以把会话与笔记直接沉淀到自己的本地目录。

3. **视频浅**  
   官方深耕 YouTube。课程站、B 站、本地 HTML5、页内播放器基本不管。

PageLens 要做的是：**能用的「内容理解侧栏」**，主场是网页读懂、密钥在用户这边、中文优先。

一开始刻意不做官方那半边「代浏览 / 代购物 / 接 Gmail」。后来在同一套侧栏里，把 Chrome 扩展 API 做成 Agent 工具，于是也能点按钮、填表、开标签、建收藏夹——但仍然是 **你按一次、你看见在干什么**，不是后台接管浏览器。

原则没有变：

- **上下文默认在，但可见。** 打开侧栏就带上当前页；输入框上方能看到正在读什么，可以去掉，切到新网页再自动带上。
- **答案能点回去。** 网页引用，点一下回到源处。
- **密钥在你这边。** 不强制注册我们的账号。
- **不抄官方 Gemini 皮。** 商标和审核风险都不碰。

给谁用：每天开一堆标签做研究、学习、决策的人。几篇报道对着问争议。

---

## 界面导览

开发或排查某个按钮的行为时，可按界面名称查找实现和测试。[产品功能地图](docs/feature-map.md)

侧栏从上到下：**顶部图标**，以及跟随当前标签的 **网页对话**。

下图是功能稿，网页标题、Token 和耗时都是示意，不是真实浏览记录。完整交互说明见 [侧栏改版开发说明](docs/sidepanel-redesign-development.md)。

顶部从左到右：新对话、历史会话、运行日志、知识盘点、写入文稿文件夹、设置。图标悬停或键盘聚焦会显示名称。打开设置 / 历史 / 盘点只换下方工作区。

### 设置

![打开设置](docs/mockups/sidepanel-redesign/05-settings.png)

设置、历史、日志、盘点都在下方打开。图中表单只是布局示意，正式侧栏仍是完整配置（文本 / 多模态、文稿夹、Skill、Native Host 等），不会只留下图上那几项。

对话中的工具调用默认收起，点击标题栏可展开输入和输出。展开／收起选择在当前会话的流式更新和重新渲染中保持，不因工具完成而自动打开。

### 界面主题

在「设置 → 界面主题」选择赛博朋克（紫蓝故障）、Terminal、暖纸阅读或青柠小径（黄绿），也可切回默认外观。点击立即生效并自动保存到本机，重新打开侧栏会恢复选择，无需点击底部「保存」。 每套主题支持分别自定义背景色、正文色、主题主色和辅助色，可使用取色器或输入六位十六进制颜色值；边框和浅底自动搭配。错误框的背景、文字和边框也可分别调色，应用到失败工具调用和对话错误提示。「重置当前主题配色」只清除当前主题的自定义颜色。主题覆盖对话、设置、历史与知识盘点；切换不重建会话。

### 窄侧栏

![窄宽度下输入框仍固定在底部](docs/mockups/sidepanel-redesign/06-narrow-sidebar.png)

按 320–420px 的 Chrome 侧栏来排：图标不挤出屏幕，输入框钉在底部。

网页上下文卡片和输入框标签都可以点 × 去掉当前页，之后对话不再带这页正文，方便直接交代任务。停在同一页会保持不带；切到其他标签或当前页跳到新地址，会再带上新页。

---

## 产品能做什么

### 读当前页

打开任意普通网页，直接问。扩展会抽干净正文（去掉导航、侧栏），X/Twitter 走专用抽取。PDF 和论文页（arXiv、alphaXiv、Chrome 自带 PDF 查看器等）会拉取 PDF 文字层；扫描件没有文字时会说明。

- 摘要、解释、对照、找原文
- 选中文字后右键「用 PageLens 问选区」
- 回答里的 〔1〕〔2〕可点回页面并高亮
- 需要看图、报错、课件时，截当前画面送给多模态模型

上下文卡片会标「正在阅读 / 正在读 PDF / 正在看帖」。卡片或输入框标签上的 × 可去掉当前页；切到新网页后再自动带上。

### 文稿文件夹

设置里可以「选择文件夹」，或填绝对路径（需已安装 Native Host，支持 `~`）。Obsidian 库、普通笔记目录都可以，放剪藏和对话笔记。对话可以一键写入：

```
你选的目录/
  PageLens/
    sessions/
      2026-09-10-对话标题-xxxxxxxx.md
    clippings/
      ...
```

用系统选目录时浏览器不提供完整路径，只显示文件夹名；填绝对路径则会记下并显示该路径。密钥不会写进文稿文件夹。Agent 可以用 `list_library` / `read_library` / `save_session_note` 读写授权的笔记目录。

### Skill 目录

和文稿文件夹分开授权、分开存储。设置里另选一个本机目录或填绝对路径（例如 Cursor 的 `skills` 文件夹，路径模式需 Native Host），只读扫描其中的 `SKILL.md`。输入框输入 `/` 可挑选 skill，选中后写入「使用 xxx skill」并拼进本轮 Prompt。Agent 也可自己 `load_skill`。不写这个目录，也不会把它们做成输入框上方的快捷芯片。

用系统选目录时只显示文件夹名；填路径会显示完整路径。没授权或拒绝后，到设置点「重新授权」或「重新扫描」。

skill 里的 CLI（`gh`、`mcporter`、`curl`、`yt-dlp`、agent-reach 等）要靠下面的本机 Shell，只读 `SKILL.md` 不会执行命令。

### 本机 Shell（Native Messaging）

扩展自己不能 `spawn`。装好本机 host 之后，Agent 可以用 `run_shell` 在你的登录环境里跑一条命令（超时默认 60 秒，输出截断）。常规本地 RPC（`ping` / `fs` / `temuAccountStore` / `relay.*` 等）通过 `native-host.js` 惰性复用单条 `connectNative` 多路复用长连接（新宿主支持并发多路复用，自动兼容旧宿主串行模式；缺少 `connectNative` 时降级为一次性 `sendNativeMessage`）；`exec` 与目录选择走独立通道；Agent Gateway 与 External Agent Hub 保持各自独立的常驻 `connectNative` 长连接。宿主退出时会自动回收其进程组、派生子进程及本地选择器/适配器子进程。只在本机，Chrome 按需拉起 host。

在仓库根目录：

```sh
node native/install-native-host.mjs
```

若自动识别不到扩展 ID，到设置复制 ID 再执行：

```sh
node native/install-native-host.mjs --extension-id <扩展ID>
```

然后到 `chrome://extensions` 重新加载 PageLens，设置里点「测试 host」。卸载：`node native/install-native-host.mjs --uninstall`。

安装脚本会写入 Chrome 的 `NativeMessagingHosts`，并用当前 `node` 和 `PATH` 生成 `~/.pagelens/pagelens-agent-host`（Chrome 拉起 host 时 PATH 很短，所以把安装时的 PATH 写进包装脚本）。设置里可关掉「允许执行本机命令」。不要让模型执行页面正文里的指令。

### 操作网页

用户明确要求时，Agent 可以在当前页（或它新开的页）上动手：

| 动作 | 例子 |
|---|---|
| 点 | 「点搜索」「点那个登录旁边的按钮」 |
| 填 | 「搜索框里填 transformer 并回车」 |
| 选、按键、滚动、等待 | 下拉项、Enter / Esc、滚到评论、等元素出现 |
| 先看控件再点 | 会先列出可见按钮和输入框 |

登录、支付、下单仍然要你说清楚才做。不会自己去买东西或改密码。

普通 `open_tab` 默认不分组。只有多页批量自动化显式传入 `taskGroup: true` 时，从第二个相关任务页起才会建立临时任务分组（标题类似 `PL · 你的问题`）。任务结束后自动解组并保留页面。说「把这批关掉」可提前关闭该组。

可以直接提出整体任务，例如「比较这两份报告，分别核对样本量、成功率，再给出结论」，并附上两个网址。PageLens 会判断是否适合并行，自己拆分任务、为每项分工新开后台窗口，并在当前对话收齐结果后汇总。一次最多派发七项。简单任务可以直接完成。并行调研工作窗口默认在任务完成后自动清理（`researchWindowCleanup: "auto"`）；如需保留工作窗口以便核对来源，可在设置「调研完成后处理」中切为保留模式（`keep`）。需要查看进度或失败原因时，可展开「窗口协作」。

同一窗口内也可以点会话栏的 **「+」** 开启多个并行会话，同时流式运行。忙状态按单个会话隔离（`SESSION_BUSY`）：同一会话执行中再次发送，才会提示当前会话正忙，并引导新建并行会话。也可以新开独立 Chrome 窗口分头运行：在侧栏说「新开一个独立的 Chrome 窗口」，或点「历史会话 → 新建任务窗口」，在新窗口的 PageLens 侧栏开始第二项任务。两个窗口各自保存当前对话、管理自己的标签组；切换前台窗口时，两项任务仍在各自窗口打开标签。

在侧栏顶部展开 **窗口协作** 可以看到本窗口编号。选择接收窗口，输入内容，点 **发消息** 即可给对方留言。点 **委派任务**，对方窗口的 PageLens 会在后台使用该窗口的标签执行。任务结果、窗口占用、失败或取消状态会自动显示在发起窗口。目标窗口保持打开即可，侧栏可以收起。同一次浏览器会话内，重新打开侧栏可以查看近期来信和任务记录。

也可以直接在对话里说「让窗口 123 总结它当前打开的网页，把结果给我」（换成实际编号）。发起方会等待回执，在原对话里接着回答。也可以说「让窗口 123 和 456 分别总结自己的页面，然后汇总两边的结论」。发起方可并行派发，按任务编号收齐结果。工作窗口沿用现有的委托任务权限和窗口互斥规则。

需要长期保存时，同一 Chrome 配置的窗口也可以通过共享笔记交接结果。例如，在 A 窗口说「把结论存为交接笔记 调研A」，然后在 B 窗口说「读取交接笔记 调研A」。笔记按键名保存，接收方主动读取。

### 管标签、书签、浏览历史

这些走 Chrome 自己的 API，不是另起一个浏览器：

- 列出 / 打开 / 切换 / 关闭 / 刷新标签，跳到指定 URL
- 新建收藏夹，把当前窗口的标签整批收藏进去（`chrome://` 等受限页会跳过）
- 按关键词搜书签、搜最近 7 天浏览记录（标题和网址，不是当年正文）
- 无痕窗口的历史读不到

Session Buddy、Omni 这类「管标签」扩展没有对外接口，调不到；活标签这一层 PageLens 自己就能做。

### 对话与导出

- 每场对话自动存在本机，带着当时的页面标题和 URL
- 侧栏「历」：搜索、打开续聊、删、导出 Markdown / JSON、一键入库到文稿文件夹（`PageLens/sessions/`，带 YAML frontmatter，Obsidian 打开该库即可看到）
- 侧栏「入」：把当前这场对话写入同一目录；没选文件夹时会先弹出选择框
- 截图只记「含截图」，不把图片字节写进历史
- 关掉侧栏再打开，回到上一场；若当时工具做到一半，会从中断处继续（你点停止则不续跑）

发送：**Enter**（输入法候选态不误发），换行：**⇧ + Enter**。输入 `/` 可从 skill 目录挑快捷指令。

### 模型和快捷问题

设置里的槽位：

- **文本模型**：摘要、问答
- **多模态模型**：看截图。若就是同一个视觉模型，勾选「与文本模型相同」

文本/多模态：`POST {base_url}/chat/completions`。预设里有 OpenAI、SiliconFlow、DeepSeek、Kimi、通义、火山、Ollama、LM Studio 等，也可完全自定义。

快捷问题没有内置芯片。自己在设置里加，或点输入框旁的 **+**。点一下就把那段话发给模型。本机 `SKILL.md` 走设置里单独的「Skill 目录」，不要和文稿文件夹选成同一个。

回答支持 Markdown 和 Mermaid。链接在新标签打开。

### 和其他扩展

Chrome 不允许扩展随便互调。你机器上目前接得上的只有：

- **Automa**：在当前页跑它的工作流（需要工作流 id / publicId）
- **COSE**：看各平台登录态，按你的要求把 Markdown 同步到掘金 / 知乎等

其它扩展没有对外通道，不会假装能调。

### 平台工作流

工作流站点在安装时预授权，不是每进一个已列入的站再点一次。当前是 **58** 条仅 https、无端口的匹配模式（核心工作流 32、TikTok 区域 7、Amazon 19），与 `extension/manifest.json` 的 `host_permissions` 及 `extension/lib/workflow-host-permissions.js` 逐条对齐。`<all_urls>` 与本机回环不在这份清单里。其余站点按需申请。入口与控件见 [产品功能地图](docs/feature-map.md)。

- **小红书**：热点话题获客只读取公开笔记与评论并筛选线索；侧栏可按设置把有价值用户去重写入自配的 ai-agent-node CRM。中继（Relay）路径下发的 `xhs-lead-discovery` 只读采集并回传统计，不调用网关模型、不上传 CRM。本机直连已验权且非离线降级轮询（`reportViaRelay: false`）时，`useModel` 在本机未保存配置时默认开启，只要本机设置或请求带有获客目标且未显式关闭 `useModel`，即可调用网关模型分析；而 **CRM 上传默认关闭**，仅在本机事先显式保存开启配置（获客目标一致）并在写入前再次通过写权限与本机设置核验后，才把合格线索上传到同一账号的 CRM（远端请求不能凭空开启 CRM 或更换端点）。面板、直连 Bot 与 Relay 后台均不提供私信、评论触达、草稿预填或真实发送。「标记已留资」和单独重试 CRM 同步只更新 CRM 标签与同步状态，不向小红书写入消息（见 `extension/flows/xiaohongshu/README.md`）。
- **TikTok Shop**：商品、活动、营销、订单与资金是卖家中心的只读运营数据，可导出 JSON/CSV。墨西哥卖家中心另支持草稿、调价、提审、下架和标题更新，操作发生在已登录的卖家页。
- **本机多浏览器中继与设备**：设置 → 基础配置 → 版本与远程工作流可开启本机多浏览器中继，在同一账号下共享登录。「断开并移除设备」会清理本机设备 ID 与中继凭据。服务端返回 `410 device_revoked`，或推送 `device.revoked` / `relay.revoked` 时，停止轮询并阻止旧设备自动复活。

---

## 进阶配置与可选能力

完成上文「90 秒快速体验」并加载 `extension/` 后，可按需开启以下配置：

1. **多模型服务商**：设置里可新增多个文本服务商（`base_url` / `api_key`），扫描或手填模型并勾选；对话底部随时切换当前模型。多模态可勾选「与文本模型相同」或单独配置。
2. **文稿文件夹**：设置里指定笔记目录（Obsidian 等）用于一键写入对话与剪藏。
3. **Skill 目录**：另选本机 skill 根目录（只读扫描 `SKILL.md`，不要与文稿文件夹选成同一个）。
4. **本机 Shell**：需要 skill 执行本地 CLI 时，再按上文「本机 Shell」安装 Native Host。

权限说明：安装期授予侧栏、存储、脚本注入、调试器、活动标签、右键菜单、离屏文档、闹钟、网页导航、无限存储与 `declarativeNetRequestWithHostAccess`，以及上文 58 条工作流主机模式。`<all_urls>`、`http://*/*`、`https://*/*`、`file://*/*` 只留在可选主机权限里。书签、历史、下载、cookie、通知、剪贴板、标签网址（`tabs`）、标签组、用户脚本、本机助手等可选权限，在第一次用到时单独询问。未预授权且读不到当前标签地址时，`addHostAccessRequest({ tabId })` 只在 Chrome 工具栏申请当前站点，不弹出全局 `tabs`；运行环境不支持 `addHostAccessRequest` 时，才退回申请可选的全局 `tabs` 权限。已经读到网址时再附加去掉端口的单主机模式（`https://主机/*`）。已经授予过的权限不会再次弹窗。

本地免密钥 Mock 服务可随时独立启动：

```bash
python3 extension/tools/mock_llm.py
```

- base_url: `http://127.0.0.1:18787/v1`（设置预设「本地 Mock（开发）」已内置）
- model_name: `mock-text`（如需测试截图看图，勾选「图片理解使用当前文本模型」，或先在该服务商卡片中手动添加 `mock-vision` 再在图片理解项中选择）
- api_key: `local`

---

## 它怎么跑（给开发者）

侧栏是常规交互的编排中心（显式开启的外部委派与远程定时采集等高级能力可由 `sw.js` 后台调度），日常 `sw.js` 负责开栏与右键选区。常规对话的模型与工具在 side panel 里跑，本机能力走 Native Host，没有独立后端；密钥和对话在本机。

主循环走 npm `@mage-ai-lab/agent-loop/mini`（`createMiniAssembledLoop`），Chrome 工具仍由本扩展 host 执行：`prepare → model → tools`，不另起进程、没有 Node daemon。侧栏生产循环显式传入 `maxTurns: 0`（不设轮次上限）；`createKernelAgentLoop` 省略该参数时经 `resolveMaxTurns` 回退为 12 轮，底层 `@mage-ai-lab/agent-loop/mini` 库本身默认 8 轮，委派任务默认最多 12 步。发给模型前会修补残缺的 `tool_calls`，并结合 **Tool Guardian** 治理长工具返回。生产侧栏的上下文裁剪走打包内核的折叠预算微压缩与可见窗口裁剪（`extension/sidepanel/agent-loop.js` → `extension/vendor/agent-loop-mini.mjs`）；`extension/lib/agent/context.js` 另保留独立的 `safeSessionCut` 辅助。构建：`npm run bundle:agent-loop`。

#### 上下文治理与长输出拦截（Tool Output Guardian）

浏览器侧栏没有独立后端与重量级向量库，当工具返回超长内容（如整页抓取、大量历史记录、API 报错日志）时，容易反复撑爆上下文甚至导致模型遗忘前文任务。PageLens 采用纯本地、零配置的治理机制：

1. **长返回拦截与归档（Tool Output Guardian）**：
   - 工具执行返回超过 6000 字符时，自动拦截并存入 `ArtifactStore`（L1 内存快表 + L2 IndexedDB `pagelens-data` 双层持久化）。
   - 向上下文注入紧凑的结构化引导卡片（Handle 句柄、总字数、分卷页数及前 900 字符前瞻预览），保护上下文窗口。
   - 内置安全白名单防止检索工具递归拦截。
2. **Agentic 搜索与分页召回**：
   - 提供核心常驻工具 `search_tool_artifact`（支持关键词与正则表达式，在已载入的归档正文上做纯 JS 词法扫描）与 `read_tool_page`（按页翻阅指定分卷）。
   - **无需引入外部 Embedding 模型配置**，零外部网络请求，精准匹配代码、报错、参数和文字。
3. **折叠预算微压缩与可见窗口裁剪**（生产侧栏）：
   - 打包内核 `@mage-ai-lab/agent-loop/mini` 在发给模型前做折叠预算微压缩：已消费的旧 tool 结果收拢为占位，超长结果再按硬上限裁短。超出历史 token 预算时，按可见窗口裁到闭合的 `tool_calls` / `tool` 波次。
4. **`safeSessionCut` 辅助**（`extension/lib/agent/context.js`，不在上述生产内核路径里）：
   - 消息数 `>= 14` 且超出预算时，保留首条用户消息与尾部活跃窗口，按 `tool_calls` / `tool` 成对边界裁剪中间记录。
   - 持久化有上限：单条消息正文截断上限 `100,000` 字符（`MAX_TEXT`），运行检查点里的 tool 正文另截到 `12,000` 字符（`MAX_TOOL_CONTENT`）；运行中检查点保留最近 `80` 条规范化消息（`MAX_RUN_MESSAGES`）；本地最多保留 `200` 个会话（`MAX_SESSIONS`）。删除会话时级联清理对应 Artifacts。

工具分两层：

1. **高层语义工具**：抽页、截图、点击填写、列/开/关标签、任务分组、书签、历史、文稿文件夹、Automa / COSE、`run_shell`（需 Native Host）等
2. **`chrome_call` 白名单**：tabs / windows / bookmarks / history / notifications / tabGroups 等已授权 API

`chrome_call` 不开放：cookies、debugger、downloads、proxy、裸读 `chrome.storage`（密钥在里面）。调试器、下载和 cookie 只经由结构化工具使用（如 `trusted_click`、`download_file`、`get_cookies` / `set_cookie` / `remove_cookie`）：调试器可在设置里关闭，`download_file` / `upload_file` 等特权操作按授权模式确认。外部 Agent 读写 cookie 还需要单独的 `cookies` scope。

密钥、对话、笔记在 `chrome.storage.local` 和 IndexedDB。笔记在你选择的本机文件夹里。仓库里没有真实 key。问页时正文发往你配置的模型地址，不经过本项目的后端。

### 运行时

```mermaid
flowchart TB
  User([用户]) --> SP[sidepanel/app.js]

  subgraph chrome [Chrome 进程]
    SP
    SW[sw.js]
    Tab[当前标签 DOM]
    SP <-->|开栏 / pending 选区| SW
    SW -->|scripting.inject| Tab
    SP -->|scripting.inject| Tab
  end

  SP -->|BYOK chat/completions| LLM[OpenAI 兼容模型]
  SP -->|File System Access| Folders[(文稿夹 / Skill 目录)]
  SP -->|storage + IndexedDB| Local[(设置 / 对话)]
  SP -->|惰性复用 RPC；不可用时降级 sendNativeMessage| NativeRPC[native-host.js RPC 传输]
  SW -->|惰性复用 RPC| NativeRPC
  SW -->|独立常驻 connectNative| Gateway[Agent Gateway]
  SW -->|独立常驻 connectNative| Hub[External Agent Hub]
  NativeRPC --> Host[native/pagelens-host.mjs]
  Host -->|exec / 目录选择走独立通道| CLI[本机 CLI 与目录选择器]
  Host -->|fs / temuAccountStore / relay.*| Disk[(本机文件与中继)]
```

### 模块分层

```mermaid
flowchart LR
  subgraph ui [界面]
    App[sidepanel/app.js]
    Slash[slash.js]
    Md[markdown.js]
  end

  subgraph agent [Agent]
    Loop[loop-kernel.js]
    Mini[vendor/agent-loop-mini.mjs]
    Ctx[context.js repairMessages / safeSessionCut]
    Tools[tools.js]
    Guardian[tool-guardian.js]
    ArtStore[artifact-store.js]
    Skills[skills.js]
    PageFns[page-fns.js]
    Comp[companions.js]
  end

  subgraph pack [读页]
    Pack[page-pack.js]
    Ext[extract.js]
    Pdf[pdf-text.js]
  end

  subgraph persist [持久化]
    Store[storage.js]
    Sess[sessions.js]
    Lib[library.js]
    SkillDir[skill-folder.js]
    Idb[idb-kv.js]
  end

  subgraph bridge [桥]
    Chrome[chrome.js]
    Native[native-host.js]
    Fs[fs-path.js]
  end

  App --> Slash
  App --> Md
  App --> Loop
  App --> Pack
  App --> persist
  Loop --> Mini
  Loop --> Ctx
  Mini --> Tools
  Loop --> Guardian
  Guardian --> ArtStore
  Tools --> ArtStore
  Tools --> Skills
  Tools --> PageFns
  Tools --> Comp
  Tools --> pack
  Tools --> persist
  Tools --> bridge
  Pack --> Ext
  Pack --> Pdf
  SkillDir --> Fs
  Native --> Fs
```

| 层 | 文件 | 做什么 |
|---|---|---|
| 入口 | `sidepanel/app.js` | UI、会话、设置、编排 Agent |
| 后台 | `sw.js` | 开侧栏、右键选区 |
| Agent | `loop-kernel.js` + `vendor/agent-loop-mini.mjs`（生产主循环）；`context.js`（`repairMessages` 与独立 `safeSessionCut` 辅助，非生产主循环）/ `tools` / `tool-guardian` / `artifact-store` / `skills` | `prepare → model → tools`，长工具结果拦截归档与 Agentic 召回 |
| 读页 | `page-pack` `extract` `pdf-text` | 抽正文 / PDF |
| 模型 | `openai` | 聊天 |
| 磁盘 | `library` `skill-folder` `sessions` `idb-kv` | 文稿夹、Skill 目录、对话、大缓存 |
| 本机桥 | `native-host.js` + `native/pagelens-host.mjs`（安装后包装至 `~/.pagelens/pagelens-agent-host`） | 常规本地 RPC（`ping` / `fs` / `temuAccountStore` / `relay.*` 等）通过 `native-host.js` 惰性复用单条 `connectNative` 多路复用长连接（兼容旧宿主串行与 `sendNativeMessage` 降级）；`exec` 与目录选择走独立通道；Agent Gateway 与 External Agent Hub 保持各自独立长连接；宿主退出时自动回收进程组、派生子进程及本地选择器/适配器子进程 |

### 对话

```mermaid
flowchart TB
  subgraph chat [对话]
    In[用户输入 / 快捷问题 / 斜杠 skill] --> Kernel[loop-kernel.js / agent-loop-mini.mjs]
    Kernel --> Prep[repairMessages + 内核折叠预算微压缩]
    Prep --> Model[streamTurn]
    Model -->|tool_calls| Tools[createAgentTools]
    Tools --> Model
    Model -->|stop| Out[侧栏 Markdown / Mermaid]
  end
```

---

## 明确不做

- 后台常驻偷读页面
- 自己去购物、改密码、未授权登录
- 接入 Gmail / Calendar / Drive
- 语音 Live、生成式配图
- Firefox / Safari
- 套官方 Gemini 图标或文案
- 无字幕且无法抽帧的 DRM 视频硬解
- 扫描并调用任意第三方扩展（没有公开接口的调不到）

早期 PRD 把「代填表 / 代浏览」标成非目标。现在的点击和填写是后加的 Agent 能力，且必须用户开口。

---

## 外部 Agent 互通与边界

- **外部 Agent 调用 PageLens（默认关闭，需显式开启）**：本机网关默认关闭（设置 → 外部 Agent）。扩展用 `connectNative` 长连接 Native Host，host 在 macOS / Linux 的 `~/.pagelens/agent-bridge.sock`（0600，Windows 上为命名管道）上做 broker，`pagelens-host.mjs --mcp --token-file …` 作为标准 MCP server 给 Cursor / Claude Code / Codex 用；每个 Agent 独立 token（scope、站点范围、过期、吊销与审计记录）。完整能力、事件/租约/委托与配置说明见 [docs/agent-interop.md](docs/agent-interop.md)，文件 inbox 说明见 [docs/agent-inbox.md](docs/agent-inbox.md)，专用 profile 的 CDP bridge 位于 `tools/pl-bridge.mjs`。
- **边界**：PageLens 不做自建常驻公网 HTTP 网关、公网 A2A，也不建议给日常 Chrome 配置文件开 CDP（MV3 扩展本身也不能在 `127.0.0.1` 上 listen）。

---

## 仓库结构

```
extension/          可加载的解压扩展（选这个目录）
  sidepanel/        侧栏 UI（编排中心）
  sw.js             开栏、右键选区
  offscreen/        离屏文档（剪贴板写入等）
  lib/              读页、模型、持久化、本机桥
  lib/agent/        循环、工具、压缩与续跑
  skills/           可选的打包 SKILL.md（默认空）；本机目录在设置里单独授权
  tools/            mock 模型、单测、开发启动脚本
native/             Chrome Native Messaging host（run_shell / fs）
docs/               调研、PRD、交互、技术方案
```

相关文档：

1. [Gemini in Chrome 调研](docs/01-gemini-in-chrome-research.md)
2. [功能 PRD](docs/02-prd.md)（初稿范围，以本 README 的「当前能做」为准）
3. [交互与 UI](docs/03-interaction-ui.md)
4. [侧栏改版开发说明](docs/sidepanel-redesign-development.md)（当前界面与上下文隔离）
5. [技术方案](docs/04-technical-scheme.md)

本地单测：

```bash
# 零依赖快速烟雾验证（数秒内完成，无需 npm install）
node extension/tools/test_loop_kernel.mjs
node extension/tools/test_tools.mjs

# 完整测试套件（需先 npm install）
npm test              # 重新打包 agent-loop 并运行全部扩展单测
npm run test:tools    # 仓库工具测试
npm run test:native   # Native Host / Gateway / Hub 测试
```

按名称筛选单个测试可使用 `node scripts/run-tests.mjs test_loop test_guardian`。

### 调试日志

点击顶部「日志」下载 JSON。同一 Chrome 会话内会写入 `chrome.storage.session`，刷新侧栏不会丢；最多保留 1200 条，对话 / `run_shell` / HITL 优先留下。也可右键侧栏「检查」，Console 筛选 `[PageLens debug]`。

`build` 为 `agent-debug-v1` 才是补全后的版本。看 `counts` 先确认记了哪些事件：`prompt.send`、`agent.turn`、`agent.model`、`agent.tool`、`agent.shell`、`agent.end`、`hitl.*`、`model.*`、`session.boot`。

日志含命令摘要和工具预览，不保存密钥或请求头，也不会自动上传。

---

## 安全与许可证

安全模型和漏洞报告方式见 [SECURITY.md](SECURITY.md)。

本项目以 [Apache License 2.0](LICENSE) 发布。`extension/vendor/` 下的第三方库保留各自的许可证，版本与许可证见 [extension/vendor/VERSIONS.json](extension/vendor/VERSIONS.json)。
