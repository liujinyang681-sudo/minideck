/**
 * MiniDeck 视图层运行时（WebView 线程，每个页面运行在独立的 iframe 中）。
 * v1.5.0 核心特性：
 * - 增量 Keyed DOM Diff / Patch：保留滚动条位置、CSS 过渡动画与未改动节点实例，告别全量 innerHTML 重建
 * - 完整自定义组件支持：结构路径 + wx:key 稳定实例 ID、默认/具名 <slot> 插槽、嵌套组件与组件独立 WXS
 * - 驱动逻辑层组件生命周期同步（syncComponents）与真实 DOM wx.createSelectorQuery 响应
 * - 高频内置组件：<swiper> / <scroll-view> / <picker> / <canvas> / <slider> / <checkbox-group> / <radio-group> / <video> 等
 * - 安全 Mustache 表达式求值、WXS 沙箱、中文输入法保护与交互式 WXML 元素审查器（Element Inspector）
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
    pageMounted: false,
  };

  var isComposing = false;
  var pendingRenderAfterComposition = false;
  var activeTimers = [];
  var nodeUidSeq = 1;
  var inspectMode = false;
  var renderedComponents = [];
  var lastSyncedCompSig = '';
  var compWxsCache = Object.create(null);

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
    slider: 'wx-slider',
    checkbox: 'wx-checkbox',
    'checkbox-group': 'wx-checkbox-group',
    radio: 'wx-radio',
    'radio-group': 'wx-radio-group',
    icon: 'wx-icon',
    progress: 'wx-progress',
    form: 'wx-form',
    label: 'wx-label',
    video: 'wx-video',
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
   * 统一可热替换的事件绑定器：DOM 节点被 Diff 复用时仅更新 __wxaHandlers__ 引用，
   * 避免重复 addEventListener 或闭包陈旧导致的事件错乱。
   */
  function attachManagedHandler(el, domEvent, handlerFn) {
    if (!el.__wxaHandlers__) el.__wxaHandlers__ = Object.create(null);
    if (!el.__wxaHandlers__[domEvent]) el.__wxaHandlers__[domEvent] = [];
    el.__wxaHandlers__[domEvent].push(handlerFn);

    if (!el.__wxaBoundEvents__) el.__wxaBoundEvents__ = Object.create(null);
    if (!el.__wxaBoundEvents__[domEvent]) {
      el.__wxaBoundEvents__[domEvent] = true;
      el.addEventListener(domEvent, function (e) {
        var list = el.__wxaHandlers__ && el.__wxaHandlers__[domEvent];
        if (!list) return;
        for (var i = 0; i < list.length; i++) {
          list[i].call(el, e);
        }
      });
    }
  }

  /**
   * 在受限沙箱中执行 WXS 模块，并把导出的函数/常量注入 Mustache 求值作用域。
   */
  function buildWxsScope(wxsList) {
    var result = {};
    if (!Array.isArray(wxsList) || !wxsList.length) return result;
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

  function getCompWxsScope(compRoute, compMeta) {
    var list = compMeta && compMeta.wxml && compMeta.wxml.wxsModules;
    if (!list || !list.length) return null;
    if (!compWxsCache[compRoute]) {
      compWxsCache[compRoute] = buildWxsScope(list);
    }
    return compWxsCache[compRoute];
  }

  function evalExpr(expr, scope, asObjectLiteral, extraWxs) {
    if (!expr) return '';
    try {
      var safeKeys = [];
      var safeVals = [];
      var merged = Object.assign({}, state.wxsScope, extraWxs || {}, scope || {});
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

  function evalParts(parts, scope, extraWxs) {
    if (parts === true) return true;
    if (typeof parts === 'string') return parts;
    if (!Array.isArray(parts)) return '';
    if (parts.length === 1 && parts[0].type === 'expr') {
      return evalExpr(parts[0].value, scope, false, extraWxs);
    }
    return parts
      .map(function (p) {
        if (p.type === 'text') return p.value;
        var v = evalExpr(p.value, scope, false, extraWxs);
        return v === undefined || v === null ? '' : String(v);
      })
      .join('');
  }

  function evalTemplateData(parts, scope, extraWxs) {
    if (!Array.isArray(parts) || parts.length !== 1 || parts[0].type !== 'expr') {
      return evalParts(parts, scope, extraWxs);
    }
    var expr = parts[0].value.trim();
    var objResult = evalExpr(expr, scope, true, extraWxs);
    if (objResult && typeof objResult === 'object') return objResult;
    var direct = evalExpr(expr, scope, false, extraWxs);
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

  function resolveDataset(datasetMap, scope, extraWxs) {
    var out = {};
    Object.keys(datasetMap || {}).forEach(function (k) {
      out[k] = evalParts(datasetMap[k], scope, extraWxs);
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

  function extractWxKey(dir, item, idx) {
    var keyAttr = dir && dir.key;
    if (!keyAttr) return String(idx);
    if (keyAttr === '*this') return String(item);
    if (item && typeof item === 'object' && item[keyAttr] !== undefined && item[keyAttr] !== null) {
      return String(item[keyAttr]);
    }
    return String(idx);
  }

  function getStaticSlotName(node) {
    if (!node || node.type !== 'element' || !node.attrs || !node.attrs.slot) return 'default';
    var raw = node.attrs.slot;
    if (typeof raw === 'string') return raw || 'default';
    if (Array.isArray(raw)) return raw.map(function (p) { return p.value; }).join('') || 'default';
    return 'default';
  }

  function renderChildren(nodes, scope, templates, compContext, pathPrefix) {
    var frag = document.createDocumentFragment();
    if (!Array.isArray(nodes)) return frag;
    var base = pathPrefix || 'r';
    var extraWxs = compContext && compContext.wxsScope;

    var i = 0;
    while (i < nodes.length) {
      var node = nodes[i];
      var nodePath = base + '/' + i;
      if (node.type === 'text') {
        var txt = evalParts(node.parts, scope, extraWxs);
        var textNode = document.createTextNode(txt === undefined || txt === null ? '' : String(txt));
        textNode.__wxaKey = nodePath + '#t';
        frag.appendChild(textNode);
        i++;
        continue;
      }
      if (node.type !== 'element') { i++; continue; }

      var dir = node.directives || {};
      if (dir.if !== undefined) {
        var branchMatched = false;
        if (isTruthy(evalParts(tokenizeSingle(dir.if), scope, extraWxs))) {
          branchMatched = true;
          renderNodeWithFor(node, scope, templates, compContext, frag, nodePath + ':if');
        }
        i++;
        var branchIdx = 0;
        while (i < nodes.length && nodes[i].type === 'element') {
          var nextDir = nodes[i].directives || {};
          if (nextDir.elif !== undefined) {
            branchIdx++;
            if (!branchMatched && isTruthy(evalParts(tokenizeSingle(nextDir.elif), scope, extraWxs))) {
              branchMatched = true;
              renderNodeWithFor(nodes[i], scope, templates, compContext, frag, nodePath + ':elif' + branchIdx);
            }
            i++;
          } else if (nextDir.else !== undefined) {
            if (!branchMatched) {
              branchMatched = true;
              renderNodeWithFor(nodes[i], scope, templates, compContext, frag, nodePath + ':else');
            }
            i++;
            break;
          } else {
            break;
          }
        }
        continue;
      }

      renderNodeWithFor(node, scope, templates, compContext, frag, nodePath);
      i++;
    }
    return frag;
  }

  function renderNodeWithFor(node, scope, templates, compContext, container, nodePath) {
    var dir = node.directives || {};
    var extraWxs = compContext && compContext.wxsScope;
    if (dir.for !== undefined) {
      var list = evalParts(tokenizeSingle(dir.for), scope, extraWxs);
      var itemName = dir['for-item'] || 'item';
      var indexName = dir['for-index'] || 'index';

      if (Array.isArray(list)) {
        list.forEach(function (item, idx) {
          var childScope = Object.assign({}, scope);
          childScope[itemName] = item;
          childScope[indexName] = idx;
          var keyToken = extractWxKey(dir, item, idx);
          appendElementNode(node, childScope, templates, compContext, container, nodePath + '[k:' + keyToken + ']');
        });
      } else if (typeof list === 'number' && list > 0) {
        var maxN = Math.min(list, 2000);
        for (var n = 0; n < maxN; n++) {
          var numScope = Object.assign({}, scope);
          numScope[itemName] = n;
          numScope[indexName] = n;
          appendElementNode(node, numScope, templates, compContext, container, nodePath + '[k:' + n + ']');
        }
      } else if (list && typeof list === 'object') {
        Object.keys(list).forEach(function (objKey) {
          var objScope = Object.assign({}, scope);
          objScope[itemName] = list[objKey];
          objScope[indexName] = objKey;
          var keyToken = extractWxKey(dir, list[objKey], objKey);
          appendElementNode(node, objScope, templates, compContext, container, nodePath + '[k:' + keyToken + ']');
        });
      }
      return;
    }
    appendElementNode(node, scope, templates, compContext, container, nodePath);
  }

  function tagForInspector(el, wxTag, compContext, nodeKey) {
    el.setAttribute('data-wxa-tag', wxTag);
    el.setAttribute('data-wxa-uid', String(nodeUidSeq++));
    if (nodeKey) el.__wxaKey = nodeKey;
    if (compContext && compContext.alias) {
      el.setAttribute('data-wxa-comp', compContext.alias);
    }
  }

  function buildCompEventExtra(compContext) {
    if (!compContext) return null;
    return {
      componentAlias: compContext.alias,
      componentRoute: compContext.compRoute,
      componentInstanceKey: compContext.instanceKey,
      componentProps: compContext.props,
      componentEvents: compContext.events,
    };
  }

  function appendElementNode(node, scope, templates, compContext, container, nodePath) {
    var tag = node.tag;
    var extraWxs = compContext && compContext.wxsScope;

    if (tag === 'block') {
      container.appendChild(renderChildren(node.children, scope, templates, compContext, nodePath + '/b'));
      return;
    }

    // ===== 自定义组件 <slot> / 具名 <slot name="..."> =====
    if (tag === 'slot') {
      var slotName = node.attrs && node.attrs.name ? String(evalParts(node.attrs.name, scope, extraWxs) || 'default') : 'default';
      var slotBuckets = compContext && compContext.slotBuckets;
      var slotNodes = slotBuckets && slotBuckets[slotName];
      if (slotNodes && slotNodes.length) {
        // 微信规范：<slot> 内容在父级作用域（含事件与数据）下求值
        container.appendChild(
          renderChildren(
            slotNodes,
            compContext.slotParentScope,
            compContext.slotParentTemplates,
            compContext.slotParentCompContext,
            nodePath + '/slot:' + slotName
          )
        );
      } else if (node.children && node.children.length) {
        // 后备默认插槽内容
        container.appendChild(renderChildren(node.children, scope, templates, compContext, nodePath + '/slotfb:' + slotName));
      }
      return;
    }

    if (tag === 'template' && node.attrs && node.attrs.is) {
      var tplName = String(evalParts(node.attrs.is, scope, extraWxs));
      var tplAst = templates && templates[tplName];
      if (tplAst) {
        var tplData = scope;
        if (node.attrs.data) {
          var rawData = evalTemplateData(node.attrs.data, scope, extraWxs);
          if (rawData && typeof rawData === 'object') {
            tplData = Object.assign({}, scope, rawData);
          }
        }
        container.appendChild(renderChildren(tplAst, tplData, templates, compContext, nodePath + '/tpl:' + tplName));
      }
      return;
    }

    // ===== 自定义组件（支持页面级与嵌套组件级 usingComponents + 稳定实例 ID + 插槽） =====
    var activeUsing = (compContext && compContext.usingComponents) || state.usingComponents;
    if (activeUsing && activeUsing[tag]) {
      var compRoute = activeUsing[tag];
      var compMeta = state.componentsMeta && state.componentsMeta[compRoute];
      if (compMeta) {
        var compProps = {};
        var explicitId = '';
        Object.keys(node.attrs || {}).forEach(function (attrName) {
          var evaluated = evalParts(node.attrs[attrName], scope, extraWxs);
          if (attrName === 'id') explicitId = String(evaluated || '');
          compProps[attrName] = evaluated;
        });
        var compEvents = {};
        Object.keys(node.events || {}).forEach(function (evName) {
          compEvents[evName] = node.events[evName].handler;
        });
        var compDataset = resolveDataset(node.dataset, scope, extraWxs);

        // 基于结构路径 + wx:key / 显式 id 生成稳定组件实例 ID，列表增删绝不串状态
        var instKey = explicitId ? ('comp:' + tag + '#id:' + explicitId) : ('comp:' + nodePath + '/' + tag);

        renderedComponents.push({
          instKey: instKey,
          alias: tag,
          compRoute: compRoute,
          id: explicitId,
          dataset: compDataset,
          props: compProps,
          events: compEvents,
        });

        var wrapper = document.createElement('div');
        wrapper.className = 'wxa-comp-host wxa-comp-' + compRoute.replace(/[^a-zA-Z0-9]/g, '_');
        if (explicitId) wrapper.id = explicitId;
        if (compProps.class) wrapper.className += ' ' + String(compProps.class);
        if (compProps.style) wrapper.setAttribute('style', String(compProps.style));
        wrapper.setAttribute('data-wxa-comp-key', instKey);
        tagForInspector(wrapper, tag, { alias: tag }, instKey);

        // 按 slot 属性拆分传入子节点，支持默认插槽与多具名插槽
        var slotBuckets = Object.create(null);
        (node.children || []).forEach(function (ch) {
          var sName = getStaticSlotName(ch);
          if (!slotBuckets[sName]) slotBuckets[sName] = [];
          slotBuckets[sName].push(ch);
        });

        var instData = state.componentsData[instKey] || state.componentsData[tag] || {};
        var compScope = Object.assign({}, compProps, instData);
        var childCompWxs = getCompWxsScope(compRoute, compMeta);
        var nextCompCtx = {
          alias: tag,
          compRoute: compRoute,
          instanceKey: instKey,
          props: compProps,
          events: compEvents,
          usingComponents: compMeta.usingComponents || {},
          wxsScope: childCompWxs,
          slotBuckets: slotBuckets,
          slotParentScope: scope,
          slotParentTemplates: templates,
          slotParentCompContext: compContext,
        };

        wrapper.appendChild(
          renderChildren(compMeta.wxml.ast || [], compScope, compMeta.wxml.templates || {}, nextCompCtx, instKey)
        );
        container.appendChild(wrapper);
        return;
      }
    }

    var ds = resolveDataset(node.dataset, scope, extraWxs);

    // ===== 高频组件：<swiper> 轮播 =====
    if (tag === 'swiper') {
      var swiperEl = document.createElement('div');
      swiperEl.className = 'wx-swiper-el';
      tagForInspector(swiperEl, 'swiper', compContext, nodePath + '/swiper');

      var clsVal = node.attrs.class ? String(evalParts(node.attrs.class, scope, extraWxs) || '') : '';
      if (clsVal) swiperEl.className += ' ' + clsVal;
      if (node.attrs.style) swiperEl.setAttribute('style', String(evalParts(node.attrs.style, scope, extraWxs) || ''));
      if (node.attrs.id) swiperEl.id = String(evalParts(node.attrs.id, scope, extraWxs) || '');

      var track = document.createElement('div');
      track.className = 'wx-swiper-track';
      track.__wxaKey = nodePath + '/swiper-track';
      track.appendChild(renderChildren(node.children, scope, templates, compContext, nodePath + '/sw'));
      swiperEl.appendChild(track);

      var slideCount = track.children.length;
      var currentIdx = Math.max(0, Math.min(slideCount - 1, Number(evalParts(node.attrs.current, scope, extraWxs)) || 0));
      var showDots = isTruthy(evalParts(node.attrs['indicator-dots'], scope, extraWxs));
      var autoplay = isTruthy(evalParts(node.attrs.autoplay, scope, extraWxs));
      var circular = isTruthy(evalParts(node.attrs.circular, scope, extraWxs));
      var intervalMs = Math.max(1200, Number(evalParts(node.attrs.interval, scope, extraWxs)) || 3500);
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
          }, buildCompEventExtra(compContext));
        }
      }

      if (showDots && slideCount > 1) {
        dotsEl = document.createElement('div');
        dotsEl.className = 'wx-swiper-dots';
        dotsEl.__wxaKey = nodePath + '/swiper-dots';
        for (var si = 0; si < slideCount; si++) {
          (function (targetSlide) {
            var dotBtn = document.createElement('button');
            dotBtn.type = 'button';
            dotBtn.className = 'wx-swiper-dot' + (targetSlide === currentIdx ? ' active' : '');
            dotBtn.__wxaKey = nodePath + '/dot:' + targetSlide;
            attachManagedHandler(dotBtn, 'click', function (e) {
              e.stopPropagation();
              goToSlide(targetSlide, true);
            });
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
      tagForInspector(itemEl, 'swiper-item', compContext, nodePath + '/swiper-item');
      if (node.attrs.class) itemEl.className += ' ' + String(evalParts(node.attrs.class, scope, extraWxs) || '');
      if (node.attrs.style) itemEl.setAttribute('style', String(evalParts(node.attrs.style, scope, extraWxs) || ''));
      itemEl.appendChild(renderChildren(node.children, scope, templates, compContext, nodePath + '/si'));
      container.appendChild(itemEl);
      return;
    }

    // ===== 高频组件：<picker> 选择器（selector / date / time）=====
    if (tag === 'picker') {
      var pickerWrap = document.createElement('div');
      pickerWrap.className = 'wx-picker-el';
      tagForInspector(pickerWrap, 'picker', compContext, nodePath + '/picker');
      if (node.attrs.class) pickerWrap.className += ' ' + String(evalParts(node.attrs.class, scope, extraWxs) || '');
      if (node.attrs.style) pickerWrap.setAttribute('style', String(evalParts(node.attrs.style, scope, extraWxs) || ''));
      if (node.attrs.id) pickerWrap.id = String(evalParts(node.attrs.id, scope, extraWxs) || '');
      pickerWrap.appendChild(renderChildren(node.children, scope, templates, compContext, nodePath + '/pk'));

      var mode = String(evalParts(node.attrs.mode, scope, extraWxs) || 'selector');
      var curVal = evalParts(node.attrs.value, scope, extraWxs);
      var nativeControl;

      if (mode === 'date' || mode === 'time') {
        nativeControl = document.createElement('input');
        nativeControl.type = mode;
        nativeControl.className = 'wx-picker-native';
        if (curVal) nativeControl.value = String(curVal);
      } else {
        nativeControl = document.createElement('select');
        nativeControl.className = 'wx-picker-native';
        var range = evalParts(node.attrs.range, scope, extraWxs);
        var rangeKey = node.attrs['range-key'] ? String(evalParts(node.attrs['range-key'], scope, extraWxs) || '') : '';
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
      nativeControl.__wxaKey = nodePath + '/picker-ctrl';

      attachManagedHandler(nativeControl, 'change', function () {
        if (node.events && node.events.change) {
          emitEvent(node.events.change.handler, {
            type: 'change',
            target: { id: pickerWrap.id || '', dataset: ds },
            currentTarget: { id: pickerWrap.id || '', dataset: ds },
            detail: { value: mode === 'selector' ? Number(this.value) : this.value },
          }, buildCompEventExtra(compContext));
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
    } else if (tag === 'slider') {
      el = document.createElement('input');
      el.type = 'range';
      el.classList.add('wx-slider-el');
    } else if (tag === 'checkbox') {
      el = document.createElement('input');
      el.type = 'checkbox';
      el.classList.add('wx-checkbox-el');
    } else if (tag === 'radio') {
      el = document.createElement('input');
      el.type = 'radio';
      el.classList.add('wx-radio-el');
      if (compContext && compContext.radioGroupName) {
        el.name = compContext.radioGroupName;
      }
    } else if (tag === 'video') {
      el = document.createElement('video');
      el.classList.add('wx-video-el');
      el.controls = true;
    } else if (tag === 'canvas') {
      el = document.createElement('canvas');
      el.classList.add('wx-canvas-el');
    } else {
      el = document.createElement(TAG_MAP[tag] || tag);
    }

    tagForInspector(el, tag, compContext, nodePath + '/' + tag);

    Object.keys(node.attrs || {}).forEach(function (name) {
      var val = evalParts(node.attrs[name], scope, extraWxs);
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
      if (name === 'value' && (tag === 'input' || tag === 'textarea' || tag === 'slider')) {
        el.value = val === undefined || val === null ? '' : String(val);
        el.setAttribute('value', el.value);
        return;
      }
      if (name === 'value' && (tag === 'checkbox' || tag === 'radio')) {
        el.value = val === undefined || val === null ? '' : String(val);
        el.setAttribute('data-wx-value', el.value);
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
      if (name === 'src' && (tag === 'image' || tag === 'video')) {
        var srcStr = String(val || '');
        if (srcStr.startsWith('/')) srcStr = '/__wxa__/file' + srcStr;
        el.src = srcStr;
        el.setAttribute('src', srcStr);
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
        attachManagedHandler(el, 'click', function () {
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
      attachManagedHandler(el, 'scroll', function () {
        var selfEl = this;
        var detail = {
          scrollLeft: selfEl.scrollLeft,
          scrollTop: selfEl.scrollTop,
          scrollHeight: selfEl.scrollHeight,
          scrollWidth: selfEl.scrollWidth,
        };
        if (node.events.scroll) {
          emitEvent(node.events.scroll.handler, { type: 'scroll', target: { id: selfEl.id || '', dataset: ds }, currentTarget: { id: selfEl.id || '', dataset: ds }, detail: detail }, buildCompEventExtra(compContext));
        }
        if (node.events.scrolltoupper && selfEl.scrollTop <= 10) {
          emitEvent(node.events.scrolltoupper.handler, { type: 'scrolltoupper', target: { id: selfEl.id || '', dataset: ds }, currentTarget: { id: selfEl.id || '', dataset: ds }, detail: { direction: 'top' } }, buildCompEventExtra(compContext));
        }
        if (node.events.scrolltolower) {
          var nearBottom = selfEl.scrollTop + selfEl.clientHeight >= selfEl.scrollHeight - 20;
          if (nearBottom && !lowerLock) {
            lowerLock = true;
            emitEvent(node.events.scrolltolower.handler, { type: 'scrolltolower', target: { id: selfEl.id || '', dataset: ds }, currentTarget: { id: selfEl.id || '', dataset: ds }, detail: { direction: 'bottom' } }, buildCompEventExtra(compContext));
          } else if (!nearBottom) {
            lowerLock = false;
          }
        }
      });
    }

    // <checkbox-group> / <radio-group> 聚合值联动
    if (tag === 'checkbox-group' && node.events && node.events.change) {
      attachManagedHandler(el, 'change', function () {
        var selfEl = this;
        var checkedVals = [];
        var boxes = selfEl.querySelectorAll ? selfEl.querySelectorAll('input.wx-checkbox-el') : [];
        for (var bi = 0; bi < boxes.length; bi++) {
          if (boxes[bi].checked) checkedVals.push(boxes[bi].getAttribute('data-wx-value') || boxes[bi].value || '');
        }
        emitEvent(node.events.change.handler, {
          type: 'change',
          target: { id: selfEl.id || '', dataset: ds },
          currentTarget: { id: selfEl.id || '', dataset: ds },
          detail: { value: checkedVals },
        }, buildCompEventExtra(compContext));
      });
    }
    if (tag === 'radio-group' && node.events && node.events.change) {
      attachManagedHandler(el, 'change', function () {
        var selfEl = this;
        var selectedVal = '';
        var radios = selfEl.querySelectorAll ? selfEl.querySelectorAll('input.wx-radio-el') : [];
        for (var ri = 0; ri < radios.length; ri++) {
          if (radios[ri].checked) { selectedVal = radios[ri].getAttribute('data-wx-value') || radios[ri].value || ''; break; }
        }
        emitEvent(node.events.change.handler, {
          type: 'change',
          target: { id: selfEl.id || '', dataset: ds },
          currentTarget: { id: selfEl.id || '', dataset: ds },
          detail: { value: selectedVal },
        }, buildCompEventExtra(compContext));
      });
    }

    Object.keys(node.events || {}).forEach(function (wxEvent) {
      if (tag === 'scroll-view' && (wxEvent === 'scroll' || wxEvent === 'scrolltolower' || wxEvent === 'scrolltoupper')) return;
      if ((tag === 'checkbox-group' || tag === 'radio-group') && wxEvent === 'change') return;
      var binding = node.events[wxEvent];
      var domEvent = wxEvent;
      if (wxEvent === 'tap') domEvent = 'click';
      else if (wxEvent === 'longpress') domEvent = 'contextmenu';
      else if (wxEvent === 'changing' && tag === 'slider') domEvent = 'input';

      attachManagedHandler(el, domEvent, function (domEvt) {
        if (inspectMode) return;
        if (binding.catch) domEvt.stopPropagation();
        var selfEl = this;
        var detail = {};
        if (tag === 'input' || tag === 'textarea') detail.value = selfEl.value;
        else if (tag === 'slider') detail.value = Number(selfEl.value);
        else if (tag === 'switch' || tag === 'checkbox' || tag === 'radio') detail.value = selfEl.checked;
        else { detail.x = domEvt.clientX || 0; detail.y = domEvt.clientY || 0; }

        emitEvent(
          binding.handler,
          {
            type: wxEvent,
            timeStamp: domEvt.timeStamp,
            target: { id: selfEl.id || '', dataset: ds },
            currentTarget: { id: selfEl.id || '', dataset: ds },
            detail: detail,
          },
          buildCompEventExtra(compContext)
        );
      });
    });

    if (tag !== 'image' && tag !== 'input' && tag !== 'switch' && tag !== 'slider' && tag !== 'checkbox' && tag !== 'radio' && tag !== 'canvas') {
      var childCompCtx = compContext;
      if (tag === 'radio-group') {
        childCompCtx = Object.assign({}, compContext || {}, { radioGroupName: 'rg_' + nodePath });
      }
      el.appendChild(renderChildren(node.children, scope, templates, childCompCtx, nodePath));
    }
    container.appendChild(el);
  }

  // ==================== 增量 Keyed DOM Diff / Patch 引擎 ====================
  function supportsIncrementalPatch(container) {
    return Boolean(
      container &&
      container.childNodes &&
      typeof container.insertBefore === 'function' &&
      typeof container.removeChild === 'function' &&
      typeof container.replaceChild === 'function'
    );
  }

  function isSamePatchableNode(oldNode, nextNode) {
    if (!oldNode || !nextNode) return false;
    if (oldNode.nodeType !== nextNode.nodeType) return false;
    if (oldNode.nodeType === 3) return true;
    if (oldNode.nodeType === 1) {
      if (oldNode.tagName !== nextNode.tagName) return false;
      if (oldNode.tagName === 'INPUT' && oldNode.type !== nextNode.type) return false;
      if ((oldNode.getAttribute('data-wxa-tag') || '') !== (nextNode.getAttribute('data-wxa-tag') || '')) return false;
      return true;
    }
    return false;
  }

  function patchAttributesAndProps(oldEl, nextEl) {
    // 1. 移除旧节点上不再存在的属性
    var oldAttrs = oldEl.attributes;
    var toRemove = [];
    for (var i = 0; i < oldAttrs.length; i++) {
      var attrName = oldAttrs[i].name;
      if (!nextEl.hasAttribute(attrName)) {
        toRemove.push(attrName);
      }
    }
    for (var r = 0; r < toRemove.length; r++) {
      oldEl.removeAttribute(toRemove[r]);
    }

    // 2. 增量设置新增或变更的属性
    var nextAttrs = nextEl.attributes;
    for (var j = 0; j < nextAttrs.length; j++) {
      var na = nextAttrs[j];
      if (oldEl.getAttribute(na.name) !== na.value) {
        oldEl.setAttribute(na.name, na.value);
      }
    }

    // 3. 同步表单受控属性（保护正在输入的焦点元素光标不跳动）
    var tn = oldEl.tagName;
    if (tn === 'INPUT' || tn === 'TEXTAREA') {
      if (oldEl.type === 'checkbox' || oldEl.type === 'radio') {
        if (oldEl.checked !== nextEl.checked) oldEl.checked = nextEl.checked;
      } else if (oldEl.value !== nextEl.value) {
        oldEl.value = nextEl.value;
      }
      if (oldEl.disabled !== nextEl.disabled) oldEl.disabled = nextEl.disabled;
    } else if (tn === 'SELECT') {
      if (oldEl.value !== nextEl.value) oldEl.value = nextEl.value;
    } else if (tn === 'BUTTON') {
      if (oldEl.disabled !== nextEl.disabled) oldEl.disabled = nextEl.disabled;
    }

    // 4. 同步自定义事件委托表（确保闭包永远指向最新 scope/dataset，且零重复绑定）
    if (nextEl.__wxaHandlers__) {
      oldEl.__wxaHandlers__ = nextEl.__wxaHandlers__;
      Object.keys(nextEl.__wxaHandlers__).forEach(function (domEvent) {
        if (!oldEl.__wxaBoundEvents__) oldEl.__wxaBoundEvents__ = Object.create(null);
        if (!oldEl.__wxaBoundEvents__[domEvent]) {
          oldEl.__wxaBoundEvents__[domEvent] = true;
          oldEl.addEventListener(domEvent, function (e) {
            var list = oldEl.__wxaHandlers__ && oldEl.__wxaHandlers__[domEvent];
            if (!list) return;
            for (var k = 0; k < list.length; k++) {
              list[k].call(oldEl, e);
            }
          });
        }
      });
    } else if (oldEl.__wxaHandlers__) {
      oldEl.__wxaHandlers__ = Object.create(null);
    }

    oldEl.__wxaKey = nextEl.__wxaKey;
  }

  function patchSingleNode(oldNode, nextNode) {
    if (oldNode.nodeType === 3) {
      if (oldNode.nodeValue !== nextNode.nodeValue) {
        oldNode.nodeValue = nextNode.nodeValue;
      }
      oldNode.__wxaKey = nextNode.__wxaKey;
      return;
    }
    if (oldNode.nodeType === 1) {
      patchAttributesAndProps(oldNode, nextNode);
      patchChildren(oldNode, nextNode);
    }
  }

  function patchChildren(oldParent, nextParent) {
    var oldNodes = Array.prototype.slice.call(oldParent.childNodes || []);
    var nextNodes = Array.prototype.slice.call(nextParent.childNodes || []);

    var oldKeyMap = Object.create(null);
    var nextKeySet = new Set();
    var usedOld = new Set();
    for (var i = 0; i < oldNodes.length; i++) {
      var k = oldNodes[i].__wxaKey;
      if (k && !oldKeyMap[k]) oldKeyMap[k] = oldNodes[i];
    }
    for (var nk = 0; nk < nextNodes.length; nk++) {
      if (nextNodes[nk].__wxaKey) nextKeySet.add(nextNodes[nk].__wxaKey);
    }

    var finalNodes = [];
    for (var j = 0; j < nextNodes.length; j++) {
      var nextChild = nextNodes[j];
      var matched = null;

      // 优先按稳定 __wxaKey 精确复用真实 DOM 节点
      if (nextChild.__wxaKey && oldKeyMap[nextChild.__wxaKey] && !usedOld.has(oldKeyMap[nextChild.__wxaKey])) {
        var candidate = oldKeyMap[nextChild.__wxaKey];
        if (isSamePatchableNode(candidate, nextChild)) {
          matched = candidate;
        }
      }

      // 其次按同索引同类型复用（严禁抢占带有不同显式 key 或已被后续 key 预约的节点）
      if (!matched && oldNodes[j] && !usedOld.has(oldNodes[j]) && isSamePatchableNode(oldNodes[j], nextChild)) {
        var oldK = oldNodes[j].__wxaKey;
        var nextK = nextChild.__wxaKey;
        var keyConflict = Boolean(oldK && nextK && oldK !== nextK);
        var reservedByLater = Boolean(oldK && nextKeySet.has(oldK));
        if (!keyConflict && !reservedByLater) {
          matched = oldNodes[j];
        }
      }

      if (matched) {
        usedOld.add(matched);
        patchSingleNode(matched, nextChild);
        finalNodes.push(matched);
      } else {
        finalNodes.push(nextChild);
      }
    }

    // 删除不再需要的旧节点
    for (var d = 0; d < oldNodes.length; d++) {
      if (!usedOld.has(oldNodes[d]) && oldNodes[d].parentNode === oldParent) {
        oldParent.removeChild(oldNodes[d]);
      }
    }

    // 精准对齐节点顺序（原地未移动的节点绝不触发重插，完整保留 scrollTop 与动画）
    for (var p = 0; p < finalNodes.length; p++) {
      var desired = finalNodes[p];
      var currentAtPos = oldParent.childNodes[p] || null;
      if (desired !== currentAtPos) {
        oldParent.insertBefore(desired, currentAtPos);
      }
    }
  }

  // ==================== wx.createSelectorQuery 真实 DOM 查询 ====================
  function buildQueryItemResult(el, task) {
    if (!el) return null;
    if (task.selector === '__viewport__') {
      return {
        id: '',
        dataset: {},
        scrollLeft: window.scrollX || document.documentElement.scrollLeft || 0,
        scrollTop: window.scrollY || document.documentElement.scrollTop || 0,
        scrollWidth: document.documentElement.scrollWidth || window.innerWidth || 0,
        scrollHeight: document.documentElement.scrollHeight || window.innerHeight || 0,
        width: window.innerWidth || document.documentElement.clientWidth || 0,
        height: window.innerHeight || document.documentElement.clientHeight || 0,
      };
    }
    var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
    var dsCopy = Object.assign({}, el.dataset || {});
    if (task.mode === 'rect') {
      return {
        id: el.id || '',
        dataset: dsCopy,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    }
    if (task.mode === 'scrollOffset') {
      return {
        id: el.id || '',
        dataset: dsCopy,
        scrollLeft: el.scrollLeft || 0,
        scrollTop: el.scrollTop || 0,
        scrollWidth: el.scrollWidth || 0,
        scrollHeight: el.scrollHeight || 0,
      };
    }
    var f = task.fields || {};
    var out = {};
    if (f.id) out.id = el.id || '';
    if (f.dataset) out.dataset = dsCopy;
    if (f.rect) {
      out.left = rect.left; out.right = rect.right; out.top = rect.top; out.bottom = rect.bottom;
    }
    if (f.size) {
      out.width = rect.width; out.height = rect.height;
    }
    if (f.scrollOffset) {
      out.scrollLeft = el.scrollLeft || 0; out.scrollTop = el.scrollTop || 0;
      out.scrollWidth = el.scrollWidth || 0; out.scrollHeight = el.scrollHeight || 0;
    }
    if (Array.isArray(f.computedStyle) && window.getComputedStyle) {
      var cs = window.getComputedStyle(el);
      f.computedStyle.forEach(function (prop) { out[prop] = cs[prop] || ''; });
    }
    if (Array.isArray(f.properties)) {
      f.properties.forEach(function (prop) { out[prop] = el[prop] !== undefined ? el[prop] : el.getAttribute(prop); });
    }
    return out;
  }

  function handleSelectorQuery(msg) {
    var root = document.getElementById('wxa-root');
    var scopeRoot = root;
    if (msg.scopeCompKey && root && root.querySelector) {
      var foundComp = root.querySelector('[data-wxa-comp-key="' + msg.scopeCompKey.replace(/"/g, '\\"') + '"]');
      if (foundComp) scopeRoot = foundComp;
    }
    var results = (msg.tasks || []).map(function (task) {
      if (task.selector === '__viewport__') {
        return buildQueryItemResult(document.documentElement, task);
      }
      if (!scopeRoot || !scopeRoot.querySelector) return task.all ? [] : null;
      try {
        if (task.all) {
          var list = scopeRoot.querySelectorAll(task.selector);
          return Array.prototype.map.call(list, function (el) { return buildQueryItemResult(el, task); });
        }
        var el = scopeRoot.querySelector(task.selector);
        return buildQueryItemResult(el, task);
      } catch (_) {
        return task.all ? [] : null;
      }
    });
    window.parent.postMessage(
      {
        __wxaBridge: true,
        from: 'webview',
        webviewId: state.webviewId,
        type: 'selectorQueryResult',
        callbackId: msg.callbackId,
        results: results,
      },
      '*'
    );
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

  function syncComponentsToService() {
    if (!state.pageMounted) return;
    var sig = '';
    try {
      sig = JSON.stringify(renderedComponents);
    } catch (_) {
      sig = String(Date.now());
    }
    if (sig === lastSyncedCompSig) return;
    lastSyncedCompSig = sig;
    window.parent.postMessage(
      {
        __wxaBridge: true,
        from: 'webview',
        webviewId: state.webviewId,
        type: 'syncComponents',
        components: renderedComponents.slice(),
      },
      '*'
    );
  }

  function render() {
    if (isComposing) {
      pendingRenderAfterComposition = true;
      return;
    }
    var root = document.getElementById('wxa-root');
    if (!root) return;

    clearActiveTimers();
    renderedComponents = [];
    nodeUidSeq = 1;

    var nextFrag = renderChildren(state.wxmlAst, state.data, state.templates, null, 'p');

    if (supportsIncrementalPatch(root)) {
      // 增量 Keyed DOM Diff：原地更新属性与文本，完整保留滚动位置、动画过渡与焦点状态
      patchChildren(root, nextFrag);
    } else {
      // 极简测试沙箱降级路径
      root.innerHTML = '';
      root.appendChild(nextFrag);
    }

    syncComponentsToService();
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
      compWxsCache = Object.create(null);
      lastSyncedCompSig = '';
      state.pageMounted = false;
      applyStyles();
      render();
      window.parent.postMessage(
        { __wxaBridge: true, from: 'webview', webviewId: state.webviewId, type: 'webviewReady' },
        '*'
      );
      return;
    }

    if (msg.type === 'initPageView' || msg.type === 'appDataChange') {
      if (msg.type === 'initPageView') {
        state.pageMounted = true;
        lastSyncedCompSig = '';
      }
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
      compWxsCache = Object.create(null);
      render();
      return;
    }

    if (msg.type === 'selectorQuery') {
      handleSelectorQuery(msg);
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
