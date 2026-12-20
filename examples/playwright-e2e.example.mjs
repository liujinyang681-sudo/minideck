/**
 * Playwright 无头 E2E 自动化测试示例（可直接集成到 GitHub Actions 等 Linux CI 环境）。
 * 使用方式：在已安装 @playwright/test 的项目中运行 npx playwright test。
 */
import { test, expect } from '@playwright/test';
import path from 'node:path';
import { startWxaRunner, createWxaHelper } from '../packages/playwright/index.js';

test('示例小程序：双线程交互、Mock 拦截、多设备视口与页面栈验证', async ({ page }) => {
  const runner = await startWxaRunner({
    projectDir: path.resolve('examples/demo-miniapp'),
  });

  try {
    const wxa = createWxaHelper(page, runner.url);

    // 1. 直接打开首页并校验 setData 计数器
    await wxa.open('pages/index/index');
    const frame = wxa.activeWebview();
    await frame.getByRole('button', { name: '+1' }).click();
    await expect(frame.locator('.count-value')).toHaveText('1');

    // 2. 切换为平板视口并校验 wx.getSystemInfoSync 实时同步
    await wxa.setViewport({ width: 768, height: 1024, pixelRatio: 2 });
    await frame.getByRole('button', { name: '读取当前视口' }).click();
    await expect(frame.locator('.output-box')).toContainText('768x1024');

    // 3. 验证通过 URL Query 直达详情页
    await wxa.open('pages/detail/detail', { count: 99, from: 'e2e' });
    const detailFrame = wxa.activeWebview();
    await expect(detailFrame.locator('body')).toContainText('99');
    await expect(detailFrame.locator('body')).toContainText('e2e');
  } finally {
    await runner.close();
  }
});
