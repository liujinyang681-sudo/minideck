# Changelog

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
