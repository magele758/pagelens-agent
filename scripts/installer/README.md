# 跨境助手内测安装包

在 macOS 上使用 Node 22.21+、Go 1.23+、pkgbuild、zip 和 unzip。准备一个来自目标环境的可信商家版插件目录。构建只读取它的扩展公钥、网关地址、工作流验签公钥和渠道。扩展代码来自当前仓库。构建测二和生产包时请分别使用对应环境的目录，核对网关域名和密钥 ID，不能仅凭渠道名称判断环境。

把 node-sha256.txt 列出的官方 Node 发行包放在单独的缓存目录。下载路径为 https://nodejs.org/dist/v22.24.0/ 。脚本校验每个压缩包后提取运行时和许可，无需安装 Python、npm 或全局 Node。

```sh
node scripts/installer/build.mjs /path/to/trusted-extension /path/to/cache dist/installer 0.12.34
cd dist/installer
shasum -a 256 -c SHA256SUMS
```

- Mac 请按芯片选择 PKG。程序位于 `/Library/Application Support/PageLensHelper`，以当前桌面用户注册 Native Messaging 并启动 LaunchAgent。安装需要管理员权限和已登录的桌面会话。
- Windows x64 运行 EXE，在当前用户的 `%LOCALAPPDATA%\PageLens\Helper` 解压程序，注册当前用户的浏览器通信清单和登录启动项。再次安装会切换到新的程序目录，正在运行的旧中继在下次注销登录时切换。旧程序目录仍会保留。
- Windows 如果提示部分引导窗口未能打开，可手动加载 `%LOCALAPPDATA%\PageLens\Helper\extension`。引导程序启动失败不影响安装结果。中继启动、权限检查或注册失败仍会报错。
- 安装后可跳过浏览器引导。内测人员在 Chrome 或 Brave 的扩展页打开开发者模式，选择加载已解压的 `extension` 目录。更新后在原位置重新加载插件。请勿移动插件目录。安装器不会替用户确认扩展权限、修改浏览器策略或清除账号数据。
- 使用 `pkgutil --expand-full` 解包后，可用 `Payload/node scripts/installer/smoke.mjs Payload` 在临时用户目录验证。Windows 可在测试机上使用解出的程序目录和内置 node.exe 运行同一脚本。
- 输出为未签名内测包。对外发布前需做代码签名、macOS 公证和双平台干净环境的安装与升级验收。普通用户优先使用 Chrome Web Store 安装扩展。
