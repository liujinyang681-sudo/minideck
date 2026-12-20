/**
 * MiniDeck 逻辑层运行时（AppService 线程，运行在独立隐藏 iframe 中）。
 * 完整模拟微信双线程架构中的 Service 线程：
 * - 维护 App / Page / Component / Behavior 实例与 10 层页面栈
 * - 支持自定义组件全生命周期（created / attached / ready / detached）、observers、behaviors 与稳定实例 ID
 * - 支持 miniprogram_npm 模块解析与 wxa.setup.js（seedStorage / mockApi / interceptRequest / defineSetup）
 * - 支持 JS 细粒度热替换（保留页面栈与当前 page.data）
 * - 提供与设备视口、网络状态、模拟定位实时联动的 wx.* API（含 createSelectorQuery / nextTick / createAnimation）
 * - 向宿主调试台实时上报 Console、Network、AppData 与 Storage 状态
 */
(function () {
  var modules = Object.create(null);
  var moduleCache = Object.create(null);
  var pageDefs = Object.create(null);
  var componentDefs = Object.create(null);
  var appDef = null;
  var appInstance = null;
  var pageStack = []; // [{ webviewId, route, options, instance }]
  var currentRegisterRoute = '';
  var manifest = null;
  var pendingCallbacks = Object.create(null);
  var cbSeq = 1;
  var netSeq = 1;
  var requestInterceptors = [];

  // 与宿主工具栏/高级设置实时同步的设备运行环境
  var deviceEnv = {
    name: 'iPhone 15',
    brand: 'minideck',
    model: 'iPhone 15',
    width: 393,
    height: 852,
    pixelRatio: 3,
    statusBarHeight: 47,
    safeAreaBottom: 34,
    networkType: 'wifi',
    location: {
      latitude: 31.2304,
      longitude: 121.4737,
      speed: 0,
      accuracy: 15,
    },
  };

  function clone(val) {
    if (val === null || typeof val !== 'object') return val;
    try {
      return JSON.parse(JSON.stringify(val));
    } catch (_) {
      return val;
    }
  }

  function postBridge(payload) {
    window.parent.postMessage(Object.assign({ __wxaBridge: true, from: 'service' }, payload), '*');
  }

  // 捕获逻辑层 console 并同步到宿主调试台
  ['log', 'info', 'warn', 'error'].forEach(function (level) {
    var orig = console[level];
    console[level] = function () {
      if (typeof orig === 'function') orig.apply(console, arguments);
      var args = Array.prototype.slice.call(arguments).map(function (item) {
        if (typeof item === 'string') return item;
        if (item instanceof Error) return item.stack || item.message;
        try {
          return JSON.stringify(item);
        } catch (_) {
          return String(item);
        }
      });
      postBridge({
        type: 'console',
        level: level,
        text: args.join(' '),
        timestamp: Date.now(),
      });
    };
  });

  function tryResolveExact(candidate) {
    if (modules[candidate]) return candidate;
    if (modules[candidate + '.js']) return candidate + '.js';
    if (modules[candidate + '/index.js']) return candidate + '/index.js';
    return null;
  }

  function normalizeModulePath(fromId, request) {
    var req = String(request || '');
    var baseDir = fromId.includes('/') ? fromId.slice(0, fromId.lastIndexOf('/')) : '';

    // 1. 裸包名优先按微信小程序规范逐级向上查找 miniprogram_npm
    if (req && !req.startsWith('./') && !req.startsWith('../') && !req.startsWith('/')) {
      var segs = baseDir ? baseDir.split('/') : [];
      for (var d = segs.length; d >= 0; d--) {
        var prefix = d > 0 ? segs.slice(0, d).join('/') + '/' : '';
        var npmHit = tryResolveExact(prefix + 'miniprogram_npm/' + req);
        if (npmHit) return npmHit;
      }
      var directHit = tryResolveExact(req);
      if (directHit) return directHit;
    }

    // 2. 相对路径 / 绝对路径解析
    var combined = req.startsWith('/') ? req.slice(1) : baseDir ? baseDir + '/' + req : req;
    var parts = combined.split('/');
    var resolved = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p || p === '.') continue;
      if (p === '..') resolved.pop();
      else resolved.push(p);
    }
    var joined = resolved.join('/');
    return tryResolveExact(joined) || joined;
  }

  function loadModuleById(id, forceReload) {
    if (!forceReload && moduleCache[id]) return moduleCache[id].exports;
    var factory = modules[id];
    if (!factory) {
      throw new Error('[MiniDeck Service] 未找到模块: ' + id);
    }
    var mod = { exports: {} };
    moduleCache[id] = mod;
    factory(createRequire(id), mod, mod.exports, wx, App, Page, Component, Behavior, getApp, getCurrentPages);
    return mod.exports;
  }

  function createRequire(fromId) {
    return function require(request) {
      var id = normalizeModulePath(fromId, request);
      if (!modules[id] && !moduleCache[id]) {
        throw new Error('[MiniDeck Service] 未找到模块: ' + request + ' (解析为 ' + id + ')');
      }
      return loadModuleById(id, false);
    };
  }

  var FORBIDDEN_KEYS = Object.create(null);
  FORBIDDEN_KEYS['__proto__'] = true;
  FORBIDDEN_KEYS['prototype'] = true;
  FORBIDDEN_KEYS['constructor'] = true;

  function setByPath(target, rawPath, value) {
    var tokens = [];
    String(rawPath || '').replace(/([^.\[\]]+)|\[(\d+)\]/g, function (_, key, idx) {
      tokens.push(idx !== undefined ? Number(idx) : key);
    });
    if (!tokens.length) return;
    for (var k = 0; k < tokens.length; k++) {
      if (FORBIDDEN_KEYS[String(tokens[k])]) {
        console.warn('[MiniDeck Service] 已拦截潜在原型链污染路径:', rawPath);
        return;
      }
    }
    var curr = target;
    for (var i = 0; i < tokens.length - 1; i++) {
      var tk = tokens[i];
      var next = tokens[i + 1];
      if (curr[tk] === undefined || curr[tk] === null || typeof curr[tk] !== 'object') {
        curr[tk] = typeof next === 'number' ? [] : {};
      }
      curr = curr[tk];
    }
    curr[tokens[tokens.length - 1]] = value;
  }

  var WeixinJSBridge = {
    publish: function (eventName, params, webviewIds) {
      postBridge({
        type: 'publish',
        eventName: eventName,
        params: params,
        webviewIds: webviewIds || [],
      });
    },
    invoke: function (apiName, args, callback) {
      var callbackId = cbSeq++;
      if (typeof callback === 'function') {
        pendingCallbacks[callbackId] = callback;
      }
      postBridge({
        type: 'invoke',
        apiName: apiName,
        args: args || {},
        callbackId: callbackId,
      });
    },
  };
  window.WeixinJSBridge = WeixinJSBridge;

  window.__wxaDefineModule = function (id, factory) {
    modules[id] = factory;
  };

  function App(options) {
    appDef = options || {};
  }

  function Page(options) {
    if (currentRegisterRoute) {
      pageDefs[currentRegisterRoute] = options || {};
    }
  }

  function Component(options) {
    if (currentRegisterRoute) {
      componentDefs[currentRegisterRoute] = options || {};
    }
  }

  function Behavior(options) {
    return Object.assign({ __isBehavior: true }, options || {});
  }

  function getByPath(obj, rawPath) {
    if (!obj || !rawPath) return undefined;
    var tokens = [];
    String(rawPath).replace(/([^.\[\]]+)|\[(\d+)\]/g, function (_, key, idx) {
      tokens.push(idx !== undefined ? Number(idx) : key);
    });
    var curr = obj;
    for (var i = 0; i < tokens.length; i++) {
      if (curr === null || curr === undefined) return undefined;
      curr = curr[tokens[i]];
    }
    return curr;
  }

  function getPropDefaultValue(propDef) {
    if (propDef === null || propDef === undefined) return null;
    if (propDef === String) return '';
    if (propDef === Number) return 0;
    if (propDef === Boolean) return false;
    if (propDef === Array) return [];
    if (propDef === Object) return null;
    if (typeof propDef === 'object') {
      if (Object.prototype.hasOwnProperty.call(propDef, 'value')) {
        return clone(propDef.value);
      }
      return getPropDefaultValue(propDef.type);
    }
    return null;
  }

  /**
   * 递归合并 Behavior 链与组件自身定义（完全遵循微信 behaviors 合并规则）。
   */
  function resolveComponentDef(rawDef) {
    var merged = {
      properties: {},
      data: {},
      methods: {},
      observers: [],
      lifetimes: { created: [], attached: [], ready: [], moved: [], detached: [] },
      options: {},
    };
    if (!rawDef || typeof rawDef !== 'object') return merged;

    function applyOne(def) {
      if (!def || typeof def !== 'object') return;
      if (Array.isArray(def.behaviors)) {
        def.behaviors.forEach(function (beh) {
          if (beh && typeof beh === 'object') applyOne(beh);
        });
      }
      if (def.options && typeof def.options === 'object') {
        Object.assign(merged.options, def.options);
      }
      if (def.properties && typeof def.properties === 'object') {
        Object.assign(merged.properties, def.properties);
      }
      if (def.data && typeof def.data === 'object') {
        Object.assign(merged.data, clone(def.data));
      }
      if (def.methods && typeof def.methods === 'object') {
        Object.assign(merged.methods, def.methods);
      }
      if (def.observers && typeof def.observers === 'object') {
        Object.keys(def.observers).forEach(function (expr) {
          if (typeof def.observers[expr] === 'function') {
            merged.observers.push({ expr: expr, fn: def.observers[expr] });
          }
        });
      }
      ['created', 'attached', 'ready', 'moved', 'detached'].forEach(function (hook) {
        var fn = (def.lifetimes && typeof def.lifetimes[hook] === 'function')
          ? def.lifetimes[hook]
          : (typeof def[hook] === 'function' ? def[hook] : null);
        if (fn) merged.lifetimes[hook].push(fn);
      });
    }

    applyOne(rawDef);
    return merged;
  }

  function matchObserverExpr(expr, changedKeys) {
    var trimmed = String(expr || '').trim();
    if (!trimmed) return false;
    if (trimmed === '**') return changedKeys.length > 0;
    var watchFields = trimmed.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    for (var i = 0; i < watchFields.length; i++) {
      var wf = watchFields[i];
      if (wf === '**') return true;
      var baseWf = wf.replace(/\.\*\*$/, '');
      for (var j = 0; j < changedKeys.length; j++) {
        var ck = changedKeys[j];
        if (ck === baseWf || ck.startsWith(baseWf + '.') || ck.startsWith(baseWf + '[') || baseWf.startsWith(ck + '.')) {
          return true;
        }
      }
    }
    return false;
  }

  function invokeComponentObservers(compInst, mergedDef, changedKeys) {
    if (!changedKeys || !changedKeys.length || !mergedDef.observers.length) return;
    mergedDef.observers.forEach(function (obs) {
      if (!matchObserverExpr(obs.expr, changedKeys)) return;
      var fields = obs.expr.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      var args = fields.map(function (f) {
        if (f === '**') return clone(compInst.data);
        var clean = f.replace(/\.\*\*$/, '');
        return clone(getByPath(compInst.data, clean));
      });
      try {
        obs.fn.apply(compInst, args);
      } catch (err) {
        console.error('[Component observer Error]', compInst.is, obs.expr, err);
      }
    });
  }

  function runComponentLifetime(compInst, mergedDef, hookName) {
    var hooks = (mergedDef.lifetimes && mergedDef.lifetimes[hookName]) || [];
    hooks.forEach(function (fn) {
      try {
        fn.call(compInst);
      } catch (err) {
        console.error('[Component.' + hookName + ' Error]', compInst.is, err);
      }
    });
  }

  function pushComponentsDataToWebview(entry) {
    WeixinJSBridge.publish(
      'appDataChange',
      {
        data: clone(entry.instance.data),
        componentsData: clone(entry.instance.__componentsData__),
      },
      [entry.webviewId]
    );
    emitAppDataSnapshot();
  }

  function ensureComponentInstance(entry, descriptor) {
    var instKey = descriptor.instKey;
    var compRoute = descriptor.compRoute;
    var rawDef = componentDefs[compRoute] || {};
    var mergedDef = resolveComponentDef(rawDef);
    var incomingProps = descriptor.props || {};
    var compEvents = descriptor.events || {};

    var existing = entry.componentInstances[instKey];
    if (existing) {
      existing.__events__ = compEvents;
      existing.id = descriptor.id || existing.id || '';
      existing.dataset = clone(descriptor.dataset || {});
      var changedPropKeys = [];
      Object.keys(mergedDef.properties).forEach(function (propName) {
        if (!Object.prototype.hasOwnProperty.call(incomingProps, propName)) return;
        var nextVal = incomingProps[propName];
        var prevVal = existing.properties[propName];
        if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) {
          existing.properties[propName] = clone(nextVal);
          existing.data[propName] = clone(nextVal);
          changedPropKeys.push(propName);
          var propDef = mergedDef.properties[propName];
          if (propDef && typeof propDef === 'object' && typeof propDef.observer === 'function') {
            try {
              propDef.observer.call(existing, clone(nextVal), clone(prevVal));
            } catch (err) {
              console.error('[Component property.observer Error]', compRoute, propName, err);
            }
          }
        }
      });
      // 同时同步未在 properties 显式声明的透传属性
      Object.keys(incomingProps).forEach(function (propName) {
        if (Object.prototype.hasOwnProperty.call(mergedDef.properties, propName)) return;
        var nextVal = incomingProps[propName];
        if (JSON.stringify(existing.properties[propName]) !== JSON.stringify(nextVal)) {
          existing.properties[propName] = clone(nextVal);
          existing.data[propName] = clone(nextVal);
          changedPropKeys.push(propName);
        }
      });
      if (changedPropKeys.length) {
        entry.instance.__componentsData__[instKey] = existing.data;
        invokeComponentObservers(existing, existing.__mergedDef__, changedPropKeys);
        pushComponentsDataToWebview(entry);
      }
      return existing;
    }

    // 创建全新持久化组件实例
    var initialProps = {};
    Object.keys(mergedDef.properties).forEach(function (propName) {
      initialProps[propName] = Object.prototype.hasOwnProperty.call(incomingProps, propName)
        ? clone(incomingProps[propName])
        : getPropDefaultValue(mergedDef.properties[propName]);
    });
    Object.keys(incomingProps).forEach(function (propName) {
      if (!Object.prototype.hasOwnProperty.call(initialProps, propName)) {
        initialProps[propName] = clone(incomingProps[propName]);
      }
    });

    var initialData = Object.assign({}, clone(mergedDef.data || {}), clone(initialProps));
    var dirtyDuringInit = false;

    var compInst = {
      is: compRoute,
      id: descriptor.id || '',
      dataset: clone(descriptor.dataset || {}),
      __instKey__: instKey,
      __mergedDef__: mergedDef,
      __events__: compEvents,
      data: initialData,
      properties: initialProps,
      setData: function (patch, callback) {
        if (!patch || typeof patch !== 'object') return;
        var changedKeys = Object.keys(patch);
        changedKeys.forEach(function (pk) {
          setByPath(compInst.data, pk, clone(patch[pk]));
        });
        entry.instance.__componentsData__[instKey] = compInst.data;
        invokeComponentObservers(compInst, mergedDef, changedKeys);
        if (compInst.__initializing__) {
          dirtyDuringInit = true;
        } else {
          pushComponentsDataToWebview(entry);
        }
        if (typeof callback === 'function') {
          setTimeout(callback, 0);
        }
      },
      triggerEvent: function (customEventName, detail, option) {
        var parentHandler = compInst.__events__ && compInst.__events__[String(customEventName || '').toLowerCase()];
        if (parentHandler && typeof entry.instance[parentHandler] === 'function') {
          entry.instance[parentHandler]({
            type: customEventName,
            detail: detail !== undefined ? detail : {},
            currentTarget: { id: compInst.id, dataset: clone(compInst.dataset) },
            target: { id: compInst.id, dataset: clone(compInst.dataset) },
          });
        }
      },
      createSelectorQuery: function () {
        return wx.createSelectorQuery().in(compInst);
      },
      selectComponent: function (selector) {
        return selectComponentsInPage(entry, selector, true);
      },
      selectAllComponents: function (selector) {
        return selectComponentsInPage(entry, selector, false);
      },
    };

    Object.keys(mergedDef.methods).forEach(function (mName) {
      if (typeof mergedDef.methods[mName] === 'function') {
        compInst[mName] = mergedDef.methods[mName].bind(compInst);
      }
    });

    entry.componentInstances[instKey] = compInst;
    entry.instance.__componentsData__[instKey] = compInst.data;

    compInst.__initializing__ = true;
    runComponentLifetime(compInst, mergedDef, 'created');
    var initKeys = Object.keys(initialProps);
    if (initKeys.length) {
      invokeComponentObservers(compInst, mergedDef, initKeys);
    }
    runComponentLifetime(compInst, mergedDef, 'attached');
    compInst.__initializing__ = false;

    if (dirtyDuringInit) {
      pushComponentsDataToWebview(entry);
    }
    setTimeout(function () {
      if (entry.componentInstances[instKey] === compInst) {
        runComponentLifetime(compInst, mergedDef, 'ready');
      }
    }, 0);

    return compInst;
  }

  function selectComponentsInPage(entry, selector, single) {
    var sel = String(selector || '').trim();
    var hits = [];
    Object.keys(entry.componentInstances || {}).forEach(function (k) {
      var inst = entry.componentInstances[k];
      if (!inst) return;
      if (sel.startsWith('#') && inst.id === sel.slice(1)) hits.push(inst);
      else if (sel.startsWith('.') && inst.is.indexOf(sel.slice(1)) !== -1) hits.push(inst);
      else if (inst.is === sel) hits.push(inst);
    });
    return single ? (hits[0] || null) : hits;
  }

  function syncPageComponents(entry, descriptors) {
    var activeKeys = Object.create(null);
    (descriptors || []).forEach(function (desc) {
      if (!desc || !desc.instKey) return;
      activeKeys[desc.instKey] = true;
      ensureComponentInstance(entry, desc);
    });

    // 卸载视图层已移除的组件实例，触发 detached 生命周期
    var removedAny = false;
    Object.keys(entry.componentInstances).forEach(function (k) {
      if (!activeKeys[k]) {
        var inst = entry.componentInstances[k];
        delete entry.componentInstances[k];
        delete entry.instance.__componentsData__[k];
        runComponentLifetime(inst, inst.__mergedDef__, 'detached');
        removedAny = true;
      }
    });
    if (removedAny) {
      emitAppDataSnapshot();
    }
  }

  function getApp() {
    return appInstance;
  }

  function getCurrentPages() {
    return pageStack.map(function (item) {
      return item.instance;
    });
  }

  function callResult(opts, ok, payload) {
    if (!opts) return;
    if (ok && typeof opts.success === 'function') opts.success(payload);
    if (!ok && typeof opts.fail === 'function') opts.fail(payload);
    if (typeof opts.complete === 'function') opts.complete(payload);
  }

  var STORAGE_PREFIX = '__wxa_storage__:';

  function readAllStorage() {
    var result = {};
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.startsWith(STORAGE_PREFIX)) {
        var shortKey = k.slice(STORAGE_PREFIX.length);
        result[shortKey] = wx.getStorageSync(shortKey);
      }
    }
    return result;
  }

  function emitStorageSnapshot() {
    postBridge({ type: 'storageSnapshot', storage: readAllStorage() });
  }

  function emitAppDataSnapshot() {
    var top = pageStack[pageStack.length - 1];
    postBridge({
      type: 'appDataSnapshot',
      route: top ? top.route : '',
      webviewId: top ? top.webviewId : null,
      pageData: top ? clone(top.instance.data) : null,
      componentsData: top ? clone(top.instance.__componentsData__ || {}) : {},
      globalData: appInstance && appInstance.globalData ? clone(appInstance.globalData) : {},
      stack: pageStack.map(function (it) {
        return { webviewId: it.webviewId, route: it.route, options: it.options };
      }),
    });
  }

  function emitNetworkRecord(record) {
    postBridge({ type: 'networkRecord', record: record });
  }

  function matchInterceptor(url) {
    for (var i = 0; i < requestInterceptors.length; i++) {
      var item = requestInterceptors[i];
      if (typeof item.matcher === 'string' && url.includes(item.matcher)) return item.handler;
      if (item.matcher instanceof RegExp && item.matcher.test(url)) return item.handler;
      if (typeof item.matcher === 'function' && item.matcher(url)) return item.handler;
    }
    return null;
  }

  var wx = {
    navigateTo: function (opts) {
      if (!opts || !opts.url) return callResult(opts, false, { errMsg: 'navigateTo:fail missing url' });
      WeixinJSBridge.invoke('navigateTo', { url: opts.url }, function (res) {
        callResult(opts, res.ok !== false, res);
      });
    },
    redirectTo: function (opts) {
      if (!opts || !opts.url) return callResult(opts, false, { errMsg: 'redirectTo:fail missing url' });
      WeixinJSBridge.invoke('redirectTo', { url: opts.url }, function (res) {
        callResult(opts, res.ok !== false, res);
      });
    },
    switchTab: function (opts) {
      if (!opts || !opts.url) return callResult(opts, false, { errMsg: 'switchTab:fail missing url' });
      WeixinJSBridge.invoke('switchTab', { url: opts.url }, function (res) {
        callResult(opts, res.ok !== false, res);
      });
    },
    reLaunch: function (opts) {
      if (!opts || !opts.url) return callResult(opts, false, { errMsg: 'reLaunch:fail missing url' });
      WeixinJSBridge.invoke('reLaunch', { url: opts.url }, function (res) {
        callResult(opts, res.ok !== false, res);
      });
    },
    navigateBack: function (opts) {
      var delta = (opts && opts.delta) || 1;
      WeixinJSBridge.invoke('navigateBack', { delta: delta }, function (res) {
        callResult(opts, res.ok !== false, res);
      });
    },

    setNavigationBarTitle: function (opts) {
      WeixinJSBridge.invoke('setNavigationBarTitle', { title: (opts && opts.title) || '' }, function (res) {
        callResult(opts, true, res || { errMsg: 'setNavigationBarTitle:ok' });
      });
    },
    setNavigationBarColor: function (opts) {
      WeixinJSBridge.invoke('setNavigationBarColor', opts || {}, function (res) {
        callResult(opts, true, res || { errMsg: 'setNavigationBarColor:ok' });
      });
    },
    setTabBarBadge: function (opts) {
      WeixinJSBridge.invoke('setTabBarBadge', opts || {}, function (res) {
        callResult(opts, true, res || { errMsg: 'setTabBarBadge:ok' });
      });
    },
    removeTabBarBadge: function (opts) {
      WeixinJSBridge.invoke('removeTabBarBadge', opts || {}, function (res) {
        callResult(opts, true, res || { errMsg: 'removeTabBarBadge:ok' });
      });
    },
    showTabBarRedDot: function (opts) {
      WeixinJSBridge.invoke('showTabBarRedDot', opts || {}, function (res) {
        callResult(opts, true, res || { errMsg: 'showTabBarRedDot:ok' });
      });
    },
    hideTabBarRedDot: function (opts) {
      WeixinJSBridge.invoke('hideTabBarRedDot', opts || {}, function (res) {
        callResult(opts, true, res || { errMsg: 'hideTabBarRedDot:ok' });
      });
    },
    pageScrollTo: function (opts) {
      var top = pageStack[pageStack.length - 1];
      if (top) {
        WeixinJSBridge.publish('pageScrollTo', { scrollTop: (opts && opts.scrollTop) || 0 }, [top.webviewId]);
      }
      callResult(opts, true, { errMsg: 'pageScrollTo:ok' });
    },

    showToast: function (opts) {
      WeixinJSBridge.invoke('showToast', opts || {}, function (res) {
        callResult(opts, true, res || { errMsg: 'showToast:ok' });
      });
    },
    hideToast: function (opts) {
      WeixinJSBridge.invoke('hideToast', {}, function (res) {
        callResult(opts, true, res || { errMsg: 'hideToast:ok' });
      });
    },
    showLoading: function (opts) {
      WeixinJSBridge.invoke('showLoading', opts || {}, function (res) {
        callResult(opts, true, res || { errMsg: 'showLoading:ok' });
      });
    },
    hideLoading: function (opts) {
      WeixinJSBridge.invoke('hideLoading', {}, function (res) {
        callResult(opts, true, res || { errMsg: 'hideLoading:ok' });
      });
    },
    showModal: function (opts) {
      WeixinJSBridge.invoke('showModal', opts || {}, function (res) {
        callResult(opts, true, res);
      });
    },
    showActionSheet: function (opts) {
      WeixinJSBridge.invoke('showActionSheet', opts || {}, function (res) {
        callResult(opts, !res.cancel, res);
      });
    },

    setStorageSync: function (key, data) {
      localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify({ v: data }));
      emitStorageSnapshot();
    },
    getStorageSync: function (key) {
      var raw = localStorage.getItem(STORAGE_PREFIX + key);
      if (raw === null) return '';
      try {
        return JSON.parse(raw).v;
      } catch (_) {
        return raw;
      }
    },
    removeStorageSync: function (key) {
      localStorage.removeItem(STORAGE_PREFIX + key);
      emitStorageSnapshot();
    },
    clearStorageSync: function () {
      var toDelete = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.startsWith(STORAGE_PREFIX)) toDelete.push(k);
      }
      toDelete.forEach(function (k) {
        localStorage.removeItem(k);
      });
      emitStorageSnapshot();
    },
    getStorageInfoSync: function () {
      var keys = Object.keys(readAllStorage());
      return { keys: keys, currentSize: keys.length, limitSize: 10240 };
    },
    setStorage: function (opts) {
      try {
        wx.setStorageSync(opts.key, opts.data);
        callResult(opts, true, { errMsg: 'setStorage:ok' });
      } catch (err) {
        callResult(opts, false, { errMsg: 'setStorage:fail ' + err.message });
      }
    },
    getStorage: function (opts) {
      try {
        var val = wx.getStorageSync(opts.key);
        callResult(opts, true, { data: val, errMsg: 'getStorage:ok' });
      } catch (err) {
        callResult(opts, false, { errMsg: 'getStorage:fail ' + err.message });
      }
    },
    removeStorage: function (opts) {
      wx.removeStorageSync(opts.key);
      callResult(opts, true, { errMsg: 'removeStorage:ok' });
    },
    clearStorage: function (opts) {
      wx.clearStorageSync();
      callResult(opts, true, { errMsg: 'clearStorage:ok' });
    },

    request: function (opts) {
      if (!opts || !opts.url) {
        callResult(opts, false, { errMsg: 'request:fail missing url' });
        return null;
      }
      var reqId = netSeq++;
      var startAt = Date.now();
      var method = (opts.method || 'GET').toUpperCase();
      var targetUrl = opts.url;

      if (deviceEnv.networkType === 'none') {
        var offlineErr = { errMsg: 'request:fail network is offline (simulated)' };
        emitNetworkRecord({
          id: reqId,
          method: method,
          url: targetUrl,
          status: 0,
          duration: 0,
          mocked: false,
          response: offlineErr,
          timestamp: startAt,
        });
        setTimeout(function () {
          callResult(opts, false, offlineErr);
        }, 20);
        return { abort: function () {} };
      }

      var interceptor = matchInterceptor(targetUrl);
      if (interceptor) {
        var delay = deviceEnv.networkType === '3g' ? 600 : 40;
        setTimeout(function () {
          try {
            var mockRes = interceptor({ url: targetUrl, method: method, data: opts.data, header: opts.header || {} });
            var statusCode = (mockRes && mockRes.statusCode) || 200;
            var payloadData = mockRes && Object.prototype.hasOwnProperty.call(mockRes, 'data') ? mockRes.data : mockRes;
            var duration = Date.now() - startAt;
            emitNetworkRecord({
              id: reqId,
              method: method,
              url: targetUrl,
              status: statusCode,
              duration: duration,
              mocked: true,
              response: payloadData,
              timestamp: startAt,
            });
            callResult(opts, true, {
              data: payloadData,
              statusCode: statusCode,
              header: (mockRes && mockRes.header) || { 'x-wxa-mock': '1' },
              errMsg: 'request:ok',
            });
          } catch (err) {
            emitNetworkRecord({
              id: reqId,
              method: method,
              url: targetUrl,
              status: 500,
              duration: Date.now() - startAt,
              mocked: true,
              response: { error: err.message },
              timestamp: startAt,
            });
            callResult(opts, false, { errMsg: 'request:fail mock error: ' + err.message });
          }
        }, delay);
        return { abort: function () {} };
      }

      var fetchUrl = /^https?:\/\//i.test(targetUrl)
        ? '/__wxa__/proxy/' + encodeURIComponent(targetUrl)
        : targetUrl;

      var headers = Object.assign({}, opts.header || {});
      var body = undefined;
      if (method !== 'GET' && method !== 'HEAD' && opts.data !== undefined) {
        if (typeof opts.data === 'object') {
          if (!headers['Content-Type'] && !headers['content-type']) {
            headers['Content-Type'] = 'application/json';
          }
          body = JSON.stringify(opts.data);
        } else {
          body = String(opts.data);
        }
      } else if (opts.data && typeof opts.data === 'object') {
        var qs = Object.keys(opts.data)
          .map(function (k) {
            return encodeURIComponent(k) + '=' + encodeURIComponent(opts.data[k]);
          })
          .join('&');
        if (qs) {
          targetUrl += (targetUrl.includes('?') ? '&' : '?') + qs;
          fetchUrl = /^https?:\/\//i.test(targetUrl)
            ? '/__wxa__/proxy/' + encodeURIComponent(targetUrl)
            : targetUrl;
        }
      }

      var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var runFetch = function () {
        fetch(fetchUrl, {
          method: method,
          headers: headers,
          body: body,
          signal: controller ? controller.signal : undefined,
        })
          .then(function (resp) {
            return resp.text().then(function (text) {
              var data = text;
              if ((opts.dataType || 'json') === 'json') {
                try {
                  data = JSON.parse(text);
                } catch (_) {
                  data = text;
                }
              }
              var respHeaders = {};
              resp.headers.forEach(function (v, k) {
                respHeaders[k] = v;
              });
              emitNetworkRecord({
                id: reqId,
                method: method,
                url: targetUrl,
                status: resp.status,
                duration: Date.now() - startAt,
                mocked: false,
                response: data,
                timestamp: startAt,
              });
              callResult(opts, true, {
                data: data,
                statusCode: resp.status,
                header: respHeaders,
                errMsg: 'request:ok',
              });
            });
          })
          .catch(function (err) {
            emitNetworkRecord({
              id: reqId,
              method: method,
              url: targetUrl,
              status: 0,
              duration: Date.now() - startAt,
              mocked: false,
              response: { error: err.message },
              timestamp: startAt,
            });
            callResult(opts, false, { errMsg: 'request:fail ' + err.message });
          });
      };

      if (deviceEnv.networkType === '3g') {
        setTimeout(runFetch, 700);
      } else {
        runFetch();
      }

      return {
        abort: function () {
          if (controller) controller.abort();
        },
      };
    },

    getWindowInfo: function () {
      var navHeight = 44;
      var windowHeight = Math.max(200, deviceEnv.height - deviceEnv.statusBarHeight - navHeight);
      return {
        pixelRatio: deviceEnv.pixelRatio,
        screenWidth: deviceEnv.width,
        screenHeight: deviceEnv.height,
        windowWidth: deviceEnv.width,
        windowHeight: windowHeight,
        statusBarHeight: deviceEnv.statusBarHeight,
        safeArea: {
          top: deviceEnv.statusBarHeight,
          left: 0,
          right: deviceEnv.width,
          bottom: deviceEnv.height - deviceEnv.safeAreaBottom,
          width: deviceEnv.width,
          height: deviceEnv.height - deviceEnv.statusBarHeight - deviceEnv.safeAreaBottom,
        },
      };
    },
    getSystemInfoSync: function () {
      var win = wx.getWindowInfo();
      return Object.assign({}, win, {
        brand: deviceEnv.brand,
        model: deviceEnv.model,
        language: navigator.language || 'zh-CN',
        version: '8.0.50',
        SDKVersion: '3.4.0-opensource',
        platform: 'devtools',
        deviceOrientation: deviceEnv.width > deviceEnv.height ? 'landscape' : 'portrait',
      });
    },
    getSystemInfo: function (opts) {
      callResult(opts, true, wx.getSystemInfoSync());
    },
    getMenuButtonBoundingClientRect: function () {
      return {
        width: 87,
        height: 32,
        top: deviceEnv.statusBarHeight + 6,
        right: deviceEnv.width - 10,
        bottom: deviceEnv.statusBarHeight + 38,
        left: deviceEnv.width - 97,
      };
    },
    getNetworkType: function (opts) {
      callResult(opts, true, {
        networkType: deviceEnv.networkType,
        errMsg: 'getNetworkType:ok',
      });
    },
    getLocation: function (opts) {
      callResult(
        opts,
        true,
        Object.assign({ errMsg: 'getLocation:ok' }, deviceEnv.location)
      );
    },
    login: function (opts) {
      callResult(opts, true, {
        code: 'wxa_dev_code_' + Math.random().toString(36).slice(2, 10),
        errMsg: 'login:ok',
      });
    },
    getUserProfile: function (opts) {
      callResult(opts, true, {
        userInfo: {
          nickName: 'WXA 开发者',
          avatarUrl: '',
          gender: 0,
          city: 'Shanghai',
          province: 'Shanghai',
          country: 'China',
        },
        errMsg: 'getUserProfile:ok',
      });
    },
    canIUse: function (schema) {
      if (!schema) return false;
      var api = String(schema).split('.')[0];
      return Boolean(wx[api]);
    },
    setClipboardData: function (opts) {
      var data = (opts && opts.data) || '';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(String(data)).catch(function () {});
      }
      wx.showToast({ title: '内容已复制', icon: 'success' });
      callResult(opts, true, { errMsg: 'setClipboardData:ok' });
    },
    vibrateShort: function (opts) {
      callResult(opts, true, { errMsg: 'vibrateShort:ok' });
    },
    nextTick: function (fn) {
      if (typeof fn === 'function') {
        Promise.resolve().then(fn);
      }
    },
    createSelectorQuery: function () {
      var scopeCompKey = '';
      var tasks = [];
      var callbacks = [];
      var query = {
        in: function (compInst) {
          if (compInst && compInst.__instKey__) {
            scopeCompKey = compInst.__instKey__;
          }
          return query;
        },
        select: function (selector) {
          return makeNodeRef(selector, false);
        },
        selectAll: function (selector) {
          return makeNodeRef(selector, true);
        },
        selectViewport: function () {
          return makeNodeRef('__viewport__', false);
        },
        exec: function (done) {
          var top = pageStack[pageStack.length - 1];
          if (!top) {
            var empty = tasks.map(function () { return null; });
            if (typeof done === 'function') done(empty);
            return query;
          }
          var pendingTasks = tasks.slice();
          var pendingCbs = callbacks.slice();
          tasks = [];
          callbacks = [];
          WeixinJSBridge.invoke(
            'selectorQuery',
            { webviewId: top.webviewId, scopeCompKey: scopeCompKey, tasks: pendingTasks },
            function (res) {
              var results = (res && Array.isArray(res.results)) ? res.results : [];
              pendingCbs.forEach(function (cb, idx) {
                if (typeof cb === 'function') cb(results[idx] !== undefined ? results[idx] : null);
              });
              if (typeof done === 'function') done(results);
            }
          );
          return query;
        },
      };

      function makeNodeRef(selector, all) {
        return {
          boundingClientRect: function (cb) {
            tasks.push({ selector: selector, all: all, mode: 'rect' });
            callbacks.push(cb);
            return query;
          },
          scrollOffset: function (cb) {
            tasks.push({ selector: selector, all: all, mode: 'scrollOffset' });
            callbacks.push(cb);
            return query;
          },
          fields: function (fieldOpts, cb) {
            tasks.push({ selector: selector, all: all, mode: 'fields', fields: fieldOpts || {} });
            callbacks.push(cb);
            return query;
          },
          context: function (cb) {
            tasks.push({ selector: selector, all: all, mode: 'fields', fields: { context: true } });
            callbacks.push(cb);
            return query;
          },
        };
      }
      return query;
    },
    createAnimation: function (opts) {
      var baseOpts = Object.assign({ duration: 400, timingFunction: 'linear', delay: 0, transformOrigin: '50% 50% 0' }, opts || {});
      var actions = [];
      var currentRules = [];
      var anim = {
        opacity: function (v) { currentRules.push({ type: 'style', args: ['opacity', v] }); return anim; },
        backgroundColor: function (v) { currentRules.push({ type: 'style', args: ['background-color', v] }); return anim; },
        width: function (v) { currentRules.push({ type: 'style', args: ['width', typeof v === 'number' ? v + 'px' : v] }); return anim; },
        height: function (v) { currentRules.push({ type: 'style', args: ['height', typeof v === 'number' ? v + 'px' : v] }); return anim; },
        translate: function (x, y) { currentRules.push({ type: 'translate', args: [x || 0, y || 0] }); return anim; },
        translateX: function (x) { currentRules.push({ type: 'translateX', args: [x || 0] }); return anim; },
        translateY: function (y) { currentRules.push({ type: 'translateY', args: [y || 0] }); return anim; },
        scale: function (sx, sy) { currentRules.push({ type: 'scale', args: [sx, sy === undefined ? sx : sy] }); return anim; },
        rotate: function (deg) { currentRules.push({ type: 'rotate', args: [deg || 0] }); return anim; },
        step: function (stepOpts) {
          actions.push({ animates: currentRules.slice(), option: Object.assign({}, baseOpts, stepOpts || {}) });
          currentRules = [];
          return anim;
        },
        export: function () {
          var out = { actions: actions.slice() };
          actions = [];
          return out;
        },
      };
      return anim;
    },
  };

  var setupHelpers = {
    seedStorage: function (map) {
      if (!map || typeof map !== 'object') return;
      Object.keys(map).forEach(function (k) {
        wx.setStorageSync(k, map[k]);
      });
    },
    mockApi: function (apiName, impl) {
      if (typeof impl === 'function') {
        wx[apiName] = impl;
      }
    },
    interceptRequest: function (matcher, handler) {
      if (typeof handler === 'function') {
        requestInterceptors.push({ matcher: matcher, handler: handler });
      }
    },
    defineSetup: function (fn) {
      if (typeof fn === 'function') {
        fn({
          wx: wx,
          seedStorage: setupHelpers.seedStorage,
          mockApi: setupHelpers.mockApi,
          interceptRequest: setupHelpers.interceptRequest,
        });
      }
    },
  };

  window.wx = wx;
  window.App = App;
  window.Page = Page;
  window.Component = Component;
  window.Behavior = Behavior;
  window.getApp = getApp;
  window.getCurrentPages = getCurrentPages;
  window.defineSetup = setupHelpers.defineSetup;

  function mountPage(webviewId, route, options) {
    var def = pageDefs[route] || {};
    var instance = {
      route: route,
      __webviewId__: webviewId,
      data: clone(def.data || {}),
    };

    Object.keys(def).forEach(function (key) {
      if (key === 'data') return;
      instance[key] = typeof def[key] === 'function' ? def[key].bind(instance) : clone(def[key]);
    });

    instance.setData = function (patch, callback) {
      if (!patch || typeof patch !== 'object') return;
      Object.keys(patch).forEach(function (k) {
        setByPath(instance.data, k, clone(patch[k]));
      });
      WeixinJSBridge.publish('appDataChange', { data: clone(instance.data) }, [webviewId]);
      emitAppDataSnapshot();
      if (typeof callback === 'function') {
        setTimeout(callback, 0);
      }
    };

    var pageMeta = (manifest && manifest.pages && manifest.pages[route]) || {};
    instance.__componentsData__ = {};
    if (pageMeta.usingComponents) {
      Object.keys(pageMeta.usingComponents).forEach(function (alias) {
        var compRoute = pageMeta.usingComponents[alias];
        var cDef = componentDefs[compRoute];
        if (cDef) {
          instance.__componentsData__[alias] = clone(cDef.data || {});
        }
      });
    }

    var pageEntry = {
      webviewId: webviewId,
      route: route,
      options: options || {},
      instance: instance,
      componentInstances: Object.create(null),
    };

    instance.createSelectorQuery = function () {
      return wx.createSelectorQuery();
    };
    instance.selectComponent = function (selector) {
      return selectComponentsInPage(pageEntry, selector, true);
    };
    instance.selectAllComponents = function (selector) {
      return selectComponentsInPage(pageEntry, selector, false);
    };

    pageStack.push(pageEntry);

    WeixinJSBridge.publish(
      'initPageView',
      {
        route: route,
        data: clone(instance.data),
        componentsData: clone(instance.__componentsData__),
      },
      [webviewId]
    );

    if (typeof instance.onLoad === 'function') {
      try {
        instance.onLoad(options || {});
      } catch (err) {
        console.error('[Page.onLoad Error]', route, err);
      }
    }
    if (typeof instance.onShow === 'function') {
      try {
        instance.onShow();
      } catch (err) {
        console.error('[Page.onShow Error]', route, err);
      }
    }
    emitAppDataSnapshot();
    setTimeout(function () {
      if (typeof instance.onReady === 'function') {
        try {
          instance.onReady();
        } catch (err) {
          console.error('[Page.onReady Error]', route, err);
        }
      }
    }, 0);
  }

  function findPageEntry(webviewId) {
    for (var i = pageStack.length - 1; i >= 0; i--) {
      if (pageStack[i].webviewId === webviewId) return pageStack[i];
    }
    return null;
  }

  function applyHotSwapJs() {
    // 清空全部 CommonJS 缓存，确保公共 utils/*.js 修改也能实时生效
    moduleCache = Object.create(null);

    Object.keys(manifest.components || {}).forEach(function (compRoute) {
      var modId = compRoute + '.js';
      if (modules[modId]) {
        currentRegisterRoute = compRoute;
        loadModuleById(modId, true);
        currentRegisterRoute = '';
      }
    });

    Object.keys(manifest.pages || {}).forEach(function (pageRoute) {
      var modId = pageRoute + '.js';
      if (modules[modId]) {
        currentRegisterRoute = pageRoute;
        loadModuleById(modId, true);
        currentRegisterRoute = '';
      }
    });

    pageStack.forEach(function (entry) {
      var freshDef = pageDefs[entry.route];
      if (!freshDef) return;
      Object.keys(freshDef).forEach(function (key) {
        if (key === 'data') return;
        if (typeof freshDef[key] === 'function') {
          entry.instance[key] = freshDef[key].bind(entry.instance);
        }
      });
    });

    console.info('[HMR] JS 模块与方法已原地热替换，保留当前页面栈与 data');
    emitAppDataSnapshot();
  }

  window.addEventListener('message', function (evt) {
    var msg = evt.data;
    if (!msg || !msg.__wxaBridge) return;

    if (msg.type === 'invokeCallback') {
      var cb = pendingCallbacks[msg.callbackId];
      if (cb) {
        delete pendingCallbacks[msg.callbackId];
        cb(msg.result);
      }
      return;
    }

    if (msg.type === 'updateDeviceEnv') {
      Object.assign(deviceEnv, msg.env || {});
      return;
    }

    if (msg.type === 'requestAppData') {
      emitAppDataSnapshot();
      emitStorageSnapshot();
      return;
    }

    if (msg.type === 'storageMutation') {
      if (msg.action === 'set') wx.setStorageSync(msg.key, msg.value);
      else if (msg.action === 'remove') wx.removeStorageSync(msg.key);
      else if (msg.action === 'clear') wx.clearStorageSync();
      return;
    }

    if (msg.type === 'hmrJs') {
      var script = document.createElement('script');
      script.src = '/__wxa__/bundle.js?t=' + Date.now();
      script.onload = function () {
        applyHotSwapJs();
        script.remove();
      };
      document.body.appendChild(script);
      return;
    }

    if (msg.type === 'boot') {
      manifest = msg.manifest;
      requestInterceptors = [];
      if (msg.deviceEnv) Object.assign(deviceEnv, msg.deviceEnv);

      if (typeof window.__wxaSetupFactory === 'function') {
        try {
          window.__wxaSetupFactory(wx, window, setupHelpers);
        } catch (err) {
          console.error('[wxa.setup.js Error]', err);
        }
      }

      if (modules['app.js']) {
        loadModuleById('app.js', false);
      }
      appInstance = Object.assign({}, appDef || {});
      if (typeof appInstance.onLaunch === 'function') {
        try {
          appInstance.onLaunch({ path: msg.initialRoute || '', query: msg.initialQuery || {} });
        } catch (err) {
          console.error('[App.onLaunch Error]', err);
        }
      }
      if (typeof appInstance.onShow === 'function') {
        try {
          appInstance.onShow({ path: msg.initialRoute || '', query: msg.initialQuery || {} });
        } catch (err) {
          console.error('[App.onShow Error]', err);
        }
      }

      Object.keys(manifest.components || {}).forEach(function (compRoute) {
        var modId = compRoute + '.js';
        if (modules[modId]) {
          currentRegisterRoute = compRoute;
          loadModuleById(modId, false);
          currentRegisterRoute = '';
        }
      });

      Object.keys(manifest.pages || {}).forEach(function (pageRoute) {
        var modId = pageRoute + '.js';
        if (modules[modId]) {
          currentRegisterRoute = pageRoute;
          loadModuleById(modId, false);
          currentRegisterRoute = '';
        }
      });

      emitStorageSnapshot();
      postBridge({ type: 'serviceReady', interceptorsCount: requestInterceptors.length });
      return;
    }

    if (msg.type === 'mountPage') {
      mountPage(msg.webviewId, msg.route, msg.options);
      return;
    }

    if (msg.type === 'hidePage') {
      var hideEntry = findPageEntry(msg.webviewId);
      if (hideEntry && typeof hideEntry.instance.onHide === 'function') {
        hideEntry.instance.onHide();
      }
      return;
    }

    if (msg.type === 'showPage') {
      var showEntry = findPageEntry(msg.webviewId);
      if (showEntry && typeof showEntry.instance.onShow === 'function') {
        showEntry.instance.onShow();
      }
      emitAppDataSnapshot();
      return;
    }

    if (msg.type === 'unmountPage') {
      var idx = pageStack.findIndex(function (it) {
        return it.webviewId === msg.webviewId;
      });
      if (idx !== -1) {
        var removed = pageStack.splice(idx, 1)[0];
        Object.keys(removed.componentInstances || {}).forEach(function (k) {
          var ci = removed.componentInstances[k];
          if (ci) runComponentLifetime(ci, ci.__mergedDef__, 'detached');
        });
        removed.componentInstances = Object.create(null);
        if (typeof removed.instance.onUnload === 'function') {
          removed.instance.onUnload();
        }
      }
      emitAppDataSnapshot();
      return;
    }

    if (msg.type === 'syncComponents') {
      var syncEntry = findPageEntry(msg.webviewId);
      if (syncEntry) {
        syncPageComponents(syncEntry, msg.components || []);
      }
      return;
    }

    if (msg.type === 'webviewEvent') {
      var entry = findPageEntry(msg.webviewId);
      if (!entry) return;
      var payload = msg.params || {};
      var handlerName = payload.handler;
      var eventObj = payload.event || {};

      if (payload.componentAlias) {
        var compRoute =
          payload.componentRoute ||
          (manifest &&
            manifest.pages[entry.route] &&
            manifest.pages[entry.route].usingComponents &&
            manifest.pages[entry.route].usingComponents[payload.componentAlias]);
        var instKey = payload.componentInstanceKey || payload.componentAlias;
        var compInst = entry.componentInstances[instKey];
        if (!compInst && compRoute) {
          compInst = ensureComponentInstance(entry, {
            instKey: instKey,
            alias: payload.componentAlias,
            compRoute: compRoute,
            props: payload.componentProps || {},
            events: payload.componentEvents || {},
          });
        }
        if (compInst) {
          compInst.__events__ = payload.componentEvents || compInst.__events__ || {};
          if (typeof compInst[handlerName] === 'function') {
            try {
              compInst[handlerName](eventObj);
            } catch (err) {
              console.error('[Component Event Error]', instKey, handlerName, err);
            }
          }
        }
        return;
      }

      if (handlerName && typeof entry.instance[handlerName] === 'function') {
        try {
          entry.instance[handlerName](eventObj);
        } catch (err) {
          console.error('[Page Event Error]', entry.route, handlerName, err);
        }
      }
    }
  });
})();
