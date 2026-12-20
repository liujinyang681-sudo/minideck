import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * 严格校验目标路径是否位于 rootDir 内部，防止同前缀目录绕过（如 app vs app-secret）和 .. 路径穿越。
 * @param {string} rootDir
 * @param {string} targetRelPath
 * @returns {string | null} 安全绝对路径，不合法时返回 null
 */
export function resolveSafeSubPath(rootDir, targetRelPath) {
  const absRoot = path.resolve(rootDir);
  const cleaned = String(targetRelPath || '').replace(/^[/\\]+/, '');
  const candidate = path.resolve(absRoot, cleaned);
  const rel = path.relative(absRoot, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return candidate;
}

/**
 * 获取本地磁盘根目录/盘符列表。
 */
export function getFilesystemRoots() {
  if (process.platform === 'win32') {
    const roots = [];
    for (let code = 65; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`;
      try {
        if (fs.existsSync(drive)) roots.push(drive);
      } catch (_) {}
    }
    return roots;
  }
  return ['/', os.homedir()];
}

/**
 * 列出指定目录下的子文件夹，并自动置顶标记含 app.json 的小程序目录。
 * @param {string} targetDir
 */
export function listDirectoryEntries(targetDir) {
  const resolved = targetDir ? path.resolve(targetDir) : process.cwd();
  if (!fs.existsSync(resolved)) {
    throw new Error(`目录不存在: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`路径不是目录: ${resolved}`);
  }

  const parent = path.dirname(resolved);
  let rawEntries = [];
  try {
    rawEntries = fs.readdirSync(resolved, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无权限读取目录: ${err.message}`);
  }

  const directories = [];
  for (const entry of rawEntries) {
    if (!entry.isDirectory()) continue;
    if (
      entry.name.startsWith('.') ||
      entry.name === 'node_modules' ||
      entry.name === '$RECYCLE.BIN' ||
      entry.name === 'System Volume Information'
    ) {
      continue;
    }
    const full = path.join(resolved, entry.name);
    let isMiniProgram = false;
    try {
      isMiniProgram = fs.existsSync(path.join(full, 'app.json'));
    } catch (_) {}
    directories.push({ name: entry.name, path: full, isMiniProgram });
  }

  directories.sort((a, b) => {
    if (a.isMiniProgram !== b.isMiniProgram) return a.isMiniProgram ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  return {
    current: resolved,
    parent: parent !== resolved ? parent : null,
    isMiniProgram: fs.existsSync(path.join(resolved, 'app.json')),
    roots: getFilesystemRoots(),
    directories,
  };
}

/**
 * 扫描当前项目的轻量级文件树（限制最大深度与单目录文件数，防止超大目录卡死）。
 */
export function buildProjectFileTree(rootDir, relBase = '', depth = 0) {
  if (depth > 6 || !fs.existsSync(rootDir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (_) {
    return [];
  }

  const result = [];
  for (const entry of entries.slice(0, 300)) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('dist')) continue;
    const full = path.join(rootDir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      result.push({
        type: 'dir',
        name: entry.name,
        path: rel,
        children: buildProjectFileTree(full, rel, depth + 1),
      });
    } else {
      result.push({
        type: 'file',
        name: entry.name,
        path: rel,
        ext: path.extname(entry.name).toLowerCase(),
      });
    }
  }

  result.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return result;
}

/**
 * 呼出操作系统原生“选择文件夹”对话框（Windows / macOS）。
 */
export function pickNativeFolderDialog(initialDir = '') {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      const safeInitial = String(initialDir || '').replace(/'/g, "''");
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$dlg.Description = "选择包含 app.json 的微信小程序项目目录"',
        '$dlg.ShowNewFolderButton = $false',
        safeInitial ? `$dlg.SelectedPath = '${safeInitial}'` : '',
        '$top = New-Object System.Windows.Forms.Form',
        '$top.TopMost = $true',
        'if ($dlg.ShowDialog($top) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
      ]
        .filter(Boolean)
        .join('; ');
      execFile(
        'powershell.exe',
        ['-NoProfile', '-STA', '-Command', psScript],
        { timeout: 120000 },
        (err, stdout) => {
          if (err) return reject(err);
          resolve(String(stdout || '').trim());
        }
      );
      return;
    }
    if (process.platform === 'darwin') {
      execFile(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "选择微信小程序项目目录")'],
        { timeout: 120000 },
        (err, stdout) => {
          if (err) return resolve('');
          resolve(String(stdout || '').trim());
        }
      );
      return;
    }
    reject(new Error('当前操作系统不支持原生弹窗，请使用内置目录浏览器选择文件夹'));
  });
}
