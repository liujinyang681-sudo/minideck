import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { compileWxml, compileWxss, compileProject, bundleJsModules } from '../packages/compiler/index.js';
import { createDevServer, buildStaticProject } from '../packages/core/index.js';
import { resolveSafeSubPath } from '../packages/core/fs-api.js';
import { BUILTIN_DEVICES } from '../packages/core/devices.js';

const DEMO_DIR = path.resolve('examples/demo-miniapp');

test('[安全] resolveSafeSubPath 严格拦截路径穿越与同前缀兄弟目录绕过', () => {
  const base = path.resolve(os.tmpdir(), 'wxa-app');
  const sibling = path.resolve(os.tmpdir(), 'wxa-app-secret', 'token.txt');
  const relToSibling = path.relative(base, sibling);

  assert.equal(resolveSafeSubPath(base, '../wxa-app-secret/token.txt'), null);
  assert.equal(resolveSafeSubPath(base, relToSibling), null);
  assert.equal(resolveSafeSubPath(base, '../../etc/passwd'), null);
  assert.ok(resolveSafeSubPath(base, 'pages/index/index.wxml')?.startsWith(base));

  // buildStaticProject 拒绝覆盖项目目录本身或磁盘根目录
  assert.throws(() => buildStaticProject(DEMO_DIR, DEMO_DIR), /不安全的输出目录/);
  assert.throws(() => buildStaticProject(DEMO_DIR, path.parse(DEMO_DIR).root), /不安全的输出目录/);
});

test('[WXSS 边界] 正确处理 @charset、引号内花括号、字符串内 /*、循环 @import 与负值 rpx', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-wxss-edge-'));
  try {
    const aPath = path.join(tmpDir, 'a.wxss');
    const bPath = path.join(tmpDir, 'b.wxss');
    fs.writeFileSync(
      aPath,
      [
        '@charset "utf-8";',
        '@import "./b.wxss";',
        '/* 外部注释 */',
        '.icon::after { content: "{ keep /* inside */ }"; margin-left: -12.5rpx; }',
        '@media (min-width: 768px) { .row button { padding: 16rpx; } }',
      ].join('\n'),
      'utf-8'
    );
    fs.writeFileSync(
      bPath,
      '@import "./a.wxss";\n.from-b { width: 100rpx; }\n',
      'utf-8'
    );

    const res = compileWxss(fs.readFileSync(aPath, 'utf-8'), {
      filePath: aPath,
      projectRoot: tmpDir,
      scopeSelector: '.scope-x',
    });

    assert.match(res.css, /^@charset "utf-8";/);
    assert.match(res.css, /\.scope-x \.icon::after/);
    assert.match(res.css, /content: "\{ keep \/\* inside \*\/ \}"/);
    assert.match(res.css, /calc\(-12\.5 \* var\(--wxa-rpx, 0\.5px\)\)/);
    assert.match(res.css, /@media \(min-width: 768px\)/);
    assert.match(res.css, /\.scope-x \.row \.wx-button-el/);
    assert.match(res.css, /\.scope-x \.from-b/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[WXML 模糊与压测] 500 节点模板、含比较符表达式与畸形未闭合标签不崩溃', () => {
  const manyNodes = Array.from({ length: 500 }, (_, i) =>
    `<view wx:if="{{count > ${i} && count < ${i + 10}}}" data-seq-num="${i}"><text>Item #${i}</text></view>`
  ).join('\n');

  const t0 = Date.now();
  const compiledMany = compileWxml(manyNodes, 'stress.wxml');
  const elapsed = Date.now() - t0;
  assert.equal(compiledMany.ast.length, 500);
  assert.ok(elapsed < 1000, `500 节点编译过慢: ${elapsed}ms`);
  assert.equal(compiledMany.ast[0].directives.if, '{{count > 0 && count < 10}}');

  // 畸形未闭合 / 多余关闭标签 / 不完整注释 / 未闭合 Mustache 容错
  const malformed = '<view><text>hello {{unclosed</view></orphan><!-- broken comment';
  const compiledBad = compileWxml(malformed, 'bad.wxml');
  assert.ok(Array.isArray(compiledBad.ast));
});

test('[安全与高频压测] AppService 防原型链污染、200 次深层 setData 与公共 utils 热替换', () => {
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-hmr-stress-'));
  try {
    fs.mkdirSync(path.join(tmpProj, 'utils'), { recursive: true });
    fs.mkdirSync(path.join(tmpProj, 'pages', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpProj, 'app.json'), JSON.stringify({ pages: ['pages/p/p'] }), 'utf-8');
    fs.writeFileSync(path.join(tmpProj, 'app.js'), 'App({});', 'utf-8');
    fs.writeFileSync(path.join(tmpProj, 'utils', 'calc.js'), 'module.exports = { factor: 2 };', 'utf-8');
    fs.writeFileSync(
      path.join(tmpProj, 'pages', 'p', 'p.js'),
      `const calc = require('../../utils/calc');
       Page({
         data: { total: 0, nested: { items: [{ v: 0 }] } },
         bump() { this.setData({ total: this.data.total + calc.factor }); }
       });`,
      'utf-8'
    );
    fs.writeFileSync(path.join(tmpProj, 'pages', 'p', 'p.wxml'), '<view>{{total}}</view>', 'utf-8');

    const compiled1 = compileProject(tmpProj);
    const bundle1 = bundleJsModules(compiled1.jsModules, compiled1.setupCode);
    const serviceCode = fs.readFileSync(path.resolve('packages/core/runtime/service.js'), 'utf-8');

    const posted = [];
    const listeners = [];
    const sandbox = {
      console: { log() {}, info() {}, warn() {}, error() {} },
      setTimeout,
      clearTimeout,
      navigator: { language: 'zh-CN' },
      localStorage: {
        getItem: () => null,
        setItem() {},
        removeItem() {},
        length: 0,
        key: () => null,
      },
      addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
      parent: { postMessage: (m) => posted.push(m) },
      document: {
        createElement: () => ({ remove() {}, onload: null, src: '' }),
        body: {
          appendChild(script) {
            // 模拟浏览器加载最新 bundle.js 并回调 onload
            vm.runInContext(latestBundle, sandbox);
            if (typeof script.onload === 'function') script.onload();
          },
        },
      },
    };
    sandbox.window = sandbox;
    let latestBundle = bundle1;

    vm.createContext(sandbox);
    vm.runInContext(serviceCode, sandbox);
    vm.runInContext(bundle1, sandbox);

    const dispatch = (d) => listeners.forEach((fn) => fn({ data: d }));
    const { jsModules, setupCode, ...pubManifest } = compiled1;
    dispatch({ __wxaBridge: true, type: 'boot', manifest: pubManifest, initialRoute: 'pages/p/p', initialQuery: {} });
    dispatch({ __wxaBridge: true, type: 'mountPage', webviewId: 1, route: 'pages/p/p', options: {} });

    const pageInst = sandbox.getCurrentPages()[0];

    // 1. 原型链污染攻击测试
    pageInst.setData({ '__proto__.polluted': 'yes', 'constructor.prototype.hacked': true });
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).hacked, undefined);

    // 2. 高频 200 次连续深层 setData 压测
    for (let i = 1; i <= 200; i++) {
      pageInst.setData({ [`nested.items[${i % 5}].v`]: i, total: i });
    }
    assert.equal(pageInst.data.total, 200);
    assert.equal(pageInst.data.nested.items[0].v, 200);
    assert.equal(pageInst.data.nested.items[4].v, 199);

    // 3. 修改公共模块 utils/calc.js（factor: 2 -> 10）并触发 JS 细粒度热替换，验证新方法生效且保留 total=200
    fs.writeFileSync(path.join(tmpProj, 'utils', 'calc.js'), 'module.exports = { factor: 10 };', 'utf-8');
    const compiled2 = compileProject(tmpProj);
    latestBundle = bundleJsModules(compiled2.jsModules, compiled2.setupCode);

    dispatch({ __wxaBridge: true, type: 'hmrJs', file: 'utils/calc.js' });
    dispatch({ __wxaBridge: true, type: 'webviewEvent', webviewId: 1, params: { handler: 'bump', event: { type: 'tap' } } });
    assert.equal(pageInst.data.total, 210, '热替换公共模块后应保留原 data=200 并按新 factor=10 累加为 210');
  } finally {
    fs.rmSync(tmpProj, { recursive: true, force: true });
  }
});

test('[WebView 边界] 表达式求值器兼容保留字/非法键名、template 对象展开与对象 wx:for', () => {
  const webviewCode = fs.readFileSync(path.resolve('packages/core/runtime/webview.js'), 'utf-8');

  // 构造轻量 DOM 模拟验证关键渲染路径不崩溃
  const createdTexts = [];
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      children: [],
      style: {},
      dataset: {},
      classList: { add() {} },
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = v; },
      getAttribute(k) { return this.attributes[k] || ''; },
      addEventListener() {},
      appendChild(child) {
        if (child && child.__isFrag) {
          this.children.push(...child.children);
        } else {
          this.children.push(child);
        }
        return child;
      },
      querySelectorAll() { return []; },
      set innerHTML(v) { if (v === '') this.children = []; },
    };
    return node;
  };
  const rootEl = makeNode('div');
  const styleEl = makeNode('style');
  const listeners = [];
  const posted = [];
  const sandbox = {
    console,
    window: null,
    parent: { postMessage: (m) => posted.push(m) },
    addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
    document: {
      documentElement: { clientWidth: 375, style: { setProperty() {} } },
      head: { appendChild() {} },
      activeElement: null,
      addEventListener() {},
      getElementById: (id) => (id === 'wxa-root' ? rootEl : id === 'wxa-dynamic-style' ? styleEl : null),
      createDocumentFragment: () => ({ __isFrag: true, children: [], appendChild(c) { this.children.push(c); } }),
      createElement: (tag) => makeNode(tag),
      createTextNode: (t) => { createdTexts.push(t); return { textContent: t }; },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(webviewCode, sandbox);

  const wxml = compileWxml(`
    <template name="userCard"><text>{{name}}-{{role}}</text></template>
    <template is="userCard" data="{{...user, role: 'admin'}}" />
    <view wx:for="{{dict}}" wx:for-index="k" wx:for-item="v"><text>{{k}}={{v}}</text></view>
    <text>{{validKey}}</text>
  `);

  const dispatch = (d) => listeners.forEach((fn) => fn({ data: d }));
  dispatch({ __wxaBridge: true, type: 'initView', webviewId: 1, route: 'pages/t/t', wxml });

  // 故意向 data 注入保留字 class / default 与非法键名 a-b / 123
  dispatch({
    __wxaBridge: true,
    type: 'appDataChange',
    params: {
      data: {
        class: 'reserved',
        default: 'reserved2',
        'a-b': 'bad-ident',
        '123': 'num-ident',
        validKey: 'SAFE_OK',
        user: { name: 'Alice' },
        dict: { foo: 1, bar: 2 },
      },
    },
  });

  const joined = createdTexts.join('|');
  assert.match(joined, /Alice-admin/);
  assert.match(joined, /foo=1/);
  assert.match(joined, /bar=2/);
  assert.match(joined, /SAFE_OK/);
});

test('[高并发与重度压测] 60 路并发 HTTP 请求 + 连续 8 次项目热切换 + 5 次快速启停零泄漏', async () => {
  const srv = createDevServer({ projectDir: DEMO_DIR, port: 0, watch: false });
  const info = await srv.start();
  try {
    // 60 路并发混合请求
    const endpoints = [
      '/',
      '/__wxa__/manifest.json',
      '/__wxa__/bundle.js',
      '/__wxa__/api/project',
      `/__wxa__/api/fs/list?dir=${encodeURIComponent(DEMO_DIR)}`,
      '/__wxa__/api/file/read?path=app.json',
    ];
    const reqs = Array.from({ length: 60 }, (_, idx) =>
      fetch(`${info.url}${endpoints[idx % endpoints.length]}`).then((r) => r.status)
    );
    const statuses = await Promise.all(reqs);
    assert.ok(statuses.every((s) => s === 200), `并发请求出现非 200 状态: ${statuses}`);

    // 连续 8 次热切换项目（携带有效 CSRF 令牌校验幂等与内存稳定）
    const token = srv.getSessionToken();
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`${info.url}/__wxa__/api/project/switch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': token },
        body: JSON.stringify({ projectDir: DEMO_DIR }),
      });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.ok, true);
    }
  } finally {
    await srv.close();
  }

  // 连续 5 次快速启动并关闭（验证 closeAllConnections 瞬时释放零悬挂）
  const tStart = Date.now();
  for (let i = 0; i < 5; i++) {
    const s = createDevServer({ projectDir: DEMO_DIR, port: 0, watch: false });
    const started = await s.start();
    const resp = await fetch(`${started.url}/__wxa__/manifest.json`);
    assert.equal(resp.status, 200);
    await s.close();
  }
  assert.ok(Date.now() - tStart < 5000, '5 次启停关闭耗时过长，可能存在连接悬挂');
});

test('[设备规格库校准] 全部 32 款手机/折叠屏/平板的逻辑分辨率、DPR 与物理像素严格一致', () => {
  assert.ok(BUILTIN_DEVICES.length >= 30, `内置设备数不足: ${BUILTIN_DEVICES.length}`);
  const seenIds = new Set();

  for (const d of BUILTIN_DEVICES) {
    assert.ok(!seenIds.has(d.id), `存在重复设备 ID: ${d.id}`);
    seenIds.add(d.id);
    assert.ok(d.name && d.group && d.inches, `设备缺少基础信息: ${d.id}`);
    assert.ok(d.width >= 320 && d.height >= 480, `设备逻辑分辨率异常: ${d.id}`);
    assert.ok(d.pixelRatio >= 1 && d.pixelRatio <= 4, `设备 DPR 异常: ${d.id}`);

    const expectedPhysW = d.width * d.pixelRatio;
    const expectedPhysH = d.height * d.pixelRatio;
    const errW = Math.abs(d.physicalWidth - expectedPhysW) / d.physicalWidth;
    const errH = Math.abs(d.physicalHeight - expectedPhysH) / d.physicalHeight;
    assert.ok(errW < 0.015, `${d.name} 宽度与物理像素不匹配: ${d.width}*${d.pixelRatio} vs ${d.physicalWidth}`);
    assert.ok(errH < 0.015, `${d.name} 高度与物理像素不匹配: ${d.height}*${d.pixelRatio} vs ${d.physicalHeight}`);
  }
});

test('[WXS 模块] 内联与外链 <wxs> 编译提取且在视图层沙箱中精确求值', () => {
  const src = `
    <wxs module="math">
      function double(v) { return v * 2; }
      module.exports = { double: double };
    </wxs>
    <wxs module="ext" src="./ext.wxs" />
    <view>{{math.double(num)}}-{{ext.tag(label)}}</view>
  `;
  const compiled = compileWxml(src, 'wxs.wxml', {
    readWxsFile: (s) => (s === './ext.wxs' ? 'module.exports = { tag: function(t){ return "[" + t + "]"; } };' : ''),
  });
  assert.equal(compiled.wxsModules.length, 2);
  assert.equal(compiled.wxsModules[0].module, 'math');
  assert.equal(compiled.wxsModules[1].module, 'ext');

  // 在模拟 WebView 环境中执行验证 WXS 求值
  const webviewCode = fs.readFileSync(path.resolve('packages/core/runtime/webview.js'), 'utf-8');
  const texts = [];
  const makeNode = (tag) => ({
    tagName: String(tag || 'DIV').toUpperCase(),
    children: [],
    style: {},
    dataset: {},
    classList: { add() {}, toggle() {} },
    attributes: {},
    setAttribute(k, v) { this.attributes[k] = v; },
    getAttribute(k) { return this.attributes[k] || ''; },
    addEventListener() {},
    appendChild(c) {
      if (c && c.__isFrag) this.children.push(...c.children);
      else this.children.push(c);
      return c;
    },
    querySelectorAll() { return []; },
    set innerHTML(v) { if (v === '') this.children = []; },
  });
  const rootEl = makeNode('div');
  const styleEl = makeNode('style');
  const listeners = [];
  const sandbox = {
    console,
    setInterval,
    clearInterval,
    parent: { postMessage() {} },
    addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
    document: {
      documentElement: { clientWidth: 375, style: { setProperty() {} } },
      head: { appendChild() {} },
      activeElement: null,
      addEventListener() {},
      getElementById: (id) => (id === 'wxa-root' ? rootEl : id === 'wxa-dynamic-style' ? styleEl : null),
      createDocumentFragment: () => ({ __isFrag: true, children: [], appendChild(c) { this.children.push(c); } }),
      createElement: (tag) => makeNode(tag),
      createTextNode: (t) => { texts.push(t); return { textContent: t }; },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(webviewCode, sandbox);

  listeners.forEach((fn) => fn({ data: { __wxaBridge: true, type: 'initView', webviewId: 1, route: 'p', wxml: compiled } }));
  listeners.forEach((fn) => fn({ data: { __wxaBridge: true, type: 'appDataChange', params: { data: { num: 21, label: 'WXS' } } } }));
  assert.match(texts.join('|'), /42-\[WXS\]/);
});

test('[高频组件] 示例小程序正确编译 <swiper> / <picker> 与内联 <wxs>', () => {
  const compiled = compileProject(DEMO_DIR);
  const idxWxml = compiled.pages['pages/index/index'].wxml;
  assert.ok(idxWxml.wxsModules.some((m) => m.module === 'fmt'), '首页应包含 fmt WXS 模块');
  const jsonStr = JSON.stringify(idxWxml.ast);
  assert.match(jsonStr, /"tag":"swiper"/);
  assert.match(jsonStr, /"tag":"picker"/);
});

test('[离线 QR Code 编码器] 生成合法尺寸矩阵与矢量 SVG', () => {
  const qrCode = fs.readFileSync(path.resolve('packages/core/runtime/qrcode.js'), 'utf-8');
  const sandbox = { window: {} };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(qrCode, sandbox);

  const url = 'http://192.168.1.124:5173/#/pages/index/index';
  const mat = sandbox.window.MiniDeckQR.createQrMatrix(url);
  assert.ok(mat.size >= 25 && mat.size <= 41, `QR 矩阵尺寸异常: ${mat.size}`);
  // 校验左上角 7x7 定位图案角点
  assert.equal(mat.modules[0][0], 1);
  assert.equal(mat.modules[0][6], 1);
  assert.equal(mat.modules[3][3], 1);

  const svg = sandbox.window.MiniDeckQR.renderQrSvg(url, 200);
  assert.match(svg, /^<svg /);
  assert.match(svg, /<path d="M/);
});

test('[局域网预览接口] GET /__wxa__/api/lan-info 返回端口、监听状态与本机地址列表', async () => {
  const srv = createDevServer({ projectDir: DEMO_DIR, host: '0.0.0.0', port: 0, watch: false });
  const info = await srv.start();
  try {
    const lan = await fetch(`${info.url}/__wxa__/api/lan-info`).then((r) => r.json());
    assert.equal(lan.port, info.port);
    assert.equal(lan.lanExposed, true);
    assert.ok(Array.isArray(lan.addresses));
  } finally {
    await srv.close();
  }
});

test('[纵深安全对抗] 拦截无 CSRF Token 写请求、跨站 Origin、云元数据 SSRF 与敏感密钥读取', async () => {
  const srv = createDevServer({ projectDir: DEMO_DIR, port: 0, watch: false });
  const info = await srv.start();
  try {
    // 1. 响应安全头校验
    const homeResp = await fetch(`${info.url}/`);
    assert.equal(homeResp.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(homeResp.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(homeResp.headers.get('referrer-policy'), 'no-referrer');

    // 2. 无 CSRF Token 调用写接口必须返回 403
    const noTokenSwitch = await fetch(`${info.url}/__wxa__/api/project/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectDir: DEMO_DIR }),
    });
    assert.equal(noTokenSwitch.status, 403);

    const badTokenBuild = await fetch(`${info.url}/__wxa__/api/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': 'forged_token' },
      body: JSON.stringify({ outDir: 'dist-forged' }),
    });
    assert.equal(badTokenBuild.status, 403);

    // 3. 跨站恶意 Origin 访问本机管理接口必须返回 403
    const crossOrigin = await fetch(`${info.url}/__wxa__/api/fs/list`, {
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(crossOrigin.status, 403);

    // 4. 云元数据 SSRF 代理请求必须被拦截返回 403
    const ssrfMeta = await fetch(
      `${info.url}/__wxa__/proxy/${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`
    );
    assert.equal(ssrfMeta.status, 403);

    const ssrfAlibaba = await fetch(
      `${info.url}/__wxa__/proxy/${encodeURIComponent('http://100.100.100.200/latest/meta-data/')}`
    );
    assert.equal(ssrfAlibaba.status, 403);

    // 5. 敏感凭证文件（.env / .pem / .key）禁止通过源码预览 API 读取
    for (const sensitive of ['.env', '.env.production', 'cert.pem', 'server.key', 'id_rsa']) {
      const resp = await fetch(`${info.url}/__wxa__/api/file/read?path=${encodeURIComponent(sensitive)}`);
      assert.equal(resp.status, 403, `应禁止读取敏感文件: ${sensitive}`);
    }
  } finally {
    await srv.close();
  }
});

test('[内置编辑器 API 与写入安全] 支持安全新建、保存回源文件并即时重编译，拦截非法扩展名与无令牌写入', async () => {
  const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-editor-api-'));
  fs.mkdirSync(path.join(tmpApp, 'pages', 'home'), { recursive: true });
  fs.writeFileSync(path.join(tmpApp, 'app.json'), JSON.stringify({ pages: ['pages/home/home'] }), 'utf-8');
  fs.writeFileSync(path.join(tmpApp, 'app.js'), 'App({});', 'utf-8');
  fs.writeFileSync(path.join(tmpApp, 'pages', 'home', 'home.wxml'), '<view>OLD_TEXT</view>', 'utf-8');
  fs.writeFileSync(path.join(tmpApp, 'pages', 'home', 'home.js'), 'Page({});', 'utf-8');

  const srv = createDevServer({ projectDir: tmpApp, port: 0, watch: false });
  const info = await srv.start();
  try {
    const token = srv.getSessionToken();

    // 1. 无 CSRF Token 写/新建必须 403
    const noTok = await fetch(`${info.url}/__wxa__/api/file/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'pages/home/home.wxml', content: '<view>HACK</view>' }),
    });
    assert.equal(noTok.status, 403);

    // 2. 禁止写入/新建高危扩展名或敏感文件或路径穿越
    for (const bad of ['.env', 'run.bat', 'shell.ps1', 'evil.exe', '../../escape.js']) {
      const rCreate = await fetch(`${info.url}/__wxa__/api/file/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': token },
        body: JSON.stringify({ path: bad, content: 'bad' }),
      });
      assert.equal(rCreate.status, 403, `应拦截非法新建路径: ${bad}`);
    }

    // 3. 合法新建 .wxs 文件
    const okCreate = await fetch(`${info.url}/__wxa__/api/file/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': token },
      body: JSON.stringify({ path: 'utils/helper.wxs', content: 'module.exports = { ok: 1 };' }),
    });
    assert.equal(okCreate.status, 200);
    assert.ok(fs.existsSync(path.join(tmpApp, 'utils', 'helper.wxs')));

    // 4. 合法保存回源文件并校验服务端立即重编译生效
    const okWrite = await fetch(`${info.url}/__wxa__/api/file/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': token },
      body: JSON.stringify({ path: 'pages/home/home.wxml', content: '<view>LIVE_SAVED_OK</view>' }),
    });
    assert.equal(okWrite.status, 200);
    assert.equal(fs.readFileSync(path.join(tmpApp, 'pages', 'home', 'home.wxml'), 'utf-8'), '<view>LIVE_SAVED_OK</view>');

    const manifest = await fetch(`${info.url}/__wxa__/manifest.json`).then((r) => r.json());
    assert.match(JSON.stringify(manifest.pages['pages/home/home'].wxml.ast), /LIVE_SAVED_OK/);
  } finally {
    await srv.close();
    fs.rmSync(tmpApp, { recursive: true, force: true });
  }
});

test('[双版本架构] Preview 仅预览版在内核层硬拦截写入与新建 API，并与 Studio 共享同一渲染内核', async () => {
  const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-preview-edition-'));
  fs.mkdirSync(path.join(tmpApp, 'pages', 'home'), { recursive: true });
  fs.writeFileSync(path.join(tmpApp, 'app.json'), JSON.stringify({ pages: ['pages/home/home'] }), 'utf-8');
  fs.writeFileSync(path.join(tmpApp, 'app.js'), 'App({});', 'utf-8');
  fs.writeFileSync(path.join(tmpApp, 'pages', 'home', 'home.wxml'), '<view>READONLY_SAFE</view>', 'utf-8');
  fs.writeFileSync(path.join(tmpApp, 'pages', 'home', 'home.js'), 'Page({});', 'utf-8');

  const srv = createDevServer({ projectDir: tmpApp, edition: 'preview', port: 0, watch: false });
  const info = await srv.start();
  try {
    assert.equal(info.edition, 'preview');
    assert.equal(info.allowEdit, false);

    // 1. manifest 与 project 元数据明确声明 preview 只读版本
    const manifest = await fetch(`${info.url}/__wxa__/manifest.json`).then((r) => r.json());
    assert.equal(manifest.edition, 'preview');
    assert.equal(manifest.allowEdit, false);

    const projectInfo = await fetch(`${info.url}/__wxa__/api/project`).then((r) => r.json());
    assert.equal(projectInfo.edition, 'preview');
    assert.equal(projectInfo.allowEdit, false);

    // 2. 文件仍可只读预览，但 editable 标记为 false
    const readResp = await fetch(`${info.url}/__wxa__/api/file/read?path=pages/home/home.wxml`).then((r) => r.json());
    assert.equal(readResp.editable, false);
    assert.match(readResp.content, /READONLY_SAFE/);

    // 3. 即使携带合法 CSRF Token，write 与 create 接口也必须强制返回 403 且磁盘文件未被改动
    const token = srv.getSessionToken();
    const writeResp = await fetch(`${info.url}/__wxa__/api/file/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': token },
      body: JSON.stringify({ path: 'pages/home/home.wxml', content: '<view>SHOULD_NOT_WRITE</view>' }),
    });
    assert.equal(writeResp.status, 403);

    const createResp = await fetch(`${info.url}/__wxa__/api/file/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': token },
      body: JSON.stringify({ path: 'utils/blocked.js', content: 'module.exports = {};' }),
    });
    assert.equal(createResp.status, 403);

    assert.equal(fs.readFileSync(path.join(tmpApp, 'pages', 'home', 'home.wxml'), 'utf-8'), '<view>READONLY_SAFE</view>');
    assert.equal(fs.existsSync(path.join(tmpApp, 'utils', 'blocked.js')), false);
  } finally {
    await srv.close();
    fs.rmSync(tmpApp, { recursive: true, force: true });
  }
});
