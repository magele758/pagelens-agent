# 跨境助手安装与升级契约

## 生产环境验收包

在 macOS 上准备 Node 22.21+、Go 1.23+、lipo、pkgbuild、zip 和 unzip。使用独立检出目录，运行 `npm ci`。缓存 [官方 Node 22.24.0](https://nodejs.org/dist/v22.24.0/) 中 `node-sha256.txt` 列出的三份归档。更新运行时时核对官方摘要和许可证，并同步清单。

1. 递增 package.json、package-lock.json 和 extension/manifest.json 的版本号。生产构建读取 production.json 的公开信息。核对生产域名、渠道、扩展 ID 和工作流公钥，密钥轮换时先同步验证端。生产与测二可能具有相同渠道名。
2. 在仓库根目录执行以下命令，使用空输出目录。构建前等待测试通过。禁止打入浏览器资料、登录凭据、私钥、个人配置和固定设备 ID。

```sh
npm run test:all
npm run build:merchant -- /path/to/node-cache dist/acceptance
(cd dist/acceptance && shasum -a 256 -c SHA256SUMS)
```

3. 根目录 Windows EXE 和单份 Mac 通用 PKG 为客户版，包含浏览器插件、Native Host、本机中继和 Node。顶部工具栏只显示新建对话，保留工作台连接状态、升级和操作审批。安装包首次载入时启用中继，行业默认为跨境。尊重用户停用、设备撤销和隐身访问设置。根目录 ZIP 和 release-meta.json 用于客户版壳核对，internal-full 仅供内部诊断。两版共用生产扩展 ID，请在不同浏览器个人资料下验证，不要在同一资料中混装。单独构建完整壳沿用 `npm run build:company`。
4. 隔离的非生产环境可使用 `node scripts/installer/build.mjs <目标环境可信插件目录> <缓存目录> <空输出目录> <版本号>`。该模式读取指定目录的环境信息，不能用于生产交付。
5. 验收时逐包核对扩展 ID、版本、生产域名、验签公钥与内置文件。验证新装、原地升级、手动停用后升级、断网恢复、撤销后不再派单及工作台登录。两端均须直接打开 extension 目录和图文指南。Windows 额外测试中文和空格路径，检查打开的是固定目录而非版本目录。跳过 Chrome 引导仍应提供指南与目录。
6. 正式分发前使用公司证书签署 Windows 可执行文件、Mac 内嵌代码和 PKG，完成 macOS 公证、装订，并重算最终文件 SHA-256。验收通过后再发布下载地址，在管理台「PageLens 工作流 → ZIP 壳与模拟试算」配置对应版本。先验证可选升级和下载可用性，再按需设置最低版本。客户升级提示引导领取整包，避免单独更新扩展导致中继版本滞后。

## 用户安装及升级

保留生产 ID `ancgkjlgkdeeihbaldclghfklikkcdfd`、注册名称和下列安装路径。签名工作流可在线同步。插件代码、权限、本机服务或 Node 变更时重发整包。先完成在途任务，覆盖安装后在扩展管理页重新加载，刷新工作台核对设备及一次只读任务。回退也应使用已验收的兼容整包并同步核对最低版本。不得强制写入浏览器策略或静默开启隐身访问。

- Mac 只交付一份 `PageLens-<版本>-mac-universal.pkg`。用 lipo 合并经过校验的两个 Node 运行时，系统按芯片自动选择架构。程序位于 `/Library/Application Support/PageLensHelper`，以当前桌面用户注册 Native Messaging 并启动 LaunchAgent。安装需要管理员权限和已登录的桌面会话。
- Windows x64 运行 EXE，在当前用户的 `%LOCALAPPDATA%\PageLens\Helper` 解压程序，注册当前用户的浏览器通信清单和登录启动项。再次安装会切换到新的程序目录，正在运行的旧中继在下次注销登录时切换。旧程序目录仍会保留。
- Windows 如果提示部分引导窗口未能打开，可手动加载 `%LOCALAPPDATA%\PageLens\Helper\extension`。引导程序启动失败不影响安装结果。中继启动、权限检查或注册失败仍会报错。
- 安装后可跳过浏览器引导。确认后安装器直接唤起 Chrome 扩展管理页。离线指南 guide.html 和同级 chrome-setup.svg 必须随两端安装包一起交付。安装器在本机回环地址开启最长 10 分钟的临时引导页，点击扩展页链接可唤起 Chrome，仅允许打开固定地址。超时或手动打开离线页面时点击链接会尝试复制地址，粘贴到 Chrome 地址栏并回车。在 Chrome 扩展页打开开发者模式，选择加载已解压的 `extension` 目录。更新后在原位置重新加载插件。请勿移动插件目录。安装器不会替用户确认扩展权限、修改浏览器策略或清除账号数据。
- 使用 `pkgutil --expand-full` 解包后，可用 `Payload/node scripts/installer/smoke.mjs Payload` 在临时用户目录验证。解包后用 `lipo -archs Payload/node` 确认双架构，再在支持 Rosetta 的 Apple 芯片测试机上分别用 `arch -arm64` 和 `arch -x86_64` 运行内置 Node 核对版本和进程架构。Windows 可在测试机上使用解出的程序目录和内置 node.exe 运行同一脚本。
- 输出为未签名内测包。对外发布前需做代码签名、macOS 公证和双平台干净环境的安装与升级验收。普通用户优先使用 Chrome Web Store 安装扩展。
