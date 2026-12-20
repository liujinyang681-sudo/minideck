# MiniDeck 架构设计白皮书

本文档说明 **MiniDeck**（受开源项目 `open-wxa/wxa-runner` 启发、100% 零依赖从零重写扩展）的底层运行原理、双线程通信协议、编译管线、增量 DOM Diff 与热更新机制，便于开发者与贡献者快速理解并扩展核心模块。

## 1. 为什么采用双线程 iframe 隔离？

微信小程序的核心架构特征是**逻辑层与视图层分离**：
- **逻辑层（AppService）**：运行在独立的隐藏 `iframe`（`/__wxa__/service.html`）中，负责执行 `wxa.setup.js`、`app.js`、所有页面/组件与 `miniprogram_npm` `.js` 模块，维护 10 层页面栈、自定义组件持久化实例（含 `Behavior` 混入、`created`/`attached`/`ready`/`detached` 生命周期与 `observers`）以及与视口/网络/GPS 联动的 `wx.*` API（含 `wx.createSelectorQuery()`、`wx.nextTick()`、`wx.createAnimation()`）。
- **视图层（WebView 栈）**：每个入栈页面对应一个独立的 `iframe`（`/__wxa__/webview.html?id=<webviewId>`），只接收编译器生成的 WXML AST、WXSS CSS 与逻辑层下发的纯数据快照，禁止直接访问逻辑层作用域。
- **宿主壳与消息桥（Host Shell & WeixinJSBridge）**：顶层页面（`shell.html` + `shell.js`）模拟微信客户端原生层，负责：
  1. 路由 `service <-> webview` 之间的 `postMessage`（`initPageView`、`appDataChange`、`webviewEvent`、`syncComponents`、`selectorQuery` / `selectorQueryResult`）；
  2. 托管原生 UI（状态栏、导航栏、胶囊按钮、TabBar 及其角标、Toast、Modal、ActionSheet）；
  3. 同步 32 款精准校准设备视口与自定义屏幕配置（`screenWidth`/`screenHeight`/`pixelRatio`）、模拟网络与模拟 GPS 给逻辑层；
  4. 驱动工作台的 1/2 级菜单面板、交互式 WXML 元素审查器（`Elements`）、在线代码编辑器（Studio 版）与实时状态面板（`AppData`、`Storage`、`Network`、`Console`）。

## 2. 增量 Keyed DOM Diff 与自定义组件模型（v1.5.0）

- **增量 Keyed DOM Patch**：视图层不再在每次 `setData` 时整树清空 `innerHTML`，而是基于稳定节点键（结合 `wx:key` 与结构路径）执行增量属性、文本、表单值与子节点 Patch，原地复用未变更 DOM 实例，完整保留滚动条位置、输入框焦点、CSS 过渡动画与 `<canvas>` 上下文；同时通过统一事件委托表（`__wxaHandlers__`）实现零重复事件监听。
- **完整自定义组件能力**：
  - 使用 `结构路径 + wx:key / id` 生成稳定组件实例 ID（取代顺序计数器），列表增删或条件渲染绝不串状态；
  - 支持默认 `<slot>`、具名 `<slot name="...">`（按微信规范在父级作用域求值）与默认后备内容；
  - 支持组件嵌套 `usingComponents` 与组件独立 `<wxs>` 模块；
  - 逻辑层完整驱动 `Behavior` 链式混入、`properties` 默认值与 `observer`、`observers`（支持单/多字段/嵌套路径/`**`）、`created` → `attached` → `ready` → `detached` 全生命周期。

## 3. 零依赖编译管线（`packages/compiler`）

1. **WXML AST 编译器（`wxml.js`）**：
   - 将 `.wxml` 解析为结构化 AST，提取 Mustache 插值、微信指令（`wx:if`/`wx:elif`/`wx:else`/`wx:for`/`wx:key`）、事件绑定（`bind*`/`catch*`）、`data-*` 驼峰键、内联/外链 `<wxs>`，以及跨文件 `<import src="..." />` 与 `<include src="..." />`（内置循环引用防护）。
2. **WXSS 编译器（`wxss.js`）**：
   - 使用引号/花括号/注释状态机安全解析样式，递归展开 `@import` 并防止循环依赖。
   - 将 `rpx` 转换为 `calc(N * var(--wxa-rpx, 0.5px))`，视图层随视口宽度动态更新 `--wxa-rpx = clientWidth / 750`。
   - 自定义组件样式自动注入 `.wxa-comp-<route>` 作用域前缀，避免污染页面样式。
3. **零依赖 ESM 转译器与 `miniprogram_npm` 打包器（`esm.js` & `project.js`）**：
   - 词法屏蔽注释与字符串后，将常见 `import` / `export` 语法零依赖转换为 CommonJS。
   - 按微信小程序规范逐级向上查找 `miniprogram_npm` 组件与裸包名模块（如 `@vant/weapp/...`），支持目录自动补全 `/index`。

## 4. 精细化热更新（HMR）与双版本同源安全机制

- **SSE 细粒度 HMR**：`.wxss` 原地替换 `<style>`；`.wxml` 增量 DOM Diff 更新；`.js` 原地热替换页面方法并保留 `page.data` 与页面栈；目录热切换原子重载。
- **Preview / Studio 同源双版本**：两版本 100% 共享同一套内核代码，Preview 版在服务端内核层硬拦截写入与新建文件 API（返回 `403`）；全站具备 192-bit `X-MiniDeck-Token` CSRF 防护、同源 Origin 校验、云元数据 SSRF 拦截、局域网管理接口隔离与敏感凭证文件黑名单（`packages/core/security.js`）。

## 5. 纯静态站点构建与独立可执行程序

- 执行 `minideck build`（或工作台「构建 → 静态部署」）可将小程序打包为纯静态站点目录，无缝部署到 GitHub Pages、Vercel、Cloudflare Pages 或 Nginx。
- 通过 `scripts/build-release-packages.mjs` 利用 Node.js 原生 SEA 同步编译产出 Preview 与 Studio 双版本全平台独立发行包及 `SHA256SUMS.txt`。
