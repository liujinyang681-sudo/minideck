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
 * 解析命令行参数（dev/build、目录、--port、--host、--out、--open）。
 */
function parseArgs(argv) {
  const args = argv.slice(2);
  let command = 'dev';
  let targetDir = '.';
  let port = 5173;
  let host = '127.0.0.1';
  let outDir = '';
  let open = false;

  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--port' && args[i + 1]) {
      port = Number(args[++i]);
    } else if (token === '--host' && args[i + 1]) {
      host = args[++i];
    } else if (token === '--out' && args[i + 1]) {
      outDir = args[++i];
    } else if (token === '--open' || token === '-o') {
      open = true;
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

  return { help: false, command, targetDir, port, host, outDir, open };
}

function printHelp() {
  console.log(`
MiniDeck - 微信小程序浏览器双线程工作台（零依赖开源版）

用法：
  minideck dev [项目目录] [--port 5173] [--host 127.0.0.1] [--open]
  minideck build [项目目录] [--out ./dist]

示例：
  minideck dev ./examples/demo-miniapp --port 5173 --open
  minideck build ./examples/demo-miniapp --out ./dist-demo
`);
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
    return;
  }

  const projectDir = path.resolve(opts.targetDir);

  if (opts.command === 'build') {
    const outDir = opts.outDir ? path.resolve(opts.outDir) : path.join(projectDir, 'dist-wxa');
    const summary = buildStaticProject(projectDir, outDir);
    console.log(
      `[wxa-runner] 纯静态站点构建完成: ${summary.outDir}\n` +
        `  入口:   index.html（可直接部署到 Nginx / Vercel / GitHub Pages）\n` +
        `  页面:   ${summary.pages} | 自定义组件: ${summary.components} | JS 模块: ${summary.jsModules}`
    );
    return;
  }

  let activePort = opts.port;
  let devServer = null;
  let info = null;

  for (let attempt = 0; attempt < 20; attempt++) {
    const candidatePort = opts.port + attempt;
    const srv = createDevServer({
      projectDir,
      port: candidatePort,
      host: opts.host,
      watch: true,
    });
    try {
      info = await srv.start();
      devServer = srv;
      activePort = info.port;
      break;
    } catch (err) {
      await srv.close().catch(() => {});
      if (err && err.code === 'EADDRINUSE' && attempt < 19) {
        continue;
      }
      throw err;
    }
  }

  const compiled = devServer.getCompiled();
  const portHint = activePort !== opts.port ? ` (原端口 ${opts.port} 已占用，已自动切换)` : '';

  console.log(`
[MiniDeck] 开发服务器已启动
  地址:   ${info.url}${portHint}
  项目:   ${projectDir}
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
