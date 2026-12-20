App({
  globalData: {
    version: '1.0.0',
    launchCount: 0,
  },
  onLaunch(options) {
    const count = Number(wx.getStorageSync('launchCount') || 0) + 1;
    wx.setStorageSync('launchCount', count);
    this.globalData.launchCount = count;
    console.log('[DemoApp] onLaunch', options, '启动次数:', count);
  },
});
