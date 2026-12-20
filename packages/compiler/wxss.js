import fs from 'node:fs';
import path from 'node:path';

/**
 * 微信小程序内置标签到浏览器渲染目标选择器的映射表。
 */
const WX_TAG_MAP = new Map([
  ['view', 'wx-view'],
  ['text', 'wx-text'],
  ['image', '.wx-image-el'],
  ['button', '.wx-button-el'],
  ['input', '.wx-input-el'],
  ['textarea', '.wx-textarea-el'],
  ['scroll-view', 'wx-scroll-view'],
  ['swiper', '.wx-swiper-el'],
  ['swiper-item', '.wx-swiper-item-el'],
  ['picker', '.wx-picker-el'],
  ['canvas', '.wx-canvas-el'],
  ['navigator', 'wx-navigator'],
  ['switch', '.wx-switch-el'],
  ['checkbox', 'wx-checkbox'],
  ['checkbox-group', 'wx-checkbox-group'],
  ['radio', 'wx-radio'],
  ['radio-group', 'wx-radio-group'],
  ['icon', 'wx-icon'],
  ['progress', 'wx-progress'],
  ['form', 'wx-form'],
  ['label', 'wx-label'],
]);

/**
 * 移除 CSS 块注释（保留引号字符串内的 /* 字面量）。
 */
function stripComments(css) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < css.length) {
    const ch = css[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < css.length) {
        out += css[++i];
      } else if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * 将 rpx 单位转换为浏览器自适应 calc 表达式。
 */
export function convertRpx(css) {
  return css.replace(/(-?\d*\.?\d+)rpx\b/gi, (_, num) => {
    const val = Number(num);
    if (val === 0) return '0px';
    return `calc(${val} * var(--wxa-rpx, 0.5px))`;
  });
}

/**
 * 将选择器中的微信内置标签转换为对应渲染选择器，page 转换为 .wxa-page-root。
 */
function transformSelector(selectorList, scopeSelector = '') {
  return selectorList
    .split(',')
    .map((part) => {
      let s = part.trim();
      if (!s) return s;

      s = s.replace(/(^|[\s>+~])page(?=$|[\s>+~.:#\[])/g, '$1.wxa-page-root');
      s = s.replace(/(^|[\s>+~])([a-z][a-z0-9-]*)(?=$|[\s>+~.:#\[])/gi, (full, prefix, tag) => {
        const lower = tag.toLowerCase();
        if (WX_TAG_MAP.has(lower)) {
          return `${prefix}${WX_TAG_MAP.get(lower)}`;
        }
        return full;
      });

      if (scopeSelector) {
        if (s.startsWith('.wxa-page-root')) {
          return `${scopeSelector}${s.slice('.wxa-page-root'.length)}`;
        }
        return `${scopeSelector} ${s}`;
      }
      return s;
    })
    .filter(Boolean)
    .join(', ');
}

/**
 * 为 CSS 规则添加可选作用域并转换选择器：
 * - 正确跳过引号内的 `{` / `}`（如 `content: "{}"`）
 * - 正确保留顶层分号结尾的 at-rule（如 `@charset "utf-8";`）
 * - 正确递归处理 `@media` / `@supports` 嵌套块
 */
function rewriteSelectors(css, scopeSelector = '') {
  let out = '';
  let i = 0;

  while (i < css.length) {
    // 跳过前导空白
    while (i < css.length && /\s/.test(css[i])) i++;
    if (i >= css.length) break;

    // 扫描 header 直到遇到引号外的 `{` 或顶层 `;`
    let headerStart = i;
    let quote = null;
    let foundOpen = -1;
    let foundSemi = -1;

    for (let k = i; k < css.length; k++) {
      const ch = css[k];
      if (quote) {
        if (ch === '\\') k++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        foundOpen = k;
        break;
      } else if (ch === ';') {
        foundSemi = k;
        break;
      }
    }

    // 顶层无花括号语句（例如 @charset "utf-8"; 或 @namespace ...;）
    if (foundSemi !== -1 && (foundOpen === -1 || foundSemi < foundOpen)) {
      const stmt = css.slice(headerStart, foundSemi + 1).trim();
      if (stmt) out += `${stmt}\n`;
      i = foundSemi + 1;
      continue;
    }

    if (foundOpen === -1) {
      const rest = css.slice(headerStart).trim();
      if (rest) out += `${rest}\n`;
      break;
    }

    const header = css.slice(headerStart, foundOpen).trim();

    // 找到匹配的 `}`，同样忽略引号内的花括号
    let depth = 1;
    let j = foundOpen + 1;
    quote = null;
    while (j < css.length && depth > 0) {
      const ch = css[j];
      if (quote) {
        if (ch === '\\') j++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
      }
      j++;
    }
    const body = css.slice(foundOpen + 1, depth === 0 ? j - 1 : j);

    if (header.startsWith('@media') || header.startsWith('@supports') || header.startsWith('@container')) {
      out += `${header} {\n${rewriteSelectors(body, scopeSelector)}\n}\n`;
    } else if (header.startsWith('@keyframes') || header.startsWith('@-webkit-keyframes') || header.startsWith('@font-face')) {
      out += `${header} {${body}}\n`;
    } else if (header) {
      const transformed = transformSelector(header, scopeSelector);
      out += `${transformed} {${body}}\n`;
    }

    i = j;
  }

  return out;
}

/**
 * 递归展开 @import 语句并编译 WXSS 为浏览器可用 CSS。
 */
export function compileWxss(source, options = {}) {
  const {
    filePath = '',
    projectRoot = '',
    scopeSelector = '',
    _visited = new Set(),
  } = options;

  let css = stripComments(String(source || ''));

  css = css.replace(/@import\s+["']([^"']+)["']\s*;/g, (_, importTarget) => {
    if (!filePath && !projectRoot) return '';
    const baseDir = filePath ? path.dirname(filePath) : projectRoot;
    const candidate = importTarget.startsWith('/')
      ? path.join(projectRoot || baseDir, importTarget.slice(1))
      : path.resolve(baseDir, importTarget);
    const fullPath = candidate.endsWith('.wxss') ? candidate : `${candidate}.wxss`;

    if (_visited.has(fullPath) || !fs.existsSync(fullPath)) {
      return `/* 未找到或循环引用: ${importTarget} */`;
    }
    _visited.add(fullPath);
    const importedSource = fs.readFileSync(fullPath, 'utf-8');
    return compileWxss(importedSource, {
      filePath: fullPath,
      projectRoot,
      scopeSelector: '',
      _visited,
    }).css;
  });

  css = convertRpx(css);
  css = rewriteSelectors(css, scopeSelector);

  return {
    path: filePath,
    css: css.trim(),
  };
}
