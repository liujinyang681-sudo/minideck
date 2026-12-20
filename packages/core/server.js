import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileProject, bundleJsModules } from '../compiler/index.js';
import { resolveRuntimeAdapter } from '../extractor/index.js';
import {
  resolveSafeSubPath,
  listDirectoryEntries,
  buildProjectFileTree,
  pickNativeFolderDialog,
} from './fs-api.js';
import { buildStaticProject, RUNTIME_DIR } from './builder.js';
import {
  createSessionToken,
  isLoopbackRequest,
  isSameOriginAllowed,
  isSensitiveFile,
  isEditableFile,
  checkProxyTargetSafety,
  SECURITY_HEADERS,
} from './security.js';

export { buildStaticProject };

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function getLanAddresses() {
  const result = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item.family === 'IPv4' && !item.internal) {
        result.push({ name, address: item.address });
      }
    }
  }
  return result;
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 代理小程序 wx.request() 的跨域 HTTP/HTTPS 请求，带 SSRF 防护、15s 超时与 20MB 体积上限。
 */
const MAX_PROXY_BYTES = 20 * 1024 * 1024;

function handleProxyRequest(req, res, encodedTarget) {
  let targetUrl;
  try {
    targetUrl = new URL(decodeURIComponent(encodedTarget));
  } catch (_) {
    sendJson(res, 400, { error: '无效的代理目标 URL' });
    return;
  }

  const safety = checkProxyTargetSafety(targetUrl);
  if (!safety.allowed) {
    sendJson(res, 403, { error: safety.reason || '代理目标被安全策略拦截' });
    return;
  }

  const client = targetUrl.protocol === 'https:' ? https : http;
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.origin;
  delete headers.referer;
  delete headers['x-minideck-token'];

  const proxyReq = client.request(
    targetUrl,
    { method: req.method, headers, timeout: 15000 },
    (proxyRes) => {
      if (res.writableEnded) return;
      const respHeaders = { ...proxyRes.headers, ...SECURITY_HEADERS };
      respHeaders['access-control-allow-origin'] = '*';
      delete respHeaders['content-security-policy'];
      res.writeHead(proxyRes.statusCode || 502, respHeaders);

      let received = 0;
      proxyRes.on('data', (chunk) => {
        received += chunk.length;
        if (received > MAX_PROXY_BYTES) {
          proxyReq.destroy(new Error('代理响应体超过 20MB 上限'));
          proxyRes.destroy();
          if (!res.writableEnded) res.end();
        }
      });
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('timeout', () => {
    proxyReq.destroy(new Error('上游代理请求超时 (15s)'));
  });

  proxyReq.on('error', (err) => {
    const code = /超时/.test(err.message) ? 504 : 502;
    sendJson(res, code, { error: '代理请求失败', message: err.message });
  });

  req.pipe(proxyReq);
}

function sendEmbeddedRuntime(res, relPath) {
  const embedded = globalThis.__MINIDECK_EMBEDDED_RUNTIME__;
  if (!embedded) return false;
  const key = String(relPath || '').replace(/^[/\\]+/, '');
  if (!Object.prototype.hasOwnProperty.call(embedded, key)) return false;
  const ext = path.extname(key).toLowerCase();
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  res.end(embedded[key]);
  return true;
}

/**
 * 安全发送静态文件，严格防止路径穿越与同前缀兄弟目录绕过。
 */
function sendSafeFile(res, rootDir, relPath) {
  if (rootDir === RUNTIME_DIR && sendEmbeddedRuntime(res, relPath)) {
    return;
  }
  const safePath = resolveSafeSubPath(rootDir, relPath);
  if (!safePath) {
    res.writeHead(403, SECURITY_HEADERS);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
    res.writeHead(404, SECURITY_HEADERS);
    res.end('Not Found');
    return;
  }
  const ext = path.extname(safePath).toLowerCase();
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  const stream = fs.createReadStream(safePath);
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    if (!res.writableEnded) res.end('Internal Read Error');
  });
  stream.pipe(res);
}

/**
 * 创建 MiniDeck 开发服务器（支持双线程运行时、Preview/Studio 双版本、目录浏览与项目热切换、源码编辑、一键构建、CORS 代理与 SSE HMR）。
 */
export function createDevServer(options = {}) {
  let projectDir = path.resolve(options.projectDir || process.cwd());
  const port = options.port ?? 5173;
  const host = options.host || '127.0.0.1';
  const enableWatch = options.watch !== false;
  const edition = options.edition === 'preview' ? 'preview' : 'studio';
  const allowEdit = edition === 'studio';

  const adapter = resolveRuntimeAdapter(options);
  const sessionToken = createSessionToken();
  let compiled = compileProject(projectDir);
  let bundledJs = bundleJsModules(compiled.jsModules, compiled.setupCode);
  let lastCompileError = null;
  const recentProjects = [projectDir];

  const sseClients = new Set();
  let watcher = null;
  let debounceTimer = null;

  function broadcastHmr(payload) {
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      if (!client.writableEnded) {
        client.write(data);
      }
    }
  }

  function rebuild(changedFile = '') {
    try {
      compiled = compileProject(projectDir);
      bundledJs = bundleJsModules(compiled.jsModules, compiled.setupCode);
      lastCompileError = null;
      const ext = path.extname(changedFile).toLowerCase();
      const kind =
        ext === '.wxss' ? 'wxss' : ext === '.wxml' ? 'wxml' : ext === '.js' ? 'js' : 'json';
      broadcastHmr({ type: 'update', file: changedFile, kind, compiledAt: compiled.compiledAt });
    } catch (err) {
      lastCompileError = { file: changedFile, message: err.message, timestamp: Date.now() };
      broadcastHmr({ type: 'compileError', file: changedFile, message: err.message });
    }
  }

  function startWatcher() {
    if (watcher) {
      watcher.close();
      watcher = null;
    }
    if (!enableWatch) return;
    try {
      watcher = fs.watch(projectDir, { recursive: true }, (_, filename) => {
        if (!filename) return;
        const normalized = filename.split(path.sep).join('/');
        if (normalized.startsWith('node_modules/') || normalized.startsWith('dist')) return;
        if (!/\.(wxml|wxss|js|json|wxs)$/i.test(normalized)) return;
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => rebuild(normalized), 80);
      });
    } catch (_) {}
  }

  function switchProject(nextDir) {
    const resolved = path.resolve(nextDir);
    const nextCompiled = compileProject(resolved);
    const nextBundle = bundleJsModules(nextCompiled.jsModules, nextCompiled.setupCode);
    projectDir = resolved;
    compiled = nextCompiled;
    bundledJs = nextBundle;
    lastCompileError = null;
    if (!recentProjects.includes(resolved)) {
      recentProjects.unshift(resolved);
      if (recentProjects.length > 8) recentProjects.pop();
    }
    startWatcher();
    broadcastHmr({ type: 'projectSwitched', projectDir: resolved, compiledAt: compiled.compiledAt });
    return {
      projectDir,
      name: path.basename(projectDir),
      pages: compiled.pageRoutes.length,
      components: Object.keys(compiled.components).length,
      recentProjects,
    };
  }

  startWatcher();

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${host}:${port}`);
      const pathname = reqUrl.pathname;

      if (pathname.startsWith('/__wxa__/proxy/')) {
        const encoded = pathname.slice('/__wxa__/proxy/'.length) + reqUrl.search;
        handleProxyRequest(req, res, encoded);
        return;
      }

      if (pathname === '/__wxa__/hmr') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', adapter: adapter.mode })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (pathname === '/__wxa__/api/lan-info' && req.method === 'GET') {
        const addr = server.address();
        const activePort = addr && typeof addr === 'object' ? addr.port : port;
        const ips = getLanAddresses();
        const lanExposed = host === '0.0.0.0' || host === '::';
        sendJson(res, 200, {
          host,
          port: activePort,
          lanExposed,
          localUrl: `http://127.0.0.1:${activePort}`,
          addresses: ips.map((it) => ({
            name: it.name,
            address: it.address,
            url: `http://${it.address}:${activePort}`,
          })),
        });
        return;
      }

      function guardLocalAdminApi(requireCsrf) {
        if (!isLoopbackRequest(req)) {
          sendJson(res, 403, { error: '安全策略：文件系统与构建接口仅限本机 (127.0.0.1) 访问，局域网设备仅允许预览' });
          return false;
        }
        if (!isSameOriginAllowed(req)) {
          sendJson(res, 403, { error: '安全策略：已拦截跨站 Origin 请求' });
          return false;
        }
        if (requireCsrf && req.headers['x-minideck-token'] !== sessionToken) {
          sendJson(res, 403, { error: '安全策略：缺少或无效的 X-MiniDeck-Token 会话令牌' });
          return false;
        }
        return true;
      }

      if (pathname === '/__wxa__/api/project' && req.method === 'GET') {
        if (!guardLocalAdminApi(false)) return;
        sendJson(res, 200, {
          projectDir,
          name: path.basename(projectDir),
          edition,
          allowEdit,
          pages: compiled.pageRoutes.length,
          components: Object.keys(compiled.components).length,
          jsModules: compiled.jsModules.length,
          hasSetup: compiled.hasSetup,
          lastCompileError,
          recentProjects,
          csrfToken: sessionToken,
          tree: buildProjectFileTree(projectDir),
        });
        return;
      }

      if (pathname === '/__wxa__/api/fs/list' && req.method === 'GET') {
        if (!guardLocalAdminApi(false)) return;
        try {
          const dirParam = reqUrl.searchParams.get('dir') || projectDir;
          sendJson(res, 200, listDirectoryEntries(dirParam));
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (pathname === '/__wxa__/api/fs/pick-native' && req.method === 'POST') {
        if (!guardLocalAdminApi(true)) return;
        try {
          const selected = await pickNativeFolderDialog(projectDir);
          sendJson(res, 200, {
            cancelled: !selected,
            path: selected || null,
            isMiniProgram: selected ? fs.existsSync(path.join(selected, 'app.json')) : false,
          });
        } catch (err) {
          sendJson(res, 500, { error: err.message });
        }
        return;
      }

      if (pathname === '/__wxa__/api/project/switch' && req.method === 'POST') {
        if (!guardLocalAdminApi(true)) return;
        try {
          const body = await readJsonBody(req);
          if (!body.projectDir) {
            sendJson(res, 400, { error: '请提供目标小程序目录 projectDir' });
            return;
          }
          const info = switchProject(body.projectDir);
          sendJson(res, 200, { ok: true, ...info });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (pathname === '/__wxa__/api/file/read' && req.method === 'GET') {
        if (!guardLocalAdminApi(false)) return;
        const rel = reqUrl.searchParams.get('path') || '';
        if (isSensitiveFile(rel)) {
          sendJson(res, 403, { error: '安全策略：禁止通过源码预览读取敏感凭证/密钥文件' });
          return;
        }
        const safePath = resolveSafeSubPath(projectDir, rel);
        if (!safePath || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
          sendJson(res, 404, { error: '文件不存在或无权读取' });
          return;
        }
        const stat = fs.statSync(safePath);
        if (stat.size > 256 * 1024) {
          sendJson(res, 400, { error: '文件超过 256KB 预览上限' });
          return;
        }
        sendJson(res, 200, {
          path: rel,
          size: stat.size,
          editable: allowEdit && isEditableFile(rel),
          content: fs.readFileSync(safePath, 'utf-8'),
        });
        return;
      }

      if (pathname === '/__wxa__/api/file/write' && req.method === 'POST') {
        if (!allowEdit) {
          sendJson(res, 403, { error: '当前运行为 MiniDeck Preview（仅预览版），已禁止通过网页修改本地源码' });
          return;
        }
        if (!guardLocalAdminApi(true)) return;
        try {
          const body = await readJsonBody(req);
          const rel = String(body.path || '').replace(/^[/\\]+/, '');
          if (!rel || !isEditableFile(rel)) {
            sendJson(res, 403, { error: '安全策略：仅允许编辑小程序源码文件（.wxml/.wxss/.js/.json/.wxs/.css/.md/.txt）' });
            return;
          }
          const safePath = resolveSafeSubPath(projectDir, rel);
          if (!safePath || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
            sendJson(res, 404, { error: '目标文件不存在或无权写入' });
            return;
          }
          const content = typeof body.content === 'string' ? body.content : '';
          if (Buffer.byteLength(content, 'utf-8') > 512 * 1024) {
            sendJson(res, 400, { error: '文件内容超过 512KB 写入上限' });
            return;
          }
          fs.writeFileSync(safePath, content, 'utf-8');
          const normalizedRel = rel.split(path.sep).join('/');
          // 保存后立即同步触发一次编译与 HMR 推送（无需等待 fs.watch 抖动延迟）
          if (/\.(wxml|wxss|js|json|wxs)$/i.test(normalizedRel)) {
            rebuild(normalizedRel);
          }
          sendJson(res, 200, {
            ok: true,
            path: normalizedRel,
            size: Buffer.byteLength(content, 'utf-8'),
            savedAt: Date.now(),
          });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (pathname === '/__wxa__/api/file/create' && req.method === 'POST') {
        if (!allowEdit) {
          sendJson(res, 403, { error: '当前运行为 MiniDeck Preview（仅预览版），已禁止通过网页新建文件' });
          return;
        }
        if (!guardLocalAdminApi(true)) return;
        try {
          const body = await readJsonBody(req);
          const rel = String(body.path || '').replace(/^[/\\]+/, '');
          if (!rel || !isEditableFile(rel)) {
            sendJson(res, 403, { error: '安全策略：仅允许新建小程序源码文件（.wxml/.wxss/.js/.json/.wxs/.css/.md/.txt）' });
            return;
          }
          const safePath = resolveSafeSubPath(projectDir, rel);
          if (!safePath) {
            sendJson(res, 403, { error: '安全策略：非法文件路径' });
            return;
          }
          if (fs.existsSync(safePath)) {
            sendJson(res, 409, { error: '文件已存在: ' + rel });
            return;
          }
          const content = typeof body.content === 'string' ? body.content : '';
          fs.mkdirSync(path.dirname(safePath), { recursive: true });
          fs.writeFileSync(safePath, content, 'utf-8');
          const normalizedRel = rel.split(path.sep).join('/');
          if (/\.(wxml|wxss|js|json|wxs)$/i.test(normalizedRel)) {
            rebuild(normalizedRel);
          }
          sendJson(res, 200, {
            ok: true,
            path: normalizedRel,
            tree: buildProjectFileTree(projectDir),
          });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (pathname === '/__wxa__/api/build' && req.method === 'POST') {
        if (!guardLocalAdminApi(true)) return;
        try {
          const body = await readJsonBody(req);
          const outDir = body.outDir
            ? path.resolve(projectDir, body.outDir)
            : path.join(projectDir, 'dist-wxa');
          const summary = buildStaticProject(projectDir, outDir);
          sendJson(res, 200, { ok: true, ...summary });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (pathname === '/__wxa__/manifest.json') {
        const { jsModules, setupCode, ...publicManifest } = compiled;
        sendJson(res, 200, {
          ...publicManifest,
          projectName: path.basename(projectDir),
          edition,
          allowEdit,
          adapter,
          lastCompileError,
        });
        return;
      }

      if (pathname === '/__wxa__/bundle.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(bundledJs);
        return;
      }

      if (pathname === '/' || pathname === '/index.html') {
        sendSafeFile(res, RUNTIME_DIR, 'shell.html');
        return;
      }
      if (pathname === '/__wxa__/service.html') {
        sendSafeFile(res, RUNTIME_DIR, 'service.html');
        return;
      }
      if (pathname === '/__wxa__/webview.html') {
        sendSafeFile(res, RUNTIME_DIR, 'webview.html');
        return;
      }
      if (pathname.startsWith('/__wxa__/runtime/')) {
        sendSafeFile(res, RUNTIME_DIR, pathname.slice('/__wxa__/runtime/'.length));
        return;
      }
      if (pathname.startsWith('/__wxa__/file/')) {
        sendSafeFile(res, projectDir, pathname.slice('/__wxa__/file/'.length));
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      sendJson(res, 500, { error: '服务器内部错误', message: err.message });
    }
  });

  return {
    server,
    adapter,
    edition,
    getSessionToken: () => sessionToken,
    getCompiled: () => compiled,
    getProjectDir: () => projectDir,
    switchProject,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
          const lanUrls = getLanAddresses().map((it) => `http://${it.address}:${addr.port}`);
          resolve({
            url: `http://${displayHost}:${addr.port}`,
            host,
            port: addr.port,
            lanUrls,
            adapter,
            edition,
            allowEdit,
          });
        });
      });
    },
    close() {
      clearTimeout(debounceTimer);
      if (watcher) {
        watcher.close();
        watcher = null;
      }
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      return new Promise((resolve) => {
        server.close(() => resolve());
        // 毫秒级断开 keep-alive 空闲连接，防止高频测试或关闭时悬挂
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
  };
}
