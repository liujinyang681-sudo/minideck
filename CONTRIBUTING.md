# 贡献指南 (Contributing to WXA Runner)

感谢你关注并愿意参与 WXA Runner 的建设！本项目坚持**零外部依赖、纯开源合规、代码简洁可测**的工程原则。

## 开发环境准备

- Node.js >= 18.0.0（无需 `npm install`）

```bash
# 运行全部单元测试与集成测试
node --test tests/*.test.js

# 启动开发工作台
node ./packages/cli/bin/wxa-runner.js dev ./examples/demo-miniapp --port 5173
```

## 提交规范

1. **合规红线**：严禁向仓库提交任何受版权保护的第三方私有基础库、二进制编译器或逆向提取脚本。
2. **测试先行**：新增或修改编译器、运行时或服务端 API 后，请在 `tests/` 中补充对应的自动化测试用例并确保 `node --test tests/*.test.js` 全部通过。
3. **UI 设计原则**：工作台界面遵循中性工业风桌面 IDE 规范（清晰 1px 边框、微圆角、明确的 1/2 级信息层级），避免过度装饰性的渐变与大圆角卡片堆砌。
4. **Commit 风格**：推荐使用 Conventional Commits（`feat:`、`fix:`、`docs:`、`refactor:`、`test:`）。
