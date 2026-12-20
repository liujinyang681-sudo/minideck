# WXA Runner 架构设计白皮书

本文档说明 WXA Runner 的底层运行原理、双线程通信协议、编译管线与热更新机制，便于贡献者快速理解并扩展核心模块。

## 1. 为什么采用双线程 iframe 隔离？

微信小程序的本质特征是**逻辑层与视图层分离**：
- **逻辑层（AppService）**：运行在一个独立的隐藏 `iframe`（`/__wxa__/service.html`）中，负责执行 `wxa.setup.js`、`app.js`、所有页面/组件的 `.js` 模块，以及维护 10 层页面栈实例与 `wx.*` API。
- **视图层（WebView 栈）**：每个入栈页面对应一个独立的 `iframe`（`/__wxa__/webview.html?id=<webviewId>`），只接收编译器生成的 WXML AST、WXSS CSS 与逻辑层下发的纯数据快照，禁止直接访问逻辑层作用域。
- **宿主壳与消息桥（Host Shell & WeixinJSBridge）**：顶层页面（`shell.html` + `shell.js`）模拟微信客户端原生层，负责：
  1. 路由 `service <-> webview` 之间的 `postMessage`（`initPageView`、`appDataChange`、`webviewEvent`）；
  2. 托管原生 UI（状态栏、导航栏、胶囊按钮、TabBar 及其角标、Toast、Modal、ActionSheet）；
  3. 同步设备视口（`screenWidth`/`screenHeight`/`pixelRatio`）、模拟网络与模拟 GPS 给逻辑层；
  4. 驱动工作台的 1/2 级菜单面板与实时状态收集（`AppData`、`Storage`、`Network`、`Console`）。

## 2. 编译管线（`packages/compiler`）

1. **WXML AST 编译器（`wxml.js`）**：
   - 将 `.wxml` 词法与语法解析为轻量 AST，编译期拆分 Mustache 插值 `{{ ... }}`、微信指令（`wx:if`/`wx:elif`/`wx:else`/`wx:for`）、事件绑定（`bind*`/`catch*`）、`data-*` 驼峰键及 `<template name>`。
   - 视图层基于 AST 构建真实 DOM（`wx-view`、`wx-text` 等语义自定义标签），避免不安全的字符串 HTML 拼接。
2. **WXSS 编译器（`wxss.js`）**：
   - 递归展开 `@import` 并防止循环依赖。
   - 将 `rpx` 转换为 `calc(N * var(--wxa-rpx, 0.5px))`，视图层根据当前设备视口宽度实时更新 `--wxa-rpx = clientWidth / 750`，从而在手机、平板、横竖屏及自定义屏幕尺寸下保持精确比例。
   - 自定义组件样式自动注入 `.wxa-comp-<route>` 作用域前缀，避免污染页面样式。
3. **项目与模块打包器（`project.js`）**：
   - 解析 `app.json`（含 `pages`、`subPackages`、`usingComponents`、`tabBar`），递归收集自定义组件与项目内所有 `.js` 文件，包装为 CommonJS 注册表 `__wxaDefineModule(id, factory)`。

## 3. 精细化热更新（HMR）

服务端通过 `fs.watch` 监听项目变更并通过 SSE `/__wxa__/hmr` 推送更新事件：
- **`.wxss` 变更**：重新编译后仅向存活 WebView 发送 `hmrWxss`，原地替换 `<style id="wxa-dynamic-style">` 内容。
- **`.wxml` 变更**：向存活 WebView 发送 `hmrWxml`，使用缓存的 `state.data` 原地重渲染并恢复输入框焦点与光标位置。
- **页面/组件 `.js` 变更**：向逻辑层发送 `hmrJs`，动态重载最新 `bundle.js` 并把新方法热替换到存活的页面实例上，保留当前页面栈与 `page.data`。
- **目录热切换（`projectSwitched`）**：用户在可视化目录选择器中切换项目后，服务端原子替换 `projectDir`、重编译并重启 `fs.watch`，通过 SSE 通知前端无感切到新项目。

## 4. 纯静态站点构建原理

执行 `wxa-runner build`（或在工作台「构建 → 静态部署」点击构建）后，会将 `shell.html`（作为 `index.html`）、`service.html`、`webview.html`、全部运行时脚本与样式、编译生成的 `manifest.json`、`bundle.js` 以及项目图片资源打包为标准静态目录，部署到任意静态文件服务器即可在浏览器中直接运行。
