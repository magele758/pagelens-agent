# 多人协作、密钥分工与企业发版指南

开发调试流程见[本地开发与调试工作流指南](local-workflow-dev-guide.md)。

> 文中 `<网关地址>` 形如 `https://gateway.company.example/ai-agent-node`。任何真实密钥、Cookie、账号 UID 都不进仓库、不进聊天，统一放团队密码库或 CI 密钥。

## 1. 两把「公钥」各归谁

| | 工作流 Ed25519 签名密钥 | Chrome 固定 ID 公钥 `manifest.key` |
| --- | --- | --- |
| 作用 | 给下发的工作流载荷签名，插件验签 | 让所有人打包出**同一个扩展 ID** |
| 私钥 / 秘密 | 只在 `ai-agent-node` 服务端环境变量 `PAGELENS_FLOW_SIGNING_PRIVATE_KEY`、`PAGELENS_FLOW_SIGNING_KEY_ID` | RSA 私钥仅用于生成，生成后可销毁或进密码库；打包只需公钥 |
| 公钥去向 | 服务端派生入库，经 `POST /api/pagelens/flows/keys` 动态下发 | 团队密码库 / CI 环境变量 `PAGELENS_MANIFEST_KEY` |
| 谁持有 | 服务端运维 | 全体打包者（只读） |
| 泄露后果 | 可伪造工作流，需立即轮换 | 仅公钥，风险低；但**不可随意更换** |

### 1.1 工作流签名密钥

- 开发者**不持有**私钥，也不手抄公钥：`npm run dev:company -- --fetch-keys` 与 `npm run build:company -- --fetch-keys` 会向 `<网关地址>/api/pagelens/flows/keys` 拉取活跃公钥（需要登录 Cookie）。
- 密钥轮换由服务端完成，新旧 `keyId` 并存期间插件按载荷里的 `keyId` 选公钥；轮换后重新打包或在设置页重新「授权并连接」即可。

### 1.2 Chrome 固定 ID 公钥

扩展 ID 由 `manifest.key` 决定。若每人各生成一把，会得到不同 ID，用户覆盖解压升级时会丢本地数据。团队**一次性**生成一把共用：

```bash
openssl genrsa -out pagelens-ext.pem 2048
openssl rsa -in pagelens-ext.pem -pubout -outform DER | openssl base64 -A
```

第二条命令的输出（一行 Base64 SPKI）即 `PAGELENS_MANIFEST_KEY`：

1. 存入团队密码库，并配置为 CI 环境变量 `PAGELENS_MANIFEST_KEY`。
2. 本机打包前 `export PAGELENS_MANIFEST_KEY='<base64-spki>'`，或写入文件后用 `--manifest-key-file`。
3. `pagelens-ext.pem` 私钥离线保管，仓库与 CI 都不需要它。
4. 此后**禁止更换**；一旦更换，所有已安装用户的扩展 ID 改变。

## 2. 权限分工

| 变量 / 能力 | 管什么 | 建议给谁 |
| --- | --- | --- |
| `OPS_DASHBOARD_UIDS` | 访问 `/ops` 管理台（查看审计、授权白名单等） | 开发、运维、测试，按需 |
| `PAGELENS_FLOW_RELEASE_UIDS` | 发布操作：提升到 `prod`、灰度、上传 ZIP、登记新壳 | 极少数发布负责人，或仅 CI 服务账号 |

推荐解耦：

- **开发自测（`dev`）**：开发者只推 `--channel dev`，授权自己的账号 `--max-channel dev`，不具备 `prod` 发布权限。
- **正式发布（`prod` + 打 ZIP）**：由发布负责人或 CI 完成，凭据存在 CI 密钥中。人员变动时只需改 `PAGELENS_FLOW_RELEASE_UIDS` 或 CI 配置。
- 评审：`prod` 提升前至少一名非作者复核 `dev` 联调清单与 PR。

## 3. 新同事 1 分钟接入

1. `git clone` 仓库，`npm install`。
2. 在 Chrome 加载 `extension/`（`chrome://extensions` → 开发者模式 → 加载已解压）。
3. 让管理员把你的账号加入 `/ops` 白名单，并授权 `maxChannel=dev`。
4. 在设置页打开「版本与远程工作流」，填 `<网关地址>`，登录后点「授权并连接」。
5. 如需命令行配置：`npm run dev:company -- --base-url <网关地址> --fetch-keys --cookie "<cookie>"`，再刷新扩展。
6. 想只用本地代码：点「断开连接」。

## 4. 常用命令速查

| 目的 | 命令 |
| --- | --- |
| 写本机开发配置并拉公钥 | `npm run dev:company -- --base-url <网关地址> --fetch-keys --cookie "<cookie>"` |
| 清除本机开发配置（回本地模式） | `npm run dev:company -- --reset` |
| 打企业包并拉公钥 | `npm run build:company -- --base-url <网关地址> --fetch-keys --cookie "<cookie>" --manifest-key "$PAGELENS_MANIFEST_KEY"` |
| 推单个流程到 dev | `node scripts/sync-flows-to-agent-node.mjs --base-url <网关地址> --cookie "<cookie>" --only-flows <flowId> --version <semver> --channel dev --grant-scope <tenant:user:identify:edition> --max-channel dev` |
| 上传 ZIP 并登记新壳 | `node scripts/sync-flows-to-agent-node.mjs --base-url <网关地址> --cookie "<cookie>" --upload-zip <zip路径>`（强制升级加 `--min-required-version <semver>`） |
| 批量授权 | 在 `/ops`「账号授权与白名单」批量导入四元组 `tenant:user:identify:edition` |
| 只看计划不写入 | 在 sync 命令末尾加 `--dry-run` |
| 全量测试 | `npm test` |

说明：

- `--cookie` 只用于本次请求，不会写入配置文件；也不要写进 shell 历史或脚本。
- 网关使用自签证书时可加 `--insecure`（仅限本机调试）。
- 发布步骤与回退见[发布决策矩阵](local-workflow-dev-guide.md#4-阶段-3prod-发布决策矩阵)。

## 5. 发版检查清单

- [ ] PR 合入 `main`，`npm test` 全绿。
- [ ] 改了插件代码时，`manifest.json` 与 `package.json` 版本同步升级。
- [ ] `PAGELENS_MANIFEST_KEY` 未变（扩展 ID 不变）。
- [ ] ZIP 已上传并登记，侧栏能展示下载链接与 SHA-256。
- [ ] 工作流先灰度 10%，审计日志无异常后再 100%。
- [ ] 需要强制升级时已设置 `--min-required-version`。
