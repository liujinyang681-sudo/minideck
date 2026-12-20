/**
 * WXA Runner 视图层运行时（WebView 线程，每个页面运行在独立的 iframe 中）。
 * 负责将编译器生成的 WXML AST 渲染为真实 DOM，处理：
 * - 安全 Mustache 表达式求值（过滤非法标识符与 JS 保留字、支持 template 对象简写/展开）
 * - wx:if / wx:elif / wx:else、wx:for（数组 / 数字 / 对象）、hidden、data-*、bind/catch 事件
 * - 多实例自定义组件状态隔离与作用域样式
 * - 无 id 输入框焦点/光标恢复与中文输入法（IME composition）保护
 * - 不刷新页面的 WXSS / WXML 精细化热更新
 */
(function () {
  var state = {
    webviewId: null,
    route: '',
    appWxss: '',
    pageWxss: '',
    wxmlAst: [],
    templates: {},
    usingComponents: {},
    componentsMeta: {},
    data: {},
    componentsData: {},
  };

  var isComposing = false;
  var pendingRenderAfterComposition = false;
  var renderCompCounter = Object.create(null);

  var RESERVED_WORDS = new Set([
    'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
    'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
    'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super',
    'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with',
    'yield', 'let', 'static', 'implements', 'interface', 'package', 'private',
    'protected', 'public', 'await', 'arguments', 'eval',
  ]);

  var VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

  var TAG_MAP = {
    view: 'wx-view',
    text: 'wx-text',
    image: 'wx-image',
    button: 'wx-button',
    input: 'wx-input',
    textarea: 'wx-textarea',
    'scroll-view': 'wx-scroll-view',
    swiper: 'wx-swiper',
    'swiper-item': 'wx-swiper-item',
    navigator: 'wx-navigator',
    switch: 'wx-switch',
    checkbox: 'wx-checkbox',
    'checkbox-group': 'wx-checkbox-group',
    radio: 'wx-radio',
    'radio-group': 'wx-radio-group',
    icon: 'wx-icon',
    progress: 'wx-progress',
    form: 'wx-form',
    label: 'wx-label',
  };

  function updateRpx() {
    var width = document.documentElement.clientWidth || 375;
    document.documentElement.style.setProperty('--wxa-rpx', width / 750 + 'px');
  }
  window.addEventListener('resize', updateRpx);
  updateRpx();

  // 保护中文输入法（IME）：组合输入期间暂缓整树重绘，结束组合后立即同步
  document.addEventListener('compositionstart', function () {
    isComposing = true;
  }, true);
  document.addEventListener('compositionend', function () {
    isComposing = false;
    if (pendingRenderAfterComposition) {
      pendingRenderAfterComposition = false;
      render();
    }
  }, true);

  /**
   * 在当前数据作用域中安全求值 WXML Mustache 表达式（过滤非法标识符与保留字）。
   */
  function evalExpr(expr, scope, asObjectLiteral) {
    if (!expr) return '';
    try {
      var safeKeys = [];
      var safeVals = [];
      var rawKeys = Object.keys(scope || {});
      for (var i = 0; i < rawKeys.length; i++) {
        var k = rawKeys[i];
        if (VALID_IDENT.test(k) && !RESERVED_WORDS.has(k)) {
          safeKeys.push(k);
          safeVals.push(scope[k]);
        }
      }
      var wrapped = asObjectLiteral ? '({' + expr + '})' : '(' + expr + ')';
      var fn = new Function(safeKeys.join(','), 'try { return ' + wrapped + '; } catch (e) { return ""; }');
      return fn.apply(null, safeVals);
    } catch (_) {
      return '';
    }
  }

  function evalParts(parts, scope) {
    if (parts === true) return true;
    if (typeof parts === 'string') return parts;
    if (!Array.isArray(parts)) return '';
    if (parts.length === 1 && parts[0].type === 'expr') {
      return evalExpr(parts[0].value, scope, false);
    }
    return parts
      .map(function (p) {
        if (p.type === 'text') return p.value;
        var v = evalExpr(p.value, scope, false);
        return v === undefined || v === null ? '' : String(v);
      })
      .join('');
  }

  function evalTemplateData(parts, scope) {
    if (!Array.isArray(parts) || parts.length !== 1 || parts[0].type !== 'expr') {
      return evalParts(parts, scope);
    }
    var expr = parts[0].value.trim();
    // 兼容微信 <template is="x" data="{{...item, a: 1}}" /> 对象展开/简写语法
    var objResult = evalExpr(expr, scope, true);
    if (objResult && typeof objResult === 'object') return objResult;
    var direct = evalExpr(expr, scope, false);
    return direct && typeof direct === 'object' ? direct : {};
  }

  function isTruthy(val) {
    return Boolean(val);
  }

  function emitEvent(handler, eventObj, extra) {
    window.parent.postMessage(
      {
        __wxaBridge: true,
        from: 'webview',
        webviewId: state.webviewId,
        type: 'webviewEvent',
        params: Object.assign({ handler: handler, event: eventObj }, extra || {}),
      },
      '*'
    );
  }

  function resolveDataset(datasetMap, scope) {
    var out = {};
    Object.keys(datasetMap || {}).forEach(function (k) {
      out[k] = evalParts(datasetMap[k], scope);
    });
    return out;
  }

  function tokenizeSingle(raw) {
    if (typeof raw !== 'string') return [{ type: 'text', value: String(raw) }];
    var start = raw.indexOf('{{');
    if (start === -1) return [{ type: 'expr', value: raw }];
    var parts = [];
    var cur = 0;
    while (cur < raw.length) {
      var s = raw.indexOf('{{', cur);
      if (s === -1) {
        if (cur < raw.length) parts.push({ type: 'text', value: raw.slice(cur) });
        break;
      }
      if (s > cur) parts.push({ type: 'text', value: raw.slice(cur, s) });
      var e = raw.indexOf('}}', s + 2);
      if (e === -1) {
        parts.push({ type: 'text', value: raw.slice(s) });
        break;
      }
      parts.push({ type: 'expr', value: raw.slice(s + 2, e).trim() });
      cur = e + 2;
    }
    return parts;
  }

  function renderChildren(nodes, scope, templates, compContext) {
    var frag = document.createDocumentFragment();
    if (!Array.isArray(nodes)) return frag;

    var i = 0;
    while (i < nodes.length) {
      var node = nodes[i];

      if (node.type === 'text') {
        var txt = evalParts(node.parts, scope);
        frag.appendChild(document.createTextNode(txt === undefined || txt === null ? '' : String(txt)));
        i++;
        continue;
      }

      if (node.type !== 'element') {
        i++;
        continue;
      }

      var dir = node.directives || {};

      if (dir.if !== undefined) {
        var branchMatched = false;
        var ifCond = evalParts(tokenizeSingle(dir.if), scope);
        if (isTruthy(ifCond)) {
          branchMatched = true;
          renderNodeWithFor(node, scope, templates, compContext, frag);
        }
        i++;
        while (i < nodes.length && nodes[i].type === 'element') {
          var nextDir = nodes[i].directives || {};
          if (nextDir.elif !== undefined) {
            if (!branchMatched && isTruthy(evalParts(tokenizeSingle(nextDir.elif), scope))) {
              branchMatched = true;
              renderNodeWithFor(nodes[i], scope, templates, compContext, frag);
            }
            i++;
          } else if (nextDir.else !== undefined) {
            if (!branchMatched) {
              branchMatched = true;
              renderNodeWithFor(nodes[i], scope, templates, compContext, frag);
            }
            i++;
            break;
          } else {
            break;
          }
        }
        continue;
      }

      renderNodeWithFor(node, scope, templates, compContext, frag);
      i++;
    }

    return frag;
  }

  function renderNodeWithFor(node, scope, templates, compContext, container) {
    var dir = node.directives || {};
    if (dir.for !== undefined) {
      var list = evalParts(tokenizeSingle(dir.for), scope);
      var itemName = dir['for-item'] || 'item';
      var indexName = dir['for-index'] || 'index';

      if (Array.isArray(list)) {
        list.forEach(function (item, idx) {
          var childScope = Object.assign({}, scope);
          childScope[itemName] = item;
          childScope[indexName] = idx;
          appendElementNode(node, childScope, templates, compContext, container);
        });
      } else if (typeof list === 'number' && list > 0) {
        var maxN = Math.min(list, 2000);
        for (var n = 0; n < maxN; n++) {
          var numScope = Object.assign({}, scope);
          numScope[itemName] = n;
          numScope[indexName] = n;
          appendElementNode(node, numScope, templates, compContext, container);
        }
      } else if (list && typeof list === 'object') {
        Object.keys(list).forEach(function (objKey) {
          var objScope = Object.assign({}, scope);
          objScope[itemName] = list[objKey];
          objScope[indexName] = objKey;
          appendElementNode(node, objScope, templates, compContext, container);
        });
      }
      return;
    }
    appendElementNode(node, scope, templates, compContext, container);
  }

  function appendElementNode(node, scope, templates, compContext, container) {
    var tag = node.tag;

    if (tag === 'block') {
      container.appendChild(renderChildren(node.children, scope, templates, compContext));
      return;
    }

    if (tag === 'template' && node.attrs && node.attrs.is) {
      var tplName = String(evalParts(node.attrs.is, scope));
      var tplAst = templates && templates[tplName];
      if (tplAst) {
        var tplData = scope;
        if (node.attrs.data) {
          var rawData = evalTemplateData(node.attrs.data, scope);
          if (rawData && typeof rawData === 'object') {
            tplData = Object.assign({}, scope, rawData);
          }
        }
        container.appendChild(renderChildren(tplAst, tplData, templates, compContext));
      }
      return;
    }

    // 自定义组件（支持同类型多实例按实例键独立状态）
    if (state.usingComponents && state.usingComponents[tag]) {
      var compRoute = state.usingComponents[tag];
      var compMeta = state.componentsMeta && state.componentsMeta[compRoute];
      if (compMeta) {
        renderCompCounter[tag] = (renderCompCounter[tag] || 0) + 1;
        var instIdx = renderCompCounter[tag];
        var instKey = instIdx === 1 ? tag : tag + '#' + instIdx;

        var wrapper = document.createElement('div');
        wrapper.className = 'wxa-comp-host wxa-comp-' + compRoute.replace(/[^a-zA-Z0-9]/g, '_');
        var compProps = {};
        Object.keys(node.attrs || {}).forEach(function (attrName) {
          compProps[attrName] = evalParts(node.attrs[attrName], scope);
        });
        var compEvents = {};
        Object.keys(node.events || {}).forEach(function (evName) {
          compEvents[evName] = node.events[evName].handler;
        });
        var instData = state.componentsData[instKey] || (instIdx === 1 ? state.componentsData[tag] : {}) || {};
        var compScope = Object.assign({}, instData, compProps);
        wrapper.appendChild(
          renderChildren(compMeta.wxml.ast || [], compScope, compMeta.wxml.templates || {}, {
            alias: tag,
            instanceKey: instKey,
            props: compProps,
            events: compEvents,
          })
        );
        container.appendChild(wrapper);
        return;
      }
    }

    var el;
    if (tag === 'image') {
      el = document.createElement('img');
      el.classList.add('wx-image-el');
    } else if (tag === 'input') {
      el = document.createElement('input');
      el.classList.add('wx-input-el');
    } else if (tag === 'textarea') {
      el = document.createElement('textarea');
      el.classList.add('wx-textarea-el');
    } else if (tag === 'button') {
      el = document.createElement('button');
      el.classList.add('wx-button-el');
      el.type = 'button';
    } else if (tag === 'switch') {
      el = document.createElement('input');
      el.type = 'checkbox';
      el.classList.add('wx-switch-el');
    } else {
      el = document.createElement(TAG_MAP[tag] || tag);
    }

    Object.keys(node.attrs || {}).forEach(function (name) {
      var val = evalParts(node.attrs[name], scope);
      if (name === 'hidden') {
        if (isTruthy(val)) el.style.display = 'none';
        return;
      }
      if (name === 'class') {
        el.setAttribute('class', ((el.getAttribute('class') || '') + ' ' + String(val || '')).trim());
        return;
      }
      if (name === 'style') {
        el.setAttribute('style', String(val || ''));
        return;
      }
      if (name === 'value' && (tag === 'input' || tag === 'textarea')) {
        el.value = val === undefined || val === null ? '' : String(val);
        return;
      }
      if (name === 'checked' && (tag === 'switch' || tag === 'checkbox' || tag === 'radio')) {
        el.checked = isTruthy(val);
        return;
      }
      if (name === 'disabled') {
        if (isTruthy(val)) el.disabled = true;
        return;
      }
      if (name === 'src' && tag === 'image') {
        var srcStr = String(val || '');
        if (srcStr.startsWith('/')) srcStr = '/__wxa__/file' + srcStr;
        el.src = srcStr;
        return;
      }
      if (name === 'mode' && tag === 'image') {
        var modeMap = { aspectFit: 'contain', aspectFill: 'cover', scaleToFill: 'fill', widthFix: 'contain' };
        el.style.objectFit = modeMap[val] || 'contain';
        return;
      }
      if (name === 'type' && tag === 'button') {
        el.setAttribute('data-wx-type', String(val));
        return;
      }
      if (name === 'size' && tag === 'button') {
        el.setAttribute('data-wx-size', String(val));
        return;
      }
      if (name === 'url' && tag === 'navigator') {
        el.addEventListener('click', function () {
          window.parent.postMessage(
            {
              __wxaBridge: true,
              from: 'webview',
              webviewId: state.webviewId,
              type: 'invoke',
              apiName: 'navigateTo',
              args: { url: String(val) },
              callbackId: 0,
            },
            '*'
          );
        });
        return;
      }
      if (val !== false && val !== undefined && val !== null) {
        el.setAttribute(name, val === true ? '' : String(val));
      }
    });

    var ds = resolveDataset(node.dataset, scope);
    Object.keys(ds).forEach(function (k) {
      el.dataset[k] = ds[k] === undefined || ds[k] === null ? '' : String(ds[k]);
    });

    Object.keys(node.events || {}).forEach(function (wxEvent) {
      var binding = node.events[wxEvent];
      var domEvent = wxEvent;
      if (wxEvent === 'tap') domEvent = 'click';
      else if (wxEvent === 'longpress') domEvent = 'contextmenu';

      el.addEventListener(domEvent, function (domEvt) {
        if (binding.catch) domEvt.stopPropagation();
        var detail = {};
        if (tag === 'input' || tag === 'textarea') {
          detail.value = el.value;
        } else if (tag === 'switch') {
          detail.value = el.checked;
        } else {
          detail.x = domEvt.clientX || 0;
          detail.y = domEvt.clientY || 0;
        }

        emitEvent(
          binding.handler,
          {
            type: wxEvent,
            timeStamp: domEvt.timeStamp,
            target: { id: el.id || '', dataset: ds },
            currentTarget: { id: el.id || '', dataset: ds },
            detail: detail,
          },
          compContext
            ? {
                componentAlias: compContext.alias,
                componentInstanceKey: compContext.instanceKey,
                componentProps: compContext.props,
                componentEvents: compContext.events,
              }
            : null
        );
      });
    });

    if (tag !== 'image' && tag !== 'input' && tag !== 'switch') {
      el.appendChild(renderChildren(node.children, scope, templates, compContext));
    }
    container.appendChild(el);
  }

  function applyStyles() {
    var styleEl = document.getElementById('wxa-dynamic-style');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'wxa-dynamic-style';
      document.head.appendChild(styleEl);
    }
    var compStyles = Object.values(state.componentsMeta || {})
      .map(function (c) {
        return c.wxss || '';
      })
      .join('\n');
    styleEl.textContent = [state.appWxss, compStyles, state.pageWxss].join('\n');
  }

  function render() {
    if (isComposing) {
      pendingRenderAfterComposition = true;
      return;
    }
    var root = document.getElementById('wxa-root');
    if (!root) return;

    // 同时支持按 id 与按输入框顺序索引恢复焦点与光标（即使 input 未设置 id 也不丢焦点）
    var active = document.activeElement;
    var activeId = active && active.id ? active.id : null;
    var activeInputIdx = -1;
    if (!activeId && active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      var allInputs = root.querySelectorAll('input, textarea');
      for (var idx = 0; idx < allInputs.length; idx++) {
        if (allInputs[idx] === active) {
          activeInputIdx = idx;
          break;
        }
      }
    }
    var selStart = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
    var selEnd = active && typeof active.selectionEnd === 'number' ? active.selectionEnd : selStart;

    renderCompCounter = Object.create(null);
    root.innerHTML = '';
    root.appendChild(renderChildren(state.wxmlAst, state.data, state.templates, null));

    var restored = null;
    if (activeId) {
      restored = document.getElementById(activeId);
    } else if (activeInputIdx >= 0) {
      var nextInputs = root.querySelectorAll('input, textarea');
      restored = nextInputs[activeInputIdx] || null;
    }

    if (restored) {
      restored.focus();
      if (selStart !== null && typeof restored.setSelectionRange === 'function') {
        try {
          restored.setSelectionRange(selStart, selEnd);
        } catch (_) {}
      }
    }
  }

  window.addEventListener('message', function (evt) {
    var msg = evt.data;
    if (!msg || !msg.__wxaBridge) return;

    if (msg.type === 'initView') {
      state.webviewId = msg.webviewId;
      state.route = msg.route;
      state.appWxss = msg.appWxss || '';
      state.pageWxss = msg.pageWxss || '';
      state.wxmlAst = (msg.wxml && msg.wxml.ast) || [];
      state.templates = (msg.wxml && msg.wxml.templates) || {};
      state.usingComponents = msg.usingComponents || {};
      state.componentsMeta = msg.componentsMeta || {};
      applyStyles();
      render();
      window.parent.postMessage(
        { __wxaBridge: true, from: 'webview', webviewId: state.webviewId, type: 'webviewReady' },
        '*'
      );
      return;
    }

    if (msg.type === 'initPageView' || msg.type === 'appDataChange') {
      if (msg.params && msg.params.data) state.data = msg.params.data;
      if (msg.params && msg.params.componentsData) state.componentsData = msg.params.componentsData;
      render();
      return;
    }

    if (msg.type === 'hmrWxss') {
      if (msg.appWxss !== undefined) state.appWxss = msg.appWxss;
      if (msg.pageWxss !== undefined) state.pageWxss = msg.pageWxss;
      if (msg.componentsMeta) state.componentsMeta = msg.componentsMeta;
      applyStyles();
      return;
    }

    if (msg.type === 'hmrWxml') {
      state.wxmlAst = (msg.wxml && msg.wxml.ast) || [];
      state.templates = (msg.wxml && msg.wxml.templates) || {};
      if (msg.componentsMeta) state.componentsMeta = msg.componentsMeta;
      render();
      return;
    }

    if (msg.type === 'pageScrollTo') {
      var top = (msg.params && msg.params.scrollTop) || 0;
      window.scrollTo({ top: top, behavior: 'smooth' });
      return;
    }

    if (msg.type === 'resizeViewport') {
      updateRpx();
    }
  });
})();
