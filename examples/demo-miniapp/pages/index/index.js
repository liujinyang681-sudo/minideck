Page({
  data: {
    count: 0,
    draft: '',
    badgeOn: false,
    apiOutput: '',
    swiperIdx: 0,
    cities: ['上海', '北京', '深圳', '杭州', '成都'],
    cityIdx: 0,
    todos: [
      { id: 1, title: '编译 WXML 模板为 AST', done: true },
      { id: 2, title: '转换 WXSS rpx 自适应单位', done: true },
      { id: 3, title: '双线程 JSBridge 通信验证', done: false },
    ],
  },
  onLoad() {
    const setupInjected = wx.getStorageSync('setupInjected');
    console.log('[index] onLoad, setupInjected =', setupInjected);
  },
  onCardTap(e) {
    wx.showToast({ title: '自定义组件点击 #' + e.detail.clicks });
  },
  onSwiperChange(e) {
    this.setData({ swiperIdx: e.detail.current });
  },
  onCityChange(e) {
    const idx = Number(e.detail.value) || 0;
    this.setData({ cityIdx: idx });
    wx.showToast({ title: '已切换城市: ' + this.data.cities[idx] });
  },
  increment() {
    this.setData({ count: this.data.count + 1 });
  },
  decrement() {
    this.setData({ count: Math.max(0, this.data.count - 1) });
  },
  fetchMockProfile() {
    wx.request({
      url: 'https://mock.wxa.local/api/profile',
      method: 'GET',
      success: (res) => {
        this.setData({
          apiOutput: `Mock 状态 ${res.statusCode}: ${res.data.user.name} (${res.data.user.role})`,
        });
        wx.showToast({ title: 'Mock 请求成功' });
      },
      fail: (err) => {
        this.setData({ apiOutput: '请求失败: ' + err.errMsg });
      },
    });
  },
  readViewportInfo() {
    const info = wx.getSystemInfoSync();
    this.setData({
      apiOutput: `设备 ${info.model} | 屏幕 ${info.screenWidth}x${info.screenHeight} | DPR ${info.pixelRatio} | 方向 ${info.deviceOrientation}`,
    });
  },
  readLocation() {
    wx.getLocation({
      success: (res) => {
        this.setData({
          apiOutput: `模拟定位: 纬度 ${res.latitude}, 经度 ${res.longitude}`,
        });
      },
    });
  },
  toggleBadge() {
    if (this.data.badgeOn) {
      wx.removeTabBarBadge({ index: 1 });
      this.setData({ badgeOn: false });
    } else {
      wx.setTabBarBadge({ index: 1, text: '3' });
      this.setData({ badgeOn: true });
    }
  },
  onInput(e) {
    this.setData({ draft: e.detail.value });
  },
  addTodo() {
    const title = String(this.data.draft || '').trim();
    if (!title) {
      wx.showToast({ title: '请输入内容' });
      return;
    }
    const next = this.data.todos.concat([{ id: Date.now(), title, done: false }]);
    this.setData({ todos: next, draft: '' });
  },
  toggleTodo(e) {
    const idx = Number(e.currentTarget.dataset.index);
    const done = !this.data.todos[idx].done;
    this.setData({ [`todos[${idx}].done`]: done });
  },
  goDetail() {
    wx.navigateTo({ url: `/pages/detail/detail?count=${this.data.count}&from=index` });
  },
  openModal() {
    wx.showModal({
      title: '原生 Modal 演示',
      content: '这是由 Host Shell 渲染的弹窗，确认后会弹出 Toast。',
      success(res) {
        if (res.confirm) wx.showToast({ title: '你点击了确定' });
      },
    });
  },
  openSheet() {
    wx.showActionSheet({
      itemList: ['查看系统信息', '检测当前网络', '复制当前计数'],
      success: (res) => {
        if (res.tapIndex === 0) {
          this.readViewportInfo();
        } else if (res.tapIndex === 1) {
          wx.getNetworkType({
            success: (net) => wx.showToast({ title: '当前网络: ' + net.networkType }),
          });
        } else {
          wx.setClipboardData({ data: String(this.data.count) });
        }
      },
    });
  },
});
