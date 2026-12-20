Page({
  data: {
    sysInfo: {},
    launchCount: 0,
    setupInjected: false,
  },
  onShow() {
    this.setData({
      sysInfo: wx.getSystemInfoSync(),
      launchCount: getApp().globalData.launchCount,
      setupInjected: Boolean(wx.getStorageSync('setupInjected')),
    });
  },
});
