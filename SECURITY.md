# 安全策略与数字签名说明 (Security Policy)

感谢你关注 **MiniDeck** 的安全性。本项目坚持零外部第三方依赖、最小权限原则与纵深防御设计。

## 1. 关于 Windows SmartScreen / “未知发布者” 提示的透明说明

当你下载并首次运行独立可执行版 `minideck-*-windows-x64.exe` 时，Windows Defender SmartScreen 可能会弹出“Windows 已保护你的电脑 / 未知发布者”提示。原因如下：

1. 本项目的 `.exe` 由 **Node.js 官方原生 SEA（Single Executable Applications）** 构建；嵌入业务代码会修改 PE 文件资源段，Windows 安全机制会自动移除原版 `node.exe` 的数字签名。
2. 消除陌生电脑上的 SmartScreen 提示需要受操作系统信任的商业 CA 代码签名证书（OV/EV）或开源专属受信任签名服务（如 [SignPath.io](https://about.signpath.io/product/open-source)，对合格开源项目提供免费代码签名）。

### 如何验证下载包的安全性与完整性？

每个 Release 均附带 **`SHA256SUMS.txt`**，运行前可通过系统自带命令校验文件未被篡改：

- **Windows PowerShell**：
  ```powershell
  Get-FileHash .\minideck-v1.3.1-windows-x64.exe -Algorithm SHA256
  ```
- **macOS / Linux**：
  ```bash
  shasum -a 256 minideck-*
  ```
- **零弹窗替代方案**：如果本机已安装 Node.js >= 18，可直接下载体积仅 ~600 KB 的 **`windows-portable.zip` / `macos-universal.zip` / `linux-universal.tar.gz`** 纯源码包（零二进制黑盒，全部源码透明可审阅），双击 `start.bat` / `start.command` 运行不会触发 SmartScreen 警告。

### 维护者签名流程

仓库已内置 [scripts/sign-windows.ps1](./scripts/sign-windows.ps1)：
- 接入 SignPath / 商业 PFX 证书后，设置 `MINIDECK_SIGN_PFX` 与 `MINIDECK_SIGN_PASSWORD` 即可自动完成带 RFC 3161 时间戳的 Authenticode 签名；
- 本机测试可传 `-SelfSigned` 生成本机代码签名证书进行签名链路验证。

---

## 2. MiniDeck 内置运行安全防线

1. **局域网访问与本机管理严格隔离**：
   - 当服务开启 `0.0.0.0` 供同一 WiFi 手机扫码预览时，所有涉及本机文件系统的管理接口（`/__wxa__/api/fs/*`、`/__wxa__/api/project/switch`、`/__wxa__/api/file/read`、`/__wxa__/api/build`）均强制限制**仅允许本机环回地址（`127.0.0.1` / `::1`）访问**，局域网设备只能安全预览小程序，绝无法浏览电脑磁盘或切换项目。
2. **CSRF 会话令牌与同源校验**：
   - 每个 DevServer 启动时生成 192-bit 随机 `X-MiniDeck-Token`，所有 `POST /__wxa__/api/*` 写操作强制校验 `X-MiniDeck-Token` 请求头与 `Origin / Host` 同源匹配，阻断外部恶意网页跨站攻击。
3. **严格路径穿越与敏感凭证屏蔽**：
   - 静态资源与源码预览均使用 `path.relative` 严格边界校验（阻断 `..` 穿越与同前缀兄弟目录绕过），并自动禁止读取 `.env`、`.env.*`、`.pem`、`.key`、`.pfx`、`id_rsa` 等敏感文件。
4. **CORS 代理 SSRF 防护与体积限制**：
   - `/__wxa__/proxy/` 仅允许 `http/https`，自动拦截云厂商元数据地址（如 `169.254.169.254`、`metadata.google.internal`、`100.100.100.200` 等），强制 15s 超时与 20MB 响应体上限。
5. **原型链污染防护与 HTTP 安全头**：
   - `Page.setData` 点路径写入严格拦截 `__proto__`、`prototype`、`constructor`；全站返回 `X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN` 与 `Referrer-Policy: no-referrer`。

---

## 3. 安全漏洞反馈

如发现任何安全隐患，请勿直接在公开 Issue 中披露利用细节，请通过 GitHub Security Advisory 或仓库私信联系维护者，我们会在第一时间响应修复并发布安全补丁。
