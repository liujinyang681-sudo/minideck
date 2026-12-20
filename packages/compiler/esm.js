/**
 * 零依赖轻量 ESM (import / export) -> CommonJS 转译器。
 * 在转译前使用词法扫描屏蔽注释与字符串字面量，避免误替换字符串/注释中的关键词，
 * 足以兼容现代原生小程序源码与 miniprogram_npm 生态模块（如 Vant Weapp / TDesign 等）。
 */

const PLACEHOLDER_PREFIX = '__MINIDECK_TOK_';

/**
 * 保护源码中的注释与字符串（单引号、双引号、模板字符串），替换为占位符。
 * @param {string} code
 */
function maskStringsAndComments(code) {
  const tokens = [];
  let out = '';
  let i = 0;
  const n = code.length;

  const pushToken = (raw) => {
    const id = `${PLACEHOLDER_PREFIX}${tokens.length}__`;
    tokens.push(raw);
    return id;
  };

  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];

    // 单行注释
    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < n && code[i] !== '\n') i++;
      out += pushToken(code.slice(start, i));
      continue;
    }

    // 多行注释
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      out += pushToken(code.slice(start, i));
      continue;
    }

    // 单引号 / 双引号字符串
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i++;
      while (i < n) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === quote || code[i] === '\n') {
          if (code[i] === quote) i++;
          break;
        }
        i++;
      }
      out += pushToken(code.slice(start, i));
      continue;
    }

    // 模板字符串（简单扫描，支持转义）
    if (ch === '`') {
      const start = i;
      i++;
      while (i < n) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === '`') {
          i++;
          break;
        }
        i++;
      }
      out += pushToken(code.slice(start, i));
      continue;
    }

    out += ch;
    i++;
  }

  return { masked: out, tokens };
}

function unmask(code, tokens) {
  return code.replace(/__MINIDECK_TOK_(\d+)__/g, (_, idx) => tokens[Number(idx)] ?? '');
}

function parseNamedBindings(spec) {
  return spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const m = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (m) return { imported: m[1], local: m[2] };
      return { imported: part, local: part };
    });
}

/**
 * 将包含 ES Module 语法的代码转换为 CommonJS 代码。
 * @param {string} source
 * @returns {string}
 */
export function transpileEsmToCjs(source) {
  const code = String(source || '');
  if (!/\b(?:import|export)\b/.test(code)) {
    return code;
  }

  const { masked, tokens } = maskStringsAndComments(code);
  let seq = 0;
  let hasExport = false;
  const deferredExports = [];
  let result = masked;

  const nextVar = () => `__esm_${seq++}`;

  // 1. import 'side-effect'
  result = result.replace(
    /(^|[;\n])[ \t]*import[ \t]+(__MINIDECK_TOK_\d+__)[ \t]*;?/g,
    (_, lead, strTok) => `${lead}require(${strTok});`
  );

  // 2. import * as ns from 'mod'
  result = result.replace(
    /(^|[;\n])[ \t]*import[ \t]+\*[ \t]+as[ \t]+([A-Za-z_$][\w$]*)[ \t]+from[ \t]+(__MINIDECK_TOK_\d+__)[ \t]*;?/g,
    (_, lead, ns, strTok) => `${lead}var ${ns} = require(${strTok});`
  );

  // 3. import def, { a, b as c } from 'mod'
  result = result.replace(
    /(^|[;\n])[ \t]*import[ \t]+([A-Za-z_$][\w$]*)[ \t]*,[ \t]*\{([\s\S]*?)\}[ \t]+from[ \t]+(__MINIDECK_TOK_\d+__)[ \t]*;?/g,
    (_, lead, defName, spec, strTok) => {
      const tmp = nextVar();
      const binds = parseNamedBindings(spec)
        .map((b) => `var ${b.local} = ${tmp}.${b.imported};`)
        .join(' ');
      return `${lead}var ${tmp} = require(${strTok}); var ${defName} = (${tmp} && ${tmp}.__esModule) ? ${tmp}.default : ${tmp}; ${binds}`;
    }
  );

  // 4. import { a, b as c } from 'mod'
  result = result.replace(
    /(^|[;\n])[ \t]*import[ \t]*\{([\s\S]*?)\}[ \t]+from[ \t]+(__MINIDECK_TOK_\d+__)[ \t]*;?/g,
    (_, lead, spec, strTok) => {
      const tmp = nextVar();
      const binds = parseNamedBindings(spec)
        .map((b) => `var ${b.local} = ${tmp}.${b.imported};`)
        .join(' ');
      return `${lead}var ${tmp} = require(${strTok}); ${binds}`;
    }
  );

  // 5. import def from 'mod'
  result = result.replace(
    /(^|[;\n])[ \t]*import[ \t]+([A-Za-z_$][\w$]*)[ \t]+from[ \t]+(__MINIDECK_TOK_\d+__)[ \t]*;?/g,
    (_, lead, defName, strTok) => {
      const tmp = nextVar();
      return `${lead}var ${tmp} = require(${strTok}); var ${defName} = (${tmp} && ${tmp}.__esModule) ? ${tmp}.default : ${tmp};`;
    }
  );

  // 6. export * from 'mod'
  result = result.replace(
    /(^|[;\n])[ \t]*export[ \t]+\*[ \t]+from[ \t]+(__MINIDECK_TOK_\d+__)[ \t]*;?/g,
    (_, lead, strTok) => {
      hasExport = true;
      const tmp = nextVar();
      return `${lead}var ${tmp} = require(${strTok}); Object.keys(${tmp}).forEach(function(k){ if(k !== "default" && k !== "__esModule") exports[k] = ${tmp}[k]; });`;
    }
  );

  // 7. export { a, b as c } from 'mod'
  result = result.replace(
    /(^|[;\n])[ \t]*export[ \t]*\{([\s\S]*?)\}[ \t]+from[ \t]+(__MINIDECK_TOK_\d+__)[ \t]*;?/g,
    (_, lead, spec, strTok) => {
      hasExport = true;
      const tmp = nextVar();
      const assigns = parseNamedBindings(spec)
        .map((b) => `exports.${b.local} = ${tmp}.${b.imported};`)
        .join(' ');
      return `${lead}var ${tmp} = require(${strTok}); ${assigns}`;
    }
  );

  // 8. export default ...
  result = result.replace(
    /(^|[;\n])[ \t]*export[ \t]+default[ \t]+/g,
    (_, lead) => {
      hasExport = true;
      return `${lead}exports.default = `;
    }
  );

  // 9. export async function name / export function name / export class name
  result = result.replace(
    /(^|[;\n])[ \t]*export[ \t]+(async[ \t]+function|function|class)[ \t]+([A-Za-z_$][\w$]*)/g,
    (_, lead, kind, name) => {
      hasExport = true;
      deferredExports.push({ local: name, exported: name });
      return `${lead}${kind} ${name}`;
    }
  );

  // 10. export const/let/var name = ...
  result = result.replace(
    /(^|[;\n])[ \t]*export[ \t]+(const|let|var)[ \t]+([A-Za-z_$][\w$]*)/g,
    (_, lead, kind, name) => {
      hasExport = true;
      deferredExports.push({ local: name, exported: name });
      return `${lead}${kind} ${name}`;
    }
  );

  // 11. export { a, b as c }
  result = result.replace(
    /(^|[;\n])[ \t]*export[ \t]*\{([\s\S]*?)\}[ \t]*;?/g,
    (_, lead, spec) => {
      hasExport = true;
      const assigns = parseNamedBindings(spec)
        .map((b) => `exports.${b.local} = ${b.imported};`)
        .join(' ');
      return `${lead}${assigns}`;
    }
  );

  let finalCode = unmask(result, tokens);
  if (hasExport) {
    const header = 'Object.defineProperty(exports, "__esModule", { value: true });\n';
    const footer = deferredExports.length
      ? '\n' + deferredExports.map((e) => `exports.${e.exported} = ${e.local};`).join('\n')
      : '';
    finalCode = header + finalCode + footer;
  }

  return finalCode;
}
