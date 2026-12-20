# 发布到 npm（支持全球 `npx minideck` 一行启动）

本项目已完成 npm 发布的全部零依赖白名单配置（`package.json` 中的 `files`、`bin` 与 `publishConfig`）。

## 本地校验打包清单

```bash
npm.cmd pack --dry-run
```

## 正式发布步骤

1. 在 https://www.npmjs.com 注册或登录账号；
2. 本地执行一次登录并发布：
   ```bash
   npm login
   npm publish --access public
   ```
3. 若包名 `minideck` 已被占用，可将 `package.json` 中的 `"name"` 改为 `"@liujinyang681-sudo/minideck"` 后执行 `npm publish --access public`。
4. 发布成功后，全球任意开发者在自己小程序目录下只需一行即可启动：
   ```bash
   npx minideck dev . --open
   ```
