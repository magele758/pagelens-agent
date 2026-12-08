# 小红书单机多账号批量执行方案设计

> **状态**：方案已记录，**暂不开发**（待后续确认测试号规模、环境载体与入口偏好后再启动一期实现）。  
> **记录日期**：2026-12-08  
> **适用基线**：基于现有 [extension/lib/agent/inbox.js](../extension/lib/agent/inbox.js) 与 [extension/flows/xiaohongshu/](../extension/flows/xiaohongshu/) 单账号工作流扩展。

---

## 1. 背景与目标

在单台电脑上，运营者提前登录多个小红书账号（测试号 / 采集号 / 矩阵业务号），希望借助已安装的 PageLens 扩展统一完成：

1. **多号分片并行采集**：把热点关键词、话题拆分给多个已登录账号低频采集，统一汇总去重高质量潜在用户线索。
2. **多号隔离与受控触达**：防止跨账号重复触达同一用户、防止行为同步与话术雷同导致矩阵连坐；默认维持安全演练模式（`realSendEnabled: false`），仅对显式开启的测试账号在可控额度内执行预填或真实发送。
3. **透明兼容多种多开载体**：同一套调度与扩展机制同时适配原生 Chrome 多 Profile 与主流指纹浏览器。

---

## 2. 风控底线：浏览器环境隔离（两档可选）

小红书风控通过 **Cookie + 硬件指纹（Canvas / WebGL / 字体 / 分辨率）+ 出口 IP + 行为节律** 交叉判定矩阵关联。

**硬性禁止**：
- 禁止在同一 Chrome Profile 内来回切换 Cookie 或使用无痕窗口跑多号；
- 禁止多个高频触达账号共用同一个住宅 IP 同时批量发私信/评论。

| 方案档位 | 环境载体 | 网络配置 | 适用场景 | 风险边界 |
| --- | --- | --- | --- | --- |
| **A. 轻量档（2–3 个号，零额外付费软件）** | 原生 Chrome 独立 `--user-data-dir` 多 Profile | 每个 Profile 启动带独立 `--proxy-server=socks5://...`（静态住宅 IP / 独立热点） | 先跑通多号采集 + 少量测试号验证 | Cookie/存储完全隔离，但底层 Canvas/WebGL 硬件指纹相同，**不建议超过 3 个号或高频发私信** |
| **B. 生产矩阵档（3–20+ 个号，防连坐）** | **指纹浏览器**（AdsPower / 比特 BitBrowser / HubStudio） | 严格 **一号一独立静态住宅 IP（ISP Proxy）**，固化 UA/分辨率/时区 | 长期批量采集与多号矩阵触达 | 指纹 + IP 物理级隔离；底层都是 Chromium，**直接预装同一个 PageLens 扩展即可** |

> **关键设计原则**：调度层对 **A（Chrome 多 Profile）** 与 **B（指纹浏览器）** 完全透明通用——只要每个窗口里安装了 PageLens 扩展，且对应小红书账号提前扫码登录保持登录态，即可统一纳管。

---

## 3. 现有代码库的 2 个核心卡点

当前单账号架构不能直接多开批量运行，原因如下：

1. **多 Profile 加载同一扩展目录时 Extension ID 相同**：
   - 现有 `~/.pagelens/agent-inbox/<extension-id>/` 按扩展 ID 路由，多个浏览器实例同时轮询同一目录会互相抢单；
   - 本地 `bridge.sock` 按单 OS 用户单 broker 设计，不适合多浏览器实例抢占同一 socket。
2. **配额与冷却台账仅保存在单浏览器 `chrome.storage.local`**：
   - [extension/flows/xiaohongshu/outreach-policy.js](../extension/flows/xiaohongshu/outreach-policy.js) 中的 `pagelens.xhs.outreachLedger.v1` 彼此隔离；
   - 若 A 号和 B 号各自独立运行，可能重复触达同一潜在用户，导致举报并触发矩阵关联封号。

---

## 4. 整体架构设计（复用 Native Host + 分槽位 File Inbox）

不引入重型数据库或常驻服务端，沿用 PageLens 现有 Native Host 与本地文件收件箱机制，引入 `accountSlot` 维度定向路由：

```text
                ┌──────────────────────────────────────────────────────┐
                │   本机多号总控调度器  tools/xhs-fleet.mjs             │
                │   - 账号池配置   ~/.pagelens/xhs-fleet/accounts.json  │
                │   - 全局线索池   ~/.pagelens/xhs-fleet/leads.json     │
                │   - 全局触达去重 ~/.pagelens/xhs-fleet/global-ledger  │
                │   - 关键词分片 / 错峰排程 / 同 IP 组联动熔断          │
                └──────────┬──────────────────┬──────────────────┬─────┘
                           │ 按 accountSlot 定向投递 JSON 任务     │
                           ▼                  ▼                  ▼
              agent-inbox/accounts/    agent-inbox/accounts/   agent-inbox/accounts/
                    xhs-01/                  xhs-02/                 xhs-03/
                           │                  │                  │
                           ▼ Native Host 独占认领（互不串单）     ▼
              ┌────────────────────┐ ┌────────────────────┐ ┌────────────────────┐
              │ 浏览器环境 #1       │ │ 浏览器环境 #2       │ │ 浏览器环境 #3       │
              │ 角色：采集专号      │ │ 角色：触达测试号 A   │ │ 角色：触达测试号 B   │
              │ 独立 Profile + IP1 │ │ 独立 Profile + IP2 │ │ 独立 Profile + IP3 │
              │ 提前登录 账号1      │ │ 提前登录 账号2      │ │ 提前登录 账号3      │
              │ PageLens (xhs-01)  │ │ PageLens (xhs-02)  │ │ PageLens (xhs-03)  │
              └────────────────────┘ └────────────────────┘ └────────────────────┘
```

### 本地数据目录约定（`~/.pagelens/xhs-fleet/`）

| 文件/目录 | 职责 |
| --- | --- |
| `accounts.json` | 账号池清单：`slot`、`browserMode`（`chrome-profile` / `fingerprint-external`）、`profileDir`、`proxy`、`ipGroup`、`role`（`collector` / `outreach`）、`riskTier`、`templateBucket`、`activeWindow`、`realSendEnabled`（默认 `false`） |
| `leads.json` | 跨账号合并去重后的全局潜在用户线索池（以 `userId` 为主键，保留 `xsec_token`、意向分、来源关键词与评论上下文） |
| `global-ledger.json` | 全局触达台账：记录 `userId -> { slot, channel, timestamp, cooldownUntil, textHash }` 与跨号近期发送文本指纹 |
| `heartbeats/<slot>.json` | 各浏览器实例定时写入的健康心跳（在线时间、当前绑定 `selfUserId`/昵称、小时/日剩余配额、`origin-pacer` 熔断态） |
| `~/.pagelens/agent-inbox/accounts/<slot>/` | 按槽位隔离的定向文件队列（`pending/`、`processing/`、`done/`） |

---

## 5. 五个核心机制设计

### 5.1 账号槽位绑定 + 强身份校验（防串号、防掉登录）
- 每个浏览器 Profile 内的 PageLens 扩展保存唯一 `accountSlot`（如 `xhs-01`），首次初始化读取当前已登录小红书账号的 `selfUserId` 与昵称并持久化绑定。
- Service Worker 定时通过 Native Host 写入 `~/.pagelens/xhs-fleet/heartbeats/<slot>.json`。
- 每次领取任务前必须先校验当前页面登录态与绑定 `selfUserId` 是否一致：**一旦掉登录或切换成其他账号，立即拒单并返回 `XHS_ACCOUNT_MISMATCH` 或 `XHS_LOGIN_REQUIRED`，绝不跨号误发**。

### 5.2 角色解耦：「采集专号」与「触达号」分离（保业务号安全）
- **采集专号（`role: "collector"`）**：专门负责搜索关键词、滚页、读取笔记详情与评论区，将高质量潜在用户汇入本机全局线索池。即便采集号偶发验证码或限流，**完全不影响触达号权重**。
- **触达执行号（`role: "outreach"`）**：不做高频搜索翻页，只从全局线索池领取分配给自己的目标，按各自风控档位（保守新号 / 标准老号 / 蓝V号）低频执行。

### 5.3 跨账号全局去重 & 差异化话术（防矩阵内容 DNA）
- **全局用户级互斥锁**：同一潜在用户 `userId` 在全局冷却期（默认 14–30 天）内，**全机只能分配给 1 个账号**，杜绝多号重复私信/评论同一人。
- **分号话术池 + 跨账号相似度检测**：每个 `accountSlot` 绑定独立人设与话术模板桶；调度排程前执行**跨账号文本相似度检查**（沿用 [outreach-policy.js](../extension/flows/xiaohongshu/outreach-policy.js) 的 n-gram 相似度算法），防止多个号输出雷同文案。

### 5.4 错峰调度 + 两级熔断（防同步行为与同 IP 连坐）
- **错峰起步与独立作息**：禁止多号整点同时开工；总控为每个槽位施加 3–12 分钟随机起步偏移，并对各号活跃时段做独立微扰（如 A 号 `09:05–21:40`、B 号 `09:38–22:12`）。
- **两级熔断**：
  1. **单号级熔断**：任一账号触发验证码 / `error_code=300012` / 限流 → 立即暂停该 `accountSlot`，健康账号继续工作，且**禁止把失败任务自动重试到同 IP 组的其他账号**；
  2. **IP 组级联动熔断**：同一 `ipGroup` 下若短时间内有 ≥2 个账号触发风控 → 立即熔断整个 `ipGroup` 并告警，防止连环封号。

### 5.5 提前登录与日常操作流（CLI 编排）

1. **一次性初始化与提前登录**：
   ```bash
   # 初始化账号池配置（realSendEnabled 全部默认 false）
   node tools/xhs-fleet.mjs init

   # Chrome Profile 模式：一键拉起独立 user-data-dir + 代理 + PageLens 扩展，手动扫码登录一次即可长驻登录态
   # （指纹浏览器模式则按习惯直接打开对应环境窗口）
   node tools/xhs-fleet.mjs open --slot xhs-01
   ```
2. **检查全队健康状态**：
   ```bash
   node tools/xhs-fleet.mjs status
   ```
3. **多号分片批量采集**：
   ```bash
   node tools/xhs-fleet.mjs collect --keywords "AI工具,独立开发,副业效率" --min-likes 50
   ```
4. **演练排程 → 受控执行（默认 0 真实发送）**：
   ```bash
   # 生成跨账号去重、错峰、分模板演练计划表（不发送任何消息）
   node tools/xhs-fleet.mjs plan --min-score 30

   # 半自动：仅预填输入框，由人工点击发送
   node tools/xhs-fleet.mjs dispatch --slots xhs-02,xhs-03 --mode prefill_only

   # 受控真实发送：需显式 --confirm-live，且仅对 accounts.json 中 realSendEnabled: true 的测试号生效
   node tools/xhs-fleet.mjs dispatch --slots xhs-02,xhs-03 --mode live_send --confirm-live
   ```

---

## 6. 分期落地规划（待启动时执行）

### 一期（MVP，改动最小、优先跑通）
- **扩展侧**：
  - [extension/lib/agent/inbox.js](../extension/lib/agent/inbox.js)：支持按 `accountSlot` 轮询 `~/.pagelens/agent-inbox/accounts/<slot>/`；
  - 新增三个确定性 action：`xhs_account_status`、`xhs_collect_leads`、`xhs_outreach_batch`；
  - 侧栏设置项新增「多号槽位 ID（`accountSlot`）」与定时心跳上报。
- **本机侧**：
  - 新增 `tools/xhs-fleet.mjs`：实现 `init` / `open` / `status` / `collect` / `plan` / `dispatch`，以及全局线索池、跨账号去重台账、错峰调度和两级熔断。

### 二期（规模化与可视化增强）
- 对接 AdsPower / BitBrowser Local API，实现按排程自动拉起与关闭指纹环境；
- 在 PageLens 专注页新增「多账号矩阵看板」，支持实时查看各槽位状态、线索汇聚与一键全局急停。

---

## 7. 启动开发前待确认事项

1. **测试号规模与环境载体**：一期先跑几个测试号？选用原生 **Chrome 多 Profile + 独立代理**，还是直接对接某款 **指纹浏览器**（如 AdsPower / BitBrowser）？
2. **核心任务权重**：优先做 **多号分工采集 + 全局线索汇总**，还是同步开启 **多号分摊评论/私信触达**（半自动预填 vs 受控自动发）？
3. **主要操作入口**：以命令行总控（`tools/xhs-fleet.mjs` / 供外部 Agent 调用）为主，还是同步在 PageLens 侧栏中提供多号管理界面？
