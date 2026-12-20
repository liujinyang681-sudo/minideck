import { createDevServer } from '../core/index.js';

/**
 * 为 Playwright E2E 测试启动独立端口的 WXA Runner 实例。
 * 用法：
 *   const runner = await startWxaRunner({ projectDir: './examples/demo-miniapp' });
 *   const wxa = createWxaHelper(page, runner.url);
 *   await wxa.open('pages/index/index', { from: 'e2e' });
 *   const frame = await wxa.activeWebview();
 *   await frame.getByText('+1').click();
 *   await runner.close();
 */
export async function startWxaRunner(options = {}) {
  const srv = createDevServer({
    projectDir: options.projectDir,
    port: options.port ?? 0,
    host: options.host || '127.0.0.1',
    watch: false,
  });
  const info = await srv.start();
  return {
    url: info.url,
    port: info.port,
    close: () => srv.close(),
  };
}

/**
 * 创建面向 Playwright Page 对象的微信小程序测试助手。
 * @param {import('playwright').Page} page
 * @param {string} baseUrl
 */
export function createWxaHelper(page, baseUrl) {
  return {
    /**
     * 通过 ?path=... 直达小程序指定页面并等待 WebView 渲染完成。
     */
    async open(route = '', query = {}) {
      const params = new URLSearchParams();
      if (route) params.set('path', route.replace(/^\//, ''));
      for (const [k, v] of Object.entries(query)) {
        params.set(k, String(v));
      }
      const qs = params.toString();
      const target = qs ? `${baseUrl}/?${qs}` : `${baseUrl}/`;
      await page.goto(target, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('iframe.page-frame.active', { timeout: 10000 });
    },

    /**
     * 获取当前栈顶活跃页面的 Playwright FrameLocator。
     */
    activeWebview() {
      return page.frameLocator('iframe.page-frame.active');
    },

    /**
     * 获取当前宿主外壳暴露的运行时状态快照（页面栈、AppData、设备尺寸等）。
     */
    async getSnapshot() {
      return page.evaluate(() => window.__WXA_DEVTOOLS__ && window.__WXA_DEVTOOLS__.getSnapshot());
    },

    /**
     * 切换设备视口尺寸（支持预设 ID 或自定义 { width, height, pixelRatio }）。
     */
    async setViewport(presetOrCustom) {
      return page.evaluate((arg) => {
        if (window.__WXA_DEVTOOLS__) window.__WXA_DEVTOOLS__.setViewport(arg);
      }, presetOrCustom);
    },
  };
}
