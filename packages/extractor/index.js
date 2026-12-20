import fs from 'node:fs';
import path from 'node:path';

/**
 * 基础库与运行时适配器探测模块。
 * 本复原版默认使用纯开源自研浏览器双线程运行时（builtin），
 * 不下载、不逆向、不内置任何受版权保护的第三方基础库。
 * 如果开发者本地已合法安装基础库或工具链，可通过环境变量 WXA_BASE_LIB_DIR 显式指定路径。
 */
export function resolveRuntimeAdapter(options = {}) {
  const customBaseLibDir = options.baseLibDir || process.env.WXA_BASE_LIB_DIR || '';

  if (customBaseLibDir) {
    const resolved = path.resolve(customBaseLibDir);
    if (fs.existsSync(resolved)) {
      const files = fs.readdirSync(resolved).filter((f) => f.endsWith('.js') || f.endsWith('.wxvpkg'));
      return {
        mode: 'custom',
        label: '自定义本地基础库目录',
        baseLibDir: resolved,
        detectedFiles: files,
        usesOfficialBinaries: false,
      };
    }
  }

  return {
    mode: 'builtin-opensource',
    label: 'WXA Runner 内置开源双线程运行时',
    baseLibDir: null,
    detectedFiles: [],
    usesOfficialBinaries: false,
  };
}
