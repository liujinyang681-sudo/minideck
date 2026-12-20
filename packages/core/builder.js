import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileProject, bundleJsModules } from '../compiler/index.js';
import { resolveRuntimeAdapter } from '../extractor/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const RUNTIME_DIR = path.join(__dirname, 'runtime');

/**
 * 递归复制项目中的静态资源文件（图片、字体等）到构建输出目录。
 */
function copyStaticAssets(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('dist')) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyStaticAssets(srcPath, destPath);
    } else if (!/\.(wxml|wxss|js|json|ts|md)$/i.test(entry.name)) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * 构建完整可独立部署的纯静态浏览器版小程序站点（可直接部署到 Nginx / Vercel / GitHub Pages）。
 * @param {string} projectDir
 * @param {string} outDir
 */
export function buildStaticProject(projectDir, outDir) {
  const absProject = path.resolve(projectDir);
  const targetDir = path.resolve(outDir);

  // 防止误把构建目录设为磁盘根目录或覆盖项目根目录本身
  if (targetDir === path.dirname(targetDir) || targetDir === absProject) {
    throw new Error(`不安全的输出目录: ${targetDir}，请指定独立子目录（如 dist-wxa）`);
  }

  const compiled = compileProject(absProject);
  const bundledJs = bundleJsModules(compiled.jsModules, compiled.setupCode);
  const wxaDir = path.join(targetDir, '__wxa__');
  const runtimeOutDir = path.join(wxaDir, 'runtime');
  const filesOutDir = path.join(wxaDir, 'file');

  fs.mkdirSync(runtimeOutDir, { recursive: true });
  fs.mkdirSync(filesOutDir, { recursive: true });

  const { jsModules, setupCode, ...publicManifest } = compiled;
  const manifestJson = JSON.stringify(
    {
      ...publicManifest,
      projectName: path.basename(absProject),
      adapter: resolveRuntimeAdapter(),
      staticBuild: true,
    },
    null,
    2
  );

  const embedded = globalThis.__MINIDECK_EMBEDDED_RUNTIME__;
  if (embedded) {
    fs.writeFileSync(path.join(targetDir, 'index.html'), embedded['shell.html'], 'utf-8');
    fs.writeFileSync(path.join(wxaDir, 'service.html'), embedded['service.html'], 'utf-8');
    fs.writeFileSync(path.join(wxaDir, 'webview.html'), embedded['webview.html'], 'utf-8');
    for (const [name, content] of Object.entries(embedded)) {
      if (name.endsWith('.js') || name.endsWith('.css') || name.endsWith('.json')) {
        fs.writeFileSync(path.join(runtimeOutDir, name), content, 'utf-8');
      }
    }
  } else {
    fs.copyFileSync(path.join(RUNTIME_DIR, 'shell.html'), path.join(targetDir, 'index.html'));
    fs.copyFileSync(path.join(RUNTIME_DIR, 'service.html'), path.join(wxaDir, 'service.html'));
    fs.copyFileSync(path.join(RUNTIME_DIR, 'webview.html'), path.join(wxaDir, 'webview.html'));

    for (const name of fs.readdirSync(RUNTIME_DIR)) {
      if (name.endsWith('.js') || name.endsWith('.css') || name.endsWith('.json')) {
        fs.copyFileSync(path.join(RUNTIME_DIR, name), path.join(runtimeOutDir, name));
      }
    }
  }

  fs.writeFileSync(path.join(wxaDir, 'manifest.json'), manifestJson, 'utf-8');
  fs.writeFileSync(path.join(wxaDir, 'bundle.js'), bundledJs, 'utf-8');
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), manifestJson, 'utf-8');
  fs.writeFileSync(path.join(targetDir, 'bundle.js'), bundledJs, 'utf-8');

  copyStaticAssets(absProject, filesOutDir);

  return {
    outDir: targetDir,
    pages: compiled.pageRoutes.length,
    components: Object.keys(compiled.components).length,
    jsModules: compiled.jsModules.length,
    staticSite: true,
  };
}
