#!/usr/bin/env node
/**
 * MiniDeck 双版本（Studio 代码编辑版 + Preview 仅预览版）同步发布打包器。
 * 两套版本共享同一套底层内核，每次构建自动同步生成全平台独立发行包到 dist-release/：
 *   - minideck-studio-<ver>-<os>-<arch>[.exe]   (Studio 单文件免 Node.js 版)
 *   - minideck-preview-<ver>-<os>-<arch>[.exe]  (Preview 仅预览单文件免 Node.js 版)
 *   - minideck-{studio,preview}-<ver>-windows-portable.zip
 *   - minideck-{studio,preview}-<ver>-macos-universal.zip
 *   - minideck-{studio,preview}-<ver>-linux-universal.tar.gz
 *   - SHA256SUMS.txt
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
const EDITIONS = ['studio', 'preview'];

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

function collectFilesMap(dirAbs, relBase = '', out = {}) {
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('dist')) continue;
    const full = path.join(dirAbs, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) collectFilesMap(full, rel, out);
    else out[rel] = fs.readFileSync(full, 'utf-8');
  }
  return out;
}

function esmToCjsBody(code) {
  let out = code.replace(/^#!.*\r?\n/, '');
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

  out = out.replace(/^export\s*\{([\s\S]*?)\}\s*from\s+['"]([^'"]+)['"];?\s*$/gm, (_, names, spec) => {
    const items = names.split(',').map((s) => s.trim()).filter(Boolean);
    const tmpVar = '__re_' + Math.random().toString(36).slice(2, 7);
    const lines = [`const ${tmpVar} = __req("${spec}");`];
    for (const item of items) {
      const [orig, alias] = item.split(/\s+as\s+/).map((x) => x.trim());
      lines.push(`exports.${alias || orig} = ${tmpVar}.${orig};`);
    }
    return lines.join('\n');
  });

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

  out = out.replace(/^export\s+(async\s+)?function\s+(\w+)/gm, '$1function $2');
  const fnNames = [...code.matchAll(/^export\s+(?:async\s+)?function\s+(\w+)/gm)].map((m) => m[1]);
  const constNames = [...code.matchAll(/^export\s+(?:const|let|var)\s+(\w+)/gm)].map((m) => m[1]);
  out = out.replace(/^export\s+(const|let|var)\s+(\w+)/gm, '$1 $2');
  out = out.replace(/import\.meta\.url/g, '__nativeRequire("node:url").pathToFileURL(process.execPath).href');

  for (const name of [...fnNames, ...constNames]) {
    out += `\nexports.${name} = ${name};`;
  }
  return out;
}

function buildNativeSingleExecutable(edition) {
  const platformName =
    process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
  const ext = process.platform === 'win32' ? '.exe' : '';
  const binName = `minideck-${edition}-${VERSION}-${platformName}-${process.arch}${ext}`;
  const outputExe = path.join(OUT_DIR, binName);

  const moduleFiles = [
    'packages/compiler/esm.js',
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
  bundleLines.push(`globalThis.__MINIDECK_FIXED_EDITION__ = ${JSON.stringify(edition)};`);
  bundleLines.push(`globalThis.__MINIDECK_EMBEDDED_RUNTIME__ = ${JSON.stringify(runtimeFiles)};`);
  bundleLines.push(`const __EMBEDDED_DEMO__ = ${JSON.stringify(demoFiles)};`);
  bundleLines.push(`
globalThis.__MINIDECK_ENSURE_DEMO_DIR__ = function() {
  const demoRoot = __path.join(__os.tmpdir(), 'minideck-${edition}-demo-${VERSION}');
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
    const body = esmToCjsBody(readText(rel));
    bundleLines.push(`__mods[${JSON.stringify(rel)}] = function(__req, module, exports) {\n${body}\n};`);
  }
  bundleLines.push('__load("packages/cli/bin/wxa-runner.js");');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `minideck-sea-${edition}-`));
  try {
    const mainJs = path.join(tmpDir, 'entry.cjs');
    const seaConfig = path.join(tmpDir, 'sea-config.json');
    fs.writeFileSync(mainJs, bundleLines.join('\n'), 'utf-8');
    fs.writeFileSync(
      seaConfig,
      JSON.stringify({ main: mainJs, output: outputExe, disableExperimentalSEAWarning: true }, null, 2),
      'utf-8'
    );
    execFileSync(process.execPath, [`--build-sea=${seaConfig}`], { stdio: 'inherit' });
    if (process.platform !== 'win32') fs.chmodSync(outputExe, 0o755);
    return outputExe;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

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

function stageOsBundle(stageRoot, edition, osKind) {
  const folder = path.join(stageRoot, `minideck-${edition}-${VERSION}-${osKind}`);
  fs.mkdirSync(folder, { recursive: true });

  for (const f of ['package.json', 'README.md', 'README.en.md', 'SECURITY.md', 'LICENSE', 'CHANGELOG.md']) {
    if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(folder, f));
  }
  for (const d of ['packages', 'examples', 'assets', 'docs']) {
    copyDirRecursive(path.join(ROOT, d), path.join(folder, d));
  }

  const isPreview = edition === 'preview';
  if (osKind === 'windows') {
    fs.copyFileSync(
      path.join(ROOT, isPreview ? 'start-preview.bat' : 'start.bat'),
      path.join(folder, 'start.bat')
    );
    fs.copyFileSync(path.join(ROOT, 'build.bat'), path.join(folder, 'build.bat'));
  } else if (osKind === 'macos') {
    fs.copyFileSync(
      path.join(ROOT, isPreview ? 'start-preview.command' : 'start.command'),
      path.join(folder, 'start.command')
    );
  } else if (osKind === 'linux') {
    fs.copyFileSync(
      path.join(ROOT, isPreview ? 'start-preview.sh' : 'start.sh'),
      path.join(folder, 'start.sh')
    );
  }
  return folder;
}

function createPlatformArchives(edition) {
  const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), `minideck-pkgs-${edition}-`));
  try {
    const winDir = stageOsBundle(tmpStage, edition, 'windows');
    const macDir = stageOsBundle(tmpStage, edition, 'macos');
    const linDir = stageOsBundle(tmpStage, edition, 'linux');

    const winZip = path.join(OUT_DIR, `minideck-${edition}-${VERSION}-windows-portable.zip`);
    const macZip = path.join(OUT_DIR, `minideck-${edition}-${VERSION}-macos-universal.zip`);
    const linTgz = path.join(OUT_DIR, `minideck-${edition}-${VERSION}-linux-universal.tar.gz`);

    execFileSync('tar', ['-a', '-cf', winZip, '-C', tmpStage, path.basename(winDir)], { stdio: 'inherit' });
    execFileSync('tar', ['-a', '-cf', macZip, '-C', tmpStage, path.basename(macDir)], { stdio: 'inherit' });
    execFileSync('tar', ['-czf', linTgz, '-C', tmpStage, path.basename(linDir)], { stdio: 'inherit' });
    return [winZip, macZip, linTgz];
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

  for (const edition of EDITIONS) {
    console.log(`[build-release] 正在编译 ${edition.toUpperCase()} 版独立可执行程序 (${process.platform}-${process.arch})...`);
    produced.push(buildNativeSingleExecutable(edition));
    if (!ONLY_BIN) {
      console.log(`[build-release] 正在生成 ${edition.toUpperCase()} 版 Windows / macOS / Linux 独立发行包...`);
      produced.push(...createPlatformArchives(edition));
    }
  }

  const sums = produced.map((p) => `${sha256File(p)}  ${path.basename(p)}`).join('\n') + '\n';
  const sumFile = path.join(OUT_DIR, 'SHA256SUMS.txt');
  fs.writeFileSync(sumFile, sums, 'utf-8');

  console.log('\n[build-release] 双版本全部产物已同步生成：');
  for (const p of [...produced, sumFile]) {
    const sizeMb = (fs.statSync(p).size / (1024 * 1024)).toFixed(2);
    console.log(`  - ${path.basename(p)} (${sizeMb} MB)`);
  }
}

main();
