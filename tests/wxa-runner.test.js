import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  compileWxml,
  compileWxss,
  compileProject,
  bundleJsModules,
  convertRpx,
  tokenizeMustache,
} from '../packages/compiler/index.js';
import { createDevServer, buildStaticProject } from '../packages/core/index.js';
import { startWxaRunner, createWxaHelper } from '../packages/playwright/index.js';

const DEMO_DIR = path.resolve('examples/demo-miniapp');

function createServiceSandbox() {
  const store = new Map();
  const posted = [];
  const listeners = [];
  const sandbox = {
    console: { log() {}, info() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    navigator: { language: 'zh-CN' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      get length() {
        return store.size;
      },
      key: (i) => Array.from(store.keys())[i] ?? null,
    },
    addEventListener: (type, fn) => {
      if (type === 'message') listeners.push(fn);
    },
    parent: {
      postMessage: (msg) => posted.push(msg),
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  return {
    sandbox,
    posted,
    dispatch: (data) => listeners.forEach((fn) => fn({ data })),
  };
}

test('tokenizeMustache 正确拆分静态文本与插值表达式', () => {
  const parts = tokenizeMustache('你好，{{user.name}}！共 {{count + 1}} 条');
  assert.deepEqual(parts, [
    { type: 'text', value: '你好，' },
    { type: 'expr', value: 'user.name' },
    { type: 'text', value: '！共 ' },
    { type: 'expr', value: 'count + 1' },
    { type: 'text', value: ' 条' },
  ]);
});

test('compileWxml 解析指令、事件、dataset 与 template', () => {
  const src = `
    <template name="badge"><text>{{label}}</text></template>
    <view class="box" wx:if="{{show}}" data-item-id="{{id}}" bindtap="onTap">
      <view wx:for="{{list}}" wx:key="id">{{item.name}}</view>
    </view>
  `;
  const compiled = compileWxml(src, 'test.wxml');
  assert.ok(compiled.templates.badge, '应提取出 badge 模板');
  assert.equal(compiled.ast.length, 1);
  const root = compiled.ast[0];
  assert.equal(root.tag, 'view');
  assert.equal(root.directives.if, '{{show}}');
  assert.equal(root.events.tap.handler, 'onTap');
  assert.ok(root.dataset.itemId, 'data-item-id 应转为驼峰 itemId');
  assert.equal(root.children[0].directives.for, '{{list}}');
});

test('convertRpx 与 compileWxss 正确转换单位与选择器', () => {
  assert.equal(
    convertRpx('padding: 24rpx 0rpx;'),
    'padding: calc(24 * var(--wxa-rpx, 0.5px)) 0px;'
  );
  const compiled = compileWxss('page { color: #333; } view.box { width: 100rpx; }', {
    scopeSelector: '.wxa-comp-demo',
  });
  assert.match(compiled.css, /\.wxa-comp-demo\s*\{/);
  assert.match(compiled.css, /\.wxa-comp-demo wx-view\.box/);
  assert.match(compiled.css, /calc\(100 \* var\(--wxa-rpx, 0\.5px\)\)/);
});

test('compileProject 正确扫描示例小程序的页面、组件、JS 与 setup 钩子', () => {
  const compiled = compileProject(DEMO_DIR);
  assert.deepEqual(compiled.pageRoutes, [
    'pages/index/index',
    'pages/about/about',
    'pages/detail/detail',
  ]);
  assert.ok(compiled.components['components/badge-card/badge-card']);
  assert.equal(compiled.hasSetup, true);
  assert.ok(compiled.jsModules.some((m) => m.id === 'pages/index/index.js'));
  assert.equal(
    compiled.pages['pages/index/index'].usingComponents['badge-card'],
    'components/badge-card/badge-card'
  );
});

test('createDevServer 正常提供 Shell、CSS、AppService、WebView、manifest 与 bundle.js', async () => {
  const srv = createDevServer({ projectDir: DEMO_DIR, port: 0, watch: false });
  const info = await srv.start();
  try {
    const shellResp = await fetch(`${info.url}/`);
    assert.equal(shellResp.status, 200);
    const shellHtml = await shellResp.text();
    assert.match(shellHtml, /service-frame/);
    assert.match(shellHtml, /adv-width/);
    assert.match(shellHtml, /device-select/);

    const cssResp = await fetch(`${info.url}/__wxa__/runtime/shell.css`);
    assert.equal(cssResp.status, 200);

    const manifestResp = await fetch(`${info.url}/__wxa__/manifest.json`);
    assert.equal(manifestResp.status, 200);
    const manifest = await manifestResp.json();
    assert.equal(manifest.pageRoutes.length, 3);
    assert.equal(manifest.adapter.mode, 'builtin-opensource');

    const bundleResp = await fetch(`${info.url}/__wxa__/bundle.js`);
    assert.equal(bundleResp.status, 200);
    const bundleCode = await bundleResp.text();
    assert.match(bundleCode, /__wxaSetupFactory/);
    assert.match(bundleCode, /defineSetup/);
    assert.match(bundleCode, /pages\/index\/index\.js/);
  } finally {
    await srv.close();
  }
});

test('buildStaticProject 输出完整可独立部署的纯静态站点目录', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-build-'));
  try {
    const summary = buildStaticProject(DEMO_DIR, tmpDir);
    assert.equal(summary.pages, 3);
    assert.equal(summary.components, 1);
    assert.equal(summary.staticSite, true);
    assert.ok(fs.existsSync(path.join(tmpDir, 'index.html')));
    assert.ok(fs.existsSync(path.join(tmpDir, '__wxa__/manifest.json')));
    assert.ok(fs.existsSync(path.join(tmpDir, '__wxa__/bundle.js')));
    assert.ok(fs.existsSync(path.join(tmpDir, '__wxa__/service.html')));
    assert.ok(fs.existsSync(path.join(tmpDir, '__wxa__/webview.html')));
    assert.ok(fs.existsSync(path.join(tmpDir, '__wxa__/runtime/shell.css')));
    assert.ok(fs.existsSync(path.join(tmpDir, '__wxa__/runtime/shell.js')));
    assert.ok(fs.existsSync(path.join(tmpDir, '__wxa__/runtime/service.js')));
    assert.ok(fs.existsSync(path.join(tmpDir, '__wxa__/runtime/webview.js')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AppService 运行时支持 defineSetup、Mock 请求拦截、视口联动与 setData', async () => {
  const compiled = compileProject(DEMO_DIR);
  const bundleCode = bundleJsModules(compiled.jsModules, compiled.setupCode);
  const serviceCode = fs.readFileSync(path.resolve('packages/core/runtime/service.js'), 'utf-8');
  const { sandbox, posted, dispatch } = createServiceSandbox();

  vm.runInContext(serviceCode, sandbox);
  vm.runInContext(bundleCode, sandbox);

  const { jsModules, setupCode, ...publicManifest } = compiled;
  dispatch({
    __wxaBridge: true,
    type: 'boot',
    manifest: publicManifest,
    initialRoute: 'pages/index/index',
    initialQuery: {},
    deviceEnv: { width: 768, height: 1024, pixelRatio: 2, statusBarHeight: 24, safeAreaBottom: 16, networkType: 'wifi', model: 'iPad Mini' },
  });

  const readyMsg = posted.find((m) => m.from === 'service' && m.type === 'serviceReady');
  assert.ok(readyMsg, 'boot 后应发送 serviceReady');
  assert.equal(readyMsg.interceptorsCount, 1, 'wxa.setup.js 应注册 1 个请求拦截器');
  assert.equal(sandbox.wx.getStorageSync('userToken'), 'demo_token_2026');

  // 验证设备视口联动
  const sys1 = sandbox.wx.getSystemInfoSync();
  assert.equal(sys1.screenWidth, 768);
  assert.equal(sys1.screenHeight, 1024);

  dispatch({
    __wxaBridge: true,
    type: 'updateDeviceEnv',
    env: { width: 620, height: 900, pixelRatio: 3, model: '自定义屏幕', networkType: '4g', location: { latitude: 39.9042, longitude: 116.4074 } },
  });

  const sys2 = sandbox.wx.getSystemInfoSync();
  assert.equal(sys2.screenWidth, 620);
  assert.equal(sys2.screenHeight, 900);
  assert.equal(sys2.pixelRatio, 3);

  // 验证模拟定位与网络类型
  let locRes = null;
  sandbox.wx.getLocation({ success: (r) => { locRes = r; } });
  assert.equal(locRes.latitude, 39.9042);
  assert.equal(locRes.longitude, 116.4074);

  let netRes = null;
  sandbox.wx.getNetworkType({ success: (r) => { netRes = r; } });
  assert.equal(netRes.networkType, '4g');

  // 验证 mountPage 与 setData
  dispatch({ __wxaBridge: true, type: 'mountPage', webviewId: 1, route: 'pages/index/index', options: {} });
  dispatch({ __wxaBridge: true, type: 'webviewEvent', webviewId: 1, params: { handler: 'increment', event: { type: 'tap' } } });
  const changeMsg = posted.find((m) => m.type === 'publish' && m.eventName === 'appDataChange');
  assert.equal(changeMsg.params.data.count, 1);

  // 验证 Mock wx.request 拦截器并上报 Network 记录
  const reqRes = await new Promise((resolve) => {
    sandbox.wx.request({
      url: 'https://mock.wxa.local/api/profile',
      success: resolve,
    });
  });
  assert.equal(reqRes.statusCode, 200);
  assert.equal(reqRes.data.user.name, 'WXA 工程师');
  assert.ok(posted.some((m) => m.type === 'networkRecord' && m.record.mocked === true));
});

test('Playwright Fixture 辅助包能够独立启动与关闭实例', async () => {
  const runner = await startWxaRunner({ projectDir: DEMO_DIR, port: 0 });
  try {
    assert.match(runner.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(typeof createWxaHelper, 'function');
  } finally {
    await runner.close();
  }
});

test('DevServer 目录浏览、文件树源码预览、项目热切换与界面构建 API 正常工作', async () => {
  const tmpMiniapp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-switch-'));
  const tmpBuildOut = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-api-build-'));
  fs.mkdirSync(path.join(tmpMiniapp, 'pages', 'home'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpMiniapp, 'app.json'),
    JSON.stringify({ pages: ['pages/home/home'] }),
    'utf-8'
  );
  fs.writeFileSync(path.join(tmpMiniapp, 'app.js'), 'App({});', 'utf-8');
  fs.writeFileSync(path.join(tmpMiniapp, 'pages', 'home', 'home.wxml'), '<view>Switched Miniapp</view>', 'utf-8');
  fs.writeFileSync(path.join(tmpMiniapp, 'pages', 'home', 'home.js'), 'Page({ data: { ok: true } });', 'utf-8');

  const srv = createDevServer({ projectDir: DEMO_DIR, port: 0, watch: false });
  const info = await srv.start();
  try {
    // 1. 查询当前项目与文件树
    const projRes = await fetch(`${info.url}/__wxa__/api/project`).then((r) => r.json());
    assert.equal(projRes.name, 'demo-miniapp');
    assert.ok(Array.isArray(projRes.tree) && projRes.tree.length > 0);

    // 2. 浏览父级目录并自动识别 demo-miniapp 含 app.json
    const listRes = await fetch(
      `${info.url}/__wxa__/api/fs/list?dir=${encodeURIComponent(path.dirname(DEMO_DIR))}`
    ).then((r) => r.json());
    assert.ok(Array.isArray(listRes.roots) && listRes.roots.length > 0);
    const demoEntry = listRes.directories.find((d) => d.name === 'demo-miniapp');
    assert.ok(demoEntry && demoEntry.isMiniProgram === true);

    // 3. 只读读取源码文件并校验路径穿越防护
    const readRes = await fetch(`${info.url}/__wxa__/api/file/read?path=app.json`).then((r) => r.json());
    assert.match(readRes.content, /pages\/index\/index/);
    const badRead = await fetch(`${info.url}/__wxa__/api/file/read?path=../../package.json`);
    assert.equal(badRead.status, 404);

    // 4. 热切换到临时小程序目录（携带会话 CSRF 令牌）
    const csrfToken = projRes.csrfToken;
    assert.ok(csrfToken && csrfToken.length >= 32, '应返回高熵 CSRF 会话令牌');

    const switchRes = await fetch(`${info.url}/__wxa__/api/project/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': csrfToken },
      body: JSON.stringify({ projectDir: tmpMiniapp }),
    }).then((r) => r.json());
    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.pages, 1);

    const newManifest = await fetch(`${info.url}/__wxa__/manifest.json`).then((r) => r.json());
    assert.deepEqual(newManifest.pageRoutes, ['pages/home/home']);

    // 5. 界面一键构建纯静态站点 API（携带会话 CSRF 令牌）
    const buildRes = await fetch(`${info.url}/__wxa__/api/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': csrfToken },
      body: JSON.stringify({ outDir: tmpBuildOut }),
    }).then((r) => r.json());
    assert.equal(buildRes.ok, true);
    assert.ok(fs.existsSync(path.join(tmpBuildOut, 'index.html')));
  } finally {
    await srv.close();
    fs.rmSync(tmpMiniapp, { recursive: true, force: true });
    fs.rmSync(tmpBuildOut, { recursive: true, force: true });
  }
});
