# PageLens 的 Bombadil 测试流程

从仓库根目录运行。先跑确定性的操作序列与样式防漂移回归，再让独立 Chromium 对同一批界面做属性测试。核对功能范围时可对照[产品 PRD](02-prd.md)、[SideChat PRD](sidechat-prd.md)、[侧栏改版验收标准](sidepanel-redesign-development.md)和[产品功能地图](feature-map.md)。

| 场景 | 测试操作 | 成功条件 |
| --- | --- | --- |
| [设置](../scripts/bombadil/settings.spec.js)，400px | 真实浏览器指针点击两个标签，使用方向键、Home、End | 基础和高级都实际显示过。选中项、面板、键盘焦点与标签指针可达性一致，未保存的模型名保留 |
| [主侧栏](../scripts/bombadil/panel.spec.js)，400px／900px | 真实指针点击与输入：从 Alpha 旁注写草稿经历史切 Beta 再回 Alpha；移除网页上下文切文章；进设置高级页展开本机授权；打开工作流目录进入子流程再返回；切 19–22 号跨平台标签（Shopee 卖家／Amazon 商品／Temu 卖家／Temu 商品按需地址授权）；双会话独立草稿、离线并行流式回复与停 Alpha 不中断 Beta；双会话并发触发特权操作进 HITL 串行队列并审批／拒绝 | 20 项必达状态全部到达。旁注与主输入框草稿按会话隔离；并行流式回复互不串台且停止 A 不影响 B 完成；HITL 弹窗串行排队、标注来源会话（`#hitl-session-badge`）且严格不重复执行（批准执行 1 次、拒绝 0 次）；工作流目录往返与跨平台快捷入口符合当前标签；400px 窄屏抽屉遮罩正确阻断背景且顶栏／抽屉／弹窗控件无遮挡，900px 宽屏分栏两侧同时可点；历史搜索、分组折叠、设置布局与复选框对齐持续成立 |
| [剪藏知识图谱](../scripts/bombadil/graph.spec.js)，900px | 选择领域、搜索标题或主题、真实指针点击主题与关联主题，输入无匹配词后恢复 | 实际到过双来源、单来源、领域筛选和空结果。主题索引、当前选中项、图谱中心、来源列表以及所有控件的指针可达性符合两份已知剪藏 |
| [小红书获客离线演练](../scripts/bombadil/xhs.spec.js)，400px | 真实指针打开小红书获客面板，选 Lead A 生成单人私信演练与草稿预填；切 Lead B 校验旧预填回执/话术/追问/联系理由立即失效并刷新为 Lead B；为 Lead A 编辑自定义文案后切 Lead B 校验失效；输入敏感词触发拦截；选冷却期 Lead C 校验跳过；开关实发未勾选二次确认校验阻断，随后随机探索 | 9 项必达状态全部到达。全路径真实发送计数、外发网络请求、频控账本写入与 CRM 跟进写入严格为 `0`；Lead A 与 Lead B 预览与草稿互不串台；敏感词、冷却期与未二次确认严格禁用实发；对话框控件无遮挡并阻断背景导航 |
| [TikTok / Shopee / Temu 离线工作流](../scripts/bombadil/marketplace.spec.js)，400px | 真实指针覆盖：Amazon 商品库 SKU 提取保存；Shopee 有效多 SKU 绑定与快速三连击防重提、不匹配 SKU 拦截及关闭切平台重开表单恢复；Temu 上品多商品备注隔离、站点与表单恢复、有效多 SKU 绑定防重提与缺失 SKU 拦截；Temu 全托管未保存草稿恢复与三连击防重提；TikTok 墨西哥草稿预填、有效 SKU A→B 切换、缺失源 SKU 拦截、重复提审去重及审核跟踪取消防重入 | 12 项必达状态全部到达。零外部网络请求；任意时刻最多一个工作流弹窗打开；绑定的 SKU 绝不含缺失/不匹配项；Temu 多商品备注与各平台表单状态跨关闭/切平台恢复且互不串台；Shopee / Temu / 全托管 / TikTok 提审与审核取消处理器严格仅调用 1 次；对话框控件无遮挡 |

## 样式同步与真实指针校验

- **生产样式顺序同步与防漂移**：[测试夹具构建器](../scripts/bombadil/browser-fixture.mjs)不再手选 CSS 子集，而是按生产入口 [index.html](../extension/sidepanel/index.html)（全部 16 份 `<link rel="stylesheet">`）与 [graph.html](../extension/sidepanel/graph.html) 的真实顺序内联样式，降级 CSS 嵌套语法以保证 JSDOM 与 Chromium 规则一致，并妥善处理 `@font-face` 等相对 `url(...)` 引用避免离线 404 噪音。回归测试 [test_bombadil_fixture_styles.mjs](../extension/tools/test_bombadil_fixture_styles.mjs) 永久校验样式清单与顺序不漂移，并验证 `.focus-stage` 为 `flex`、默认侧栏下 `#btn-focus-rail-toggle`／`#focus-mode-badge`／`#merchant-conn-badge` 保持隐藏。
- **真实指针与遮挡检测**：[dom-actions.js](../scripts/bombadil/dom-actions.js) 结合 `getBoundingClientRect()`、滚动容器裁剪与 `document.elementFromPoint(x, y)`，对视口内无遮挡控件生成 Bombadil 原生浏览器指针点击（`Click` 坐标），对视口外控件先滚动入屏再真实点击，拒绝绕过遮罩强点被遮挡控件；`panel.spec.js`、`graph.spec.js` 与 `settings.spec.js` 持续校验 400px 与 900px 下的遮挡与点击可达性。
- **离线模拟与边界**：Chrome API、8 个模拟标签（17–24，含小红书发现页与 TikTok 墨西哥卖家后台）、离线 SSE 模型流、离线 Temu 类目树、离线 IndexedDB 商品库、离线 Shopee / Temu 虚拟商家表单与 TikTok MX `commercialPlan` / `commercialDifferences` 校验及 HITL 特权 `close_tab` 计数全部在 [host-fixture.js](../scripts/bombadil/host-fixture.js) 与 [offline-marketplace-fixture.js](../scripts/bombadil/offline-marketplace-fixture.js) 中本地模拟，严格零外部网络请求；本地运行器按需提供图标与动态加载样式的回环静态资源。Markdown 富文本渲染细节、真实扩展 Service Worker、系统权限弹窗、文件选择器和外部推理服务仍需各自的专项检查。

## 必达状态（`requiredVisits`）

- `settings`：`basic`、`advanced`
- `graph`：`two-sources`、`one-source`、`domain-filter`、`empty`
- `xhs`（9 项）：`xhs-opened`、`lead-a-dm-preview`、`lead-a-draft-prefilled`、`lead-b-invalidated-old`、`lead-b-dm-refreshed`、`lead-a-custom-edited-invalidated`、`sensitive-word-blocked`、`cooldown-lead-blocked`、`live-toggle-guarded`
- `marketplace`（12 项）：`product-library-saved`、`shopee-sku-bound`、`shopee-bad-sku-blocked`、`shopee-form-restored`、`temu-notes-isolated`、`temu-form-restored`、`temu-sku-bound`、`temu-bad-sku-blocked`、`hosted-form-restored`、`hosted-dedup-submitted`、`tiktok-sku-bound-and-blocked`、`tiktok-dedup-submitted`
- `panel`（20 项）：`alpha-draft`、`history`、`beta-draft`、`alpha-restored`、`context-off`、`article-context`、`settings-consent`、`workflow-catalog-return`、`shopee-seller`、`amazon-product`、`temu-seller`、`temu-permission`、`temu-granted`、`parallel-draft-isolated`、`parallel-streaming`、`parallel-stop-isolated`、`parallel-b-completed`、`hitl-queued`、`hitl-approved`、`hitl-rejected`

## 本地运行

需要仓库依赖、Node 22 的受支持补丁版本或更新版本。第一条安装依赖，第二条构建侧栏依赖并运行固定序列，第三条验证 CI 测试覆盖与全量扩展单测（含样式防漂移测试），第四条启动 Bombadil 0.7.10。随机测试需要可用的 Chrome 和本地回环端口。有多个浏览器时，环境变量 `CHROME` 可指定独立测试浏览器的可执行文件。

```sh
npm ci
npm run test:bombadil:smoke
node extension/tools/test_ci_coverage.mjs && npm test
npm exec --yes --package=@antithesishq/bombadil@0.7.10 -- npm run test:bombadil
```

已有对应版本的 `bombadil` 时可直接使用下面的入口。默认依次跑六组（`settings-400`、`panel-400`、`panel-900`、`graph-900`、`xhs-400`、`marketplace-400`），每组探索 45 秒。单场景可以指定视口和时间预算；输出目录下每次都会新建一份结果。

```sh
npm run test:bombadil -- --case panel --width 400 --time 5m --output /tmp/pagelens-runs
```

运行器只在 `127.0.0.1` 上提供生成的测试页，并接收该页根据 DOM 状态发出的覆盖记录。主侧栏按阶段依次走完跨会话旁注草稿往返、网页上下文与设置授权、工作流目录往返、跨平台标签与按需授权、双会话并行流式与独立停止、以及双会话 HITL 串行审批队列，随后进入全量随机探索。即使 CLI 返回 0，缺少 trace 或必要界面状态仍会导致失败。覆盖记录衡量用户到达过的状态；`elapsedMs` 是测试耗时，无法据此推断界面响应速度或源码行覆盖率。

## PR 和手动运行

[GitHub Actions 工作流](../.github/workflows/bombadil.yml)在相关 PR 上并行运行六组，单组失败后其他组继续。也可以在 **Actions → Bombadil UI → Run workflow** 选择每组 45 秒或 5 分钟。CI 会安装独立 Chrome，使用合成数据，保留各组产物七天。确定性序列和样式防漂移回归也通过现有的 `npm test` 执行。

打开 artifact 中包含 `run.json` 的场景目录。里面的 `fixture.html` 是当次页面，`spec.js` 包含当次属性及其本地依赖，`run.json` 记录场景、视口、端口、源码提交、CLI 版本及显式指定的 Chrome 版本；正常启动的 CLI 退出后会写 `report.json`。遇到启动或安装错误而缺少报告时，看对应 job 的日志。

| report.json 的 status | 如何处理 |
| --- | --- |
| `passed` | 查看 `visited` 核对实际到达的状态 |
| `violation` | 查看 trace 中最早失败的属性和前一个动作，再运行固定序列复现 |
| `insufficient-coverage` | 看 `missing`，检查对应动作或控件是否可达 |
| `missing-trace`、`runner-error` | 检查 CLI、Chrome、端口及进程日志 |

## 复查失败

下载并解压 artifact，切换到相同代码版本，并使用相同版本的 Bombadil 和 Chrome。把 `CASE_DIR` 指向刚才的场景目录。第一条查看时间线和截图；第二条会在记录的端口启动保存下来的夹具，使用原视口、保存的 spec 和原 trace 进行重放，并把重放结果写到新的目录。

```sh
CASE_DIR=/path/to/panel-400
bombadil browser inspect "$CASE_DIR/trace"
npm run test:bombadil -- --replay "$CASE_DIR"
```

重放属于 best-effort，可能发生分歧。可稳定重现的错误应在[固定序列](../extension/tools/test_bombadil_flows.mjs)或相应功能测试里保留最短回归路径。上游细节见 [CLI 手册](https://antithesishq.github.io/bombadil/browser/5.1.1-bombadil-browser-test.html)。
