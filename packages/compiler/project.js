import fs from 'node:fs';
import path from 'node:path';
import { compileWxml } from './wxml.js';
import { compileWxss } from './wxss.js';

/**
 * 将路径标准化为 POSIX 风格相对路径（无前导斜杠）。
 * @param {string} root
 * @param {string} filePath
 */
export function toPosixRel(root, filePath) {
  return path.relative(root, filePath).split(path.sep).join('/');
}

/**
 * 安全读取 JSON 文件。
 * @param {string} filePath
 * @param {object} fallback
 */
function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

/**
 * 收集单个页面或自定义组件的完整编译产物（WXML AST / WXSS CSS / JS / JSON）。
 * @param {string} projectRoot
 * @param {string} route 相对路径（不带扩展名），例如 pages/index/index
 * @param {boolean} isComponent
 */
function collectEntity(projectRoot, route, isComponent = false) {
  const cleanRoute = route.replace(/^\//, '').replace(/\\/g, '/');
  const base = path.join(projectRoot, cleanRoute);

  const wxmlPath = `${base}.wxml`;
  const wxssPath = `${base}.wxss`;
  const jsPath = `${base}.js`;
  const jsonPath = `${base}.json`;

  const wxmlSource = fs.existsSync(wxmlPath) ? fs.readFileSync(wxmlPath, 'utf-8') : '';
  const wxssSource = fs.existsSync(wxssPath) ? fs.readFileSync(wxssPath, 'utf-8') : '';
  const jsSource = fs.existsSync(jsPath) ? fs.readFileSync(jsPath, 'utf-8') : '';
  const config = readJsonSafe(jsonPath, {});

  const wxmlDir = path.dirname(wxmlPath);
  const readWxsFile = (src) => {
    const candidate = src.startsWith('/')
      ? path.join(projectRoot, src.slice(1))
      : path.resolve(wxmlDir, src);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return fs.readFileSync(candidate, 'utf-8');
    }
    return '';
  };

  return {
    route: cleanRoute,
    isComponent,
    config,
    wxml: compileWxml(wxmlSource, `${cleanRoute}.wxml`, { readWxsFile }),
    wxss: compileWxss(wxssSource, {
      filePath: wxssPath,
      projectRoot,
      scopeSelector: isComponent ? `.wxa-comp-${cleanRoute.replace(/[^a-zA-Z0-9]/g, '_')}` : '',
    }).css,
    hasJs: fs.existsSync(jsPath),
    jsPath,
    jsSource,
  };
}

/**
 * 递归收集项目中所有 JS 文件（包括 utils/ 等公共模块）以便支持 CommonJS require()。
 * @param {string} dir
 * @param {string} projectRoot
 * @param {Array<{id: string, code: string}>} modules
 */
function collectAllJsModules(dir, projectRoot, modules) {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectAllJsModules(full, projectRoot, modules);
    } else if (entry.name.endsWith('.js')) {
      const id = toPosixRel(projectRoot, full);
      if (id === 'wxa.setup.js') continue;
      const code = fs.readFileSync(full, 'utf-8');
      modules.push({ id, code });
    }
  }
}

/**
 * 递归解析 usingComponents 中的自定义组件路径。
 * @param {string} projectRoot
 * @param {string} ownerRoute
 * @param {Record<string, string>} usingComponents
 * @param {Map<string, object>} componentsMap
 */
function resolveComponents(projectRoot, ownerRoute, usingComponents, componentsMap) {
  if (!usingComponents || typeof usingComponents !== 'object') return;
  const ownerDir = path.dirname(path.join(projectRoot, ownerRoute));

  for (const rawTarget of Object.values(usingComponents)) {
    const absTarget = rawTarget.startsWith('/')
      ? path.join(projectRoot, rawTarget.slice(1))
      : path.resolve(ownerDir, rawTarget);
    const compRoute = toPosixRel(projectRoot, absTarget);
    if (componentsMap.has(compRoute)) continue;
    const entity = collectEntity(projectRoot, compRoute, true);
    componentsMap.set(compRoute, entity);
    resolveComponents(projectRoot, compRoute, entity.config.usingComponents, componentsMap);
  }
}

/**
 * 规范化 usingComponents 映射：将组件引用路径统一转换为项目相对路由。
 */
function normalizeUsingComponents(projectRoot, ownerRoute, usingComponents) {
  const result = {};
  if (!usingComponents || typeof usingComponents !== 'object') return result;
  const ownerDir = path.dirname(path.join(projectRoot, ownerRoute));

  for (const [alias, rawTarget] of Object.entries(usingComponents)) {
    const absTarget = rawTarget.startsWith('/')
      ? path.join(projectRoot, rawTarget.slice(1))
      : path.resolve(ownerDir, rawTarget);
    result[alias.toLowerCase()] = toPosixRel(projectRoot, absTarget);
  }
  return result;
}

/**
 * 编译整个小程序项目，返回可下发给浏览器双线程运行时的完整 Manifest。
 * @param {string} projectDir
 */
export function compileProject(projectDir) {
  const projectRoot = path.resolve(projectDir);
  const appJsonPath = path.join(projectRoot, 'app.json');
  if (!fs.existsSync(appJsonPath)) {
    throw new Error(`未在目录 ${projectRoot} 中找到 app.json`);
  }

  const appConfig = readJsonSafe(appJsonPath, {});
  const appWxssPath = path.join(projectRoot, 'app.wxss');
  const appWxss = fs.existsSync(appWxssPath)
    ? compileWxss(fs.readFileSync(appWxssPath, 'utf-8'), {
        filePath: appWxssPath,
        projectRoot,
      }).css
    : '';

  const pageRoutes = [];
  for (const p of appConfig.pages || []) {
    pageRoutes.push(p.replace(/^\//, ''));
  }
  const subPkgs = appConfig.subPackages || appConfig.subpackages || [];
  for (const pkg of subPkgs) {
    const root = (pkg.root || '').replace(/^\/|\/$/g, '');
    for (const p of pkg.pages || []) {
      pageRoutes.push(root ? `${root}/${p.replace(/^\//, '')}` : p.replace(/^\//, ''));
    }
  }

  const pages = {};
  const componentsMap = new Map();

  for (const route of pageRoutes) {
    const entity = collectEntity(projectRoot, route, false);
    const mergedUsing = {
      ...(appConfig.usingComponents || {}),
      ...(entity.config.usingComponents || {}),
    };
    resolveComponents(projectRoot, route, mergedUsing, componentsMap);
    pages[route] = {
      route,
      config: entity.config,
      usingComponents: normalizeUsingComponents(projectRoot, route, mergedUsing),
      wxml: entity.wxml,
      wxss: entity.wxss,
      hasJs: entity.hasJs,
    };
  }

  const components = {};
  for (const [compRoute, entity] of componentsMap.entries()) {
    components[compRoute] = {
      route: compRoute,
      config: entity.config,
      usingComponents: normalizeUsingComponents(projectRoot, compRoute, entity.config.usingComponents),
      wxml: entity.wxml,
      wxss: entity.wxss,
      hasJs: entity.hasJs,
    };
  }

  const jsModules = [];
  collectAllJsModules(projectRoot, projectRoot, jsModules);

  const setupPath = path.join(projectRoot, 'wxa.setup.js');
  const setupCode = fs.existsSync(setupPath) ? fs.readFileSync(setupPath, 'utf-8') : '';

  return {
    projectRoot,
    appConfig,
    appWxss,
    pageRoutes,
    pages,
    components,
    jsModules,
    hasSetup: Boolean(setupCode),
    setupCode,
    compiledAt: Date.now(),
  };
}

/**
 * 将 JS 模块列表打包为浏览器可执行的 CommonJS 注册表脚本。
 * @param {Array<{id: string, code: string}>} jsModules
 * @param {string} setupCode
 */
export function bundleJsModules(jsModules, setupCode = '') {
  const chunks = [];
  chunks.push('(function(){');
  chunks.push('  var __define = window.__wxaDefineModule;');

  if (setupCode) {
    chunks.push('  window.__wxaSetupFactory = function(wx, globalThis, helpers) {');
    chunks.push('    var defineSetup = helpers.defineSetup;');
    chunks.push('    var seedStorage = helpers.seedStorage;');
    chunks.push('    var mockApi = helpers.mockApi;');
    chunks.push('    var interceptRequest = helpers.interceptRequest;');
    chunks.push(setupCode);
    chunks.push('\n  };');
  }

  for (const mod of jsModules) {
    const safeId = JSON.stringify(mod.id);
    chunks.push(`  __define(${safeId}, function(require, module, exports, wx, App, Page, Component, getApp, getCurrentPages) {`);
    chunks.push(mod.code);
    chunks.push(`\n  });\n//# sourceURL=wxa:///${mod.id}`);
  }

  chunks.push('})();');
  return chunks.join('\n');
}
