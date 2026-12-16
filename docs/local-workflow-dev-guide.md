# 本地开发与调试工作流指南：从本地编码到 dev 预发再到 prod 发布

面向开发同事。密钥、账号与发版分工见[多人协作、密钥分工与企业发版指南](team-collab-guide.md)。

> 文中 `<网关地址>` 形如 `https://gateway.company.example/ai-agent-node`，`<cookie>` 为你自己登录管理台后的 Cookie，均**不要**写进仓库或聊天记录。

## 1. 三阶段生命周期

```text
阶段 1 纯本地        阶段 2 dev 通道联调                 阶段 3 prod 发布
extension/ 本地  ──▶  推到 ai-agent-node dev 通道  ──▶  热更新（提升 prod）或 新版 ZIP 壳
全量目录、免网关      真签名 / 真权限，仅 maxChannel=dev    灰度 10% → 100%
                     的开发账号可见，线上用户不受影响
        ▲                          │                              │
        └────────── 发现问题，回阶段 1 改 ◀──────────────────────┘
```

| 阶段 | 目的 | 谁能看到 | 需要网关 |
| --- | --- | --- | --- |
| 1 本地 | 写代码、跑单测、改完刷新即用 | 只有你 | 否 |
| 2 dev | 验证签名、授权、`paramsCap`、审计链路 | `maxChannel=dev` 的开发账号 | 是 |
| 3 prod | 面向真实用户发布 | 被授权的 `prod` 账号（可灰度） | 是 |

## 2. 阶段 1：纯本地开发调试

> **日常改代码、修 bug 和功能调试不需要推到 `dev` 通道**：切回本地模式后插件不连网关、不验签，直接读你本机 `extension/` 代码，改完刷新扩展即可秒级生效；等全部调通、准备上线前再进阶段 2 推 `dev` 做联调。

1. 打开 `chrome://extensions`，开启「开发者模式」→「加载已解压的扩展程序」→ 选择仓库的 `extension/` 目录。
2. 切回本地全量模式。远程受控态下，侧栏只显示网关已登记且获准的工作流，**新工作流或本地改动不可见**。二选一：
   - 在「设置 → 基础配置 → 版本与远程工作流」点 **「断开连接」**；
   - 或命令行 `npm run dev:company -- --reset`（删除本机开发配置文件），再到 `chrome://extensions` 刷新扩展。
3. 此时弹窗与对话框上方快捷入口使用本地目录 `extension/flows/catalog.js`，改完代码在 `chrome://extensions` 刷新扩展即可调试。

### 2.1 新增一个工作流的代码清单

| 步骤 | 位置 | 说明 |
| --- | --- | --- |
| 实现 | `extension/flows/<平台>/<flow>/` | 面板、运行流程、必要的 README |
| 注册 | `extension/flows/catalog.js` | 登记 `flowId`、名称、平台、站点匹配 |
| 接线 | `extension/sidepanel/workflow-catalog.js` | 在侧栏分发中挂上入口与面板 |
| 单测 | `extension/tools/test_*.mjs`（或 flow 目录下 `tests/`） | 覆盖入口、关键流程与边界 |
| 校验 | 仓库根目录 `npm test` | 全绿再进入下一阶段 |
| 文档 | `docs/feature-map.md` | 入口或约定变更时同步对应行 |

## 3. 阶段 2：dev 通道联调

### 3.1 推到 dev 通道

在仓库根目录执行（只推你改的流程）：

```bash
node scripts/sync-flows-to-agent-node.mjs \
  --base-url <网关地址> --cookie "<cookie>" \
  --only-flows <flowId> --version <semver> \
  --channel dev \
  --grant-scope <tenant:user:identify:edition> \
  --max-channel dev
```

- `--grant-scope` 四元组为 `tenantId:userId:identify:edition`，`identify` 只能是 `0` 或 `1`；可重复给多个开发账号。
- 自己的账号四元组可在「设置 → 基础配置 → 版本与远程工作流」的「当前账号」一行复制。
- 发布工作流**不需要任何公钥或私钥**：`ai-agent-node` 收到载荷后会自动算 `SHA-256` 并用服务端 Ed25519 私钥签名（加签与验签原理见[协作指南](team-collab-guide.md#1-两套非对称密钥各管各的事)）。
- 先加 `--dry-run` 可只看计划、不写服务端。
- `--version` 每次联调都应递增，避免与已发布版本混淆。

### 3.2 切回远程受控态

1. 设置页填写 `<网关地址>`，点「打开管理台 / 登录」完成登录。
2. 点 **「授权并连接」**：授予 Chrome 对网关域名的权限，并拉取签名公钥。
3. 点「同步最新」，进入联调清单。

> 使用 `npm run dev:company -- --base-url <网关地址> --fetch-keys --cookie "<cookie>"` 可由命令行写好开发配置并拉取公钥，之后在 `chrome://extensions` 刷新扩展。

### 3.3 联调验收清单

- [ ] 工作流目录里出现新/改的流程，版本号等于刚推送的 `--version`。
- [ ] Ed25519 验签通过（无「验签失败」类提示）。
- [ ] `paramsCap` 生效：超限参数被网关收紧。
- [ ] `/ops` 审计日志依次收到 `resolve` → `fetch` → `run_ok`（失败时为 `run_fail`）。
- [ ] 用普通 `prod` 账号核对：**看不到** dev 版本，线上行为不变。

## 4. 阶段 3：prod 发布决策矩阵

| 本次改动 | 路径 | 是否发 ZIP |
| --- | --- | --- |
| 只改声明式规则、选择器、文案、`paramsCap` 上限 | 在 `/ops` 将 `dev` 版本「提升到 prod」→ 灰度 10% → 观察审计与错误率 → 100% | 否 |
| 新增工作流，或改了插件 JS/HTML/CSS | PR 合入 `main` → 同步升级 `extension/manifest.json` 与 `package.json` 版本 → `npm run build:company` → 上传 ZIP 并登记新壳 → 工作流提升到 `prod` 并批量授权 | 是 |

发新壳要点：

1. 打包：`npm run build:company -- --fetch-keys ...`（公钥由服务端下发，无需手抄；参数见[协作指南](team-collab-guide.md#4-常用命令速查)）。
2. 上传并登记：在 `/ops` 上传 ZIP，或在 `sync-flows-to-agent-node.mjs` 加 `--upload-zip <zip路径>`。服务端托管 ZIP，侧栏展示下载链接与 SHA-256，用户据此核对。
3. 升级策略：
   - **可选升级**：只登记新壳，用户在侧栏看到提示圆点后自行更换。
   - **强制升级**：登记时加 `--min-required-version <semver>`，低于该版本的壳会被网关要求更换 ZIP。
4. 再将工作流提升到 `prod` 并批量授权，灰度 10% → 100%。

## 5. 回退与撤回

- **热更新回退**：在 `/ops` 把工作流回退到上一稳定版本。服务端以 `rollbackEpoch` 标记回退，客户端据此放弃本地缓存的更高版本载荷，不会因「版本号更大」而拒绝回退。
- **壳回退**：重新登记旧壳为当前壳，必要时调整 `--min-required-version`；用户覆盖解压旧 ZIP 即可，扩展 ID 不变、数据保留。
- **撤回授权**：在 `/ops` 取消账号授权，目录下一次同步即消失。

## 6. 常见问题排查

| 现象 | 常见原因 | 处理 |
| --- | --- | --- |
| 同步后 0 个工作流 | 当前账号四元组未被授权 | 设置页核对「当前账号」，到 `/ops`「账号授权与白名单」补授权；或用 `--grant-scope` 重推 |
| 授权了仍不可见 | `edition` 不匹配。行业版选择行业后为 `0-行业码`，未指定时网关可能显示 `0`，标准版为 `1` | 以设置页「当前账号」中的 edition 为准 |
| 本地新工作流不显示 | 仍处于远程受控态 | 点「断开连接」或 `npm run dev:company -- --reset`，刷新扩展 |
| 同步提示未登录 / 401 | Cookie 过期，或未登录管理台 | 重新登录管理台，更新 `--cookie` |
| 看不到 dev 版本 | 账号 `maxChannel` 为 `prod` | 重推时带 `--max-channel dev` |
| 验签失败 | 公钥未拉取或密钥已轮换 | 点「授权并连接」或重打包 `--fetch-keys` |
| 发布后异常 | 新版有缺陷 | 按第 5 节回退；回退后重新联调 |
| Bot 派单报多浏览器歧义（`ambiguous_device`） | 同一账号有多个浏览器/指纹环境在线且未指定目标 | 先在设置页给每个浏览器起不同名称，派单时传 `deviceName`、`targetDeviceId`、`accountSlot` 或显式 `routing="any_online"` |
| 网关已同步，但 Bot 查询设备为空 | 当前工作台和插件可能分属不同行业 | 在工作台左上角核对企业、行业，再到插件「设置 → 基础配置 → 加载行业」选择同一行业，点「保存设备标识」和「立即检查任务」。核对当前账号最后一段为对应的 `0-行业码`，再用 `pagelens_list_devices` 对照设备 ID。直连设备不需要绑定本机中继。 |
| 指纹浏览器克隆后设备重名/重叠 | 克隆 Profile 复制了 `chrome.storage.local` 里的 `deviceId` | 保持两个环境同时在线轮询一次，服务端检测到 `instanceId` 冲突后插件会自动重生成新 `deviceId` |
