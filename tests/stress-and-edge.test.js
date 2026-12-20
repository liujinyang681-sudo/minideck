import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { compileWxml, compileWxss, compileProject, bundleJsModules, transpileEsmToCjs } from '../packages/compiler/index.js';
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

test('[v1.5 跨文件模板] WXML 正确解析 <import> 与 <include> 并自动防护循环引用', () => {
  const files = {
    'tpl.wxml': '<template name="card"><view class="t">{{title}}</view></template><view>IGNORED_BY_IMPORT</view>',
    'header.wxml': '<view class="hdr">TOP_BAR</view><template name="unused"><text>X</text></template>',
    'cycA.wxml': '<include src="./cycB.wxml" /><view>A</view>',
    'cycB.wxml': '<include src="./cycA.wxml" /><view>B</view>',
  };
  const readWxmlFile = (src) => {
    const clean = src.replace(/^\.\//, '');
    return files[clean] ? { path: clean, content: files[clean] } : null;
  };

  const compiled = compileWxml(
    '<import src="./tpl.wxml" /><view><include src="./header.wxml" /><template is="card" data="{{title: msg}}" /></view>',
    'index.wxml',
    { readWxmlFile }
  );
  assert.ok(compiled.templates.card, '应导入 tpl.wxml 中的 card 模板');
  assert.equal(compiled.templates.unused, undefined, '<include> 不应导入目标文件的 template');
  const astJson = JSON.stringify(compiled.ast);
  assert.match(astJson, /TOP_BAR/);
  assert.doesNotMatch(astJson, /IGNORED_BY_IMPORT/);

  // 循环 <include> 必须安全终止不栈溢出
  const cyc = compileWxml('<include src="./cycA.wxml" />', 'entry.wxml', { readWxmlFile });
  assert.ok(Array.isArray(cyc.ast) && cyc.ast.length >= 2);
});

test('[v1.5 零依赖 ESM 转译] 正确转换 import/export 语法且不破坏字符串与注释中的关键词', () => {
  const src = `
    // import fake from 'comment'
    import defVal, { add as sum } from './math';
    import * as ns from './ns';
    export const label = "export default not_code import x from 'y'";
    export function calc(x) { return sum(defVal, x) + ns.bias; }
    export default { label, calc };
  `;
  const cjs = transpileEsmToCjs(src);

  const mockMods = {
    './math': { __esModule: true, default: 10, add: (a, b) => a + b },
    './ns': { bias: 5 },
  };
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', cjs);
  fn((req) => mockMods[req], mod, mod.exports);

  assert.equal(mod.exports.label, "export default not_code import x from 'y'");
  assert.equal(mod.exports.calc(7), 22);
  assert.equal(mod.exports.default.calc(3), 18);
});

test('[v1.5 miniprogram_npm 生态] 自动解析 miniprogram_npm 组件路径、ESM 语法与裸包名 require()', () => {
  const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-npm-eco-'));
  try {
    fs.mkdirSync(path.join(tmpApp, 'pages', 'home'), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, 'miniprogram_npm', '@vant', 'weapp', 'button'), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, 'miniprogram_npm', 'mini-utils'), { recursive: true });

    fs.writeFileSync(path.join(tmpApp, 'app.json'), JSON.stringify({ pages: ['pages/home/home'] }), 'utf-8');
    fs.writeFileSync(path.join(tmpApp, 'app.js'), 'App({});', 'utf-8');
    fs.writeFileSync(
      path.join(tmpApp, 'miniprogram_npm', 'mini-utils', 'index.js'),
      'export function double(n) { return n * 2; }',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpApp, 'miniprogram_npm', '@vant', 'weapp', 'button', 'index.json'),
      JSON.stringify({ component: true }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpApp, 'miniprogram_npm', '@vant', 'weapp', 'button', 'index.wxml'),
      '<button class="van-btn"><slot /></button>',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpApp, 'miniprogram_npm', '@vant', 'weapp', 'button', 'index.js'),
      'import { double } from "mini-utils"; Component({ data: { val: double(21) } });',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpApp, 'pages', 'home', 'home.json'),
      JSON.stringify({ usingComponents: { 'van-button': '@vant/weapp/button' } }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpApp, 'pages', 'home', 'home.wxml'),
      '<van-button>点我</van-button>',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpApp, 'pages', 'home', 'home.js'),
      'import { double } from "mini-utils"; Page({ data: { res: double(9) } });',
      'utf-8'
    );

    const compiled = compileProject(tmpApp);
    assert.equal(compiled.pages['pages/home/home'].usingComponents['van-button'], 'miniprogram_npm/@vant/weapp/button/index');
    assert.ok(compiled.components['miniprogram_npm/@vant/weapp/button/index'], '应自动编译 miniprogram_npm 组件');

    // 在 AppService 沙箱中执行编译产物，验证裸包名 ESM 导入成功运行
    const bundle = bundleJsModules(compiled.jsModules, '');
    const serviceCode = fs.readFileSync(path.resolve('packages/core/runtime/service.js'), 'utf-8');
    const storageMap = new Map();
    const published = [];
    const listeners = [];
    const sandbox = {
      console,
      setTimeout,
      clearTimeout,
      navigator: { language: 'zh-CN' },
      localStorage: {
        get length() { return storageMap.size; },
        key: (i) => Array.from(storageMap.keys())[i] || null,
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: (k) => storageMap.delete(k),
      },
      parent: { postMessage: (m) => published.push(m) },
      addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
      document: { createElement: () => ({}), body: { appendChild() {} } },
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(serviceCode, sandbox);
    vm.runInContext(bundle, sandbox);

    listeners.forEach((fn) => fn({ data: { __wxaBridge: true, type: 'boot', manifest: compiled } }));
    listeners.forEach((fn) => fn({ data: { __wxaBridge: true, type: 'mountPage', webviewId: 1, route: 'pages/home/home' } }));

    const initMsg = published.find((m) => m.type === 'publish' && m.eventName === 'initPageView');
    assert.equal(initMsg.params.data.res, 18);
  } finally {
    fs.rmSync(tmpApp, { recursive: true, force: true });
  }
});

test('[v1.5 增量 Keyed DOM Diff 与插槽] setData 原地复用真实 DOM 节点保留 scrollTop，且支持默认与具名 <slot>', () => {
  const webviewCode = fs.readFileSync(path.resolve('packages/core/runtime/webview.js'), 'utf-8');

  // 构造支持 childNodes / insertBefore / removeChild / replaceChild / attributes 的完整 DOM 沙箱
  function makeDomNode(nodeType, tagOrText) {
    const attrMap = new Map();
    const node = {
      nodeType,
      tagName: nodeType === 1 ? String(tagOrText).toUpperCase() : undefined,
      nodeValue: nodeType === 3 ? String(tagOrText) : null,
      parentNode: null,
      childNodes: [],
      get children() { return this.childNodes.filter((c) => c.nodeType === 1); },
      style: {},
      dataset: {},
      scrollTop: 0,
      classList: {
        add(c) {
          const cur = (attrMap.get('class') || '').split(/\s+/).filter(Boolean);
          if (!cur.includes(c)) cur.push(c);
          attrMap.set('class', cur.join(' '));
        },
        toggle() {},
      },
      get className() { return attrMap.get('class') || ''; },
      set className(v) { attrMap.set('class', String(v)); },
      get id() { return attrMap.get('id') || ''; },
      set id(v) { attrMap.set('id', String(v)); },
      get attributes() {
        return Array.from(attrMap.entries()).map(([name, value]) => ({ name, value }));
      },
      setAttribute(k, v) { attrMap.set(k, String(v)); },
      getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
      hasAttribute(k) { return attrMap.has(k); },
      removeAttribute(k) { attrMap.delete(k); },
      addEventListener() {},
      appendChild(c) {
        if (c && c.nodeType === 11) {
          while (c.childNodes.length) this.appendChild(c.childNodes[0]);
          return c;
        }
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        if (c && c.nodeType === 11) {
          while (c.childNodes.length) this.insertBefore(c.childNodes[0], ref);
          return c;
        }
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx === -1) this.childNodes.push(c);
        else this.childNodes.splice(idx, 0, c);
        return c;
      },
      removeChild(c) {
        const idx = this.childNodes.indexOf(c);
        if (idx !== -1) this.childNodes.splice(idx, 1);
        c.parentNode = null;
        return c;
      },
      replaceChild(next, old) {
        const idx = this.childNodes.indexOf(old);
        if (idx !== -1) {
          if (next.parentNode) next.parentNode.removeChild(next);
          old.parentNode = null;
          next.parentNode = this;
          this.childNodes[idx] = next;
        }
        return old;
      },
      querySelectorAll() { return []; },
      get textContent() {
        if (this.nodeType === 3) return this.nodeValue;
        return this.childNodes.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        if (this.nodeType === 3) this.nodeValue = String(v);
        else { this.childNodes = []; }
      },
    };
    return node;
  }

  const rootEl = makeDomNode(1, 'div');
  const styleEl = makeDomNode(1, 'style');
  const listeners = [];
  const posted = [];
  const sandbox = {
    console,
    setInterval,
    clearInterval,
    parent: { postMessage: (m) => posted.push(m) },
    addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
    document: {
      documentElement: { clientWidth: 375, style: { setProperty() {} } },
      head: { appendChild() {} },
      activeElement: null,
      addEventListener() {},
      getElementById: (id) => (id === 'wxa-root' ? rootEl : id === 'wxa-dynamic-style' ? styleEl : null),
      createDocumentFragment: () => makeDomNode(11, ''),
      createElement: (tag) => makeDomNode(1, tag),
      createTextNode: (t) => makeDomNode(3, t),
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(webviewCode, sandbox);

  const cardWxml = compileWxml('<view class="card"><slot name="header"></slot><view class="body"><slot>FALLBACK</slot></view></view>');
  const pageWxml = compileWxml(`
    <scroll-view id="scroller" scroll-y="true">
      <view wx:for="{{items}}" wx:key="id" class="row">{{item.text}}</view>
    </scroll-view>
    <my-card><text slot="header">{{hdr}}</text><text>{{bodyText}}</text></my-card>
  `);

  listeners.forEach((fn) =>
    fn({
      data: {
        __wxaBridge: true,
        type: 'initView',
        webviewId: 1,
        route: 'pages/test/test',
        wxml: pageWxml,
        usingComponents: { 'my-card': 'components/my-card/index' },
        componentsMeta: { 'components/my-card/index': { route: 'components/my-card/index', wxml: cardWxml, wxss: '' } },
      },
    })
  );

  listeners.forEach((fn) =>
    fn({
      data: {
        __wxaBridge: true,
        type: 'initPageView',
        params: {
          data: {
            hdr: 'HEAD_V1',
            bodyText: 'BODY_V1',
            items: [
              { id: 'a', text: 'Item A' },
              { id: 'b', text: 'Item B' },
            ],
          },
        },
      },
    })
  );

  const scrollerNode = rootEl.children[0];
  const rowANodeBefore = scrollerNode.children[0];
  const rowBNodeBefore = scrollerNode.children[1];
  // 模拟用户已经向下滚动了 240px 且挂了自定义标记
  scrollerNode.scrollTop = 240;
  rowBNodeBefore.__keepMarker = 'SURVIVED';

  assert.match(rootEl.textContent, /HEAD_V1/);
  assert.match(rootEl.textContent, /BODY_V1/);

  // 头部插入新项 z，同时修改 b 文案和插槽内容，触发增量 Keyed Diff
  listeners.forEach((fn) =>
    fn({
      data: {
        __wxaBridge: true,
        type: 'appDataChange',
        params: {
          data: {
            hdr: 'HEAD_V2',
            bodyText: 'BODY_V2',
            items: [
              { id: 'z', text: 'Item Z' },
              { id: 'a', text: 'Item A' },
              { id: 'b', text: 'Item B Updated' },
            ],
          },
        },
      },
    })
  );

  assert.equal(rootEl.children[0], scrollerNode, 'scroll-view DOM 节点必须原地复用');
  assert.equal(scrollerNode.scrollTop, 240, '增量 Diff 后 scrollTop 必须完整保留');
  assert.equal(scrollerNode.children[1], rowANodeBefore, '带 wx:key="a" 的节点在头部插入后必须被精准复用');
  assert.equal(scrollerNode.children[2], rowBNodeBefore, '带 wx:key="b" 的节点必须原地复用');
  assert.equal(scrollerNode.children[2].__keepMarker, 'SURVIVED');
  assert.equal(scrollerNode.children[2].textContent, 'Item B Updated');
  assert.match(rootEl.textContent, /HEAD_V2/);
  assert.match(rootEl.textContent, /BODY_V2/);
});

test('[v1.5 完整组件系统] 支持 Behavior 混入、created/attached/ready/detached 生命周期与 observers 监听', async () => {
  const serviceCode = fs.readFileSync(path.resolve('packages/core/runtime/service.js'), 'utf-8');
  const storageMap = new Map();
  const listeners = [];
  const published = [];
  const logs = [];

  const sandbox = {
    console: { log: (...a) => logs.push(a.join(' ')), info() {}, warn() {}, error: (...a) => logs.push('ERR:' + a.join(' ')) },
    setTimeout,
    clearTimeout,
    navigator: { language: 'zh-CN' },
    localStorage: {
      get length() { return storageMap.size; },
      key: (i) => Array.from(storageMap.keys())[i] || null,
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    parent: { postMessage: (m) => published.push(m) },
    addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
    document: { createElement: () => ({}), body: { appendChild() {} } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(serviceCode, sandbox);

  const bundle = bundleJsModules([
    { id: 'app.js', code: 'App({});' },
    { id: 'pages/p/p.js', code: 'Page({ data: {} });' },
    {
      id: 'components/counter/index.js',
      code: `
        const logBeh = Behavior({
          data: { fromBeh: 'BEH_OK' },
          lifetimes: {
            created() { console.log('beh:created'); },
            attached() { console.log('beh:attached:' + this.data.fromBeh); },
            detached() { console.log('beh:detached'); },
          },
        });
        Component({
          behaviors: [logBeh],
          properties: { count: { type: Number, value: 1 } },
          observers: {
            'count': function(v) { console.log('obs:count=' + v); },
          },
          lifetimes: {
            created() { console.log('comp:created'); },
            attached() { console.log('comp:attached:' + this.properties.count); this.setData({ doubled: this.properties.count * 2 }); },
            ready() { console.log('comp:ready'); },
            detached() { console.log('comp:detached'); },
          },
        });
      `,
    },
  ]);
  vm.runInContext(bundle, sandbox);

  const fakeManifest = {
    appConfig: { pages: ['pages/p/p'] },
    pages: { 'pages/p/p': { route: 'pages/p/p', usingComponents: { 'my-counter': 'components/counter/index' } } },
    components: { 'components/counter/index': { route: 'components/counter/index' } },
  };

  listeners.forEach((fn) => fn({ data: { __wxaBridge: true, type: 'boot', manifest: fakeManifest } }));
  listeners.forEach((fn) => fn({ data: { __wxaBridge: true, type: 'mountPage', webviewId: 1, route: 'pages/p/p' } }));

  // 1. 首次同步组件：应依次触发 created -> observer -> attached -> ready
  listeners.forEach((fn) =>
    fn({
      data: {
        __wxaBridge: true,
        type: 'syncComponents',
        webviewId: 1,
        components: [{ instKey: 'comp:p/0[k:c1]/my-counter', alias: 'my-counter', compRoute: 'components/counter/index', props: { count: 5 }, events: {} }],
      },
    })
  );

  await new Promise((r) => setTimeout(r, 20));
  assert.ok(logs.includes('beh:created'));
  assert.ok(logs.includes('comp:created'));
  assert.ok(logs.includes('obs:count=5'));
  assert.ok(logs.includes('beh:attached:BEH_OK'));
  assert.ok(logs.includes('comp:attached:5'));
  assert.ok(logs.includes('comp:ready'));

  // 2. 更新 props：不应重复 created/attached，但应触发 observers
  listeners.forEach((fn) =>
    fn({
      data: {
        __wxaBridge: true,
        type: 'syncComponents',
        webviewId: 1,
        components: [{ instKey: 'comp:p/0[k:c1]/my-counter', alias: 'my-counter', compRoute: 'components/counter/index', props: { count: 9 }, events: {} }],
      },
    })
  );
  assert.ok(logs.includes('obs:count=9'));

  // 3. 视图层移除该组件：应触发 detached
  listeners.forEach((fn) =>
    fn({
      data: {
        __wxaBridge: true,
        type: 'syncComponents',
        webviewId: 1,
        components: [],
      },
    })
  );
  assert.ok(logs.includes('beh:detached'));
  assert.ok(logs.includes('comp:detached'));
});

test('[v1.5 节点查询与动画 API] wx.createSelectorQuery() 端到端桥接返回节点矩形，wx.nextTick 与 createAnimation 可用', async () => {
  const serviceCode = fs.readFileSync(path.resolve('packages/core/runtime/service.js'), 'utf-8');
  const storageMap = new Map();
  const listeners = [];

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    navigator: { language: 'zh-CN' },
    localStorage: {
      get length() { return storageMap.size; },
      key: (i) => Array.from(storageMap.keys())[i] || null,
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    parent: {
      postMessage: (m) => {
        // 模拟宿主 Shell + WebView 响应 selectorQuery
        if (m.type === 'invoke' && m.apiName === 'selectorQuery') {
          setTimeout(() => {
            listeners.forEach((fn) =>
              fn({
                data: {
                  __wxaBridge: true,
                  type: 'invokeCallback',
                  callbackId: m.callbackId,
                  result: {
                    results: [{ id: 'hero', width: 350, height: 120, top: 16, left: 12 }],
                  },
                },
              })
            );
          }, 0);
        }
      },
    },
    addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
    document: { createElement: () => ({}), body: { appendChild() {} } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(serviceCode, sandbox);

  const bundle = bundleJsModules([
    { id: 'app.js', code: 'App({});' },
    { id: 'pages/q/q.js', code: 'Page({ data: {} });' },
  ]);
  vm.runInContext(bundle, sandbox);
  listeners.forEach((fn) => fn({ data: { __wxaBridge: true, type: 'boot', manifest: { appConfig: { pages: ['pages/q/q'] }, pages: { 'pages/q/q': { route: 'pages/q/q' } }, components: {} } } }));
  listeners.forEach((fn) => fn({ data: { __wxaBridge: true, type: 'mountPage', webviewId: 1, route: 'pages/q/q' } }));

  let singleRect = null;
  const execResult = await new Promise((resolve) => {
    const q = sandbox.window.wx.createSelectorQuery();
    q.select('#hero').boundingClientRect((r) => { singleRect = r; }).exec(resolve);
  });
  assert.equal(singleRect.width, 350);
  assert.equal(execResult[0].height, 120);

  let ticked = false;
  await new Promise((resolve) => sandbox.window.wx.nextTick(() => { ticked = true; resolve(); }));
  assert.equal(ticked, true);

  const exportedAnim = sandbox.window.wx.createAnimation({ duration: 250 }).opacity(0.5).translateY(10).step().export();
  assert.equal(exportedAnim.actions.length, 1);
  assert.equal(exportedAnim.actions[0].option.duration, 250);
});
