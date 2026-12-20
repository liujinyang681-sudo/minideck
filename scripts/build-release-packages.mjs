#!/usr/bin/env node
/**
 * MiniDeck 全平台发布包与原生单文件可执行程序 (Node.js SEA) 构建器。
 * 产出目录: dist-release/
 *   1. 当前平台原生单文件可执行程序（如 minideck-v1.2.0-windows-x64.exe，免装 Node.js 双击即跑）
 *   2. minideck-v1.2.0-windows-portable.zip（Windows 专用轻量包，仅含 .bat）
 *   3. minideck-v1.2.0-macos-universal.zip（macOS Apple Silicon + Intel 专用包，仅含 .command）
 *   4. minideck-v1.2.0-linux-universal.tar.gz（Linux x64 + ARM64 专用包，仅含 .sh）
 *   5. SHA256SUMS.txt（全部产物校验和）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
const VERSION = `v${pkg.version}`;
const OUT_DIR = path.join(ROOT, 'dist-release');
const ONLY_BIN = process.argv.includes('--only-bin');

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

function collectFilesMap(dirAbs, relBase = '', out = {}) {
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('dist')) continue;
    const full = path.join(dirAbs, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectFilesMap(full, rel, out);
    } else {
      out[rel] = fs.readFileSync(full, 'utf-8');
    }
  }
  return out;
}

/**
 * 将简单的 ESM 模块转换为独立 CJS 函数体（针对本项目零外部依赖的干净源码）。
 */
function esmToCjsBody(code, fileRel) {
  let out = code.replace(/^#!.*\r?\n/, '');
  // import foo from 'node:bar' 或 import { a, b } from './x.js'
  out = out.replace(/^import\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"];?\s*$/gm, 'const $1 = __req("$2");');
  out = out.replace(/^import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?\s*$/gm, 'const $1 = __req("$2");');
  out = out.replace(/^import\s*\{([\s\S]*?)\}\s*from\s+['"]([^'"]+)['"];?\s*$/gm, (_, names, spec) => {
    const mapped = names
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s.replace(/\s+as\s+/, ': '))
      .join(', ');
    return `const { ${mapped} } = __req("${spec}");`;
  });

  // export { a, b } from './x.js'
  out = out.replace(/^export\s*\{([\s\S]*?)\}\s*from\s+['"]([^'"]+)['"];?\s*$/gm, (_, names, spec) => {
    const items = names
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const lines = [`const __re_${Math.random().toString(36).slice(2, 7)} = __req("${spec}");`];
    const tmpVar = lines[0].match(/const\s+(\w+)/)[1];
    for (const item of items) {
      const [orig, alias] = item.split(/\s+as\s+/).map((x) => x.trim());
      lines.push(`exports.${alias || orig} = ${tmpVar}.${orig};`);
    }
    return lines.join('\n');
  });

  // export { a, b };
  out = out.replace(/^export\s*\{([\s\S]*?)\};?\s*$/gm, (_, names) => {
    return names
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((item) => {
        const [orig, alias] = item.split(/\s+as\s+/).map((x) => x.trim());
        return `exports.${alias || orig} = ${orig};`;
      })
      .join('\n');
  });

  // export function foo(...) / export async function foo(...) / export const foo = ...
  out = out.replace(/^export\s+(async\s+)?function\s+(\w+)/gm, '$1function $2');
  const fnNames = [...code.matchAll(/^export\s+(?:async\s+)?function\s+(\w+)/gm)].map((m) => m[1]);
  const constNames = [...code.matchAll(/^export\s+(?:const|let|var)\s+(\w+)/gm)].map((m) => m[1]);
  out = out.replace(/^export\s+(const|let|var)\s+(\w+)/gm, '$1 $2');

  // 替换 import.meta.url（使用当前可执行文件绝对路径转为全平台合法 file:// URL）
  out = out.replace(/import\.meta\.url/g, '__nativeRequire("node:url").pathToFileURL(process.execPath).href');

  for (const name of [...fnNames, ...constNames]) {
    out += `\nexports.${name} = ${name};`;
  }
  return out;
}

/**
 * 构建自包含的单文件 CJS 入口（含全部后端源码 + 前端工作台 8 文件 + 内置演示小程序），
 * 并通过 Node.js 原生 --build-sea 编译为免依赖可执行文件。
 */
function buildNativeSingleExecutable() {
  const platformName =
    process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
  const ext = process.platform === 'win32' ? '.exe' : '';
  const binName = `minideck-${VERSION}-${platformName}-${process.arch}${ext}`;
  const outputExe = path.join(OUT_DIR, binName);

  const moduleFiles = [
    'packages/compiler/wxml.js',
    'packages/compiler/wxss.js',
    'packages/compiler/project.js',
    'packages/compiler/index.js',
    'packages/extractor/index.js',
    'packages/core/security.js',
    'packages/core/fs-api.js',
    'packages/core/builder.js',
    'packages/core/server.js',
    'packages/core/index.js',
    'packages/cli/bin/wxa-runner.js',
  ];

  const runtimeFiles = collectFilesMap(path.join(ROOT, 'packages', 'core', 'runtime'));
  const demoFiles = collectFilesMap(path.join(ROOT, 'examples', 'demo-miniapp'));

  const bundleLines = [];
  bundleLines.push("'use strict';");
  bundleLines.push('const __nativeRequire = require;');
  bundleLines.push('const __path = require("node:path");');
  bundleLines.push('const __fs = require("node:fs");');
  bundleLines.push('const __os = require("node:os");');
  bundleLines.push(`globalThis.__MINIDECK_EMBEDDED_RUNTIME__ = ${JSON.stringify(runtimeFiles)};`);
  bundleLines.push(`const __EMBEDDED_DEMO__ = ${JSON.stringify(demoFiles)};`);
  bundleLines.push(`
globalThis.__MINIDECK_ENSURE_DEMO_DIR__ = function() {
  const demoRoot = __path.join(__os.tmpdir(), 'minideck-demo-${VERSION}');
  for (const [rel, content] of Object.entries(__EMBEDDED_DEMO__)) {
    const dest = __path.join(demoRoot, rel);
    if (!__fs.existsSync(dest)) {
      __fs.mkdirSync(__path.dirname(dest), { recursive: true });
      __fs.writeFileSync(dest, content, 'utf-8');
    }
  }
  return demoRoot;
};
`);

  bundleLines.push('const __mods = Object.create(null);');
  bundleLines.push('const __cache = Object.create(null);');
  bundleLines.push(`
function __resolveId(fromId, spec) {
  if (!spec.startsWith('.')) return null;
  const baseDir = fromId.includes('/') ? fromId.slice(0, fromId.lastIndexOf('/')) : '';
  const parts = (baseDir ? baseDir + '/' + spec : spec).split('/');
  const out = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  return out.join('/');
}
function __load(id) {
  if (__cache[id]) return __cache[id].exports;
  const fn = __mods[id];
  if (!fn) throw new Error('Internal bundle module missing: ' + id);
  const mod = { exports: {} };
  __cache[id] = mod;
  fn(function(spec) {
    if (spec.startsWith('node:') || !spec.startsWith('.')) return __nativeRequire(spec);
    return __load(__resolveId(id, spec));
  }, mod, mod.exports);
  return mod.exports;
}
`);

  for (const rel of moduleFiles) {
    const body = esmToCjsBody(readText(rel), rel);
    bundleLines.push(`__mods[${JSON.stringify(rel)}] = function(__req, module, exports) {\n${body}\n};`);
  }
  bundleLines.push('__load("packages/cli/bin/wxa-runner.js");');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minideck-sea-'));
  try {
    const mainJs = path.join(tmpDir, 'minideck-sea-entry.cjs');
    const seaConfig = path.join(tmpDir, 'sea-config.json');
    fs.writeFileSync(mainJs, bundleLines.join('\n'), 'utf-8');
    fs.writeFileSync(
      seaConfig,
      JSON.stringify(
        {
          main: mainJs,
          output: outputExe,
          disableExperimentalSEAWarning: true,
        },
        null,
        2
      ),
      'utf-8'
    );

    execFileSync(process.execPath, [`--build-sea=${seaConfig}`], { stdio: 'inherit' });
    if (process.platform !== 'win32') {
      fs.chmodSync(outputExe, 0o755);
    }
    return outputExe;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 复制公共源码并按系统生成独立干净的发行目录，避免不同系统启动脚本混杂。
 */
function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('dist')) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function stageOsBundle(stageRoot, osKind) {
  const folder = path.join(stageRoot, `minideck-${VERSION}-${osKind}`);
  fs.mkdirSync(folder, { recursive: true });

  const commonFiles = ['package.json', 'README.md', 'README.en.md', 'LICENSE', 'CHANGELOG.md'];
  for (const f of commonFiles) {
    if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(folder, f));
  }
  for (const d of ['packages', 'examples', 'assets', 'docs']) {
    copyDirRecursive(path.join(ROOT, d), path.join(folder, d));
  }

  if (osKind === 'windows') {
    fs.copyFileSync(path.join(ROOT, 'start.bat'), path.join(folder, 'start.bat'));
    fs.copyFileSync(path.join(ROOT, 'build.bat'), path.join(folder, 'build.bat'));
  } else if (osKind === 'macos') {
    fs.copyFileSync(path.join(ROOT, 'start.command'), path.join(folder, 'start.command'));
  } else if (osKind === 'linux') {
    fs.copyFileSync(path.join(ROOT, 'start.sh'), path.join(folder, 'start.sh'));
  }

  return folder;
}

function createPlatformArchives() {
  const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), 'minideck-pkgs-'));
  const archives = [];
  try {
    const winDir = stageOsBundle(tmpStage, 'windows');
    const macDir = stageOsBundle(tmpStage, 'macos');
    const linDir = stageOsBundle(tmpStage, 'linux');

    const winZip = path.join(OUT_DIR, `minideck-${VERSION}-windows-portable.zip`);
    const macZip = path.join(OUT_DIR, `minideck-${VERSION}-macos-universal.zip`);
    const linTgz = path.join(OUT_DIR, `minideck-${VERSION}-linux-universal.tar.gz`);

    // Windows 10/11、macOS、Linux 均自带 bsdtar / tar（支持 -a 打包 .zip 和 -czf 打包 .tar.gz）
    execFileSync('tar', ['-a', '-cf', winZip, '-C', tmpStage, path.basename(winDir)], { stdio: 'inherit' });
    execFileSync('tar', ['-a', '-cf', macZip, '-C', tmpStage, path.basename(macDir)], { stdio: 'inherit' });
    execFileSync('tar', ['-czf', linTgz, '-C', tmpStage, path.basename(linDir)], { stdio: 'inherit' });

    archives.push(winZip, macZip, linTgz);
    return archives;
  } finally {
    fs.rmSync(tmpStage, { recursive: true, force: true });
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const produced = [];

  console.log(`[build-release] 1/2 正在编译当前平台独立可执行程序 (${process.platform}-${process.arch})...`);
  const exePath = buildNativeSingleExecutable();
  produced.push(exePath);

  if (!ONLY_BIN) {
    console.log('[build-release] 2/2 正在生成 Windows / macOS / Linux 独立系统发行包...');
    produced.push(...createPlatformArchives());
  }

  const sums = produced.map((p) => `${sha256File(p)}  ${path.basename(p)}`).join('\n') + '\n';
  const sumFile = path.join(OUT_DIR, 'SHA256SUMS.txt');
  fs.writeFileSync(sumFile, sums, 'utf-8');

  console.log('\n[build-release] 全部产物已生成：');
  for (const p of [...produced, sumFile]) {
    const sizeMb = (fs.statSync(p).size / (1024 * 1024)).toFixed(2);
    console.log(`  - ${path.basename(p)} (${sizeMb} MB)`);
  }
}

main();
