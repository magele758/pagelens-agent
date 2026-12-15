# PageLens 的 Bombadil 测试流程

从仓库根目录运行。先跑确定性的操作序列与样式防漂移回归，再让独立 Chromium 对同一批界面做属性测试；涉及真实扩展 Service Worker、单窗口/跨窗口上下文隔离与原生 Chrome 权限边界时，请同时对照[MV3 真实扩展 E2E 与原生权限验收清单](mv3-native-acceptance.md)与[产品功能地图](feature-map.md)（以及[产品 PRD](02-prd.md)、[SideChat PRD](sidechat-prd.md)、[侧栏改版验收标准](sidepanel-redesign-development.md)）。

| 场景 | 测试操作 | 成功条件 |
| --- | --- | --- |
| [设置](../scripts/bombadil/settings.spec.js)，400px | 真实浏览器指针点击两个标签，使用方向键、Home、End | 基础和高级都实际显示过。选中项、面板、键盘焦点与标签指针可达性一致，未保存的模型名保留 |
| [主侧栏](../scripts/bombadil/panel.spec.js)，400px／900px | 真实指针点击与输入：从 Alpha 旁注写草稿经历史切 Beta 再回 Alpha；移除网页上下文切文章；进设置高级页展开本机授权；打开工作流目录进入子流程再返回；切 19–22 号跨平台标签（Shopee 卖家／Amazon 商品／Temu 卖家／Temu 商品按需地址授权）；双会话独立草稿、离线并行流式回复与停 Alpha 不中断 Beta；双会话并发触发特权操作进 HITL 串行队列并审批／拒绝 | 20 项必达状态全部到达。旁注与主输入框草稿按会话隔离；并行流式回复互不串台且停止 A 不影响 B 完成；HITL 弹窗串行排队、标注来源会话（`#hitl-session-badge`）且严格不重复执行（批准执行 1 次、拒绝 0 次）；工作流目录往返与跨平台快捷入口符合当前标签；400px 窄屏抽屉遮罩正确阻断背景且顶栏／抽屉／弹窗控件无遮挡，900px 宽屏分栏两侧同时可点；历史搜索、分组折叠、设置布局与复选框对齐持续成立 |
| [剪藏知识图谱](../scripts/bombadil/graph.spec.js)，900px | 选择领域、搜索标题或主题、真实指针点击主题与关联主题，输入无匹配词后恢复 | 实际到过双来源、单来源、领域筛选和空结果。主题索引、当前选中项、图谱中心、来源列表以及所有控件的指针可达性符合两份已知剪藏 |
| [小红书获客离线演练](../scripts/bombadil/xhs.spec.js)，400px | 真实指针打开小红书获客面板，选 Lead A 生成单人私信演练与草稿预填；切 Lead B 校验旧预填回执/话术/追问/联系理由立即失效并刷新为 Lead B；为 Lead A 编辑自定义文案后切 Lead B 校验失效；输入敏感词触发拦截；选冷却期 Lead C 校验跳过；开关实发未勾选二次确认校验阻断，随后随机探索 | 9 项必达状态全部到达。全路径真实发送计数、外发网络请求、频控账本写入与 CRM 跟进写入严格为 `0`；Lead A 与 Lead B 预览与草稿互不串台；敏感词、冷却期与未二次确认严格禁用实发；对话框控件无遮挡并阻断背景导航 |
| [TikTok / Shopee / Temu 离线工作流](../scripts/bombadil/marketplace.spec.js)，400px | 真实指针覆盖：Amazon 商品库 SKU 提取保存；Shopee 有效多 SKU 绑定与快速三连击防重提、不匹配 SKU 拦截及关闭切平台重开表单恢复；Temu 上品多商品备注隔离、站点与表单恢复、有效多 SKU 绑定防重提与缺失 SKU 拦截；Temu 全托管未保存草稿恢复与三连击防重提；TikTok 墨西哥草稿预填、有效 SKU A→B 切换、缺失源 SKU 拦截、重复提审去重及审核跟踪取消防重入 | 12 项必达状态全部到达。零外部网络请求；任意时刻最多一个工作流弹窗打开；绑定的 SKU 绝不含缺失/不匹配项；Temu 多商品备注与各平台表单状态跨关闭/切平台恢复且互不串台；Shopee / Temu / 全托管 / TikTok 提审与审核取消处理器严格仅调用 1 次；对话框控件无遮挡 |

## 样式同步与真实指针校验

- **生产样式顺序同步与防漂移**：[测试夹具构建器](../scripts/bombadil/browser-fixture.mjs)按生产入口 [index.html](../extension/sidepanel/index.html)（全部 16 份 `<link rel="stylesheet">`）与 [graph.html](../extension/sidepanel/graph.html) 的真实顺序内联样式，降级 CSS 嵌套语法以保证 JSDOM 与 Chromium 规则一致，并妥善处理 `@font-face` 等相对 `url(...)` 引用避免离线 404 噪音。回归测试 [test_bombadil_fixture_styles.mjs](../extension/tools/test_bombadil_fixture_styles.mjs) 永久校验样式清单与顺序不漂移，并验证 `.focus-stage` 为 `flex`、默认侧栏下 `#btn-focus-rail-toggle`／`#focus-mode-badge`／`#merchant-conn-badge` 保持隐藏。
- **真实指针与遮挡检测**：[dom-actions.js](../scripts/bombadil/dom-actions.js) 结合 `getBoundingClientRect()`、滚动容器裁剪与 `document.elementFromPoint(x, y)`，对视口内无遮挡控件生成 Bombadil 原生浏览器指针点击（`Click` 坐标），对视口外控件先滚动入屏再真实点击，拒绝绕过遮罩强点被遮挡控件；`panel.spec.js`、`graph.spec.js`、`settings.spec.js`、`xhs.spec.js` 与 `marketplace.spec.js` 持续校验 400px 与 900px 下的遮挡与点击可达性。
- **离线模拟与边界**：Chrome API、8 个模拟标签（17–24，含小红书发现页与 TikTok 墨西哥卖家后台）、离线 SSE 模型流、离线 Temu 类目树、离线 IndexedDB 商品库、离线 Shopee / Temu 虚拟商家表单与 TikTok MX `commercialPlan` / `commercialDifferences` 校验及 HITL 特权 `close_tab` 计数全部在 [host-fixture.js](../scripts/bombadil/host-fixture.js) 与 [offline-marketplace-fixture.js](../scripts/bombadil/offline-marketplace-fixture.js) 中本地模拟，严格零外部网络请求；本地运行器按需提供图标与动态加载样式的回环静态资源。真实扩展 Service Worker、跨窗口上下文隔离由 `npm run test:e2e:mv3` 覆盖，原生权限弹窗、右键菜单、系统目录选择器、Native Host 与商家风控人工介入边界详见[MV3 原生权限与人工专项验收清单](mv3-native-acceptance.md)。

## 必达状态（`requiredVisits`）

共 47 项必达状态（定义于 [coverage.js](../scripts/bombadil/coverage.js)，并与[产品功能地图](feature-map.md)覆盖索引自动做防漂移校验）：

- `settings`（2 项）：`basic`、`advanced`
- `graph`（4 项）：`two-sources`、`one-source`、`domain-filter`、`empty`
- `xhs`（9 项）：`xhs-opened`、`lead-a-dm-preview`、`lead-a-draft-prefilled`、`lead-b-invalidated-old`、`lead-b-dm-refreshed`、`lead-a-custom-edited-invalidated`、`sensitive-word-blocked`、`cooldown-lead-blocked`、`live-toggle-guarded`
- `marketplace`（12 项）：`product-library-saved`、`shopee-sku-bound`、`shopee-bad-sku-blocked`、`shopee-form-restored`、`temu-notes-isolated`、`temu-form-restored`、`temu-sku-bound`、`temu-bad-sku-blocked`、`hosted-form-restored`、`hosted-dedup-submitted`、`tiktok-sku-bound-and-blocked`、`tiktok-dedup-submitted`
- `panel`（20 项）：`alpha-draft`、`history`、`beta-draft`、`alpha-restored`、`context-off`、`article-context`、`settings-consent`、`workflow-catalog-return`、`shopee-seller`、`amazon-product`、`temu-seller`、`temu-permission`、`temu-granted`、`parallel-draft-isolated`、`parallel-streaming`、`parallel-stop-isolated`、`parallel-b-completed`、`hitl-queued`、`hitl-approved`、`hitl-rejected`

## 本地运行（PR 快测与夜间深度探索）

需要仓库依赖、Node 22 的受支持补丁版本或更新版本。第一条安装依赖，第二条运行 Bombadil 确定性烟雾回归，第三条校验 CI 门禁与全量扩展单测（含样式防漂移与 P2 夜间/重放/功能地图报告单测），第四条启动 Bombadil 0.7.10 执行 6 组 45 秒快测。有多个浏览器时，环境变量 `CHROME` 可指定测试浏览器可执行文件。

```sh
npm ci
npm run test:bombadil:smoke
node extension/tools/test_ci_coverage.mjs && npm test
npm exec --yes --package=@antithesishq/bombadil@0.7.10 -- npm run test:bombadil -- --output /tmp/pagelens-bombadil
```

[run.mjs](../scripts/bombadil/run.mjs) 支持 `--profile pr|nightly` 两套运行档位，运行结束自动在输出目录生成跨场景汇总 `summary.json` 以及功能地图覆盖报告 `feature-map-coverage.json` / `feature-map-coverage.md`：

- **`--profile pr`（默认）**：每组默认 `45s`，覆盖全部 6 组（`settings-400`、`panel-400`、`panel-900`、`graph-900`、`xhs-400`、`marketplace-400`）；也可通过 `--case`、`--width`、`--time` 单独调试。
- **`--profile nightly`（夜间深度探索）**：每组默认 `20m`（可通过环境变量 `BOMBADIL_NIGHTLY_BUDGET` 或显式 `--time` 在 **`15m`–`30m`** 合法区间内调整，超出范围会直接报错拒绝），用于长时间随机探索深层状态组合与竞态边界。

```sh
# 单场景快速调试（5 分钟）
npm run test:bombadil -- --profile pr --case panel --width 400 --time 5m --output /tmp/pagelens-runs

# 本地夜间档位（每组 15m–30m，示例 20m；同时关联 MV3 E2E 报告）
npm run test:bombadil -- --profile nightly --time 20m --e2e-report /tmp/pagelens-mv3-e2e/report.json --output /tmp/pagelens-nightly
```

运行器只在 `127.0.0.1` 上提供生成的测试页、本地扩展静态资源与覆盖信标，严格零外网请求。即使 CLI 返回 0，缺少 `trace/trace.jsonl` 或任一必达状态仍会判定失败。

## PR 快测、夜间定时与 CI 汇总

[GitHub Actions 工作流](../.github/workflows/bombadil.yml) 具备三种触发模式与自动覆盖汇总：

1. **PR 快测（`pull_request`）**：并行运行全部 6 组，每组固定 `--profile pr --time 45s`，保证 PR 门禁快速反馈；`explore` job 无条件运行且保留既有 `concurrency` 取消陈旧 PR 流水线策略。
2. **夜间深度探索（`schedule`，默认 `cron: '0 18 * * *'` 即北京时间 02:00）**：自动切换至 `--profile nightly`，读取仓库变量 `vars.BOMBADIL_NIGHTLY_BUDGET`（未配置时默认 `20m`，由 `run.mjs` 强制校验在 `15m`–`30m` 区间内），并将 `explore` job `timeout-minutes` 提升至 `45` 分钟以容纳 30 分钟长跑。
3. **手动触发（Actions → Bombadil UI → Run workflow）**：`budget` 支持选择 `45s`、`5m`、`15m`、`20m`、`30m`（选择 `15m`/`20m`/`30m` 时自动启用 `nightly` 档位）。
4. **跨场景汇总与功能地图覆盖（`summary` job）**：在 6 组 `explore` 结束后始终执行（`if: always()`），通过 `actions/download-artifact@v7` 汇总全部场景 `report.json`，运行 [feature-map-report.mjs](../scripts/bombadil/feature-map-report.mjs)（`--strict` 校验防漂移），将覆盖明细写入 `$GITHUB_STEP_SUMMARY` 并上传 `bombadil-feature-map-coverage` artifact（保留 14 天）。

## 功能地图覆盖报告解读

[feature-map-report.mjs](../scripts/bombadil/feature-map-report.mjs) 既会被 `run.mjs` 自动调用，也可单独执行以聚合多个 Bombadil 产物目录及可选的真实 MV3 E2E 报告：

```sh
node scripts/bombadil/feature-map-report.mjs \
  --input /tmp/pagelens-bombadil \
  --e2e-report /tmp/pagelens-mv3-e2e/report.json \
  --output /tmp/pagelens-bombadil \
  --strict
```

报告实时解析[产品功能地图](feature-map.md)表格中的全部用户入口，与 `coverage.js` 的 47 项 `requiredVisits`、`scripts/e2e/mv3-scenarios.mjs` 的 4 项真实 MV3 E2E 场景以及[MV3 原生权限与人工专项验收清单](mv3-native-acceptance.md)的 5 节人工边界做防漂移核验，逐项输出 `visitedStates`、`missingStates` 与以下 6 级覆盖分类：

| 覆盖级别 | 含义 |
| --- | --- |
| `covered` | 该功能入口映射的 Bombadil 必达状态在本次运行中全部到达（多视口场景如 `panel-400`/`panel-900` 均须到达，不以并集掩盖窄屏缺失） |
| `partial` | 映射的部分 Bombadil 状态或部分 MV3 E2E 场景到达（详见 `missingStates` / `viewportGapDetails`） |
| `missing` | 应由 Bombadil 或 MV3 E2E 覆盖的状态全部缺失或执行失败 |
| `e2e-covered` | 由真实 Chromium MV3 扩展 E2E 覆盖（提供 `--e2e-report` 时标为 `verified`，未提供时标为 `declared`） |
| `manual-only` | 依赖真实 Chrome 原生权限弹窗、右键菜单、OS 目录选择器、Native Host 或商家风控人工介入（见[人工专项验收清单](mv3-native-acceptance.md)） |
| `unmapped` | 暂未纳入 Bombadil / MV3 E2E，当前由既有单测或脚本回归覆盖（报告折叠区保留 `docs/feature-map.md` 原验证链接） |

## 报告状态、失败重放与沉淀固定回归闭环

打开 artifact 或本地输出目录中含 `run.json` 的场景目录（如 `xhs-400`、`panel-400`）。目录内保留当次 `fixture.html`、打包后的 `spec.js`、`run.json`、`report.json` 与 `trace/trace.jsonl`。

| `report.json` 的 `status` | 含义与处理方式 |
| --- | --- |
| `passed` | 必达状态全部到达且无违规；核对 `visited` 与 `feature-map-coverage.md` |
| `violation` | 触发属性违规；使用 `trace-to-regression.mjs` 定位首个违规并生成最短回归骨架，同时可 `--replay` 复现 |
| `insufficient-coverage` | 未触发违规但 `missing` 非空；检查对应动作或控件是否被遮挡、失能或流程中断 |
| `diverged` | `--replay` 重放时因异步计时漂移与原 trace 动作集分叉（见 `report.json` 的 `replay.divergenceReason`），优先改用 `trace-to-regression.mjs` 沉淀确定性 JSDOM 回归 |
| `missing-trace`、`runner-error` | 检查 Bombadil CLI、Chrome、端口及进程日志 |

### 1. 检查时间线与本地重放（`--replay`）

下载并解压失败 artifact，切换到相同提交并使用相同版本的 Bombadil 与 Chrome。`--replay` 会自动校验 `run.json` / `fixture.html` / `spec.js` / `trace/trace.jsonl`，优先复用原回环端口（端口被占用时自动回退至空闲回环端口并记录 `portFallback: true`），恢复全部 6 组场景的 `/ext/` 与 `/flows/icons/` 本地静态路由，并在新输出目录生成含**原状态与重放状态对照**（`replay.originalStatus` / `replayStatus` / `statusMatched` / `reproducedViolation` / `diverged` / `addedVisited` / `lostVisited`）的结构化 `report.json` 与 `summary.json`：

```sh
CASE_DIR=/path/to/panel-400
bombadil browser inspect "$CASE_DIR/trace"
npm exec --yes --package=@antithesishq/bombadil@0.7.10 -- \
  npm run test:bombadil -- --replay "$CASE_DIR" --output /tmp/pagelens-replay
```

### 2. 从失败 Trace 提取最短前置序列并沉淀固定回归

Bombadil 重放属于 best-effort，对含异步定时器的场景可能出现 `diverged`。任何可复现的真实缺陷都应走标准闭环沉淀为确定性回归：

```sh
# 1) 定位首个 violation/error，去噪（去除 Wait、scrollControlIntoView、被覆盖的连续输入与无状态变化的重复点击）并输出复现摘要 + 回归骨架
node scripts/bombadil/trace-to-regression.mjs --case-dir "$CASE_DIR"

# 2) 生成可直接写入 extension/tools/ 的独立 node:test 回归文件与结构化 JSON 摘要
node scripts/bombadil/trace-to-regression.mjs \
  --case-dir "$CASE_DIR" \
  --format standalone \
  --out extension/tools/test_regression_<scenario>_<slug>.mjs \
  --summary-out /tmp/repro-summary.json
```

标准沉淀流程：
1. **定位与去噪**：运行 `trace-to-regression.mjs` 读取失败目录的 `run.json`、`report.json` 与 `trace/trace.jsonl`，确认首个违规属性（`failure.primaryViolation`）及最短前置动作序列。
2. **沉淀确定性回归**：将生成的最小复现块合入[固定序列回归](../extension/tools/test_bombadil_flows.mjs)（`--format flow`），或保存为独立单测 `extension/tools/test_*.mjs`（`--format standalone`）并在功能模块单测中锁定根因。
3. **验证与防漏检**：运行 `npm run test:bombadil:smoke`、`node extension/tools/test_ci_coverage.mjs` 与 `npm test`，确保新增单测已自动纳入 CI 全量回归，缺陷无法再次回退。

上游细节见 [Bombadil CLI 手册](https://antithesishq.github.io/bombadil/browser/5.1.1-bombadil-browser-test.html)。
