/**
 * WXML 模板解析与编译模块（对应原架构中 wcc 的开源自研实现）。
 * 将 .wxml 解析为结构化 AST，并在编译期提取文本/属性中的 Mustache 插值与事件绑定，
 * 供视图层运行时（webview）执行响应式渲染与精细化热更新。
 */

const VOID_TAGS = new Set(['input', 'image', 'icon', 'progress', 'br', 'hr', 'import', 'include']);

/**
 * 将包含 {{ ... }} 的字符串拆分为静态文本和表达式片段数组。
 * @param {string} raw
 * @returns {Array<{type: 'text'|'expr', value: string}>}
 */
export function tokenizeMustache(raw) {
  const parts = [];
  let cursor = 0;

  while (cursor < raw.length) {
    const start = raw.indexOf('{{', cursor);
    if (start === -1) {
      const tail = raw.slice(cursor);
      if (tail) parts.push({ type: 'text', value: tail });
      break;
    }
    if (start > cursor) {
      parts.push({ type: 'text', value: raw.slice(cursor, start) });
    }
    const end = raw.indexOf('}}', start + 2);
    if (end === -1) {
      parts.push({ type: 'text', value: raw.slice(start) });
      break;
    }
    const expr = raw.slice(start + 2, end).trim();
    parts.push({ type: 'expr', value: expr });
    cursor = end + 2;
  }

  return parts;
}

/**
 * 解码常见 HTML 实体。
 * @param {string} str
 */
function decodeEntities(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, '\u00a0')
    .replace(/&amp;/g, '&');
}

/**
 * 解析开始标签中的属性字符串。
 * @param {string} attrSource
 */
function parseAttributes(attrSource) {
  const attrs = {};
  const directives = {};
  const events = {};
  const dataset = {};

  const attrRegex = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+)))?/g;
  let match;

  while ((match = attrRegex.exec(attrSource)) !== null) {
    const rawName = match[1];
    const hasValue = match[2] !== undefined || match[3] !== undefined || match[4] !== undefined;
    const rawValue = hasValue ? decodeEntities(match[2] ?? match[3] ?? match[4] ?? '') : true;

    // 微信指令：wx:if, wx:elif, wx:else, wx:for, wx:for-item, wx:for-index, wx:key
    if (rawName.startsWith('wx:')) {
      directives[rawName.slice(3)] = rawValue === true ? true : String(rawValue);
      continue;
    }

    // 事件绑定：bindtap, bind:tap, catchtap, catch:tap, mut-bind:tap
    const eventMatch = rawName.match(/^(bind|catch|capture-bind|capture-catch):?([a-zA-Z0-9_-]+)$/);
    if (eventMatch) {
      const mode = eventMatch[1];
      const eventName = eventMatch[2].toLowerCase();
      events[eventName] = {
        mode,
        catch: mode === 'catch' || mode === 'capture-catch',
        handler: String(rawValue),
      };
      continue;
    }

    // data-* 数据属性
    if (rawName.startsWith('data-')) {
      const key = rawName
        .slice(5)
        .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      dataset[key] = rawValue === true ? '' : tokenizeMustache(String(rawValue));
      continue;
    }

    attrs[rawName] = rawValue === true ? true : tokenizeMustache(String(rawValue));
  }

  return { attrs, directives, events, dataset };
}

/**
 * 解析 WXML 字符串为 AST 节点数组。
 * @param {string} source
 * @returns {Array<object>}
 */
export function parseWxml(source) {
  const input = String(source || '');
  const root = { type: 'root', children: [] };
  const stack = [root];
  let cursor = 0;

  while (cursor < input.length) {
    const nextTag = input.indexOf('<', cursor);
    if (nextTag === -1) {
      const text = input.slice(cursor);
      if (text.trim()) {
        stack[stack.length - 1].children.push({
          type: 'text',
          parts: tokenizeMustache(decodeEntities(text)),
        });
      }
      break;
    }

    // 收集标签前的文本
    if (nextTag > cursor) {
      const text = input.slice(cursor, nextTag);
      if (text.trim()) {
        stack[stack.length - 1].children.push({
          type: 'text',
          parts: tokenizeMustache(decodeEntities(text)),
        });
      }
    }

    // 注释 <!-- ... -->
    if (input.startsWith('<!--', nextTag)) {
      const commentEnd = input.indexOf('-->', nextTag + 4);
      cursor = commentEnd === -1 ? input.length : commentEnd + 3;
      continue;
    }

    // 结束标签 </tag>
    if (input[nextTag + 1] === '/') {
      const closeEnd = input.indexOf('>', nextTag + 2);
      if (closeEnd === -1) break;
      const closeTag = input.slice(nextTag + 2, closeEnd).trim().toLowerCase();
      while (stack.length > 1) {
        const popped = stack.pop();
        if (popped.tag === closeTag) break;
      }
      cursor = closeEnd + 1;
      continue;
    }

    // 开始标签 <tag ...>
    let tagEnd = -1;
    let quote = null;
    for (let i = nextTag + 1; i < input.length; i++) {
      const ch = input[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        tagEnd = i;
        break;
      }
    }
    if (tagEnd === -1) break;

    let inner = input.slice(nextTag + 1, tagEnd).trim();
    const selfClosing = inner.endsWith('/');
    if (selfClosing) {
      inner = inner.slice(0, -1).trim();
    }

    const nameMatch = inner.match(/^([^\s/]+)/);
    if (!nameMatch) {
      cursor = tagEnd + 1;
      continue;
    }

    const tag = nameMatch[1].toLowerCase();
    const attrSource = inner.slice(nameMatch[0].length);
    const { attrs, directives, events, dataset } = parseAttributes(attrSource);

    // 特殊处理 <wxs ...>原始 JS 代码</wxs>，避免代码中的 < > 被当作 WXML 标签解析
    if (tag === 'wxs' && !selfClosing) {
      const wxsCloseIdx = input.indexOf('</wxs>', tagEnd + 1);
      const rawCode = wxsCloseIdx === -1 ? input.slice(tagEnd + 1) : input.slice(tagEnd + 1, wxsCloseIdx);
      stack[stack.length - 1].children.push({
        type: 'element',
        tag: 'wxs',
        attrs,
        directives,
        events,
        dataset,
        rawContent: rawCode,
        children: [],
      });
      cursor = wxsCloseIdx === -1 ? input.length : wxsCloseIdx + 6;
      continue;
    }

    const node = {
      type: 'element',
      tag,
      attrs,
      directives,
      events,
      dataset,
      children: [],
    };

    stack[stack.length - 1].children.push(node);

    if (!selfClosing && !VOID_TAGS.has(tag)) {
      stack.push(node);
    }

    cursor = tagEnd + 1;
  }

  return root.children;
}

function extractStaticAttr(attrVal) {
  if (typeof attrVal === 'string') return attrVal;
  if (Array.isArray(attrVal)) return attrVal.map((p) => p.value).join('');
  return '';
}

/**
 * 编译 WXML 源文件，支持：
 * - <template name="..."> 模板提取
 * - <import src="..." /> 跨文件模板导入（自动防循环引用）
 * - <include src="..." /> 跨文件任意层级片段内联展开（自动防循环引用）
 * - <wxs module="..."> 内联与外链 WXS 提取
 * @param {string} source
 * @param {string} filePath
 * @param {object} [options]
 * @param {function} [options.readWxsFile] 外链 .wxs 读取回调 (src, fromFile) => string
 * @param {function} [options.readWxmlFile] 跨文件 .wxml 读取回调 (src, fromFile) => { path, content } | string | null
 * @param {Set<string>} [options._visited] 内部循环引用防护集合
 */
export function compileWxml(source, filePath = '', options = {}) {
  const visited = options._visited || new Set();
  const currentKey = filePath || '<inline>';
  const nextVisited = new Set(visited);
  nextVisited.add(currentKey);

  const ast = parseWxml(source);
  const templates = {};
  const wxsModules = [];

  const loadExternalWxml = (src) => {
    if (!src || typeof options.readWxmlFile !== 'function') return null;
    const loaded = options.readWxmlFile(src, filePath);
    if (!loaded) return null;
    if (typeof loaded === 'string') {
      return { path: src, content: loaded };
    }
    if (loaded && typeof loaded.content === 'string') {
      return { path: loaded.path || src, content: loaded.content };
    }
    return null;
  };

  /**
   * 递归展开 AST 中的 <include>、提取任意层级的 <template name> / <import> / <wxs>。
   */
  const walkNodes = (nodes) => {
    const out = [];
    for (const node of nodes) {
      if (node.type !== 'element') {
        out.push(node);
        continue;
      }
      if (node.tag === 'template' && node.attrs.name) {
        const tplName = extractStaticAttr(node.attrs.name);
        templates[tplName] = walkNodes(node.children || []);
        continue;
      }
      if (node.tag === 'wxs') {
        const modName = extractStaticAttr(node.attrs.module);
        const src = extractStaticAttr(node.attrs.src);
        let code = node.rawContent || '';
        if (src && typeof options.readWxsFile === 'function') {
          code = options.readWxsFile(src, filePath) || '';
        }
        if (modName && code) {
          wxsModules.push({ module: modName, src: src || '', code });
        }
        continue;
      }
      if (node.tag === 'import') {
        const src = extractStaticAttr(node.attrs.src);
        const ext = loadExternalWxml(src);
        if (ext && !nextVisited.has(ext.path)) {
          const imported = compileWxml(ext.content, ext.path, {
            ...options,
            _visited: nextVisited,
          });
          Object.assign(templates, imported.templates);
        }
        continue;
      }
      if (node.tag === 'include') {
        const src = extractStaticAttr(node.attrs.src);
        const ext = loadExternalWxml(src);
        if (ext && !nextVisited.has(ext.path)) {
          const included = compileWxml(ext.content, ext.path, {
            ...options,
            _visited: nextVisited,
          });
          // 微信规范：<include> 引入目标文件除 <template/> <wxs/> 外的所有代码
          out.push(...included.ast);
        }
        continue;
      }

      if (node.children && node.children.length > 0) {
        out.push({
          ...node,
          children: walkNodes(node.children),
        });
      } else {
        out.push(node);
      }
    }
    return out;
  };

  const body = walkNodes(ast);

  return {
    path: filePath,
    ast: body,
    templates,
    wxsModules,
  };
}
