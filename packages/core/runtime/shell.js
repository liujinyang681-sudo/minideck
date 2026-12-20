/**
 * MiniDeck 专业桌面 IDE 宿主壳（Host Shell）。
 * 架构特性：
 * - 明确的一级菜单（左侧活动栏：项目 / 调试 / 设备 / 构建 / 设置）+ 二级子菜单（右侧抽屉顶栏）
 * - 内置可视化本地目录浏览器弹窗 + 系统原生文件夹选择对话框 + 项目热切换
 * - 双线程隔离（AppService + 10 层 WebView 栈）与 WeixinJSBridge 路由
 * - 多设备视口（手机 / 折叠屏 / 平板 / 桌面）+ 高级设置屏幕大小自定义
 * - 6+ 专业调试与构建工具：源码树预览、AppData、Storage、Network、Console、一键静态站点构建、Playwright 模板
 */
(function () {
  var MAX_PAGE_STACK = 10;
  var PREF_KEY = '__wxa_runner_prefs_v3__';
  var pendingSelectorQueries = Object.create(null);

  // 明确的一级菜单与二级菜单结构定义
  var MENU_TREE = {
    project: {
      title: '项目工作台',
      desc: '目录选择、源码树与路由栈',
      children: [
        { id: 'project-picker', label: '目录切换' },
        { id: 'project-files', label: '文件源码' },
        { id: 'project-routes', label: '路由栈' },
      ],
    },
    inspector: {
      title: '调试器',
      desc: '元素审查、数据、缓存、网络与日志',
      children: [
        { id: 'inspector-appdata', label: 'AppData' },
        { id: 'inspector-elements', label: 'Elements' },
        { id: 'inspector-storage', label: 'Storage', countId: 'cnt-storage' },
        { id: 'inspector-network', label: 'Network', countId: 'cnt-network' },
        { id: 'inspector-console', label: 'Console', countId: 'cnt-console' },
      ],
    },
    device: {
      title: '设备模拟器',
      desc: '手机、平板、桌面视口与环境',
      children: [
        { id: 'device-presets', label: '机型预设' },
        { id: 'device-env', label: '环境模拟' },
      ],
    },
    build: {
      title: '构建与测试',
      desc: '纯静态网页部署与无头 E2E',
      children: [
        { id: 'build-static', label: '静态部署' },
        { id: 'build-e2e', label: 'Playwright E2E' },
      ],
    },
    settings: {
      title: '工作台设置',
      desc: '外观常规与高级自定义',
      children: [
        { id: 'settings-general', label: '常规设置' },
        { id: 'settings-advanced', label: '高级设置' },
      ],
    },
  };

  // 初始兜底默认机型，启动后立刻由 /__wxa__/runtime/devices.json 载入完整 32 款精确校准设备库
  var BUILTIN_DEVICES = [
    { id: 'iphone-15', group: 'Apple iPhone', name: 'iPhone 15 / 16', inches: '6.1"', width: 393, height: 852, physicalWidth: 1179, physicalHeight: 2556, pixelRatio: 3, statusBarHeight: 59, safeAreaBottom: 34, shape: 'phone' },
  ];
  var activeDeviceGroupFilter = 'all';

  var DEFAULT_PREFS = {
    theme: 'light',
    bezel: 'on',
    networkType: 'wifi',
    autoSaveMode: 'delay',
    deviceId: 'iphone-15',
    rotated: false,
    zoom: 'fit',
    panelWidth: 410,
    panelCollapsed: false,
    activeL1: 'inspector',
    activeL2ByL1: {
      project: 'project-picker',
      inspector: 'inspector-appdata',
      device: 'device-presets',
      build: 'build-static',
      settings: 'settings-general',
    },
    customViewport: {
      width: 500,
      height: 820,
      pixelRatio: 2,
      statusBarHeight: 28,
      safeAreaBottom: 16,
    },
    savedPresets: [],
    location: {
      latitude: 31.2304,
      longitude: 121.4737,
    },
  };

  function loadPrefs() {
    try {
      var raw = localStorage.getItem(PREF_KEY);
      if (!raw) return JSON.parse(JSON.stringify(DEFAULT_PREFS));
      var parsed = JSON.parse(raw);
      return Object.assign(JSON.parse(JSON.stringify(DEFAULT_PREFS)), parsed, {
        activeL2ByL1: Object.assign({}, DEFAULT_PREFS.activeL2ByL1, parsed.activeL2ByL1 || {}),
        customViewport: Object.assign({}, DEFAULT_PREFS.customViewport, parsed.customViewport || {}),
        location: Object.assign({}, DEFAULT_PREFS.location, parsed.location || {}),
        savedPresets: Array.isArray(parsed.savedPresets) ? parsed.savedPresets : [],
      });
    } catch (_) {
      return JSON.parse(JSON.stringify(DEFAULT_PREFS));
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
    } catch (_) {}
  }

  var prefs = loadPrefs();
  var manifest = null;
  var projectInfo = null;
  var csrfToken = '';
  var currentEdition = 'studio';
  var fsBrowserState = { current: '', parent: null, isMiniProgram: false, roots: [], directories: [] };
  var pageStack = [];
  var webviewSeq = 1;
  var serviceReady = false;
  var toastTimer = null;
  var tabBarBadges = Object.create(null);
  var appDataState = { route: '', pageData: {}, componentsData: {}, globalData: {}, stack: [] };
  var storageState = {};
  var networkLogs = [];
  var selectedNetId = null;
  var consoleLogs = [];
  var selectedFileRel = '';
  var inspectMode = false;
  var selectedInspectUid = '';
  var lastDomTree = null;
  var editorState = {
    path: '',
    editable: false,
    savedContent: '',
    dirty: false,
    saving: false,
    lastSavedAt: '',
    debounceTimer: null,
    intervalTimer: null,
  };

  // DOM 引用
  var serviceFrame = document.getElementById('service-frame');
  var deviceSelect = document.getElementById('device-select');
  var zoomSelect = document.getElementById('zoom-select');
  var btnRotate = document.getElementById('btn-rotate');
  var btnReload = document.getElementById('btn-reload');
  var btnTheme = document.getElementById('btn-theme');
  var btnTogglePanel = document.getElementById('btn-toggle-panel');
  var addrForm = document.getElementById('addr-form');
  var addrInput = document.getElementById('addr-input');
  var stageWrap = document.getElementById('stage-wrap');
  var scaleBox = document.getElementById('device-scale-box');
  var deviceFrame = document.getElementById('device-frame');
  var statusBarEl = document.getElementById('status-bar');
  var statusNetEl = document.getElementById('status-net');
  var safeBottomEl = document.getElementById('safe-bottom');
  var navBarEl = document.getElementById('nav-bar');
  var navTitleEl = document.getElementById('nav-title');
  var btnBackEl = document.getElementById('btn-back');
  var stackEl = document.getElementById('webview-stack');
  var tabBarEl = document.getElementById('tab-bar');
  var rulerLeftEl = document.getElementById('ruler-left');
  var rulerRightEl = document.getElementById('ruler-right');
  var drawerEl = document.getElementById('drawer');
  var splitterEl = document.getElementById('splitter');
  var hmrDotEl = document.getElementById('hmr-dot');
  var hmrStatusEl = document.getElementById('hmr-status');
  var fsModalMask = document.getElementById('fs-modal-mask');

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function fmtTime(ts) {
    var d = ts ? new Date(ts) : new Date();
    return d.toTimeString().slice(0, 8);
  }

  function updateClock() {
    var now = new Date();
    var el = document.getElementById('status-time');
    if (el) el.textContent = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  }
  updateClock();
  setInterval(updateClock, 30000);

  function postToService(payload) {
    if (serviceFrame && serviceFrame.contentWindow) {
      serviceFrame.contentWindow.postMessage(Object.assign({ __wxaBridge: true }, payload), '*');
    }
  }

  function postToWebview(entry, payload) {
    if (entry && entry.iframe && entry.iframe.contentWindow) {
      entry.iframe.contentWindow.postMessage(Object.assign({ __wxaBridge: true }, payload), '*');
    }
  }

  // ==================== 一级与二级菜单导航控制 ====================
  function updateBadgeCount(countId, count) {
    var el = document.getElementById(countId);
    if (el) el.textContent = String(count);
  }

  function renderSubnavAndPane() {
    var l1 = MENU_TREE[prefs.activeL1] ? prefs.activeL1 : 'inspector';
    var group = MENU_TREE[l1];
    var l2 = prefs.activeL2ByL1[l1] || group.children[0].id;
    if (!group.children.some(function (c) { return c.id === l2; })) {
      l2 = group.children[0].id;
      prefs.activeL2ByL1[l1] = l2;
    }

    document.querySelectorAll('#l1-rail .rail-btn').forEach(function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-l1') === l1);
    });

    document.getElementById('drawer-l1-name').textContent = group.title;
    document.getElementById('drawer-l1-desc').textContent = group.desc;

    var subnav = document.getElementById('l2-subnav');
    subnav.innerHTML = '';
    group.children.forEach(function (item) {
      var btn = document.createElement('button');
      btn.className = 'subnav-btn' + (item.id === l2 ? ' active' : '');
      btn.setAttribute('data-l2', item.id);
      btn.textContent = item.label;
      if (item.countId) {
        var cnt = document.createElement('span');
        cnt.className = 'dt-count';
        cnt.id = item.countId;
        var val = item.countId === 'cnt-storage' ? Object.keys(storageState).length
          : item.countId === 'cnt-network' ? networkLogs.length
          : consoleLogs.length;
        cnt.textContent = String(val);
        btn.appendChild(cnt);
      }
      btn.addEventListener('click', function () {
        selectMenu(l1, item.id);
      });
      subnav.appendChild(btn);
    });

    document.querySelectorAll('.sub-pane').forEach(function (pane) {
      pane.classList.toggle('active', pane.id === 'pane-' + l2);
    });

    if (l2 === 'inspector-appdata' || l2 === 'inspector-storage') {
      postToService({ type: 'requestAppData' });
    } else if (l2 === 'inspector-elements') {
      var topEntry = pageStack[pageStack.length - 1];
      if (topEntry) postToWebview(topEntry, { type: 'requestDomTree' });
    } else if (l2 === 'project-picker' || l2 === 'project-files') {
      fetchProjectInfo();
    } else if (l2 === 'device-presets') {
      renderDevicePresetGrid();
    } else if (l2 === 'build-e2e') {
      renderE2eSnippet();
    }
  }

  function selectMenu(l1, l2) {
    if (!MENU_TREE[l1]) return;
    prefs.activeL1 = l1;
    if (l2) prefs.activeL2ByL1[l1] = l2;
    if (prefs.panelCollapsed) {
      prefs.panelCollapsed = false;
      applyThemeAndPanel();
      applyViewportLayout();
    }
    savePrefs();
    renderSubnavAndPane();
  }

  document.getElementById('l1-rail').addEventListener('click', function (e) {
    var btn = e.target.closest('.rail-btn');
    if (!btn) return;
    var l1 = btn.getAttribute('data-l1');
    if (l1 === prefs.activeL1 && !prefs.panelCollapsed) {
      prefs.panelCollapsed = true;
      savePrefs();
      applyThemeAndPanel();
      applyViewportLayout();
      return;
    }
    selectMenu(l1);
  });

  // ==================== 项目管理、目录浏览器与文件源码树 ====================
  function fetchProjectInfo() {
    if (manifest && manifest.staticBuild) {
      document.getElementById('proj-current-dir').textContent = '当前为纯静态部署模式（不支持切换本地磁盘目录）';
      return;
    }
    fetch('/__wxa__/api/project')
      .then(function (r) {
        if (r.status === 403) {
          document.getElementById('proj-current-dir').textContent = '局域网只读预览模式（本机磁盘管理接口已受安全策略保护）';
          return null;
        }
        return r.json();
      })
      .then(function (data) {
        if (!data) return;
        projectInfo = data;
        if (data.csrfToken) csrfToken = data.csrfToken;
        document.getElementById('topbar-project-name').textContent = data.name || 'miniapp';
        document.getElementById('sb-project').textContent = '项目: ' + (data.name || 'miniapp');
        document.getElementById('proj-current-dir').textContent = data.projectDir || '';
        document.getElementById('proj-stat-pages').textContent = (data.pages || 0) + ' 页 · ' + (data.components || 0) + ' 组件';
        renderRecentProjects(data.recentProjects || []);
        renderFileTree(data.tree || []);
        renderE2eSnippet();
      })
      .catch(function () {});
  }

  function renderRecentProjects(list) {
    var wrap = document.getElementById('recent-projects-list');
    wrap.innerHTML = '';
    if (!list.length) {
      wrap.innerHTML = '<div style="font-size:12px;color:var(--text-muted);">暂无历史记录</div>';
      return;
    }
    list.forEach(function (dir) {
      var row = document.createElement('div');
      row.className = 'route-row';
      row.style.marginBottom = '0';
      var txt = document.createElement('span');
      txt.className = 'route-path';
      txt.textContent = dir;
      var btn = document.createElement('button');
      btn.className = 'btn-sm';
      var isCurrent = projectInfo && projectInfo.projectDir === dir;
      btn.textContent = isCurrent ? '当前' : '切换';
      btn.disabled = isCurrent;
      btn.onclick = function () { switchProjectDir(dir); };
      row.appendChild(txt);
      row.appendChild(btn);
      wrap.appendChild(row);
    });
  }

  function applyEditionUi(edition) {
    currentEdition = edition === 'preview' ? 'preview' : 'studio';
    var isPreview = currentEdition === 'preview';
    var badge = document.getElementById('topbar-edition-badge');
    if (badge) {
      badge.textContent = isPreview ? 'Preview' : 'Studio';
      badge.className = 'tag' + (isPreview ? '' : ' ok');
    }
    document.title = isPreview
      ? 'MiniDeck Preview - 微信小程序仅预览工作台'
      : 'MiniDeck Studio - 微信小程序浏览器双线程 IDE';
    var sbMode = document.getElementById('sb-mode');
    if (sbMode && !(manifest && manifest.staticBuild)) {
      sbMode.textContent = isPreview ? '版本: Preview (仅预览)' : '版本: Studio (可编辑)';
    }

    // Preview 仅预览版彻底隐藏写操作控件与自动保存设置，呈现极致干净只读界面
    ['btn-new-file-toggle', 'btn-editor-revert', 'btn-editor-save', 'editor-autosave-wrap', 'set-autosave-row'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.style.display = isPreview ? 'none' : '';
    });
    var ta = document.getElementById('file-source-editor');
    if (ta && isPreview) {
      ta.placeholder = '当前为 MiniDeck Preview（仅预览版），点击上方文件即可只读查看源码；如需在线编辑与自动保存，请使用 MiniDeck Studio 版。';
    }
  }
  function renderFileTree(nodes) {
    var container = document.getElementById('file-tree-list');
    container.innerHTML = '';

    function appendNodes(arr, depth) {
      arr.forEach(function (node) {
        var row = document.createElement('div');
        row.className = 'tree-item' + (node.type === 'dir' ? ' tree-dir' : '') + (node.path === selectedFileRel ? ' selected' : '');
        row.style.paddingLeft = (8 + depth * 14) + 'px';
        row.textContent = (node.type === 'dir' ? '▸ ' : '  ') + node.name;
        if (node.type === 'file') {
          row.onclick = function () {
            if (editorState.dirty && editorState.editable && prefs.autoSaveMode !== 'off') {
              saveCurrentEditorFile(true).then(function () {
                selectedFileRel = node.path;
                renderFileTree(nodes);
                loadFileSource(node.path);
              });
              return;
            }
            selectedFileRel = node.path;
            renderFileTree(nodes);
            loadFileSource(node.path);
          };
        }
        container.appendChild(row);
        if (node.type === 'dir' && Array.isArray(node.children)) {
          appendNodes(node.children, depth + 1);
        }
      });
    }
    appendNodes(nodes, 0);
  }

  function updateEditorGutter() {
    var ta = document.getElementById('file-source-editor');
    var gutter = document.getElementById('editor-gutter');
    if (!ta || !gutter) return;
    var lines = (ta.value || '').split('\n').length;
    var nums = [];
    for (var i = 1; i <= lines; i++) nums.push(i);
    gutter.textContent = nums.join('\n');
    gutter.scrollTop = ta.scrollTop;

    var metaEl = document.getElementById('editor-meta-info');
    if (metaEl) {
      var savedTip = editorState.lastSavedAt ? ' · 上次保存 ' + editorState.lastSavedAt : '';
      metaEl.textContent = editorState.path ? lines + ' 行 · ' + ta.value.length + ' 字符' + savedTip : '0 行 · 未打开文件';
    }
  }

  function updateEditorUiState() {
    var badge = document.getElementById('editor-save-badge');
    var saveBtn = document.getElementById('btn-editor-save');
    var revertBtn = document.getElementById('btn-editor-revert');
    var ta = document.getElementById('file-source-editor');
    if (!badge || !saveBtn || !revertBtn || !ta) return;

    ta.readOnly = !editorState.editable;
    saveBtn.disabled = !editorState.editable || !editorState.dirty || editorState.saving;
    revertBtn.disabled = !editorState.editable || !editorState.dirty || editorState.saving;

    if (!editorState.path) {
      badge.className = 'tag';
      badge.textContent = '未打开';
    } else if (!editorState.editable) {
      badge.className = 'tag';
      badge.textContent = '只读';
    } else if (editorState.saving) {
      badge.className = 'tag mock';
      badge.textContent = '保存中...';
    } else if (editorState.dirty) {
      badge.className = 'tag mock';
      badge.textContent = '● 未保存';
    } else {
      badge.className = 'tag ok';
      badge.textContent = '已保存';
    }
    updateEditorGutter();
  }

  function configureAutoSaveTimer() {
    if (editorState.intervalTimer) {
      clearInterval(editorState.intervalTimer);
      editorState.intervalTimer = null;
    }
    var mode = prefs.autoSaveMode || 'delay';
    var sec = Number(mode);
    if (sec > 0) {
      editorState.intervalTimer = setInterval(function () {
        if (editorState.dirty && editorState.editable && !editorState.saving) {
          saveCurrentEditorFile(true);
        }
      }, sec * 1000);
    }
  }

  function saveCurrentEditorFile(isAuto) {
    if (!editorState.path || !editorState.editable || !editorState.dirty || editorState.saving) {
      return Promise.resolve(false);
    }
    clearTimeout(editorState.debounceTimer);
    var ta = document.getElementById('file-source-editor');
    var targetPath = editorState.path;
    var nextContent = ta.value;

    editorState.saving = true;
    updateEditorUiState();

    return fetch('/__wxa__/api/file/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': csrfToken },
      body: JSON.stringify({ path: targetPath, content: nextContent }),
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        editorState.saving = false;
        if (res.error) {
          showToast('保存失败: ' + res.error, 2200);
          addLog('error', '保存文件失败 (' + targetPath + '): ' + res.error);
          updateEditorUiState();
          return false;
        }
        editorState.savedContent = nextContent;
        editorState.dirty = ta.value !== editorState.savedContent;
        editorState.lastSavedAt = fmtTime(res.savedAt);
        updateEditorUiState();
        addLog('bridge', (isAuto ? '自动保存: ' : '已保存: ') + targetPath);
        if (!isAuto) showToast('已保存并热更新: ' + targetPath, 1200);
        return true;
      })
      .catch(function (err) {
        editorState.saving = false;
        showToast('保存异常: ' + err.message, 2200);
        updateEditorUiState();
        return false;
      });
  }

  function loadFileSource(relPath) {
    clearTimeout(editorState.debounceTimer);
    document.getElementById('file-preview-path').textContent = relPath;
    var ta = document.getElementById('file-source-editor');
    fetch('/__wxa__/api/file/read?path=' + encodeURIComponent(relPath))
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (res.error) {
          editorState.path = relPath;
          editorState.editable = false;
          editorState.savedContent = '';
          editorState.dirty = false;
          ta.value = '无法读取: ' + res.error;
        } else {
          editorState.path = relPath;
          editorState.editable = Boolean(res.editable && !(manifest && manifest.staticBuild));
          editorState.savedContent = res.content;
          editorState.dirty = false;
          ta.value = res.content;
        }
        ta.scrollTop = 0;
        updateEditorUiState();
      })
      .catch(function (err) {
        editorState.editable = false;
        ta.value = '读取失败: ' + err.message;
        updateEditorUiState();
      });
  }

  function switchProjectDir(targetDir) {
    fetch('/__wxa__/api/project/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': csrfToken },
      body: JSON.stringify({ projectDir: targetDir }),
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (res.error) {
          showToast('切换失败: ' + res.error, 2400);
          return;
        }
        closeFsModal();
        showToast('已切换项目: ' + res.name, 1200);
        setTimeout(function () {
          window.location.href = window.location.origin + '/';
        }, 250);
      })
      .catch(function (err) {
        showToast('切换项目请求失败: ' + err.message, 2400);
      });
  }

  // 可视化本地目录浏览器弹窗
  function openFsModal(initialDir) {
    if (manifest && manifest.staticBuild) {
      showToast('纯静态部署模式不支持浏览本地磁盘', 1800);
      return;
    }
    fsModalMask.classList.add('visible');
    loadFsDir(initialDir || (projectInfo && projectInfo.projectDir) || '');
  }

  function closeFsModal() {
    fsModalMask.classList.remove('visible');
  }

  function loadFsDir(dir) {
    var url = '/__wxa__/api/fs/list' + (dir ? '?dir=' + encodeURIComponent(dir) : '');
    fetch(url)
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.error) {
          showToast(data.error, 2000);
          return;
        }
        fsBrowserState = data;
        renderFsModal();
      })
      .catch(function (err) {
        showToast('读取目录失败: ' + err.message, 2000);
      });
  }

  function renderFsModal() {
    var rootsBar = document.getElementById('fs-roots-bar');
    rootsBar.innerHTML = '<span style="font-size:11px;color:var(--text-muted);">磁盘 / 根目录：</span>';
    (fsBrowserState.roots || []).forEach(function (rt) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip-btn';
      b.textContent = rt;
      b.onclick = function () { loadFsDir(rt); };
      rootsBar.appendChild(b);
    });

    document.getElementById('fs-path-input').value = fsBrowserState.current || '';
    document.getElementById('btn-fs-up').disabled = !fsBrowserState.parent;

    var confirmBtn = document.getElementById('btn-fs-confirm');
    var hint = document.getElementById('fs-status-hint');
    if (fsBrowserState.isMiniProgram) {
      hint.textContent = '已检测到 app.json，可直接作为小程序打开当前目录';
      hint.style.color = 'var(--accent)';
      confirmBtn.disabled = false;
    } else {
      hint.textContent = '当前目录未检测到 app.json，请进入包含小程序源码的子目录';
      hint.style.color = 'var(--text-muted)';
      confirmBtn.disabled = true;
    }

    var list = document.getElementById('fs-list');
    list.innerHTML = '';
    if (!fsBrowserState.directories || !fsBrowserState.directories.length) {
      list.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-muted);font-size:12px;">该目录下没有子文件夹</div>';
      return;
    }

    fsBrowserState.directories.forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'fs-row';
      var left = document.createElement('div');
      left.className = 'fs-row-left';
      left.innerHTML = '<span style="color:var(--text-muted);">[DIR]</span> <span></span>';
      left.querySelectorAll('span')[1].textContent = item.name;
      if (item.isMiniProgram) {
        var badge = document.createElement('span');
        badge.className = 'tag ok';
        badge.textContent = '含 app.json';
        left.appendChild(badge);
      }

      var actions = document.createElement('div');
      actions.style.display = 'flex';
      actions.style.gap = '6px';

      var enterBtn = document.createElement('button');
      enterBtn.type = 'button';
      enterBtn.className = 'btn-sm';
      enterBtn.textContent = '进入';
      enterBtn.onclick = function (ev) {
        ev.stopPropagation();
        loadFsDir(item.path);
      };
      actions.appendChild(enterBtn);

      if (item.isMiniProgram) {
        var openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn-sm primary';
        openBtn.textContent = '打开项目';
        openBtn.onclick = function (ev) {
          ev.stopPropagation();
          switchProjectDir(item.path);
        };
        actions.appendChild(openBtn);
      }

      row.onclick = function () { loadFsDir(item.path); };
      row.appendChild(left);
      row.appendChild(actions);
      list.appendChild(row);
    });
  }

  function triggerNativeFolderPicker() {
    if (manifest && manifest.staticBuild) {
      showToast('纯静态部署模式不支持调用本地系统弹窗', 1800);
      return;
    }
    showToast('正在呼出系统文件夹选择弹窗...', 1500);
    fetch('/__wxa__/api/fs/pick-native', { method: 'POST', headers: { 'X-MiniDeck-Token': csrfToken } })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (res.error) {
          showToast(res.error, 2200);
          openFsModal();
          return;
        }
        if (res.cancelled || !res.path) return;
        if (res.isMiniProgram) {
          switchProjectDir(res.path);
        } else {
          openFsModal(res.path);
          showToast('所选目录不含 app.json，已在内置浏览器中定位该目录', 2200);
        }
      })
      .catch(function (err) {
        showToast('呼出系统弹窗失败: ' + err.message, 2200);
      });
  }

  // ==================== 日志、设备视口与设置 ====================
  function addLog(level, text, timestamp) {
    consoleLogs.push({ level: level, text: text, time: fmtTime(timestamp) });
    if (consoleLogs.length > 300) consoleLogs.shift();
    updateBadgeCount('cnt-console', consoleLogs.length);
    renderConsole();
  }

  function renderConsole() {
    var filterEl = document.getElementById('console-filter');
    var filter = filterEl ? filterEl.value : 'all';
    var container = document.getElementById('console-list');
    if (!container) return;
    container.innerHTML = '';
    consoleLogs.forEach(function (entry) {
      if (filter === 'log' && entry.level !== 'log' && entry.level !== 'info') return;
      if (filter === 'warn' && entry.level !== 'warn') return;
      if (filter === 'error' && entry.level !== 'error') return;
      if (filter === 'bridge' && entry.level !== 'bridge') return;

      var row = document.createElement('div');
      row.className = 'log-row ' + entry.level;
      var t = document.createElement('span');
      t.className = 'log-time';
      t.textContent = entry.time;
      var tag = document.createElement('span');
      tag.className = 'tag' + (entry.level === 'error' ? ' err' : entry.level === 'warn' ? ' mock' : entry.level === 'bridge' ? ' ok' : '');
      tag.textContent = entry.level.toUpperCase();
      var txt = document.createElement('span');
      txt.textContent = entry.text;
      row.appendChild(t);
      row.appendChild(tag);
      row.appendChild(txt);
      container.appendChild(row);
    });
    container.parentElement.scrollTop = container.parentElement.scrollHeight;
  }

  function getActiveDeviceSpec() {
    if (prefs.deviceId === 'custom') {
      var c = prefs.customViewport;
      var w = clamp(Number(c.width) || 500, 240, 1920);
      var h = clamp(Number(c.height) || 820, 320, 1440);
      var dpr = Number(c.pixelRatio) || 2;
      return {
        id: 'custom',
        name: '自定义屏幕',
        inches: 'Custom',
        width: w,
        height: h,
        physicalWidth: Math.round(w * dpr),
        physicalHeight: Math.round(h * dpr),
        pixelRatio: dpr,
        statusBarHeight: clamp(Number(c.statusBarHeight) || 0, 0, 64),
        safeAreaBottom: clamp(Number(c.safeAreaBottom) || 0, 0, 48),
        shape: w >= 960 ? 'desktop' : w >= 600 ? 'tablet' : 'phone',
      };
    }
    var saved = prefs.savedPresets.find(function (p) { return p.id === prefs.deviceId; });
    if (saved) {
      return Object.assign(
        {
          inches: 'Custom',
          physicalWidth: Math.round(saved.width * saved.pixelRatio),
          physicalHeight: Math.round(saved.height * saved.pixelRatio),
        },
        saved
      );
    }
    var found = BUILTIN_DEVICES.find(function (d) { return d.id === prefs.deviceId; });
    return found || BUILTIN_DEVICES[0];
  }

  function getCurrentDeviceEnv() {
    var spec = getActiveDeviceSpec();
    var w = prefs.rotated ? spec.height : spec.width;
    var h = prefs.rotated ? spec.width : spec.height;
    var pw = prefs.rotated ? (spec.physicalHeight || Math.round(spec.height * spec.pixelRatio)) : (spec.physicalWidth || Math.round(spec.width * spec.pixelRatio));
    var ph = prefs.rotated ? (spec.physicalWidth || Math.round(spec.width * spec.pixelRatio)) : (spec.physicalHeight || Math.round(spec.height * spec.pixelRatio));
    return {
      id: spec.id,
      name: spec.name,
      inches: spec.inches || '',
      brand: 'minideck',
      model: spec.name + (prefs.rotated ? ' (横屏)' : ''),
      width: w,
      height: h,
      physicalWidth: pw,
      physicalHeight: ph,
      pixelRatio: spec.pixelRatio,
      statusBarHeight: spec.statusBarHeight,
      safeAreaBottom: spec.safeAreaBottom,
      shape: spec.shape,
      networkType: prefs.networkType,
      location: {
        latitude: Number(prefs.location.latitude) || 31.2304,
        longitude: Number(prefs.location.longitude) || 121.4737,
        speed: 0,
        accuracy: 15,
      },
    };
  }

  function populateDeviceSelect() {
    deviceSelect.innerHTML = '';
    var groups = {};
    BUILTIN_DEVICES.forEach(function (d) {
      if (!groups[d.group]) groups[d.group] = [];
      groups[d.group].push(d);
    });

    Object.keys(groups).forEach(function (gName) {
      var og = document.createElement('optgroup');
      og.label = gName;
      groups[gName].forEach(function (d) {
        var opt = document.createElement('option');
        opt.value = d.id;
        opt.textContent = d.name + (d.inches ? ' ' + d.inches : '') + ' (' + d.width + '×' + d.height + ')';
        og.appendChild(opt);
      });
      deviceSelect.appendChild(og);
    });

    var customGroup = document.createElement('optgroup');
    customGroup.label = '自定义屏幕';
    var customOpt = document.createElement('option');
    customOpt.value = 'custom';
    customOpt.textContent = '自定义尺寸 (' + prefs.customViewport.width + '×' + prefs.customViewport.height + ')';
    customGroup.appendChild(customOpt);

    prefs.savedPresets.forEach(function (p) {
      var opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name + ' (' + p.width + '×' + p.height + ')';
      customGroup.appendChild(opt);
    });
    deviceSelect.appendChild(customGroup);
    if (!Array.from(deviceSelect.options).some(function (o) { return o.value === prefs.deviceId; })) {
      prefs.deviceId = 'iphone-15';
    }
    deviceSelect.value = prefs.deviceId;
  }

  function renderDevicePresetGrid() {
    var container = document.getElementById('device-presets-container');
    if (!container) return;
    container.innerHTML = '';

    var searchEl = document.getElementById('device-search-input');
    var kw = (searchEl && searchEl.value || '').trim().toLowerCase();

    var allDevices = BUILTIN_DEVICES.slice();
    if (prefs.savedPresets.length) {
      prefs.savedPresets.forEach(function (p) {
        allDevices.push(Object.assign({ group: '我的自定义预设', inches: 'Custom' }, p));
      });
    }

    var groups = {};
    allDevices.forEach(function (d) {
      if (activeDeviceGroupFilter !== 'all' && d.group !== activeDeviceGroupFilter) return;
      if (kw) {
        var hay = [d.name, d.group, d.inches, d.width + 'x' + d.height, d.physicalWidth + 'x' + d.physicalHeight].join(' ').toLowerCase();
        if (!hay.includes(kw)) return;
      }
      if (!groups[d.group]) groups[d.group] = [];
      groups[d.group].push(d);
    });

    var groupKeys = Object.keys(groups);
    if (!groupKeys.length) {
      container.innerHTML = '<div style="padding:24px;text-align:center;color:var(--text-muted);font-size:12px;">未找到匹配的机型，可在「设置 → 高级设置」中自定义屏幕尺寸</div>';
      return;
    }

    groupKeys.forEach(function (gName) {
      var head = document.createElement('div');
      head.className = 'section-head';
      head.innerHTML = '<span></span><span></span>';
      head.children[0].textContent = gName;
      head.children[1].textContent = groups[gName].length + ' 款';
      container.appendChild(head);

      var grid = document.createElement('div');
      grid.className = 'device-grid';
      groups[gName].forEach(function (d) {
        var pw = d.physicalWidth || Math.round(d.width * d.pixelRatio);
        var ph = d.physicalHeight || Math.round(d.height * d.pixelRatio);
        var card = document.createElement('button');
        card.type = 'button';
        card.className = 'device-card' + (prefs.deviceId === d.id ? ' active' : '');
        card.innerHTML =
          '<div class="device-card-head"><span class="device-card-name"></span><span class="device-card-inch"></span></div>' +
          '<span class="device-card-meta"></span>' +
          '<span class="device-card-phys"></span>';
        card.querySelector('.device-card-name').textContent = d.name;
        card.querySelector('.device-card-inch').textContent = d.inches || '-';
        card.querySelector('.device-card-meta').textContent = '视口 ' + d.width + '×' + d.height + ' · ' + d.pixelRatio + 'x';
        card.querySelector('.device-card-phys').textContent = '物理 ' + pw + '×' + ph;
        card.onclick = function () {
          prefs.deviceId = d.id;
          prefs.rotated = false;
          savePrefs();
          populateDeviceSelect();
          applyViewportLayout();
          renderDevicePresetGrid();
        };
        grid.appendChild(card);
      });
      container.appendChild(grid);
    });
  }

  function applyViewportLayout() {
    var env = getCurrentDeviceEnv();
    var bezelSize = prefs.bezel === 'on' ? (env.shape === 'desktop' ? 2 : env.shape === 'tablet' ? 24 : 20) : 2;
    var outerW = env.width + bezelSize;
    var outerH = env.height + bezelSize;

    var availW = Math.max(260, stageWrap.clientWidth - 40);
    var availH = Math.max(260, stageWrap.clientHeight - 40);
    var scale = 1;
    if (prefs.zoom === 'fit') {
      scale = Math.min(1, availW / outerW, availH / outerH);
      scale = Math.max(0.25, Math.floor(scale * 100) / 100);
    } else {
      scale = Number(prefs.zoom) || 1;
    }

    deviceFrame.className = 'device-frame ' + (prefs.bezel === 'on' ? 'bezel-on' : 'bezel-off') + ' ' + env.shape + '-shape';
    deviceFrame.style.width = outerW + 'px';
    deviceFrame.style.height = outerH + 'px';
    deviceFrame.style.transform = 'scale(' + scale + ')';
    scaleBox.style.width = Math.round(outerW * scale) + 'px';
    scaleBox.style.height = Math.round(outerH * scale) + 'px';

    if (env.statusBarHeight > 0) {
      statusBarEl.style.display = 'flex';
      statusBarEl.style.height = env.statusBarHeight + 'px';
    } else {
      statusBarEl.style.display = 'none';
    }
    if (env.safeAreaBottom > 0) {
      safeBottomEl.style.display = 'flex';
      safeBottomEl.style.height = env.safeAreaBottom + 'px';
    } else {
      safeBottomEl.style.display = 'none';
    }

    var netLabels = { wifi: 'WiFi', '4g': '4G', '3g': '3G 弱网', none: '无网络' };
    statusNetEl.textContent = netLabels[prefs.networkType] || 'WiFi';

    var rpxPx = (env.width / 750).toFixed(2);
    var inchLabel = env.inches ? ' (' + env.inches + ')' : '';
    rulerLeftEl.textContent = env.model + inchLabel + ' · 视口 ' + env.width + '×' + env.height + ' · 物理 ' + env.physicalWidth + '×' + env.physicalHeight;
    rulerRightEl.textContent = 'DPR ' + env.pixelRatio + ' · 1rpx=' + rpxPx + 'px · ' + Math.round(scale * 100) + '%';
    document.getElementById('sb-viewport').textContent = env.width + '×' + env.height + ' / 物理 ' + env.physicalWidth + '×' + env.physicalHeight + ' (' + Math.round(scale * 100) + '%)';
    document.getElementById('sb-net').textContent = '网络: ' + (netLabels[prefs.networkType] || prefs.networkType);

    postToService({ type: 'updateDeviceEnv', env: env });
    pageStack.forEach(function (entry) {
      postToWebview(entry, { type: 'resizeViewport' });
    });
  }

  function applyThemeAndPanel() {
    document.body.classList.toggle('theme-dark', prefs.theme === 'dark');
    drawerEl.classList.toggle('collapsed', Boolean(prefs.panelCollapsed));
    splitterEl.classList.toggle('collapsed', Boolean(prefs.panelCollapsed));
    btnTogglePanel.classList.toggle('active', !prefs.panelCollapsed);
    drawerEl.style.width = clamp(prefs.panelWidth || 410, 300, 700) + 'px';

    ['set-theme'].forEach(function (id) { document.getElementById(id).value = prefs.theme; });
    ['set-bezel', 'dev-bezel'].forEach(function (id) { document.getElementById(id).value = prefs.bezel; });
    ['set-network', 'dev-network'].forEach(function (id) { document.getElementById(id).value = prefs.networkType; });
    ['set-autosave', 'editor-autosave-select'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.value = prefs.autoSaveMode || 'delay';
    });
    configureAutoSaveTimer();
    zoomSelect.value = prefs.zoom;

    document.getElementById('adv-width').value = prefs.customViewport.width;
    document.getElementById('adv-height').value = prefs.customViewport.height;
    document.getElementById('adv-dpr').value = String(prefs.customViewport.pixelRatio);
    document.getElementById('adv-status-h').value = prefs.customViewport.statusBarHeight;
    document.getElementById('adv-safe-bottom').value = prefs.customViewport.safeAreaBottom;
    document.getElementById('adv-lat').value = prefs.location.latitude;
    document.getElementById('adv-lng').value = prefs.location.longitude;
    renderSavedPresets();
  }

  function renderSavedPresets() {
    var wrap = document.getElementById('saved-presets-wrap');
    var list = document.getElementById('saved-presets-list');
    list.innerHTML = '';
    if (!prefs.savedPresets.length) {
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = 'flex';
    prefs.savedPresets.forEach(function (preset) {
      var row = document.createElement('div');
      row.className = 'saved-preset-item';
      var info = document.createElement('span');
      info.textContent = preset.name + ' (' + preset.width + '×' + preset.height + ', DPR ' + preset.pixelRatio + ')';
      var actions = document.createElement('div');
      actions.style.display = 'flex';
      actions.style.gap = '4px';

      var useBtn = document.createElement('button');
      useBtn.className = 'btn-sm';
      useBtn.textContent = '使用';
      useBtn.onclick = function () {
        prefs.deviceId = preset.id;
        prefs.rotated = false;
        savePrefs();
        populateDeviceSelect();
        applyViewportLayout();
      };

      var delBtn = document.createElement('button');
      delBtn.className = 'btn-sm danger';
      delBtn.textContent = '删除';
      delBtn.onclick = function () {
        prefs.savedPresets = prefs.savedPresets.filter(function (it) { return it.id !== preset.id; });
        if (prefs.deviceId === preset.id) prefs.deviceId = 'iphone-15';
        savePrefs();
        populateDeviceSelect();
        renderSavedPresets();
        applyViewportLayout();
      };

      actions.appendChild(useBtn);
      actions.appendChild(delBtn);
      row.appendChild(info);
      row.appendChild(actions);
      list.appendChild(row);
    });
  }

  function renderE2eSnippet() {
    var dir = (projectInfo && projectInfo.projectDir) || './examples/demo-miniapp';
    var route = (manifest && manifest.pageRoutes && manifest.pageRoutes[0]) || 'pages/index/index';
    var code = [
      "import { test, expect } from '@playwright/test';",
      "import { startWxaRunner, createWxaHelper } from '@wxa-runner/playwright';",
      '',
      "test('微信小程序 E2E 自动化验证', async ({ page }) => {",
      '  const runner = await startWxaRunner({',
      '    projectDir: ' + JSON.stringify(dir) + ',',
      '  });',
      '  try {',
      '    const wxa = createWxaHelper(page, runner.url);',
      '    await wxa.open(' + JSON.stringify(route) + ');',
      '    const frame = wxa.activeWebview();',
      "    await expect(frame.locator('body')).toBeVisible();",
      '    const snap = await wxa.getSnapshot();',
      '    expect(snap.stackDepth).toBe(1);',
      '  } finally {',
      '    await runner.close();',
      '  }',
      '});',
    ].join('\n');
    var el = document.getElementById('e2e-snippet');
    if (el) el.textContent = code;
  }

  // ==================== 路由、页面栈与调试数据渲染 ====================
  function resolveRelativeRoute(rawRoute, baseRoute) {
    var trimmed = String(rawRoute || '').trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('/')) {
      return trimmed.replace(/^\/+/, '');
    }
    // 如果本身就是已注册的完整页面路径（如 pages/detail/detail），直接返回
    if (manifest && manifest.pages && manifest.pages[trimmed]) {
      return trimmed;
    }
    // 支持相对路径（../detail/detail 或 ./sub）
    var baseDir = baseRoute && baseRoute.includes('/') ? baseRoute.slice(0, baseRoute.lastIndexOf('/')) : '';
    var parts = (baseDir ? baseDir + '/' + trimmed : trimmed).split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') out.pop();
      else out.push(seg);
    }
    return out.join('/');
  }

  function parseUrl(url, baseRoute) {
    var clean = String(url || '').trim().replace(/^wxa:\/\//, '').replace(/^#/, '');
    var qIdx = clean.indexOf('?');
    var rawRoute = qIdx === -1 ? clean : clean.slice(0, qIdx);
    var queryStr = qIdx === -1 ? '' : clean.slice(qIdx + 1);
    var route = resolveRelativeRoute(rawRoute, baseRoute);
    var options = {};
    if (queryStr) {
      queryStr.split('&').forEach(function (pair) {
        if (!pair) return;
        var eq = pair.indexOf('=');
        var k = eq === -1 ? pair : pair.slice(0, eq);
        var v = eq === -1 ? '' : pair.slice(eq + 1);
        try {
          options[decodeURIComponent(k)] = decodeURIComponent(v);
        } catch (_) {
          options[k] = v;
        }
      });
    }
    return { route: route, options: options };
  }

  function resolveInitialEntry() {
    var search = new URLSearchParams(window.location.search);
    if (search.has('path')) {
      var parsedPath = parseUrl(search.get('path') || '');
      search.forEach(function (val, key) {
        if (key !== 'path') parsedPath.options[key] = val;
      });
      if (manifest.pages[parsedPath.route]) return parsedPath;
    }
    if (window.location.hash) {
      var parsedHash = parseUrl(window.location.hash);
      if (manifest.pages[parsedHash.route]) return parsedHash;
    }
    return { route: manifest.pageRoutes[0], options: {} };
  }

  function formatRouteWithQuery(route, options) {
    var keys = Object.keys(options || {});
    if (!keys.length) return route;
    var qs = keys.map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(options[k]); }).join('&');
    return route + '?' + qs;
  }

  function getTabBarConfig() {
    return (manifest && manifest.appConfig && manifest.appConfig.tabBar) || null;
  }

  function isTabPage(route) {
    var tb = getTabBarConfig();
    if (!tb || !Array.isArray(tb.list)) return false;
    return tb.list.some(function (it) { return it.pagePath.replace(/^\//, '') === route; });
  }

  function renderTabBar(activeRoute) {
    var tb = getTabBarConfig();
    if (!tb || !Array.isArray(tb.list) || !isTabPage(activeRoute)) {
      tabBarEl.classList.remove('visible');
      return;
    }
    tabBarEl.classList.add('visible');
    tabBarEl.style.background = tb.backgroundColor || '#f7f7f7';
    tabBarEl.innerHTML = '';

    var normalColor = tb.color || '#666666';
    var selectedColor = tb.selectedColor || '#07c160';

    tb.list.forEach(function (item, idx) {
      var targetRoute = item.pagePath.replace(/^\//, '');
      var active = targetRoute === activeRoute;
      var btn = document.createElement('button');
      btn.className = 'wx-tab-item' + (active ? ' active' : '');
      btn.style.color = active ? selectedColor : normalColor;

      var iconWrap = document.createElement('span');
      iconWrap.className = 'wx-tab-icon-wrap';

      var iconPath = active ? item.selectedIconPath || item.iconPath : item.iconPath;
      if (iconPath) {
        var img = document.createElement('img');
        img.style.width = '22px';
        img.style.height = '22px';
        img.style.objectFit = 'contain';
        img.src = '/__wxa__/file/' + iconPath.replace(/^\//, '');
        iconWrap.appendChild(img);
      } else {
        var glyph = document.createElement('span');
        glyph.className = 'wx-tab-glyph';
        glyph.style.background = active ? selectedColor : '#a1a1aa';
        glyph.textContent = (item.text || '?').slice(0, 1);
        iconWrap.appendChild(glyph);
      }

      var badgeInfo = tabBarBadges[idx];
      if (badgeInfo && badgeInfo.text) {
        var badge = document.createElement('span');
        badge.className = 'wx-tab-badge';
        badge.textContent = badgeInfo.text;
        iconWrap.appendChild(badge);
      } else if (badgeInfo && badgeInfo.redDot) {
        var dot = document.createElement('span');
        dot.className = 'wx-tab-reddot';
        iconWrap.appendChild(dot);
      }

      var label = document.createElement('span');
      label.textContent = item.text || targetRoute;
      btn.appendChild(iconWrap);
      btn.appendChild(label);
      btn.addEventListener('click', function () {
        if (targetRoute !== activeRoute) switchTab('/' + targetRoute);
      });
      tabBarEl.appendChild(btn);
    });
  }

  function applyNavStyle(route) {
    var win = (manifest && manifest.appConfig && manifest.appConfig.window) || {};
    var pageCfg = (manifest && manifest.pages && manifest.pages[route] && manifest.pages[route].config) || {};
    var title = pageCfg.navigationBarTitleText || win.navigationBarTitleText || '小程序';
    var bg = pageCfg.navigationBarBackgroundColor || win.navigationBarBackgroundColor || '#ffffff';
    var textStyle = pageCfg.navigationBarTextStyle || win.navigationBarTextStyle || 'black';
    var navStyle = pageCfg.navigationStyle || win.navigationStyle || 'default';
    var isCustom = navStyle === 'custom';
    var fg = textStyle === 'white' ? '#ffffff' : '#000000';

    navBarEl.classList.toggle('nav-custom', isCustom);
    if (isCustom) {
      var env = getCurrentDeviceEnv();
      navBarEl.style.top = (env.statusBarHeight || 0) + 'px';
      statusBarEl.style.background = 'transparent';
    } else {
      navBarEl.style.top = '';
      navBarEl.style.background = bg;
      statusBarEl.style.background = bg;
    }

    navTitleEl.textContent = title;
    navBarEl.style.color = fg;
    statusBarEl.style.color = fg;
    btnBackEl.style.display = pageStack.length > 1 ? 'inline-flex' : 'none';
  }

  function syncUiAfterRouteChange() {
    var top = pageStack[pageStack.length - 1];
    var route = top ? top.route : '-';
    document.getElementById('sb-stack').textContent = '栈深度: ' + pageStack.length + '/10';
    document.getElementById('routes-depth').textContent = pageStack.length + ' / 10';
    renderStackList();

    if (top) {
      applyNavStyle(route);
      renderTabBar(route);
      var fullPath = formatRouteWithQuery(route, top.options);
      addrInput.value = fullPath;
      var newHash = '#/' + fullPath;
      if (window.location.hash !== newHash) {
        history.replaceState(null, '', newHash);
      }
    }
  }

  function renderStackList() {
    var el = document.getElementById('stack-list');
    el.innerHTML = '';
    if (!pageStack.length) {
      el.innerHTML = '<div style="font-size:12px;color:var(--text-muted);">页面栈为空</div>';
      return;
    }
    pageStack.forEach(function (entry, idx) {
      var row = document.createElement('div');
      row.className = 'route-row';
      var isTop = idx === pageStack.length - 1;
      var left = document.createElement('span');
      left.className = 'route-path';
      left.textContent = '#' + (idx + 1) + ' ' + formatRouteWithQuery(entry.route, entry.options);
      var tag = document.createElement('span');
      tag.className = 'tag' + (isTop ? ' ok' : '');
      tag.textContent = isTop ? '栈顶' : '挂起';
      row.appendChild(left);
      row.appendChild(tag);
      el.appendChild(row);
    });
  }

  function renderRoutesList() {
    var el = document.getElementById('routes-list');
    el.innerHTML = '';
    (manifest.pageRoutes || []).forEach(function (route) {
      var row = document.createElement('div');
      row.className = 'route-row';
      var pathSpan = document.createElement('span');
      pathSpan.className = 'route-path';
      pathSpan.textContent = '/' + route;
      var actions = document.createElement('div');
      actions.className = 'route-actions';

      var navBtn = document.createElement('button');
      navBtn.className = 'btn-sm';
      navBtn.textContent = isTabPage(route) ? 'switchTab' : 'navigateTo';
      navBtn.onclick = function () {
        var q = document.getElementById('route-query-input').value.trim().replace(/^\?/, '');
        var url = '/' + route + (q && !isTabPage(route) ? '?' + q : '');
        if (isTabPage(route)) switchTab(url);
        else navigateTo(url);
      };

      var relaunchBtn = document.createElement('button');
      relaunchBtn.className = 'btn-sm';
      relaunchBtn.textContent = 'reLaunch';
      relaunchBtn.onclick = function () {
        var q = document.getElementById('route-query-input').value.trim().replace(/^\?/, '');
        reLaunch('/' + route + (q ? '?' + q : ''));
      };

      actions.appendChild(navBtn);
      actions.appendChild(relaunchBtn);
      row.appendChild(pathSpan);
      row.appendChild(actions);
      el.appendChild(row);
    });
  }

  function renderAppData() {
    var kw = (document.getElementById('appdata-filter').value || '').trim().toLowerCase();
    document.getElementById('appdata-route').textContent = appDataState.route || '-';
    function formatObj(obj) {
      if (!obj || typeof obj !== 'object') return '{}';
      if (!kw) return JSON.stringify(obj, null, 2);
      var filtered = {};
      Object.keys(obj).forEach(function (k) {
        if (k.toLowerCase().includes(kw)) filtered[k] = obj[k];
      });
      return JSON.stringify(filtered, null, 2);
    }
    document.getElementById('appdata-page').textContent = formatObj(appDataState.pageData);
    document.getElementById('appdata-comps').textContent = formatObj(appDataState.componentsData);
    document.getElementById('appdata-global').textContent = formatObj(appDataState.globalData);
  }

  function renderStorageTable() {
    var tbody = document.getElementById('storage-tbody');
    tbody.innerHTML = '';
    var keys = Object.keys(storageState || {});
    updateBadgeCount('cnt-storage', keys.length);
    if (!keys.length) {
      tbody.innerHTML = '<tr><td colspan="3" style="color:var(--text-muted);text-align:center;padding:16px;">暂无本地缓存数据</td></tr>';
      return;
    }
    keys.forEach(function (k) {
      var tr = document.createElement('tr');
      var tdK = document.createElement('td');
      tdK.textContent = k;
      var tdV = document.createElement('td');
      tdV.textContent = typeof storageState[k] === 'string' ? storageState[k] : JSON.stringify(storageState[k]);
      var tdOp = document.createElement('td');
      var del = document.createElement('button');
      del.className = 'btn-sm danger';
      del.textContent = '删';
      del.onclick = function () {
        postToService({ type: 'storageMutation', action: 'remove', key: k });
      };
      tdOp.appendChild(del);
      tr.appendChild(tdK);
      tr.appendChild(tdV);
      tr.appendChild(tdOp);
      tbody.appendChild(tr);
    });
  }

  function renderNetworkTable() {
    var tbody = document.getElementById('network-tbody');
    tbody.innerHTML = '';
    var kw = (document.getElementById('network-filter') && document.getElementById('network-filter').value || '').trim().toLowerCase();
    var filtered = kw
      ? networkLogs.filter(function (rec) {
          return (
            rec.url.toLowerCase().includes(kw) ||
            rec.method.toLowerCase().includes(kw) ||
            String(rec.status).includes(kw) ||
            (rec.mocked && 'mock'.includes(kw))
          );
        })
      : networkLogs;
    updateBadgeCount('cnt-network', networkLogs.length);
    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="4" style="color:var(--text-muted);text-align:center;padding:16px;">' + (networkLogs.length ? '无匹配的请求记录' : '尚未产生 wx.request 请求') + '</td></tr>';
      return;
    }
    filtered.forEach(function (rec) {
      var tr = document.createElement('tr');
      if (rec.id === selectedNetId) tr.className = 'selected';
      tr.style.cursor = 'pointer';
      tr.onclick = function () {
        selectedNetId = rec.id;
        document.getElementById('network-detail-title').textContent = rec.method + ' ' + rec.url;
        document.getElementById('network-detail').textContent = JSON.stringify(rec.response, null, 2);
        renderNetworkTable();
      };

      var tdM = document.createElement('td');
      tdM.textContent = rec.method;
      var tdU = document.createElement('td');
      tdU.textContent = rec.url;
      tdU.style.wordBreak = 'break-all';
      var tdS = document.createElement('td');
      var sTag = document.createElement('span');
      sTag.className = 'tag ' + (rec.status >= 200 && rec.status < 300 ? (rec.mocked ? 'mock' : 'ok') : 'err');
      sTag.textContent = rec.mocked ? 'MOCK ' + rec.status : String(rec.status || 'ERR');
      tdS.appendChild(sTag);
      var tdD = document.createElement('td');
      tdD.textContent = rec.duration + 'ms';

      tr.appendChild(tdM);
      tr.appendChild(tdU);
      tr.appendChild(tdS);
      tr.appendChild(tdD);
      tbody.appendChild(tr);
    });
  }

  function createWebviewEntry(route, options) {
    var pageMeta = manifest.pages[route];
    if (!pageMeta) {
      addLog('warn', '未找到页面路由: ' + route);
      return null;
    }
    var webviewId = webviewSeq++;
    var iframe = document.createElement('iframe');
    iframe.className = 'page-frame';
    iframe.src = '/__wxa__/webview.html?id=' + webviewId;
    iframe.setAttribute('data-route', route);
    stackEl.appendChild(iframe);
    var entry = { webviewId: webviewId, route: route, options: options || {}, iframe: iframe };

    iframe.addEventListener('load', function () {
      var componentsMeta = {};
      if (pageMeta.usingComponents) {
        Object.values(pageMeta.usingComponents).forEach(function (compRoute) {
          if (manifest.components[compRoute]) componentsMeta[compRoute] = manifest.components[compRoute];
        });
      }
      postToWebview(entry, {
        type: 'initView',
        webviewId: webviewId,
        route: route,
        appWxss: manifest.appWxss,
        pageWxss: pageMeta.wxss,
        wxml: pageMeta.wxml,
        usingComponents: pageMeta.usingComponents,
        componentsMeta: componentsMeta,
      });
    });
    return entry;
  }

  function activateTop() {
    pageStack.forEach(function (it, idx) {
      it.iframe.classList.toggle('active', idx === pageStack.length - 1);
    });
    syncUiAfterRouteChange();
  }

  function getCurrentTopRoute() {
    return pageStack.length ? pageStack[pageStack.length - 1].route : '';
  }

  function navigateTo(url) {
    var parsed = parseUrl(url, getCurrentTopRoute());
    if (!manifest.pages[parsed.route]) return { ok: false, errMsg: 'navigateTo:fail page not found: ' + parsed.route };
    if (pageStack.length >= MAX_PAGE_STACK) return { ok: false, errMsg: 'navigateTo:fail webview count limit exceed' };
    var prev = pageStack[pageStack.length - 1];
    if (prev) postToService({ type: 'hidePage', webviewId: prev.webviewId });
    var entry = createWebviewEntry(parsed.route, parsed.options);
    if (!entry) return { ok: false };
    pageStack.push(entry);
    activateTop();
    addLog('bridge', 'navigateTo -> ' + formatRouteWithQuery(parsed.route, parsed.options));
    return { ok: true, errMsg: 'navigateTo:ok' };
  }

  function redirectTo(url) {
    var parsed = parseUrl(url, getCurrentTopRoute());
    if (!manifest.pages[parsed.route]) return { ok: false, errMsg: 'redirectTo:fail page not found: ' + parsed.route };
    var old = pageStack.pop();
    if (old) {
      postToService({ type: 'unmountPage', webviewId: old.webviewId });
      old.iframe.remove();
    }
    var entry = createWebviewEntry(parsed.route, parsed.options);
    pageStack.push(entry);
    activateTop();
    addLog('bridge', 'redirectTo -> ' + parsed.route);
    return { ok: true, errMsg: 'redirectTo:ok' };
  }

  function reLaunch(url) {
    var parsed = parseUrl(url, getCurrentTopRoute());
    if (!manifest.pages[parsed.route]) return { ok: false, errMsg: 'reLaunch:fail page not found: ' + parsed.route };
    while (pageStack.length) {
      var old = pageStack.pop();
      postToService({ type: 'unmountPage', webviewId: old.webviewId });
      old.iframe.remove();
    }
    var entry = createWebviewEntry(parsed.route, parsed.options);
    pageStack.push(entry);
    activateTop();
    addLog('bridge', 'reLaunch -> ' + formatRouteWithQuery(parsed.route, parsed.options));
    return { ok: true, errMsg: 'reLaunch:ok' };
  }

  function switchTab(url) {
    return reLaunch(parseUrl(url, getCurrentTopRoute()).route);
  }

  function navigateBack(delta) {
    var count = Math.max(1, Number(delta) || 1);
    while (count > 0 && pageStack.length > 1) {
      var old = pageStack.pop();
      postToService({ type: 'unmountPage', webviewId: old.webviewId });
      old.iframe.remove();
      count--;
    }
    var top = pageStack[pageStack.length - 1];
    if (top) postToService({ type: 'showPage', webviewId: top.webviewId });
    activateTop();
    addLog('bridge', 'navigateBack -> ' + (top ? top.route : ''));
    return { ok: true, errMsg: 'navigateBack:ok' };
  }

  btnBackEl.addEventListener('click', function () { navigateBack(1); });

  function showToast(title, duration) {
    var el = document.getElementById('wx-toast');
    el.textContent = title || '';
    el.classList.add('visible');
    clearTimeout(toastTimer);
    if (duration !== 0) {
      toastTimer = setTimeout(function () { el.classList.remove('visible'); }, duration || 1500);
    }
  }
  function hideToast() {
    clearTimeout(toastTimer);
    document.getElementById('wx-toast').classList.remove('visible');
  }
  function showModal(args, done) {
    var mask = document.getElementById('wx-modal-mask');
    document.getElementById('wx-modal-title').textContent = args.title || '提示';
    document.getElementById('wx-modal-content').textContent = args.content || '';
    var cancelBtn = document.getElementById('wx-modal-cancel');
    var confirmBtn = document.getElementById('wx-modal-confirm');
    cancelBtn.style.display = args.showCancel === false ? 'none' : 'block';
    cancelBtn.textContent = args.cancelText || '取消';
    confirmBtn.textContent = args.confirmText || '确定';
    if (args.confirmColor) confirmBtn.style.color = args.confirmColor;
    mask.classList.add('visible');
    function close(confirm) {
      mask.classList.remove('visible');
      cancelBtn.onclick = null;
      confirmBtn.onclick = null;
      done({ confirm: confirm, cancel: !confirm, errMsg: 'showModal:ok' });
    }
    cancelBtn.onclick = function () { close(false); };
    confirmBtn.onclick = function () { close(true); };
  }
  function showActionSheet(args, done) {
    var mask = document.getElementById('wx-sheet-mask');
    var itemsEl = document.getElementById('wx-sheet-items');
    var cancelBtn = document.getElementById('wx-sheet-cancel');
    itemsEl.innerHTML = '';
    (args.itemList || []).forEach(function (label, idx) {
      var btn = document.createElement('button');
      btn.className = 'wx-sheet-item';
      btn.textContent = label;
      btn.onclick = function () {
        mask.classList.remove('visible');
        done({ tapIndex: idx, errMsg: 'showActionSheet:ok' });
      };
      itemsEl.appendChild(btn);
    });
    cancelBtn.onclick = function () {
      mask.classList.remove('visible');
      done({ cancel: true, errMsg: 'showActionSheet:fail cancel' });
    };
    mask.classList.add('visible');
  }

  function refreshActiveTabBar() {
    var top = pageStack[pageStack.length - 1];
    if (top) renderTabBar(top.route);
  }

  function handleInvoke(apiName, args, callbackId) {
    function reply(res) {
      if (callbackId) postToService({ type: 'invokeCallback', callbackId: callbackId, result: res });
    }
    switch (apiName) {
      case 'navigateTo': return reply(navigateTo(args.url));
      case 'redirectTo': return reply(redirectTo(args.url));
      case 'switchTab': return reply(switchTab(args.url));
      case 'reLaunch': return reply(reLaunch(args.url));
      case 'navigateBack': return reply(navigateBack(args.delta));
      case 'setNavigationBarTitle':
        navTitleEl.textContent = args.title || '';
        return reply({ errMsg: 'setNavigationBarTitle:ok' });
      case 'setNavigationBarColor':
        if (args.backgroundColor) {
          navBarEl.style.background = args.backgroundColor;
          statusBarEl.style.background = args.backgroundColor;
        }
        if (args.frontColor) {
          navBarEl.style.color = args.frontColor;
          statusBarEl.style.color = args.frontColor;
        }
        return reply({ errMsg: 'setNavigationBarColor:ok' });
      case 'setTabBarBadge':
        tabBarBadges[args.index] = { text: String(args.text || '') };
        refreshActiveTabBar();
        return reply({ errMsg: 'setTabBarBadge:ok' });
      case 'removeTabBarBadge':
        delete tabBarBadges[args.index];
        refreshActiveTabBar();
        return reply({ errMsg: 'removeTabBarBadge:ok' });
      case 'showTabBarRedDot':
        tabBarBadges[args.index] = { redDot: true };
        refreshActiveTabBar();
        return reply({ errMsg: 'showTabBarRedDot:ok' });
      case 'hideTabBarRedDot':
        delete tabBarBadges[args.index];
        refreshActiveTabBar();
        return reply({ errMsg: 'hideTabBarRedDot:ok' });
      case 'showToast':
        showToast(args.title, args.duration);
        return reply({ errMsg: 'showToast:ok' });
      case 'hideToast':
      case 'hideLoading':
        hideToast();
        return reply({ errMsg: apiName + ':ok' });
      case 'showLoading':
        showToast(args.title || '加载中...', 0);
        return reply({ errMsg: 'showLoading:ok' });
      case 'showModal':
        return showModal(args, reply);
      case 'showActionSheet':
        return showActionSheet(args, reply);
      case 'selectorQuery': {
        var targetEntry = pageStack.find(function (it) { return it.webviewId === args.webviewId; }) || pageStack[pageStack.length - 1];
        if (!targetEntry) return reply({ results: [] });
        pendingSelectorQueries[callbackId] = reply;
        postToWebview(targetEntry, {
          type: 'selectorQuery',
          callbackId: callbackId,
          scopeCompKey: args.scopeCompKey || '',
          tasks: args.tasks || [],
        });
        return;
      }
      default:
        addLog('warn', '未实现的原生 API: ' + apiName);
        return reply({ errMsg: apiName + ':fail not implemented' });
    }
  }

  // 核心 Bridge 监听
  window.addEventListener('message', function (evt) {
    var msg = evt.data;
    if (!msg || !msg.__wxaBridge) return;

    if (msg.from === 'service') {
      if (msg.type === 'console') { addLog(msg.level || 'log', msg.text || '', msg.timestamp); return; }
      if (msg.type === 'appDataSnapshot') { appDataState = msg; renderAppData(); return; }
      if (msg.type === 'storageSnapshot') { storageState = msg.storage || {}; renderStorageTable(); return; }
      if (msg.type === 'networkRecord') {
        networkLogs.unshift(msg.record);
        if (networkLogs.length > 100) networkLogs.pop();
        renderNetworkTable();
        return;
      }
      if (msg.type === 'serviceReady') {
        serviceReady = true;
        document.getElementById('sb-interceptors').textContent = 'Mock 拦截: ' + (msg.interceptorsCount || 0);
        var initial = resolveInitialEntry();
        addLog('bridge', 'AppService 就绪，启动首页: ' + initial.route);
        reLaunch('/' + formatRouteWithQuery(initial.route, initial.options));
        return;
      }
      if (msg.type === 'invoke') { handleInvoke(msg.apiName, msg.args || {}, msg.callbackId); return; }
      if (msg.type === 'publish') {
        var targets = msg.webviewIds || [];
        pageStack.forEach(function (entry) {
          if (!targets.length || targets.includes(entry.webviewId)) {
            postToWebview(entry, { type: msg.eventName, params: msg.params });
          }
        });
      }
      return;
    }

    if (msg.from === 'webview') {
      if (msg.type === 'webviewReady') {
        var entry = pageStack.find(function (it) { return it.webviewId === msg.webviewId; });
        if (entry) postToService({ type: 'mountPage', webviewId: entry.webviewId, route: entry.route, options: entry.options });
        return;
      }
      if (msg.type === 'webviewEvent') {
        postToService({ type: 'webviewEvent', webviewId: msg.webviewId, params: msg.params });
        return;
      }
      if (msg.type === 'syncComponents') {
        postToService({ type: 'syncComponents', webviewId: msg.webviewId, components: msg.components || [] });
        return;
      }
      if (msg.type === 'selectorQueryResult') {
        var qReply = pendingSelectorQueries[msg.callbackId];
        if (qReply) {
          delete pendingSelectorQueries[msg.callbackId];
          qReply({ results: msg.results || [] });
        }
        return;
      }
      if (msg.type === 'domTreeSnapshot') {
        lastDomTree = msg.tree;
        renderElementsTree(lastDomTree);
        return;
      }
      if (msg.type === 'elementInspected') {
        renderInspectedElement(msg.info);
        return;
      }
      if (msg.type === 'invoke') {
        handleInvoke(msg.apiName, msg.args || {}, msg.callbackId);
      }
    }
  });

  // ==================== 所有界面事件绑定 ====================
  document.getElementById('btn-open-project-modal').addEventListener('click', function () { openFsModal(); });
  document.getElementById('btn-browse-folder').addEventListener('click', function () { openFsModal(); });
  document.getElementById('btn-native-folder').addEventListener('click', triggerNativeFolderPicker);
  document.getElementById('btn-fs-native').addEventListener('click', triggerNativeFolderPicker);
  document.getElementById('btn-fs-close').addEventListener('click', closeFsModal);
  document.getElementById('btn-fs-cancel').addEventListener('click', closeFsModal);
  document.getElementById('btn-fs-up').addEventListener('click', function () {
    if (fsBrowserState.parent) loadFsDir(fsBrowserState.parent);
  });
  document.getElementById('btn-fs-go').addEventListener('click', function () {
    var val = document.getElementById('fs-path-input').value.trim();
    if (val) loadFsDir(val);
  });
  document.getElementById('fs-path-input').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      var val = e.target.value.trim();
      if (val) loadFsDir(val);
    }
  });
  document.getElementById('btn-fs-confirm').addEventListener('click', function () {
    if (fsBrowserState.current && fsBrowserState.isMiniProgram) {
      switchProjectDir(fsBrowserState.current);
    }
  });
  document.getElementById('btn-refresh-tree').addEventListener('click', fetchProjectInfo);

  // 内置代码编辑器事件绑定（输入、自动保存、Tab 缩进、Ctrl+S、还原、新建文件）
  (function bindCodeEditor() {
    var ta = document.getElementById('file-source-editor');
    var gutter = document.getElementById('editor-gutter');
    var newBar = document.getElementById('new-file-bar');
    var newInput = document.getElementById('new-file-path-input');

    ta.addEventListener('scroll', function () {
      gutter.scrollTop = ta.scrollTop;
    });

    ta.addEventListener('input', function () {
      if (!editorState.editable) return;
      editorState.dirty = ta.value !== editorState.savedContent;
      updateEditorUiState();
      clearTimeout(editorState.debounceTimer);
      if (editorState.dirty && prefs.autoSaveMode === 'delay') {
        editorState.debounceTimer = setTimeout(function () {
          saveCurrentEditorFile(true);
        }, 1500);
      }
    });

    ta.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveCurrentEditorFile(false);
        return;
      }
      if (e.key === 'Tab' && editorState.editable) {
        e.preventDefault();
        var start = ta.selectionStart;
        var end = ta.selectionEnd;
        ta.value = ta.value.slice(0, start) + '  ' + ta.value.slice(end);
        ta.selectionStart = ta.selectionEnd = start + 2;
        ta.dispatchEvent(new Event('input'));
      }
    });

    document.getElementById('btn-editor-save').addEventListener('click', function () {
      saveCurrentEditorFile(false);
    });

    document.getElementById('btn-editor-revert').addEventListener('click', function () {
      if (!editorState.editable) return;
      clearTimeout(editorState.debounceTimer);
      ta.value = editorState.savedContent;
      editorState.dirty = false;
      updateEditorUiState();
      showToast('已还原为上次保存内容', 1200);
    });

    function bindAutoSaveSelect(id) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('change', function (e) {
        prefs.autoSaveMode = e.target.value;
        savePrefs();
        applyThemeAndPanel();
        if (prefs.autoSaveMode === 'delay' && editorState.dirty) {
          saveCurrentEditorFile(true);
        }
      });
    }
    bindAutoSaveSelect('editor-autosave-select');
    bindAutoSaveSelect('set-autosave');

    document.getElementById('btn-new-file-toggle').addEventListener('click', function () {
      var visible = newBar.style.display !== 'none';
      newBar.style.display = visible ? 'none' : 'flex';
      if (!visible) { newInput.value = ''; newInput.focus(); }
    });
    document.getElementById('btn-new-file-cancel').addEventListener('click', function () {
      newBar.style.display = 'none';
    });

    function createNewFile() {
      var rel = newInput.value.trim();
      if (!rel) return;
      fetch('/__wxa__/api/file/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': csrfToken },
        body: JSON.stringify({ path: rel, content: '' }),
      })
        .then(function (r) { return r.json(); })
        .then(function (res) {
          if (res.error) {
            showToast('新建失败: ' + res.error, 2200);
            return;
          }
          newBar.style.display = 'none';
          selectedFileRel = res.path;
          if (res.tree) renderFileTree(res.tree);
          loadFileSource(res.path);
          showToast('已新建文件: ' + res.path, 1400);
        })
        .catch(function (err) {
          showToast('新建异常: ' + err.message, 2200);
        });
    }

    document.getElementById('btn-new-file-confirm').addEventListener('click', createNewFile);
    newInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); createNewFile(); }
      if (e.key === 'Escape') newBar.style.display = 'none';
    });
  })();

  deviceSelect.addEventListener('change', function () {
    prefs.deviceId = deviceSelect.value;
    prefs.rotated = false;
    savePrefs();
    applyViewportLayout();
    renderDevicePresetGrid();
  });
  btnRotate.addEventListener('click', function () {
    prefs.rotated = !prefs.rotated;
    savePrefs();
    applyViewportLayout();
  });
  zoomSelect.addEventListener('change', function () {
    prefs.zoom = zoomSelect.value;
    savePrefs();
    applyViewportLayout();
  });
  addrForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var target = addrInput.value.trim();
    if (!target || !manifest) return;
    var parsed = parseUrl(target);
    if (!manifest.pages[parsed.route]) { showToast('未找到页面: ' + parsed.route, 1800); return; }
    if (isTabPage(parsed.route)) switchTab('/' + parsed.route);
    else reLaunch('/' + formatRouteWithQuery(parsed.route, parsed.options));
  });
  btnReload.addEventListener('click', function () { window.location.reload(); });
  btnTheme.addEventListener('click', function () {
    prefs.theme = prefs.theme === 'dark' ? 'light' : 'dark';
    savePrefs();
    applyThemeAndPanel();
  });
  btnTogglePanel.addEventListener('click', function () {
    prefs.panelCollapsed = !prefs.panelCollapsed;
    savePrefs();
    applyThemeAndPanel();
    applyViewportLayout();
  });

  // 拖拽分割线
  (function setupSplitter() {
    var dragging = false;
    splitterEl.addEventListener('mousedown', function (e) {
      dragging = true;
      splitterEl.classList.add('dragging');
      document.body.style.userSelect = 'none';
      e.preventDefault();
    });
    window.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      var newW = clamp(window.innerWidth - e.clientX, 300, 700);
      prefs.panelWidth = newW;
      drawerEl.style.width = newW + 'px';
      applyViewportLayout();
    });
    window.addEventListener('mouseup', function () {
      if (!dragging) return;
      dragging = false;
      splitterEl.classList.remove('dragging');
      document.body.style.userSelect = '';
      savePrefs();
    });
  })();

  // 调试器子面板事件
  document.getElementById('appdata-filter').addEventListener('input', renderAppData);
  document.getElementById('btn-refresh-appdata').addEventListener('click', function () { postToService({ type: 'requestAppData' }); });
  document.getElementById('btn-storage-set').addEventListener('click', function () {
    var k = document.getElementById('storage-key').value.trim();
    var rawV = document.getElementById('storage-val').value;
    if (!k) return;
    var val = rawV;
    try { val = JSON.parse(rawV); } catch (_) {}
    postToService({ type: 'storageMutation', action: 'set', key: k, value: val });
    document.getElementById('storage-key').value = '';
    document.getElementById('storage-val').value = '';
  });
  document.getElementById('btn-storage-clear').addEventListener('click', function () { postToService({ type: 'storageMutation', action: 'clear' }); });
  document.getElementById('network-filter').addEventListener('input', renderNetworkTable);
  document.getElementById('btn-dismiss-compile-err').addEventListener('click', function () {
    document.getElementById('compile-banner').style.display = 'none';
  });

  // ==================== 元素审查器与局域网二维码预览 ====================
  function setInspectMode(enabled) {
    inspectMode = Boolean(enabled);
    var topBtn = document.getElementById('btn-inspect-toggle');
    var pickBtn = document.getElementById('btn-elements-pick');
    if (topBtn) topBtn.classList.toggle('inspect-active', inspectMode);
    if (pickBtn) {
      pickBtn.textContent = inspectMode ? '关闭点选审查' : '开启点选审查';
      pickBtn.classList.toggle('primary', inspectMode);
    }
    pageStack.forEach(function (entry) {
      postToWebview(entry, { type: 'setInspectMode', enabled: inspectMode });
    });
    if (inspectMode) {
      selectMenu('inspector', 'inspector-elements');
    }
  }

  function renderElementsTree(tree) {
    var wrap = document.getElementById('elements-tree');
    if (!wrap) return;
    wrap.innerHTML = '';
    if (!tree) {
      wrap.innerHTML = '<div style="font-size:12px;color:var(--text-muted);">暂无可审查节点</div>';
      return;
    }
    function walk(node, depth) {
      var row = document.createElement('div');
      row.className = 'tree-item' + (node.uid && node.uid === selectedInspectUid ? ' selected' : '');
      row.style.paddingLeft = (6 + depth * 12) + 'px';
      row.textContent = '<' + node.tag + (node.className ? ' .' + node.className.split(/\s+/)[0] : '') + '>';
      if (node.uid) {
        row.onclick = function () {
          selectedInspectUid = node.uid;
          renderElementsTree(lastDomTree);
          var top = pageStack[pageStack.length - 1];
          if (top) postToWebview(top, { type: 'highlightNode', uid: node.uid });
        };
      }
      wrap.appendChild(row);
      (node.children || []).forEach(function (ch) { walk(ch, depth + 1); });
    }
    walk(tree, 0);
  }

  function renderInspectedElement(info) {
    if (!info) return;
    selectedInspectUid = info.uid || '';
    document.getElementById('el-selected-tag').textContent = '<' + info.tag + '>';
    document.getElementById('el-box-size').textContent =
      info.rect.width + ' × ' + info.rect.height + ' px @ (' + info.rect.x + ', ' + info.rect.y + ')';
    document.getElementById('el-detail-box').textContent = JSON.stringify(
      {
        tag: info.tag,
        component: info.component || undefined,
        id: info.id || undefined,
        className: info.className || undefined,
        text: info.text || undefined,
        attrs: info.attrs,
      },
      null,
      2
    );
    document.getElementById('el-style-box').textContent = JSON.stringify(info.styles, null, 2);
    if (lastDomTree) renderElementsTree(lastDomTree);
  }

  function renderQrForUrl(url) {
    var input = document.getElementById('qr-url-input');
    var wrap = document.getElementById('qr-svg-wrap');
    input.value = url;
    if (window.MiniDeckQR && typeof window.MiniDeckQR.renderQrSvg === 'function') {
      wrap.innerHTML = window.MiniDeckQR.renderQrSvg(url, 200);
    } else {
      wrap.textContent = url;
    }
  }

  function openQrModal() {
    var mask = document.getElementById('qr-modal-mask');
    mask.classList.add('visible');
    var sel = document.getElementById('qr-addr-select');
    var tip = document.getElementById('qr-tip-text');
    var hashSuffix = window.location.hash || '';

    fetch('/__wxa__/api/lan-info')
      .then(function (r) { return r.json(); })
      .then(function (info) {
        sel.innerHTML = '';
        var list = (info.addresses || []).slice();
        if (!list.length) {
          list.push({ name: 'Localhost', address: '127.0.0.1', url: info.localUrl || window.location.origin });
        }
        list.forEach(function (item) {
          var opt = document.createElement('option');
          opt.value = item.url + hashSuffix;
          opt.textContent = item.name + ' — ' + item.address;
          sel.appendChild(opt);
        });
        renderQrForUrl(sel.value);
        tip.textContent = info.lanExposed
          ? '已开启局域网监听：手机连同一 WiFi 扫一扫上方二维码，即可在真机浏览器中实时预览当前页面。'
          : '提示：当前仅监听 127.0.0.1，如需手机扫码访问请使用 --host 0.0.0.0 启动。';
      })
      .catch(function () {
        sel.innerHTML = '<option>' + window.location.href + '</option>';
        renderQrForUrl(window.location.href);
      });
  }

  document.getElementById('btn-inspect-toggle').addEventListener('click', function () {
    setInspectMode(!inspectMode);
  });
  document.getElementById('btn-elements-pick').addEventListener('click', function () {
    setInspectMode(!inspectMode);
  });
  document.getElementById('btn-elements-refresh').addEventListener('click', function () {
    var top = pageStack[pageStack.length - 1];
    if (top) postToWebview(top, { type: 'requestDomTree' });
  });
  document.getElementById('btn-qr-modal').addEventListener('click', openQrModal);
  document.getElementById('btn-qr-close').addEventListener('click', function () {
    document.getElementById('qr-modal-mask').classList.remove('visible');
  });
  document.getElementById('qr-addr-select').addEventListener('change', function (e) {
    renderQrForUrl(e.target.value);
  });
  document.getElementById('btn-qr-copy').addEventListener('click', function () {
    var val = document.getElementById('qr-url-input').value;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(val).catch(function () {});
    }
    showToast('局域网预览链接已复制', 1400);
  });

  // 全局工程快捷键（Ctrl/Cmd+K 聚焦地址栏，Esc 关闭弹窗与审查模式）
  window.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      addrInput.focus();
      addrInput.select();
      return;
    }
    if (e.key === 'Escape') {
      if (fsModalMask.classList.contains('visible')) closeFsModal();
      var qrMask = document.getElementById('qr-modal-mask');
      if (qrMask && qrMask.classList.contains('visible')) qrMask.classList.remove('visible');
      if (inspectMode) setInspectMode(false);
    }
  });

  document.getElementById('btn-network-clear').addEventListener('click', function () {
    networkLogs = [];
    selectedNetId = null;
    document.getElementById('network-detail-title').textContent = '点击上方请求查看';
    document.getElementById('network-detail').textContent = '暂无选中请求';
    renderNetworkTable();
  });
  document.getElementById('console-filter').addEventListener('change', renderConsole);
  document.getElementById('btn-console-clear').addEventListener('click', function () {
    consoleLogs = [];
    updateBadgeCount('cnt-console', 0);
    renderConsole();
  });

  // 设备与设置同步
  function bindBezel(id) {
    document.getElementById(id).addEventListener('change', function (e) {
      prefs.bezel = e.target.value;
      savePrefs();
      applyThemeAndPanel();
      applyViewportLayout();
    });
  }
  function bindNetwork(id) {
    document.getElementById(id).addEventListener('change', function (e) {
      prefs.networkType = e.target.value;
      savePrefs();
      applyThemeAndPanel();
      applyViewportLayout();
    });
  }
  bindBezel('set-bezel');
  bindBezel('dev-bezel');
  bindNetwork('set-network');
  bindNetwork('dev-network');

  document.getElementById('set-theme').addEventListener('change', function (e) {
    prefs.theme = e.target.value;
    savePrefs();
    applyThemeAndPanel();
  });

  document.getElementById('btn-jump-advanced-screen').addEventListener('click', function () {
    selectMenu('settings', 'settings-advanced');
  });

  // 构建与 E2E
  document.getElementById('btn-run-build').addEventListener('click', function () {
    var outDir = document.getElementById('build-out-dir').value.trim() || 'dist-wxa';
    var box = document.getElementById('build-result-box');
    box.style.display = 'block';
    box.textContent = '正在构建纯静态站点...';
    fetch('/__wxa__/api/build', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MiniDeck-Token': csrfToken },
      body: JSON.stringify({ outDir: outDir }),
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (res.error) {
          box.textContent = '构建失败: ' + res.error;
        } else {
          box.textContent =
            '构建成功（纯静态站点，自带 index.html）\n' +
            '输出路径: ' + res.outDir + '\n' +
            '页面数: ' + res.pages + ' | 自定义组件: ' + res.components + ' | JS 模块: ' + res.jsModules;
          addLog('bridge', '纯静态站点构建完成 -> ' + res.outDir);
        }
      })
      .catch(function (err) {
        box.textContent = '构建请求异常: ' + err.message;
      });
  });

  document.getElementById('btn-copy-e2e').addEventListener('click', function () {
    var txt = document.getElementById('e2e-snippet').textContent || '';
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).catch(function () {});
    }
    showToast('已复制 Playwright 测试代码', 1400);
  });

  // 设备搜索与分类筛选
  document.getElementById('device-search-input').addEventListener('input', renderDevicePresetGrid);
  document.getElementById('device-category-chips').addEventListener('click', function (e) {
    var chip = e.target.closest('.chip-btn');
    if (!chip) return;
    activeDeviceGroupFilter = chip.getAttribute('data-group') || 'all';
    document.querySelectorAll('#device-category-chips .chip-btn').forEach(function (b) {
      b.classList.toggle('active', b === chip);
    });
    renderDevicePresetGrid();
  });

  function updateCustomPhysicalPreview() {
    var cfg = readCustomViewportFromForm();
    var pw = Math.round(cfg.width * cfg.pixelRatio);
    var ph = Math.round(cfg.height * cfg.pixelRatio);
    var rpx = (cfg.width / 750).toFixed(2);
    var el = document.getElementById('adv-physical-preview');
    if (el) {
      el.textContent = '对应物理分辨率：' + pw + ' × ' + ph + ' px · 1rpx = ' + rpx + 'px';
    }
  }

  ['adv-width', 'adv-height', 'adv-dpr'].forEach(function (id) {
    document.getElementById(id).addEventListener('input', updateCustomPhysicalPreview);
    document.getElementById(id).addEventListener('change', updateCustomPhysicalPreview);
  });

  // 高级设置：自定义屏幕尺寸 + 定位 + 重置
  document.getElementById('quick-size-chips').addEventListener('click', function (e) {
    var chip = e.target.closest('.chip-btn');
    if (!chip) return;
    document.getElementById('adv-width').value = chip.getAttribute('data-w');
    document.getElementById('adv-height').value = chip.getAttribute('data-h');
    updateCustomPhysicalPreview();
  });

  function readCustomViewportFromForm() {
    return {
      width: clamp(Number(document.getElementById('adv-width').value) || 500, 240, 1920),
      height: clamp(Number(document.getElementById('adv-height').value) || 820, 320, 1440),
      pixelRatio: Number(document.getElementById('adv-dpr').value) || 2,
      statusBarHeight: clamp(Number(document.getElementById('adv-status-h').value) || 0, 0, 64),
      safeAreaBottom: clamp(Number(document.getElementById('adv-safe-bottom').value) || 0, 0, 48),
    };
  }

  document.getElementById('btn-apply-custom-size').addEventListener('click', function () {
    prefs.customViewport = readCustomViewportFromForm();
    prefs.deviceId = 'custom';
    prefs.rotated = false;
    savePrefs();
    populateDeviceSelect();
    applyThemeAndPanel();
    applyViewportLayout();
    addLog('bridge', '已应用自定义屏幕尺寸: ' + prefs.customViewport.width + '×' + prefs.customViewport.height);
  });

  document.getElementById('btn-save-custom-preset').addEventListener('click', function () {
    var cfg = readCustomViewportFromForm();
    var nameInput = document.getElementById('adv-preset-name');
    var name = nameInput.value.trim() || ('自定义 ' + cfg.width + '×' + cfg.height);
    var preset = Object.assign({ id: 'preset-' + Date.now(), name: name, shape: cfg.width >= 960 ? 'desktop' : cfg.width >= 600 ? 'tablet' : 'phone' }, cfg);
    prefs.savedPresets.push(preset);
    prefs.customViewport = cfg;
    prefs.deviceId = preset.id;
    prefs.rotated = false;
    nameInput.value = '';
    savePrefs();
    populateDeviceSelect();
    applyThemeAndPanel();
    applyViewportLayout();
    addLog('bridge', '已保存自定义屏幕预设: ' + preset.name);
  });

  document.getElementById('btn-apply-location').addEventListener('click', function () {
    prefs.location = {
      latitude: Number(document.getElementById('adv-lat').value) || 31.2304,
      longitude: Number(document.getElementById('adv-lng').value) || 121.4737,
    };
    savePrefs();
    applyViewportLayout();
    addLog('bridge', '已更新模拟定位: ' + prefs.location.latitude + ', ' + prefs.location.longitude);
  });

  document.getElementById('btn-reset-settings').addEventListener('click', function () {
    prefs = JSON.parse(JSON.stringify(DEFAULT_PREFS));
    savePrefs();
    populateDeviceSelect();
    applyThemeAndPanel();
    renderSubnavAndPane();
    applyViewportLayout();
    addLog('bridge', '已恢复全部默认设置');
  });

  // 暴露给 Playwright / 自动化脚本
  window.__WXA_DEVTOOLS__ = {
    getSnapshot: function () {
      return {
        device: getCurrentDeviceEnv(),
        appData: appDataState,
        storage: storageState,
        network: networkLogs,
        stackDepth: pageStack.length,
        currentRoute: pageStack.length ? pageStack[pageStack.length - 1].route : '',
      };
    },
    setViewport: function (arg) {
      if (typeof arg === 'string') {
        prefs.deviceId = arg;
      } else if (arg && typeof arg === 'object') {
        prefs.customViewport = Object.assign({}, prefs.customViewport, arg);
        prefs.deviceId = 'custom';
      }
      prefs.rotated = false;
      savePrefs();
      populateDeviceSelect();
      applyThemeAndPanel();
      applyViewportLayout();
    },
    selectMenu: selectMenu,
  };

  function boot() {
    populateDeviceSelect();
    applyThemeAndPanel();
    updateCustomPhysicalPreview();
    renderSubnavAndPane();
    applyViewportLayout();

    if (typeof ResizeObserver !== 'undefined') {
      var resizeRaf = 0;
      new ResizeObserver(function () {
        cancelAnimationFrame(resizeRaf);
        resizeRaf = requestAnimationFrame(applyViewportLayout);
      }).observe(stageWrap);
    } else {
      window.addEventListener('resize', applyViewportLayout);
    }

    Promise.all([
      fetch('/__wxa__/manifest.json').then(function (r) { return r.json(); }),
      fetch('/__wxa__/runtime/devices.json').then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
    ])
      .then(function (pair) {
        var data = pair[0];
        var deviceList = pair[1];
        if (Array.isArray(deviceList) && deviceList.length) {
          BUILTIN_DEVICES = deviceList;
          var allBtn = document.querySelector('#device-category-chips .chip-btn[data-group="all"]');
          if (allBtn) allBtn.textContent = '全部 (' + BUILTIN_DEVICES.length + ')';
          populateDeviceSelect();
          renderDevicePresetGrid();
          applyViewportLayout();
        }
        manifest = data;
        applyEditionUi(manifest.edition || 'studio');
        if (manifest.projectName) {
          document.getElementById('topbar-project-name').textContent = manifest.projectName;
          document.getElementById('sb-project').textContent = '项目: ' + manifest.projectName;
        }
        if (manifest.staticBuild) {
          hmrStatusEl.textContent = '纯静态模式';
          hmrDotEl.classList.remove('offline');
          document.getElementById('sb-mode').textContent = '模式: 纯静态部署';
        } else {
          fetchProjectInfo();
        }
        renderRoutesList();
        var initial = resolveInitialEntry();
        var startBoot = function () {
          postToService({
            type: 'boot',
            manifest: manifest,
            initialRoute: initial.route,
            initialQuery: initial.options,
            deviceEnv: getCurrentDeviceEnv(),
          });
        };
        if (serviceFrame.contentDocument && serviceFrame.contentDocument.readyState === 'complete') {
          startBoot();
        } else {
          serviceFrame.addEventListener('load', startBoot, { once: true });
        }
      })
      .catch(function (err) {
        addLog('error', '加载 manifest 失败: ' + err.message);
      });
  }

  function connectHmr() {
    if (typeof EventSource === 'undefined') return;
    var es = new EventSource('/__wxa__/hmr');
    es.onopen = function () {
      hmrStatusEl.textContent = 'HMR 已连接';
      hmrDotEl.classList.remove('offline');
    };
    es.onerror = function () {
      if (manifest && manifest.staticBuild) return;
      hmrStatusEl.textContent = 'HMR 离线';
      hmrDotEl.classList.add('offline');
    };
    es.onmessage = function (evt) {
      try {
        var data = JSON.parse(evt.data);
        if (data.type === 'connected') return;
        if (data.type === 'projectSwitched') {
          window.location.href = window.location.origin + '/';
          return;
        }
        if (data.type === 'compileError') {
          var banner = document.getElementById('compile-banner');
          document.getElementById('compile-banner-text').textContent = (data.file ? data.file + ': ' : '') + data.message;
          banner.style.display = 'flex';
          addLog('error', '编译失败 (' + (data.file || 'project') + '): ' + data.message);
          return;
        }
        document.getElementById('compile-banner').style.display = 'none';
        addLog('bridge', 'HMR 热更新: ' + data.file + ' (' + data.kind + ')');

        if (data.kind === 'wxss' || data.kind === 'wxml') {
          fetch('/__wxa__/manifest.json')
            .then(function (r) { return r.json(); })
            .then(function (nextManifest) {
              manifest = nextManifest;
              pageStack.forEach(function (entry) {
                var pageMeta = manifest.pages[entry.route];
                if (!pageMeta) return;
                var componentsMeta = {};
                if (pageMeta.usingComponents) {
                  Object.values(pageMeta.usingComponents).forEach(function (compRoute) {
                    if (manifest.components[compRoute]) componentsMeta[compRoute] = manifest.components[compRoute];
                  });
                }
                if (data.kind === 'wxss') {
                  postToWebview(entry, { type: 'hmrWxss', appWxss: manifest.appWxss, pageWxss: pageMeta.wxss, componentsMeta: componentsMeta });
                } else {
                  postToWebview(entry, { type: 'hmrWxml', wxml: pageMeta.wxml, componentsMeta: componentsMeta });
                }
              });
            });
        } else if (data.kind === 'js' && data.file !== 'app.js' && data.file !== 'wxa.setup.js') {
          postToService({ type: 'hmrJs', file: data.file });
        } else {
          window.location.reload();
        }
      } catch (_) {}
    };
  }

  window.addEventListener('hashchange', function () {
    if (!serviceReady || !manifest) return;
    var parsed = parseUrl(window.location.hash);
    if (parsed.route && manifest.pages[parsed.route]) {
      var top = pageStack[pageStack.length - 1];
      if (!top || top.route !== parsed.route) {
        reLaunch('/' + formatRouteWithQuery(parsed.route, parsed.options));
      }
    }
  });

  boot();
  connectHmr();
})();
