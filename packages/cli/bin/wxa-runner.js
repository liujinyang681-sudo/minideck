#!/usr/bin/env node
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createDevServer, buildStaticProject } from '../../core/index.js';

/**
 * 跨平台自动打开默认浏览器（对应原 CLI 的 --open 选项）。
 */
function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (_) {}
}

/**
 * 生成三层多端口候选序列：
 * 1. 首选端口及紧邻 20 个连续端口
 * 2. 跨段常用备用端口池（避免整段被 Hyper-V / WSL2 保留）
 * 3. 终极兜底 port: 0（由操作系统内核自动分配 100% 空闲端口）
 */
function buildCandidatePorts(preferredPort) {
  const base = Number.isInteger(preferredPort) && preferredPort > 0 && preferredPort < 65535 ? preferredPort : 5173;
  const set = new Set();
  for (let i = 0; i < 20; i++) {
    if (base + i < 65535) set.add(base + i);
  }
  [3000, 3001, 8080, 8081, 8888, 9000, 9527, 15173, 25173, 35173, 0].forEach((p) => set.add(p));
  return Array.from(set);
}

/**
 * 解析命令行参数（dev/build、目录、--port、--host、--out、--open）。
 */
function parseArgs(argv) {
  const args = argv.slice(2);
  let command = 'dev';
  let targetDir = '';
  let port = Number(process.env.MINIDECK_PORT) || 5173;
  let host = '0.0.0.0';
  let outDir = '';
  let open = false;
  let edition =
    globalThis.__MINIDECK_FIXED_EDITION__ ||
    (process.env.MINIDECK_EDITION === 'preview' ? 'preview' : 'studio');

  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--port' && args[i + 1]) {
      port = Number(args[++i]);
    } else if (token === '--host' && args[i + 1]) {
      host = args[++i];
    } else if (token === '--out' && args[i + 1]) {
      outDir = args[++i];
    } else if (token === '--edition' && args[i + 1]) {
      const val = args[++i].toLowerCase();
      if (val === 'preview' || val === 'studio') edition = val;
    } else if (token === '--preview' || token === '--readonly') {
      edition = 'preview';
    } else if (token === '--studio') {
      edition = 'studio';
    } else if (token === '--open' || token === '-o') {
      open = true;
    } else if (token === '--no-open') {
      open = false;
    } else if (token === '-h' || token === '--help') {
      return { help: true };
    } else {
      positional.push(token);
    }
  }

  if (positional.length === 1) {
    if (positional[0] === 'dev' || positional[0] === 'build') {
      command = positional[0];
    } else {
      targetDir = positional[0];
    }
  } else if (positional.length >= 2) {
    command = positional[0];
    targetDir = positional[1];
  }

  return { help: false, command, targetDir, port, host, outDir, open, edition };
}

function printHelp() {
  console.log(`
MiniDeck - 微信小程序浏览器双线程工作台（双版本共享同一内核）

版本模式：
  --edition studio    代码编辑版（默认，含内置编辑器与自动保存热更新）
  --edition preview   仅预览版（只读看源码，与原版定位一致，禁止网页写磁盘）

用法：
  minideck dev [项目目录] [--edition studio|preview] [--port 5173] [--open]
  minideck build [项目目录] [--out ./dist]
`);
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
    return;
  }

  const isSeaEmbedded = Boolean(globalThis.__MINIDECK_ENSURE_DEMO_DIR__);
  let resolvedInputDir = opts.targetDir;
  if (!resolvedInputDir) {
    if (isSeaEmbedded) {
      resolvedInputDir = globalThis.__MINIDECK_ENSURE_DEMO_DIR__();
      if (!process.argv.slice(2).includes('--no-open')) opts.open = true;
    } else {
      resolvedInputDir = '.';
    }
  } else if (isSeaEmbedded && process.argv.length === 3 && opts.command === 'dev') {
    // Windows 下将文件夹直接拖拽到 .exe 图标上时自动打开浏览器
    opts.open = true;
  }

  const projectDir = path.resolve(resolvedInputDir);

  if (opts.command === 'build') {
    const outDir = opts.outDir ? path.resolve(opts.outDir) : path.join(projectDir, 'dist-wxa');
    const summary = buildStaticProject(projectDir, outDir);
    console.log(
      `[MiniDeck] 纯静态站点构建完成: ${summary.outDir}\n` +
        `  入口:   index.html（可直接部署到 Nginx / Vercel / GitHub Pages）\n` +
        `  页面:   ${summary.pages} | 自定义组件: ${summary.components} | JS 模块: ${summary.jsModules}`
    );
    return;
  }

  const candidates = buildCandidatePorts(opts.port);
  let activePort = opts.port;
  let devServer = null;
  let info = null;

  for (let idx = 0; idx < candidates.length; idx++) {
    const candidatePort = candidates[idx];
    const srv = createDevServer({
      projectDir,
      port: candidatePort,
      host: opts.host,
      watch: true,
      edition: opts.edition,
    });
    try {
      info = await srv.start();
      devServer = srv;
      activePort = info.port;
      break;
    } catch (err) {
      await srv.close().catch(() => {});
      const retryable = err && (err.code === 'EADDRINUSE' || err.code === 'EACCES');
      if (retryable && idx < candidates.length - 1) {
        continue;
      }
      throw err;
    }
  }

  const compiled = devServer.getCompiled();
  const portHint = activePort !== opts.port ? ` (原端口 ${opts.port} 不可用，已自动切换至 ${activePort})` : '';
  const lanLine = info.lanUrls && info.lanUrls.length ? `\n  局域网: ${info.lanUrls[0]}（支持手机扫码真机预览）` : '';

  const editionLabel = opts.edition === 'preview' ? 'MiniDeck Preview (仅预览只读版)' : 'MiniDeck Studio (内置代码编辑版)';

  console.log(`
[${editionLabel}] 开发服务器已启动
  本机:   ${info.url}${portHint}${lanLine}
  项目:   ${projectDir}
  模式:   ${opts.edition} (${opts.edition === 'preview' ? '只读预览' : '可在线编辑与自动保存'})
  运行时: ${info.adapter.label}
  页面数: ${compiled.pageRoutes.length} (${compiled.pageRoutes.join(', ')})
  热更新: 已启用 (SSE /__wxa__/hmr, 支持 WXSS/WXML/JS 细粒度热替换)
  代理:   已启用 (/__wxa__/proxy/)
`);

  if (opts.open) {
    openBrowser(info.url);
  }

  const shutdown = async () => {
    console.log('\n[wxa-runner] 正在停止服务器...');
    await devServer.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[wxa-runner] 启动失败:', err.message);
  process.exit(1);
});
