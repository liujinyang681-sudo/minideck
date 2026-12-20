/**
 * MiniDeck 视图层运行时（WebView 线程，每个页面运行在独立的 iframe 中）。
 * 支持：
 * - WXS 内联与外链模块沙箱执行（支持 getRegExp / getDate）
 * - 高频内置组件：<swiper> / <scroll-view> / <picker> / <canvas> / <input> / <button> / <switch> 等
 * - 安全 Mustache 表达式求值、wx:if/elif/else、数组/数字/对象 wx:for、<template> 对象展开
 * - 多实例自定义组件隔离、无 id 输入框焦点与中文输入法保护
 * - 交互式 WXML 元素审查器（Element Inspector）：高亮框、盒模型、计算样式与实时 DOM 树
 */
(function () {
  var state = {
    webviewId: null,
    route: '',
    appWxss: '',
    pageWxss: '',
    wxmlAst: [],
    templates: {},
    wxsModules: [],
    wxsScope: {},
    usingComponents: {},
    componentsMeta: {},
    data: {},
    componentsData: {},
  };

  var isComposing = false;
  var pendingRenderAfterComposition = false;
  var renderCompCounter = Object.create(null);
  var activeTimers = [];
  var nodeUidSeq = 1;
  var inspectMode = false;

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

  document.addEventListener('compositionstart', function () { isComposing = true; }, true);
  document.addEventListener('compositionend', function () {
    isComposing = false;
    if (pendingRenderAfterComposition) {
      pendingRenderAfterComposition = false;
      render();
    }
  }, true);

  function clearActiveTimers() {
    while (activeTimers.length) {
      clearInterval(activeTimers.pop());
    }
  }

  /**
   * 在受限沙箱中执行 WXS 模块，并把导出的函数/常量注入 Mustache 求值作用域。
   */
  function buildWxsScope(wxsList) {
    var result = {};
    if (!Array.isArray(wxsList)) return result;
    var getRegExp = function (pattern, flags) { return new RegExp(pattern, flags); };
    var getDate = function () {
      if (arguments.length === 0) return new Date();
      if (arguments.length === 1) return new Date(arguments[0]);
      return new (Function.prototype.bind.apply(Date, [null].concat(Array.prototype.slice.call(arguments))))();
    };
    wxsList.forEach(function (item) {
      if (!item || !item.module || !item.code) return;
      try {
        var mod = { exports: {} };
        var fn = new Function('module', 'exports', 'getRegExp', 'getDate', item.code);
        fn(mod, mod.exports, getRegExp, getDate);
        result[item.module] = mod.exports;
      } catch (err) {
        console.error('[WXS Error]', item.module, err);
      }
    });
    return result;
  }

  function evalExpr(expr, scope, asObjectLiteral) {
    if (!expr) return '';
    try {
      var safeKeys = [];
      var safeVals = [];
      var merged = Object.assign({}, state.wxsScope, scope || {});
      var rawKeys = Object.keys(merged);
      for (var i = 0; i < rawKeys.length; i++) {
        var k = rawKeys[i];
        if (VALID_IDENT.test(k) && !RESERVED_WORDS.has(k)) {
          safeKeys.push(k);
          safeVals.push(merged[k]);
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
      if (node.type !== 'element') { i++; continue; }

      var dir = node.directives || {};
      if (dir.if !== undefined) {
        var branchMatched = false;
        if (isTruthy(evalParts(tokenizeSingle(dir.if), scope))) {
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

  function tagForInspector(el, wxTag, compContext) {
    el.setAttribute('data-wxa-tag', wxTag);
    el.setAttribute('data-wxa-uid', String(nodeUidSeq++));
    if (compContext && compContext.alias) {
      el.setAttribute('data-wxa-comp', compContext.alias);
    }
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

    // 自定义组件
    if (state.usingComponents && state.usingComponents[tag]) {
      var compRoute = state.usingComponents[tag];
      var compMeta = state.componentsMeta && state.componentsMeta[compRoute];
      if (compMeta) {
        renderCompCounter[tag] = (renderCompCounter[tag] || 0) + 1;
        var instIdx = renderCompCounter[tag];
        var instKey = instIdx === 1 ? tag : tag + '#' + instIdx;

        var wrapper = document.createElement('div');
        wrapper.className = 'wxa-comp-host wxa-comp-' + compRoute.replace(/[^a-zA-Z0-9]/g, '_');
        tagForInspector(wrapper, tag, { alias: tag });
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

    var ds = resolveDataset(node.dataset, scope);

    // ===== 高频组件：<swiper> 轮播 =====
    if (tag === 'swiper') {
      var swiperEl = document.createElement('div');
      swiperEl.className = 'wx-swiper-el';
      tagForInspector(swiperEl, 'swiper', compContext);

      var clsVal = node.attrs.class ? String(evalParts(node.attrs.class, scope) || '') : '';
      if (clsVal) swiperEl.className += ' ' + clsVal;
      if (node.attrs.style) swiperEl.setAttribute('style', String(evalParts(node.attrs.style, scope) || ''));

      var track = document.createElement('div');
      track.className = 'wx-swiper-track';
      track.appendChild(renderChildren(node.children, scope, templates, compContext));
      swiperEl.appendChild(track);

      var slideCount = track.children.length;
      var currentIdx = Math.max(0, Math.min(slideCount - 1, Number(evalParts(node.attrs.current, scope)) || 0));
      var showDots = isTruthy(evalParts(node.attrs['indicator-dots'], scope));
      var autoplay = isTruthy(evalParts(node.attrs.autoplay, scope));
      var circular = isTruthy(evalParts(node.attrs.circular, scope));
      var intervalMs = Math.max(1200, Number(evalParts(node.attrs.interval, scope)) || 3500);
      var dotsEl = null;

      function goToSlide(idx, notify) {
        if (slideCount <= 0) return;
        if (circular) idx = (idx + slideCount) % slideCount;
        else idx = Math.max(0, Math.min(slideCount - 1, idx));
        currentIdx = idx;
        track.style.transform = 'translateX(-' + idx * 100 + '%)';
        if (dotsEl) {
          Array.prototype.forEach.call(dotsEl.children, function (d, di) {
            d.classList.toggle('active', di === idx);
          });
        }
        if (notify && node.events && node.events.change) {
          emitEvent(node.events.change.handler, {
            type: 'change',
            target: { id: swiperEl.id || '', dataset: ds },
            currentTarget: { id: swiperEl.id || '', dataset: ds },
            detail: { current: idx, source: 'autoplay' },
          }, compContext ? { componentAlias: compContext.alias, componentInstanceKey: compContext.instanceKey, componentProps: compContext.props, componentEvents: compContext.events } : null);
        }
      }

      if (showDots && slideCount > 1) {
        dotsEl = document.createElement('div');
        dotsEl.className = 'wx-swiper-dots';
        for (var si = 0; si < slideCount; si++) {
          (function (targetSlide) {
            var dotBtn = document.createElement('button');
            dotBtn.type = 'button';
            dotBtn.className = 'wx-swiper-dot' + (targetSlide === currentIdx ? ' active' : '');
            dotBtn.onclick = function (e) {
              e.stopPropagation();
              goToSlide(targetSlide, true);
            };
            dotsEl.appendChild(dotBtn);
          })(si);
        }
        swiperEl.appendChild(dotsEl);
      }

      goToSlide(currentIdx, false);
      if (autoplay && slideCount > 1) {
        var timer = setInterval(function () {
          goToSlide(circular ? currentIdx + 1 : (currentIdx + 1) % slideCount, true);
        }, intervalMs);
        activeTimers.push(timer);
      }

      container.appendChild(swiperEl);
      return;
    }

    if (tag === 'swiper-item') {
      var itemEl = document.createElement('div');
      itemEl.className = 'wx-swiper-item-el';
      tagForInspector(itemEl, 'swiper-item', compContext);
      if (node.attrs.class) itemEl.className += ' ' + String(evalParts(node.attrs.class, scope) || '');
      if (node.attrs.style) itemEl.setAttribute('style', String(evalParts(node.attrs.style, scope) || ''));
      itemEl.appendChild(renderChildren(node.children, scope, templates, compContext));
      container.appendChild(itemEl);
      return;
    }

    // ===== 高频组件：<picker> 选择器（selector / date / time）=====
    if (tag === 'picker') {
      var pickerWrap = document.createElement('div');
      pickerWrap.className = 'wx-picker-el';
      tagForInspector(pickerWrap, 'picker', compContext);
      if (node.attrs.class) pickerWrap.className += ' ' + String(evalParts(node.attrs.class, scope) || '');
      if (node.attrs.style) pickerWrap.setAttribute('style', String(evalParts(node.attrs.style, scope) || ''));
      pickerWrap.appendChild(renderChildren(node.children, scope, templates, compContext));

      var mode = String(evalParts(node.attrs.mode, scope) || 'selector');
      var curVal = evalParts(node.attrs.value, scope);
      var nativeControl;

      if (mode === 'date' || mode === 'time') {
        nativeControl = document.createElement('input');
        nativeControl.type = mode;
        nativeControl.className = 'wx-picker-native';
        if (curVal) nativeControl.value = String(curVal);
      } else {
        nativeControl = document.createElement('select');
        nativeControl.className = 'wx-picker-native';
        var range = evalParts(node.attrs.range, scope);
        var rangeKey = node.attrs['range-key'] ? String(evalParts(node.attrs['range-key'], scope) || '') : '';
        if (Array.isArray(range)) {
          range.forEach(function (optItem, oi) {
            var opt = document.createElement('option');
            opt.value = String(oi);
            opt.textContent = rangeKey && optItem && typeof optItem === 'object' ? String(optItem[rangeKey]) : String(optItem);
            if (String(oi) === String(curVal)) opt.selected = true;
            nativeControl.appendChild(opt);
          });
        }
      }

      nativeControl.addEventListener('change', function () {
        if (node.events && node.events.change) {
          emitEvent(node.events.change.handler, {
            type: 'change',
            target: { id: pickerWrap.id || '', dataset: ds },
            currentTarget: { id: pickerWrap.id || '', dataset: ds },
            detail: { value: mode === 'selector' ? Number(nativeControl.value) : nativeControl.value },
          }, compContext ? { componentAlias: compContext.alias, componentInstanceKey: compContext.instanceKey, componentProps: compContext.props, componentEvents: compContext.events } : null);
        }
      });

      pickerWrap.appendChild(nativeControl);
      container.appendChild(pickerWrap);
      return;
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
    } else if (tag === 'canvas') {
      el = document.createElement('canvas');
      el.classList.add('wx-canvas-el');
    } else {
      el = document.createElement(TAG_MAP[tag] || tag);
    }

    tagForInspector(el, tag, compContext);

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
      if (name === 'scroll-y' && tag === 'scroll-view' && isTruthy(val)) {
        el.style.overflowY = 'auto';
        return;
      }
      if (name === 'scroll-x' && tag === 'scroll-view' && isTruthy(val)) {
        el.style.overflowX = 'auto';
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

    Object.keys(ds).forEach(function (k) {
      el.dataset[k] = ds[k] === undefined || ds[k] === null ? '' : String(ds[k]);
    });

    // <scroll-view> 滚动/触顶/触底事件
    if (tag === 'scroll-view' && node.events && (node.events.scroll || node.events.scrolltolower || node.events.scrolltoupper)) {
      var lowerLock = false;
      el.addEventListener('scroll', function () {
        var detail = {
          scrollLeft: el.scrollLeft,
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          scrollWidth: el.scrollWidth,
        };
        if (node.events.scroll) {
          emitEvent(node.events.scroll.handler, { type: 'scroll', target: { id: el.id || '', dataset: ds }, currentTarget: { id: el.id || '', dataset: ds }, detail: detail });
        }
        if (node.events.scrolltoupper && el.scrollTop <= 10) {
          emitEvent(node.events.scrolltoupper.handler, { type: 'scrolltoupper', target: { id: el.id || '', dataset: ds }, currentTarget: { id: el.id || '', dataset: ds }, detail: { direction: 'top' } });
        }
        if (node.events.scrolltolower) {
          var nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
          if (nearBottom && !lowerLock) {
            lowerLock = true;
            emitEvent(node.events.scrolltolower.handler, { type: 'scrolltolower', target: { id: el.id || '', dataset: ds }, currentTarget: { id: el.id || '', dataset: ds }, detail: { direction: 'bottom' } });
          } else if (!nearBottom) {
            lowerLock = false;
          }
        }
      });
    }

    Object.keys(node.events || {}).forEach(function (wxEvent) {
      if (tag === 'scroll-view' && (wxEvent === 'scroll' || wxEvent === 'scrolltolower' || wxEvent === 'scrolltoupper')) return;
      var binding = node.events[wxEvent];
      var domEvent = wxEvent;
      if (wxEvent === 'tap') domEvent = 'click';
      else if (wxEvent === 'longpress') domEvent = 'contextmenu';

      el.addEventListener(domEvent, function (domEvt) {
        if (inspectMode) return;
        if (binding.catch) domEvt.stopPropagation();
        var detail = {};
        if (tag === 'input' || tag === 'textarea') detail.value = el.value;
        else if (tag === 'switch') detail.value = el.checked;
        else { detail.x = domEvt.clientX || 0; detail.y = domEvt.clientY || 0; }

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

    if (tag !== 'image' && tag !== 'input' && tag !== 'switch' && tag !== 'canvas') {
      el.appendChild(renderChildren(node.children, scope, templates, compContext));
    }
    container.appendChild(el);
  }

  // ==================== 交互式 WXML 元素审查器 ====================
  function showInspectHighlight(targetEl) {
    var box = document.getElementById('wxa-inspect-box');
    var label = document.getElementById('wxa-inspect-label');
    if (!box || !label) return;
    if (!targetEl || !targetEl.getBoundingClientRect) {
      box.style.display = 'none';
      label.style.display = 'none';
      return;
    }
    var rect = targetEl.getBoundingClientRect();
    box.style.display = 'block';
    box.style.left = rect.left + 'px';
    box.style.top = rect.top + 'px';
    box.style.width = rect.width + 'px';
    box.style.height = rect.height + 'px';

    var wxTag = targetEl.getAttribute('data-wxa-tag') || targetEl.tagName.toLowerCase();
    var cls = (targetEl.getAttribute('class') || '').trim().split(/\s+/).filter(function (c) { return c && !c.startsWith('wx-'); })[0];
    label.textContent = '<' + wxTag + (cls ? '.' + cls : '') + '> ' + Math.round(rect.width) + '×' + Math.round(rect.height);
    label.style.display = 'block';
    label.style.left = Math.max(4, Math.min(window.innerWidth - 180, rect.left)) + 'px';
    label.style.top = (rect.top > 26 ? rect.top - 24 : rect.bottom + 4) + 'px';
  }

  function extractElementInfo(el) {
    var rect = el.getBoundingClientRect();
    var cs = window.getComputedStyle ? window.getComputedStyle(el) : {};
    var attrs = {};
    if (el.attributes) {
      for (var i = 0; i < el.attributes.length; i++) {
        var a = el.attributes[i];
        if (!a.name.startsWith('data-wxa-')) attrs[a.name] = a.value;
      }
    }
    return {
      uid: el.getAttribute('data-wxa-uid') || '',
      tag: el.getAttribute('data-wxa-tag') || el.tagName.toLowerCase(),
      component: el.getAttribute('data-wxa-comp') || '',
      id: el.id || '',
      className: el.getAttribute('class') || '',
      text: (el.textContent || '').trim().slice(0, 120),
      attrs: attrs,
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      styles: {
        display: cs.display || '',
        fontSize: cs.fontSize || '',
        color: cs.color || '',
        backgroundColor: cs.backgroundColor || '',
        padding: cs.padding || '',
        margin: cs.margin || '',
        borderRadius: cs.borderRadius || '',
      },
    };
  }

  function serializeDomTree(el, depth) {
    if (!el || depth > 10) return [];
    var tag = el.getAttribute && el.getAttribute('data-wxa-tag');
    var children = [];
    if (el.children) {
      for (var i = 0; i < el.children.length; i++) {
        var sub = serializeDomTree(el.children[i], depth + 1);
        if (sub && sub.length) children = children.concat(sub);
      }
    }
    if (!tag) return children;
    return [{
      uid: el.getAttribute('data-wxa-uid') || '',
      tag: tag,
      className: (el.getAttribute('class') || '').replace(/wx-[a-z-]+-el/g, '').trim(),
      children: children,
    }];
  }

  function emitDomTree() {
    var root = document.getElementById('wxa-root');
    if (!root) return;
    window.parent.postMessage(
      {
        __wxaBridge: true,
        from: 'webview',
        webviewId: state.webviewId,
        type: 'domTreeSnapshot',
        tree: { uid: '', tag: 'page', className: '', children: serializeDomTree(root, 0) },
      },
      '*'
    );
  }

  document.addEventListener('mousemove', function (e) {
    if (!inspectMode) return;
    var el = e.target && e.target.closest ? e.target.closest('[data-wxa-uid]') : null;
    showInspectHighlight(el);
  }, true);

  document.addEventListener('click', function (e) {
    if (!inspectMode) return;
    e.preventDefault();
    e.stopPropagation();
    var el = e.target && e.target.closest ? e.target.closest('[data-wxa-uid]') : null;
    if (!el) return;
    showInspectHighlight(el);
    window.parent.postMessage(
      {
        __wxaBridge: true,
        from: 'webview',
        webviewId: state.webviewId,
        type: 'elementInspected',
        info: extractElementInfo(el),
      },
      '*'
    );
  }, true);

  function applyStyles() {
    var styleEl = document.getElementById('wxa-dynamic-style');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'wxa-dynamic-style';
      document.head.appendChild(styleEl);
    }
    var compStyles = Object.values(state.componentsMeta || {})
      .map(function (c) { return c.wxss || ''; })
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

    clearActiveTimers();
    var active = document.activeElement;
    var activeId = active && active.id ? active.id : null;
    var activeInputIdx = -1;
    if (!activeId && active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      var allInputs = root.querySelectorAll('input, textarea');
      for (var idx = 0; idx < allInputs.length; idx++) {
        if (allInputs[idx] === active) { activeInputIdx = idx; break; }
      }
    }
    var selStart = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
    var selEnd = active && typeof active.selectionEnd === 'number' ? active.selectionEnd : selStart;

    renderCompCounter = Object.create(null);
    nodeUidSeq = 1;
    root.innerHTML = '';
    root.appendChild(renderChildren(state.wxmlAst, state.data, state.templates, null));

    var restored = null;
    if (activeId) restored = document.getElementById(activeId);
    else if (activeInputIdx >= 0) restored = root.querySelectorAll('input, textarea')[activeInputIdx] || null;
    if (restored) {
      restored.focus();
      if (selStart !== null && typeof restored.setSelectionRange === 'function') {
        try { restored.setSelectionRange(selStart, selEnd); } catch (_) {}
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
      state.wxsModules = (msg.wxml && msg.wxml.wxsModules) || [];
      state.wxsScope = buildWxsScope(state.wxsModules);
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
      state.wxsModules = (msg.wxml && msg.wxml.wxsModules) || [];
      state.wxsScope = buildWxsScope(state.wxsModules);
      if (msg.componentsMeta) state.componentsMeta = msg.componentsMeta;
      render();
      return;
    }

    if (msg.type === 'setInspectMode') {
      inspectMode = Boolean(msg.enabled);
      if (!inspectMode) showInspectHighlight(null);
      else emitDomTree();
      return;
    }

    if (msg.type === 'requestDomTree') {
      emitDomTree();
      return;
    }

    if (msg.type === 'highlightNode') {
      var target = msg.uid ? document.querySelector('[data-wxa-uid="' + msg.uid + '"]') : null;
      showInspectHighlight(target);
      if (target) {
        window.parent.postMessage(
          {
            __wxaBridge: true,
            from: 'webview',
            webviewId: state.webviewId,
            type: 'elementInspected',
            info: extractElementInfo(target),
          },
          '*'
        );
      }
      return;
    }

    if (msg.type === 'pageScrollTo') {
      window.scrollTo({ top: (msg.params && msg.params.scrollTop) || 0, behavior: 'smooth' });
      return;
    }

    if (msg.type === 'resizeViewport') {
      updateRpx();
    }
  });
})();
