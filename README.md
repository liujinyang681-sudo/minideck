<div align="center">

<img src="./assets/banner.svg" alt="MiniDeck Banner" width="820" />

<br />
<br />

**零依赖、纯开源的微信小程序浏览器双线程运行时与桌面级调试工作台**

无需启动微信开发者工具 · 无需扫码登录 · 浏览器内一键选目录 · 手机/平板/自定义屏幕 · 细粒度热更新 · 无头 E2E

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero-18181B.svg)](#快速上手)
[![CI](https://github.com/liujinyang681-sudo/minideck/actions/workflows/ci.yml/badge.svg)](https://github.com/liujinyang681-sudo/minideck/actions/workflows/ci.yml)

**简体中文** | [English](./README.en.md) | [架构设计白皮书](./docs/architecture.md) | [安全与签名说明](./SECURITY.md) | [npm 发布指南](./docs/npm-publish.md)

</div>

---

## 实机工作台预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./assets/screenshot-workbench.png" alt="MiniDeck WXML 元素审查器与 WXS/Swiper/Picker 实机效果" />
      <br /><sub>交互式 WXML 元素审查器（Element Inspector）· WXS / Swiper / Picker · 真机局域网扫码</sub>
    </td>
    <td width="50%" align="center">
      <img src="./assets/screenshot-devices.png" alt="MiniDeck 32 款精准校准手机/平板/折叠屏设备库" />
      <br /><sub>32 款精确校准设备库（英寸 + 逻辑视口 + 真实物理像素）· 搜索与分类筛选</sub>
    </td>
  </tr>
</table>

---

## 项目起源与改编说明（Inspiration & Credits）

**MiniDeck** 的核心思想受启发于此前开源社区由博主 `dbaazz` 发起的优秀开源项目 **`open-wxa/wxa-runner`**（该项目现已下架归档）。

原项目开创性地提出了**“不把小程序强行转译成 H5，而是在浏览器中模拟微信客户端的原生层与双线程通信机制，实现轻量级本地调试与无头 E2E 自动化测试”**这一极佳思路。

在本项目中，我们在充分学习该架构原理的基础上进行了**从零独立重写与大幅度改编扩展（Clean-room Reimplementation）**：

- **100% 纯开源零依赖自研**：不包含、不下载、不逆向任何受版权保护的第三方私有基础库（`.wxvpkg`、`WAService.js`、`WAWebview.js`）或官方二进制编译器（`wcc` / `wcsc`），完全采用纯 Node.js + 标准 Web API 实现 WXML AST 编译器、WXSS `rpx` 编译器与双线程运行时。
- **全新桌面 IDE 级工作台**：新增明确的 **1 级活动栏 + 2 级子菜单** 专业工程界面，摒弃简陋命令行体验。
- **可视化目录选择与热切换**：无需重启命令行，在浏览器内通过内置目录浏览器或系统原生弹窗一键浏览磁盘、自动识别含 `app.json` 的小程序目录并秒级热切换。
- **多端视口与高级自定义屏幕**：内置手机、折叠屏、平板（iPad Mini/Air/Pro）、桌面视口及横竖屏旋转，并在「设置 → 高级设置」中支持任意自定义分辨率、DPR、状态栏/安全区配置与自定义预设保存。
- **一键纯静态站点部署**：支持将小程序直接打包成自带 `index.html` 的纯静态网站目录，可无缝部署至 GitHub Pages、Vercel、Cloudflare Pages 或 Nginx。

在此向原项目作者 `dbaazz` 与开源社区的探索致敬！

---

## 双版本发行体系：Preview（仅预览版）vs Studio（代码编辑版）

> **同源内核，永久同步更新**：`MiniDeck Preview` 与 `MiniDeck Studio` 100% 共享同一套底层编译器、双线程运行时、32 款校准设备库、元素审查器与纵深安全防线，并由同一套构建流水线同步编译发布。**后续每一次功能迭代、新机型适配与 Bug / 安全修复，两个版本都会自动保持 100% 同步更新，永不分叉掉队。**

| 特性对比 | **MiniDeck Preview（仅预览版）** | **MiniDeck Studio（代码编辑版）** |
| :--- | :--- | :--- |
| **定位与适用场景** | 与原版 `wxa-runner` 定位一致；适合搭配 VS Code / Cursor / Trae 写代码，或给测试、产品、客户**纯预览防误改** | 开箱即用的一体化工作台；浏览器内**边改代码边实时热预览**，无需额外打开外部编辑器 |
| **双线程运行时 / HMR / WXS / 32 款设备 / 审查器 / 扫码** | 完整内置（同源同步更新） | 完整内置（同源同步更新） |
| **源码文件树查看** | 只读预览（自动高亮与行号） | 完整读写 + 新建文件 |
| **内置编辑器与自动保存回源文件** | **内核级硬禁止**（写/新建接口强制返回 `403`，UI 自动隐藏编辑控件） | **完整开启**（`Ctrl+S`、停笔 1.5s / 每 1·3·5 分钟定时自动保存、一键还原） |
| **一键启动脚本** | `start-preview.bat` / `start-preview.command` / `start-preview.sh` | `start.bat` / `start.command` / `start.sh` |
| **CLI 启动参数** | `--edition preview`（或 `--preview` / `--readonly`） | `--edition studio`（默认） |

---

## 为什么选择 MiniDeck？

| 维度 | 传统微信开发者工具 | 强转 H5 方案 | **MiniDeck** |
| :--- | :--- | :--- | :--- |
| 启动与内存占用 | 数 GB 内存、需扫码登录 | 需改写代码与构建适配 | **零依赖秒开，纯浏览器运行** |
| 运行架构 | 双线程 | 单线程模拟 | **独立 iframe 双线程隔离 + WeixinJSBridge + 增量 Keyed DOM Diff** |
| 自定义组件与生态 | 完整 | 受限 | **完整 `<slot>` / `Behavior` / `observers` / 全生命周期 + `miniprogram_npm` + 零依赖 ESM 转译** |
| 项目打开与切换 | 命令行或重开窗口 | 修改构建配置 | **浏览器内可视化选文件夹 / 系统弹窗一键热切换** |
| 细粒度热更新（HMR） | 经常全量重编译 | 依赖框架 | **WXSS / WXML / JS（含公共模块）原地热替换，保留页面栈与 `data`** |
| 多端视口与自定义屏幕 | 预设有限 | 浏览器缩放 | **手机 / 折叠屏 / 平板 / 桌面 + 高级设置自定义分辨率与预设** |
| CI / Playwright / AI Agent | 强依赖 GUI 与私有 CLI | 行为有差异 | **原生支持无头 Chromium 与 Playwright Fixture** |
| 纯静态网页部署 | 不支持 | 支持 | **工作台一键构建纯静态 `dist/` 目录** |

---

## 核心架构

```mermaid
flowchart LR
  subgraph CLI["Node.js DevServer & Zero-Dep Compiler"]
    WXML["WXML AST Compiler"]
    WXSS["WXSS rpx & Scope Compiler"]
    JS["CommonJS & wxa.setup Bundler"]
    FS["Safe FS Picker & Hot Switch API"]
    PROXY["/__wxa__/proxy/ CORS Proxy"]
    HMR["SSE /__wxa__/hmr"]
  end

  subgraph Browser["MiniDeck Desktop IDE Workbench"]
    L1["1级菜单: 项目 / 调试 / 设备 / 构建 / 设置"]
    BRIDGE["WeixinJSBridge Router & Native UI Shell"]
    SVC["AppService iframe (逻辑层)"]
    WV["WebView Stack iframes (最多 10 层视图层)"]
  end

  WXML --> BRIDGE
  WXSS --> BRIDGE
  JS --> SVC
  HMR --> BRIDGE
  PROXY <--> SVC
  SVC <--> BRIDGE
  BRIDGE <--> WV
```

---

## 快速上手（双击即用，无需 `npm install`）

环境要求：**Node.js >= 18**（零第三方依赖）。

### 方式 A：直接下载分系统发行包（小白最推荐）

前往 [Releases 页面](https://github.com/liujinyang681-sudo/minideck/releases/latest) 按你的**版本需求**（`Studio` 编辑版 或 `Preview` 仅预览版）与**操作系统**下载独立包：

#### 1. MiniDeck Studio（代码编辑版 · 含内置编辑器与定时自动保存）
- **Windows 64位（免装 Node.js）**：下载 **`minideck-studio-v1.5.0-windows-x64.exe`**，**直接双击即跑**（或把你的小程序文件夹直接拖到 `.exe` 图标上松手打开）！
- **Windows 轻量版（x64 / ARM64）**：下载 `minideck-studio-v1.5.0-windows-portable.zip`，解压后双击 `start.bat`。
- **macOS（Apple Silicon M 系列 & Intel）**：下载 `minideck-studio-v1.5.0-macos-universal.zip`，解压后运行 `./start.command`。
- **Linux（x64 & ARM64）**：下载 `minideck-studio-v1.5.0-linux-universal.tar.gz`，解压后运行 `./start.sh`。

#### 2. MiniDeck Preview（仅预览版 · 同原作者定位，内核级只读防误改）
- **Windows 64位（免装 Node.js）**：下载 **`minideck-preview-v1.5.0-windows-x64.exe`**，直接双击或拖入文件夹即预览！
- **Windows 轻量版（x64 / ARM64）**：下载 `minideck-preview-v1.5.0-windows-portable.zip`，解压后双击 `start-preview.bat`。
- **macOS（Apple Silicon M 系列 & Intel）**：下载 `minideck-preview-v1.5.0-macos-universal.zip`，解压后运行 `./start-preview.command`。
- **Linux（x64 & ARM64）**：下载 `minideck-preview-v1.5.0-linux-universal.tar.gz`，解压后运行 `./start-preview.sh`。

> **Windows 首次运行提示说明**：由于未购买商业 EV 代码签名证书，首次运行独立 `.exe` 如遇到 SmartScreen “未知发布者”提示，点 **「更多信息 → 仍要运行」** 即可，运行前可用同页 `SHA256SUMS.txt` 校验文件完整性；若本机已装 Node.js，下载上方对应轻量版源码包即可零弹窗透明运行。详见 [SECURITY.md](./SECURITY.md)。需要打包纯静态网页时，Windows 可直接双击或拖入文件夹到 `build.bat` 生成 `dist-wxa`。

### 方式 B：命令行启动

```bash
# 1. 克隆仓库
git clone https://github.com/liujinyang681-sudo/minideck.git
cd minideck

# 2. 运行全部 29 项自动化、增量 Diff、生态兼容与安全对抗测试
npm test

# 3. 启动 Studio 代码编辑版（默认，端口冲突自动避让）
node ./packages/cli/bin/wxa-runner.js dev ./examples/demo-miniapp --edition studio --port 5173 --open

# 4. 或启动 Preview 仅预览版（内核级只读，和原作者定位一致）
node ./packages/cli/bin/wxa-runner.js dev ./examples/demo-miniapp --edition preview --port 5173 --open
```

### 运行你自己的小程序（三种方式）

1. **浏览器内可视化选择文件夹（推荐）**：启动后点击顶部左侧文件夹按钮，或进入左侧一级菜单 **「项目 → 目录切换」**，在内置目录浏览器中（自动置顶高亮标注 `含 app.json`）点选目录，或点击 **「系统弹窗选择」** 呼出系统原生对话框，一键热切换。
2. **命令行指定原生小程序目录**：
   ```bash
   node ./packages/cli/bin/wxa-runner.js dev /path/to/your-miniapp --port 5173
   ```
3. **搭配 uni-app / Taro 编译产物**：
   ```bash
   # uni-app
   node ./packages/cli/bin/wxa-runner.js dev ./dist/dev/mp-weixin --port 5173
   # Taro
   node ./packages/cli/bin/wxa-runner.js dev ./dist --port 5173
   ```

---

## 工作台 1 / 2 级菜单功能地图

- **项目**：`目录切换`（可视化浏览 / 系统弹窗 / 最近项目） · `文件源码`（**内置代码编辑器**：同步行号、`Tab` 缩进、`Ctrl+S` 保存、**停笔 1.5s / 定时 1·3·5 分钟自动保存回源文件并即时热更新**、一键还原与新建文件） · `路由栈`（10 层页面栈状态与带参直达）
- **调试**：`AppData`（页面/组件/全局数据实时树） · `Elements`（**交互式 WXML 元素审查器**：点选画面高亮、实时 WXML 树、盒模型与计算样式） · `Storage`（本地缓存增删改清） · `Network`（`wx.request` 与 Mock 拦截监控） · `Console`（逻辑层与桥接/HMR 分级日志）
- **顶部快捷能力**：一键打开 **「审查」** 模式、一键弹出 **「扫码」** 局域网真机离线二维码预览、`Ctrl/Cmd + K` 聚焦路由地址栏。
- **设备**：`机型预设`（手机 / 折叠屏 / 平板 / 桌面卡片网格 + 横竖屏旋转 + 自适应缩放） · `环境模拟`（硬件外框 / 无框纯视口 / WiFi·4G·3G 弱网·离线模拟）
- **构建**：`静态部署`（一键打包纯静态站点） · `Playwright E2E`（一键生成并复制无头 E2E 测试脚本）
- **设置**：`常规设置`（专业浅灰 / 工程炭黑主题、默认外框、恢复默认） · `高级设置`（**屏幕大小自定义 240–1920px**、DPR/状态栏/安全区、自定义预设保存与删除、模拟 GPS 经纬度）

> 快捷操作：`Ctrl / Cmd + K` 快速聚焦路由地址栏回车直达（支持 `?path=...` 与 `#/pages/...` 及 `../` 相对路径）；`Esc` 快速关闭目录弹窗。

---

## `wxa.setup.js` 启动前注入与 Mock

在小程序根目录创建 `wxa.setup.js`，在 `App.onLaunch` 前预置登录态、拦截请求或覆写原生 API：

```js
defineSetup(({ seedStorage, mockApi, interceptRequest }) => {
  seedStorage({ userToken: 'dev_token_2026' });

  interceptRequest('/api/profile', () => ({
    statusCode: 200,
    data: { code: 0, user: { name: 'MiniDeck Engineer' } },
  }));

  mockApi('login', (opts) => {
    opts?.success?.({ code: 'fixed_dev_code', errMsg: 'login:ok' });
  });
});
```

---

## 仓库目录结构

```text
minideck/
├── assets/            # MiniDeck 矢量 SVG Logo 与品牌 Banner
├── packages/
│   ├── compiler/      # 零依赖 WXML AST 编译器、WXSS rpx/作用域编译器、项目打包器
│   ├── core/          # DevServer、安全目录 API、纯静态构建器、双线程浏览器运行时与工作台
│   ├── extractor/     # 运行时适配器管理
│   ├── playwright/    # Playwright 无头 E2E 测试 Fixture
│   └── cli/           # CLI 命令行入口 (dev / build)
├── examples/
│   ├── demo-miniapp/  # 全特性演示小程序
│   └── playwright-e2e.example.mjs
├── docs/
│   └── architecture.md
└── tests/
    ├── wxa-runner.test.js
    └── stress-and-edge.test.js
```

## 路线图（Roadmap）

- [x] 双线程隔离运行时（AppService + 10 层 WebView 栈 + WeixinJSBridge）
- [x] 零依赖 WXML AST / WXSS `rpx` 编译器与精细化 HMR（WXSS / WXML / JS + 公共模块）
- [x] 1/2 级菜单专业桌面 IDE 工作台、可视化本地目录选择/热切换与三层多端口防冲突
- [x] 32 款精确校准设备（手机/折叠屏/平板/桌面）与高级设置自定义屏幕尺寸
- [x] `<wxs>` 内联/外链模块、`<swiper>` / `<scroll-view>` / `<picker>` / `<canvas>` 与 `navigationStyle: "custom"`
- [x] 交互式 WXML 元素审查器（Element Inspector）与离线局域网真机二维码预览
- [x] 独立单文件 `.exe` 与分系统发布包、纯静态站点打包、Playwright E2E 与 npm 发布配置
- [ ] 分包按需懒加载与 Source Map 源码行号精准映射
- [ ] 更多原生表单组件（`<slider>` / `<video>` / `<map>`）增强支持

## 参与贡献 & License

欢迎提交 Issue 与 Pull Request！请参阅 [CONTRIBUTING.md](./CONTRIBUTING.md)。
本项目采用 [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)（SPDX: `LicenseRef-MITNC-1.0`，Source-Available 源码可用协议：对除 Anthropic, PBC 及其关联系统外的全部个人与组织授予与 MIT 等价的自由使用、修改与商用权限）。
