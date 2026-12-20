# Changelog

## [1.5.0] - 2026-12-20

### Added & Improved
- **增量 Keyed DOM Diff / Patch 引擎（彻底告别全量 `innerHTML` 重建）**：
  - 视图层 `webview.js` 引入基于稳定结构路径与 `wx:key` 的增量 DOM Diff 算法，原地复用未变更 DOM 节点、完整保留 `scrollTop` / 输入框焦点 / CSS 过渡动画与 `<canvas>` 上下文；配合统一事件委托表（`__wxaHandlers__`）消除重复监听与闭包过期问题。
- **自定义组件能力全面完整化**：
  - 取代渲染序号计数器，使用 `结构路径 + wx:key / id` 生成稳定组件实例 ID，列表增删/排序绝不串状态。
  - 新增默认 `<slot>`、具名 `<slot name="...">`（按微信规范在父级作用域求值）与默认后备插槽内容。
  - 逻辑层新增全局 `Behavior(options)`、递归 `behaviors` 链式混入、`created` / `attached` / `ready` / `detached` 全生命周期、`properties` 默认值与 `observer`、`observers`（支持单/多字段/嵌套路径/`**`）、`selectComponent` / `selectAllComponents`、嵌套组件与组件独立 `<wxs>`。
- **`miniprogram_npm` 组件库生态与零依赖 ESM 转译**：
  - 新增 `packages/compiler/esm.js` 零依赖词法屏蔽 ESM → CommonJS 转译器，支持常见 `import`/`export` 语法且不误伤字符串与注释。
  - 编译器与逻辑层按微信小程序规范逐级向上查找 `miniprogram_npm` 组件与裸包名模块（含目录自动补全 `/index`），可直接承接 Vant Weapp / TDesign 及现代 ESM 小程序项目。
- **跨文件模板与高频业务 API / 表单组件补齐**：
  - WXML 编译器支持跨文件 `<import src="..." />` 与 `<include src="..." />`（内置循环引用防护）。
  - 端到端实现 `wx.createSelectorQuery()`（支持 `.in(comp)`、`.select`、`.selectAll`、`.selectViewport`、`boundingClientRect`、`scrollOffset`、`fields`）、`wx.nextTick()`、`wx.createAnimation()`，以及 `<slider>`、`<checkbox-group>`/`<checkbox>`、`<radio-group>`/`<radio>`、`<video>` 组件。
- **工程与品牌统一**：全面清理文档、架构白皮书与运行日志中残留的旧名 `WXA Runner` 统一为 `MiniDeck`；自动化测试扩展至 **29/29** 全部通过。

## [1.4.1] - 2026-12-20

### Added
- **双版本发行体系（同源内核、同步更新）**：
  - **MiniDeck Preview（仅预览版）**：还原原版 `wxa-runner` 的纯预览只读定位，在服务端内核层硬拦截 `/__wxa__/api/file/write` 与 `/__wxa__/api/file/create`（强制返回 `403`），前端自动隐藏新建/还原/保存/自动保存控件并在顶栏和底部状态栏清晰标示 `Preview`。
  - **MiniDeck Studio（代码编辑版）**：在 Preview 全部功能之上开启内置代码编辑器、多模式自动保存回源文件与即时热更新。
  - **单核同步构建与独立分发**：两个版本 100% 共用同一套底层运行时与编译器，未来功能升级与 Bug 修复自动保持同步；构建脚本一次同步产出 Studio 与 Preview 两套共 8 个分系统独立发行包（Windows 免 Node `.exe`、Windows 轻量版、macOS Universal、Linux Universal）及统一 `SHA256SUMS.txt`。
  - 新增 `start-preview.bat` / `start-preview.command` / `start-preview.sh` 与 CLI `--edition preview|studio`（别名 `--preview` / `--readonly` / `--studio`）参数及双版本内核隔离自动化测试（总计 23 项测试全部通过）。

## [1.4.0] - 2026-12-20

### Added
- **内置轻量代码编辑器 + 自动保存热更新**（超越原版仅预览定位）：
  - 在「项目 → 文件源码」中直接在线编辑 `.wxml` / `.wxss` / `.js` / `.json` / `.wxs` / `.css` / `.md` / `.txt`，具备同步行号栏、`Tab` 键 2 空格缩进、`Ctrl+S` 即时保存、未保存标记、一键「还原修改」与「新建文件」。
  - 支持多模式自动保存回源文件：**停笔 1.5 秒防抖自动保存（默认）**、**每 1 / 3 / 5 分钟定时自动保存**、**切换文件前自动保存**或**仅手动保存**，保存后毫秒级直接触发热更新。
  - 新增安全写入接口 `POST /__wxa__/api/file/write` 与 `POST /__wxa__/api/file/create`，强制本机环回 + `X-MiniDeck-Token` CSRF 令牌 + 路径边界 + 安全扩展名白名单校验（严格禁止写入 `.env` / `.bat` / `.ps1` / `.exe` 等高危文件）。

## [1.3.1] - 2026-12-20

### Security & Signing
- 新增核心纵深安全模块（`packages/core/security.js`）：
  - **局域网隔离保护**：允许同一 WiFi 手机扫码预览，但本机文件系统管理、项目切换与构建接口严格限制仅限本机环回（`127.0.0.1` / `::1`）访问。
  - **CSRF 会话令牌防护**：所有 `POST /__wxa__/api/*` 写操作强制校验 192-bit 随机 `X-MiniDeck-Token` 与 `Origin/Host` 同源匹配。
  - **CORS 代理 SSRF 防护与体积上限**：拦截云元数据服务地址（`169.254.169.254`、`metadata.google.internal`、`100.100.100.200` 等）并限制 20MB 响应体上限。
  - **敏感凭证屏蔽**：源码预览接口禁止读取 `.env`、`.env.*`、`.pem`、`.key`、`.pfx`、`id_rsa` 等密钥文件。
  - **全站 HTTP 安全响应头**：自动附加 `X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN` 与 `Referrer-Policy: no-referrer`。
- 新增 Windows Authenticode 代码签名脚本（`scripts/sign-windows.ps1`，支持商业 PFX 证书 + RFC 3161 时间戳及本机自签名测试）与标准安全文档 `SECURITY.md`。

## [1.3.0] - 2026-12-20

### Added
- 新增 `<wxs>` 模块支持（同时兼容内联 `<wxs module="...">` 与外链 `<wxs src="..." />`，内置 `getRegExp` / `getDate`）。
- 新增高频内置业务组件：`<swiper>` / `<swiper-item>`（自动轮播、指示圆点、循环切换、`bindchange`）、`<scroll-view>`（滚动与触顶/触底事件）、`<picker>`（`selector` / `date` / `time`）、`<canvas>`，以及自定义导航栏 `navigationStyle: "custom"`。
- 新增交互式 WXML 元素审查器（`调试 → Elements` 与顶栏「审查」按钮）：悬浮高亮框、实时 WXML DOM 树、盒模型与计算样式面板。
- 新增零外部依赖离线 QR Code 编码器（`qrcode.js`）与局域网 IP 自动探测（`/__wxa__/api/lan-info`），支持顶栏一键弹出手机扫码真机预览。
- 新增 32 款精确校准设备库（含屏幕英寸、逻辑视口、真实物理像素与搜索/分类筛选）与三层多端口防冲突策略（兼容 `EADDRINUSE` / `EACCES` + `port: 0` 兜底）。
- 新增 Node.js 原生 SEA 单文件 `.exe` 编译与 Windows / macOS / Linux 分系统独立打包脚本，以及 npm 发布就绪配置与高清工作台实机截图。

## [1.2.0] - 2026-12-20

### Added
- 新增可视化本地目录选择器弹窗（支持盘符切换、目录进入、自动高亮标注含 `app.json` 的小程序目录、最近打开项目列表与项目热切换）。
- 新增操作系统原生文件夹选择对话框支持（Windows / macOS）。
- 重构工作台为清晰的 **1 级垂直活动栏 + 2 级子菜单** 专业桌面 IDE 布局（项目 / 调试 / 设备 / 构建 / 设置）。
- 新增项目文件树只读源码预览面板与工作台内一键构建纯静态站点功能。
- 新增 `README.en.md`、架构白皮书 `docs/architecture.md`、GitHub Actions 跨平台 CI 与开源协作模板。

## [1.1.0] - 2026-12-20

### Added
- 完整补齐 `wxa.setup.js`（`defineSetup`、`seedStorage`、`mockApi`、`interceptRequest`）与 JS 细粒度热替换。
- 新增多设备视口预设（手机 / 折叠屏 / 平板 / 桌面）、横竖屏旋转、自适应缩放。
- 新增「设置 → 高级设置」屏幕大小自定义、自定义设备预设管理与模拟 GPS 定位。
- 新增 `@wxa-runner/playwright` E2E 测试辅助包、CLI `--open` 选项及纯静态站点打包能力。

## [1.0.0] - 2026-12-20

### Added
- 完成零依赖 WXML AST 编译器、WXSS `rpx` 编译器、双线程浏览器运行时（AppService + WebView 栈）与本地开发服务器初始版本。
